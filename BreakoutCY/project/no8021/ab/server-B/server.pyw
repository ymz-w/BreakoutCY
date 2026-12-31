# -*- coding: utf-8 -*-
"""
server.pyw —— B 端服务（用 pythonw 运行，无控制台窗口）

用法：
    右键「以管理员身份运行」 start_b.bat      ← 推荐
    或：  pythonw server.pyw

职责：
  * 在 0.0.0.0:8120 上跑 WebSocket 服务，接受局域网内 A 端接入。
  * 按 A 端的指令，用 IPsec 把「该 A 的 IP」拦到 / 放出本机 8021 端口。
  * 启动时清除上次遗留的阻拦规则（对应 on8021.bat 的清理动作）。

A 端身份：一律取 TCP 对端 IP，**绝不采信消息体里自报的 IP**。
          这样 A 换 IP 之后自动就是新身份，也不会被伪造。

指令集（A → B，均为 JSON；应答带回同一 id）：
    {"id":1,"cmd":"hello"}                     → 打招呼 + 回报自身状态
    {"id":2,"cmd":"status"}                    → 查询当前禁止/放行状态
    {"id":3,"cmd":"block"}                     → 禁止本机（该 A 的 IP）访问 B:8021
    {"id":4,"cmd":"unblock"}                   → 放行
    {"id":5,"cmd":"list"}                      → 列出所有已知 A 端及其状态
"""

from __future__ import annotations

import os
import sys
import threading
import time
import traceback

# 让 server.pyw 被双击 / 被计划任务拉起时都能 import 同目录模块
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec
from ws_tunnel import WSTunnelServer, port_in_use

# --------------------------------------------------------------------------
# 配置
# --------------------------------------------------------------------------
WS_HOST = "0.0.0.0"       # 必须绑 0.0.0.0，否则局域网 A 连不上
WS_PORT = 8120            # A↔B 的控制通道（8021 留给被管控的业务端口）
TARGET_PORT = 8021        # 被禁止/放行的目标端口
A_PREFIX = "192.168.40."  # A 端网段，用于校验来源 IP

LOG_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(LOG_DIR, "server.log")
LOG_MAX_BYTES = 512 * 1024

# 自我提权的一次性标记参数（见 self_elevate）
ELEVATE_FLAG = "--elevated-attempt"


def elevation_params(script: str, flag: str = ELEVATE_FLAG) -> str:
    """构造 ShellExecuteW 的 lpParameters：只放脚本路径和一次性标记。

    绝对不能把可执行文件也拼进来：ShellExecuteW 会自动把 file 放在最前面，
    多传一次会让 Python 把 "pythonw.exe" 当成要执行的脚本，提权后静默退出。
    """
    return '"%s" %s' % (script, flag)


IPsec = ipsec.IpsecManager(port=TARGET_PORT, prefix=A_PREFIX)
_log_lock = threading.Lock()


# --------------------------------------------------------------------------
# 日志（pythonw 下没有控制台，只能写文件）
# --------------------------------------------------------------------------
def log(msg: str) -> None:
    line = "%s  %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    with _log_lock:
        try:
            if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > LOG_MAX_BYTES:
                # 简单轮转，避免日志无限增长
                backup = LOG_FILE + ".1"
                try:
                    if os.path.exists(backup):
                        os.remove(backup)
                    os.replace(LOG_FILE, backup)
                except OSError:
                    pass
            # 用 utf-8-sig 落盘：首次写入带 BOM，之后追加不再重复加。
            # 这样在中文 Windows 上双击用记事本打开 server.log 不会显示成乱码。
            exists = os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 0
            with open(LOG_FILE, "a", encoding=("utf-8" if exists else "utf-8-sig")) as fh:
                fh.write(line + "\n")
        except OSError:
            pass


# --------------------------------------------------------------------------
# 指令处理
# --------------------------------------------------------------------------
def handle_message(ws, msg: dict) -> dict:
    """处理一条 A 端指令。返回要发回的 dict。"""
    cmd = str(msg.get("cmd", "")).strip().lower()
    ip = ws.peer_ip                      # ← 身份只认 socket 对端

    # 来源校验：只服务指定网段
    if not ipsec.is_valid_lan_ip(ip, A_PREFIX):
        log("拒绝非预期来源 %s（cmd=%s）" % (ip, cmd))
        return {"ok": False,
                "error": "本服务只接受 %s* 网段的 A 端（当前来源 %s）" % (A_PREFIX, ip)}

    # 记下这个 A 端出现过（多个 A 端各自一条记录，互不影响）
    register_peer(ip)

    if cmd == "hello":
        return _status_payload(ip, note="hello")

    if cmd == "status":
        return _status_payload(ip)

    if cmd == "list":
        return {"ok": True, "cmd": "list", "peers": IPsec.peers(),
                "self": ip, "blocked": IPsec.is_blocked(ip),
                "target_port": TARGET_PORT, "admin": ipsec.check_admin()}

    if cmd in ("block", "unblock"):
        want_block = (cmd == "block")
        if IPsec.is_blocked(ip) == want_block:
            # 已经是目标状态，不重复动 IPsec（幂等，避免无谓的 netsh 调用）
            log("%s 请求 %s：已是该状态，跳过" % (ip, cmd))
            return _status_payload(ip, note="already")
        try:
            if want_block:
                IPsec.block(ip)
                log("已禁止 %s 访问本机 %d 端口" % (ip, TARGET_PORT))
            else:
                IPsec.unblock(ip)
                log("已放行 %s 访问本机 %d 端口" % (ip, TARGET_PORT))

            # 回读系统真实状态，确认这次写操作真的生效了。
            # 内存状态和 IPsec 存储可能因为外部因素（别的程序、手工 bat）不一致，
            # 与其相信内存，不如以系统为准，并把差异如实告诉 A 端。
            IPsec.sync_from_system()
            if IPsec.is_blocked(ip) != want_block:
                warn = ("操作已执行，但回读系统状态不符（期望 %s，实际 %s）"
                        % ("禁止" if want_block else "放行",
                           "禁止" if IPsec.is_blocked(ip) else "放行"))
                IPsec.set_last_error(warn)
                log(warn)
                save_peers()
                return {"ok": False, "error": warn, "blocked": IPsec.is_blocked(ip)}
            save_peers()
        except ipsec.IpsecPermissionError:
            msg_txt = "B 端缺少管理员权限，无法修改 IPsec 策略"
            IPsec.set_last_error(msg_txt)
            log(msg_txt)
            return {"ok": False, "error": msg_txt, "blocked": IPsec.is_blocked(ip)}
        except ipsec.IpsecError as exc:
            IPsec.set_last_error(str(exc))
            log("IPsec 操作失败：%s" % exc)
            return {"ok": False, "error": "IPsec 操作失败：%s" % exc,
                    "blocked": IPsec.is_blocked(ip)}
        return _status_payload(ip, note=cmd)

    return {"ok": False, "error": "未知指令：%s" % (cmd or "(空)")}


def _status_payload(ip: str, note: str = "") -> dict:
    """统一的「我这个 A 端现在是什么状态」应答。"""
    blocked = IPsec.is_blocked(ip)
    return {
        "ok": True,
        "cmd": "status",
        "blocked": blocked,
        "ip": ip,
        "target_port": TARGET_PORT,
        "admin": ipsec.check_admin(),
        "last_error": IPsec.last_error,
        "peers": IPsec.peers(),
        "note": note,
        "server_time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def make_handler(ws):
    def handler(msg: dict) -> dict:
        return handle_message(ws, msg)
    return handler


# --------------------------------------------------------------------------
# 单一实例：pid 文件
# --------------------------------------------------------------------------
PID_FILE = os.path.join(LOG_DIR, "server.pid")


def write_pid_file() -> None:
    try:
        with open(PID_FILE, "w", encoding="ascii") as fh:
            fh.write(str(os.getpid()))
    except OSError:
        pass


def read_old_pid() -> str:
    """读上次运行留下的 pid，仅用于提示，不做任何强杀。"""
    try:
        with open(PID_FILE, "r", encoding="ascii") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def remove_pid_file() -> None:
    try:
        if os.path.exists(PID_FILE):
            os.remove(PID_FILE)
    except OSError:
        pass


# --------------------------------------------------------------------------
# A 端记录持久化（JSON）
# --------------------------------------------------------------------------
# 回答「多个 A 端要怎么记录」：
#   IPsec 策略里**每个 A 一个过滤器**，这本身就是「黑名单」的权威存储；
#   JSON 只用来记「见过的 A 端 + 最后的已知状态 + 最后出现时间」，
#   方便重启后仍能在界面上列出历史设备。
#   启动时黑名单会被清空（全部放行），所以 JSON 里的 blocked 一律重置为 false。
PEERS_FILE = os.path.join(LOG_DIR, "peers.json")


def load_peers() -> None:
    """启动时读回历史 A 端记录（只读展示用，不重建阻拦规则）。"""
    if not os.path.exists(PEERS_FILE):
        return
    try:
        import json
        with open(PEERS_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        n = IPsec.load_records(data.get("peers") or [])
        log("已载入 %d 条历史 A 端记录（一律按放行处理）" % n)
    except Exception as exc:
        log("载入 A 端记录失败（忽略）：%s" % exc)


def save_peers() -> None:
    """把当前 A 端记录写盘。失败不影响服务。"""
    try:
        import json
        data = {"updated": time.strftime("%Y-%m-%d %H:%M:%S"),
                "peers": IPsec.peers()}
        tmp = PEERS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, PEERS_FILE)   # 原子替换，避免写一半崩了留下坏文件
    except Exception as exc:
        log("保存 A 端记录失败（忽略）：%s" % exc)


def friends_reset() -> None:
    """启动时调用：把内存里的 A 端状态全部置为放行，并落盘。"""
    IPsec.reset_all_flags()
    save_peers()


def register_peer(ip: str, note: str = "") -> None:
    """登记一个 A 端（新增或更新 last_seen），并落盘。

    未知 IP 会被新建为「放行」状态 —— 新 A 端默认可用，
    要拦它得由它自己在页面上点「禁止访问」。
    """
    is_new = IPsec.touch(ip, note=note)
    if is_new:
        log("新 A 端接入：%s（默认放行）" % ip)
    save_peers()


# --------------------------------------------------------------------------
# 启动
# --------------------------------------------------------------------------
def purge_and_report() -> None:
    """启动清理：删掉上次遗留的阻拦规则。

    这一步刻意「尽力而为」：即使失败（例如没管理员权限）也照样起服务，
    只是把状态通过 status 指令如实告诉 A 端，而不是假装成功。
    """
    log("=== B 端启动，开始清理遗留阻拦规则 ===")
    try:
        res = ipsec.purge_leftovers(TARGET_PORT)
        for s in res.get("steps", []):
            log("  清理 %s" % s)
        if res.get("ok"):
            log("遗留规则清理完成，当前所有 A 端均为放行状态")
            IPsec.clear_all()
        else:
            msg = "启动清理失败：缺少管理员权限，遗留阻拦规则可能仍然生效"
            IPsec.set_last_error(msg)
            log(msg)
            log("★ 请用管理员身份重新启动（双击 start_b.bat，或让 UAC 弹窗通过）")
    except Exception as exc:
        IPsec.set_last_error("启动清理异常：%s" % exc)
        log("启动清理异常：%s\n%s" % (exc, traceback.format_exc()))


def self_elevate() -> bool:
    """如果当前不是管理员，弹 UAC 把自己重新拉起，然后让本进程退出。

    返回 True 表示「已经以管理员身份重开了一个自己，本进程应立即退出」。
    返回 False 表示不需要提权（已是管理员），继续正常启动。

    这样双击 server.pyw 也能自动获得管理员权限，不必非得走 start_b.bat。
    实现用的是 Windows 自带的 ShellExecuteW("runas")，无需第三方库。

    注意：用 pythonw 启动时本身没有控制台，所以提权失败时
    只能写日志，用户看不到弹窗 —— 这是 pythonw 的固有限制。
    """
    if ipsec.check_admin():
        return False

    # 防止「提权后仍不是管理员」时无限自我重启。
    # 用命令行参数做一次性标记（ShellExecute 传环境变量不可靠，参数最稳）。
    if ELEVATE_FLAG in sys.argv:
        log("⚠ 已尝试过提权但仍不是管理员，放弃自我提权，继续以普通权限启动。")
        return False

    # 重新拉起自己。用 pythonw.exe 保证新进程没有控制台窗口：
    # 被双击的是 .pyw，sys.executable 通常就是 pythonw.exe；
    # 若是从命令行用 python 起的，这里显式换成同目录的 pythonw。
    exe = sys.executable or "pythonw.exe"
    if exe.lower().endswith("python.exe"):
        guess = os.path.join(os.path.dirname(exe), "pythonw.exe")
        if os.path.isfile(guess):
            exe = guess
    script = os.path.abspath(__file__)
    # ShellExecuteW 的 lpParameters 会拼在可执行文件之后，
    # 所以这里只能传脚本和标记，绝不能再把 exe 传一遍 ——
    # 多传一次会让 Python 把 "pythonw.exe" 当成脚本路径，提权后静默退出。
    params = elevation_params(script)

    try:
        import ctypes
        # ShellExecuteW 返回 >32 表示成功；<=32 是错误码
        rc = ctypes.windll.shell32.ShellExecuteW(
            None, "runas", exe, params, os.path.dirname(script), 1
        )
        if int(rc) > 32:
            log("已请求管理员权限并重新启动（原进程退出）")
            return True
        log("⚠ 提权请求被拒绝或失败（ShellExecute 返回 %s）" % rc)
    except Exception as exc:
        log("⚠ 自我提权异常：%s" % exc)
    return False


def main() -> int:
    log("--------------------------------------------")
    log("B 端服务启动中… 管理员权限=%s" % ipsec.check_admin())

    # 非管理员就弹 UAC 把自己重开一次，省得用户还要记得用 bat 启动
    if self_elevate():
        return 0

    if not ipsec.check_admin():
        log("⚠ 当前不是管理员：A 端能连上、能看到状态，但 block/unblock 会失败。")
        log("⚠ 请改用 start_b.bat，或在 UAC 弹窗中选「是」。")

    # 单一实例：端口被占说明已经有一个在跑。
    # 这里**只报告、不强杀** —— 别的 pythonw 可能是完全无关的程序，
    # 贸然 taskkill /im pythonw.exe 会误伤它们。
    if port_in_use(WS_HOST, WS_PORT):
        old = read_old_pid()
        log("端口 %d 已被占用 —— 已有一个 B 端在运行，本次启动放弃。" % WS_PORT)
        if old:
            log("上次记录的 B 端 PID = %s" % old)
        log("★ 本程序不会自动结束其他进程（可能是无关的 pythonw）。")
        log("  如需重启，请自行确认后执行：taskkill /f /pid <PID>")
        return 1

    # ---- 启动清理：清空全部黑名单，回到「谁都能连」的干净状态 ----
    # 这样每次启动都是确定的初始状态，不残留上次的阻拦规则。
    purge_and_report()

    # 载入历史 A 端记录（仅用于界面展示），并把状态一律重置为放行
    load_peers()
    friends_reset()

    server = WSTunnelServer(WS_HOST, WS_PORT, make_handler, on_log=log)
    try:
        server.start()
    except OSError as exc:
        log("无法绑定 %s:%d —— %s" % (WS_HOST, WS_PORT, exc))
        return 1

    write_pid_file()
    log("WebSocket 服务已就绪：ws://0.0.0.0:%d" % WS_PORT)
    log("被管控目标：本机 TCP %d 端口" % TARGET_PORT)
    log("当前黑名单：空（全部放行），等待 A 端连接…")
    log("A 端记录文件：%s" % PEERS_FILE)
    log("结束本服务（请用管理员）：taskkill /f /pid %d" % os.getpid())

    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        log("收到中断，正在停止…")
    finally:
        server.stop()
        remove_pid_file()
    return 0


if __name__ == "__main__":
    sys.exit(main())
