# -*- coding: utf-8 -*-
"""
test_startup.py —— 测试「启动即清空黑名单」与 A 端记录持久化

验证你提的两条需求：
  1. 程序启动时自动清空所有「黑名单」，等待新用户连接。
  2. 多个 A 端要有地方记录（peers.json），且重启后仍能列出历史设备，
     但状态一律是「放行」（因为启动清空了黑名单）。
"""

from __future__ import annotations

import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec
import server

PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


class FakeIpsec:
    """带完整 peers 语义的假后端，用来验证 load_records / save_peers。"""

    def __init__(self):
        import threading
        self._peers = {}
        self._lock = threading.RLock()   # load_records 会用到
        self.prefix = "192.168.40."      # 同上
        self.last_error = ""

    def touch(self, ip, note=""):
        is_new = ip not in self._peers
        st = self._peers.get(ip) or ipsec.PeerState(ip=ip, blocked=False)
        st.last_seen = 12345.0
        if note:
            st.note = note
        self._peers[ip] = st
        return is_new

    def reset_all_flags(self):
        for st in self._peers.values():
            st.blocked = False

    def load_records(self, records):
        return ipsec.IpsecManager.load_records(self, records)

    def peers(self):
        return [p.to_dict() for p in self._peers.values()]

    def clear_all(self):
        for st in self._peers.values():
            st.blocked = False

    def set_last_error(self, m):
        self.last_error = m


def main() -> int:
    print("=" * 66)
    print("启动清理与记录持久化测试")
    print("=" * 66)

    # ---- load_records 的校验 ----
    print("\n[1] 载入历史记录时的校验")
    f = FakeIpsec()
    n = f.load_records([
        {"ip": "192.168.40.11", "last_seen": 1.0, "note": "tablet"},
        {"ip": "192.168.40.12", "last_seen": 2.0, "note": ""},
        {"ip": "8.8.8.8", "last_seen": 3.0},          # 非网段，应丢弃
        {"ip": "127.0.0.1"},                           # 回环，应丢弃
        {"ip": "", "last_seen": 4.0},                  # 空，应丢弃
        {"not_ip": "x"},                               # 无 ip 字段，应丢弃
        "不是字典",                                      # 类型错误，应丢弃
    ])
    check("只载入合法网段的记录", n == 2, "载入 %d 条" % n)
    check("非法来源未被载入",
          all(p["ip"].startswith("192.168.40.") for p in f.peers()),
          "实际=%s" % [p["ip"] for p in f.peers()])

    # ---- 载入后一律放行 ----
    print("\n[2] 载入后状态一律为放行（因为启动已清空黑名单）")
    f = FakeIpsec()
    f.load_records([{"ip": "192.168.40.11", "blocked": True, "last_seen": 1.0}])
    got = f.peers()[0]
    check("即使记录里写着 blocked=True，载入后也是放行",
          got["blocked"] is False, "实际 blocked=%s" % got["blocked"])

    # ---- reset_all_flags ----
    print("\n[3] reset_all_flags 清空所有阻拦标记")
    f = FakeIpsec()
    f.touch("192.168.40.11")
    f.touch("192.168.40.12")
    for st in f._peers.values():
        st.blocked = True
    check("重置前两个都是拦住状态",
          all(p["blocked"] for p in f.peers()))
    f.reset_all_flags()
    check("重置后全部放行", all(not p["blocked"] for p in f.peers()))

    # ---- peers.json 落盘与读回 ----
    print("\n[4] peers.json 落盘 / 读回（真实文件）")
    tmpdir = tempfile.mkdtemp(prefix="ab8021_test_")
    real_peers_file = server.PEERS_FILE
    real_ipsec = server.IPsec
    try:
        server.PEERS_FILE = os.path.join(tmpdir, "peers.json")
        f = FakeIpsec()
        f.touch("192.168.40.11")
        f.touch("192.168.40.12")
        server.IPsec = f
        server.save_peers()

        check("peers.json 已生成", os.path.isfile(server.PEERS_FILE))
        with open(server.PEERS_FILE, encoding="utf-8") as fh:
            data = json.load(fh)
        check("文件里有 2 条记录", len(data.get("peers", [])) == 2,
              "实际=%d" % len(data.get("peers", [])))
        check("文件带时间戳", bool(data.get("updated")))

        # 换一个干净的实例读回
        f2 = FakeIpsec()
        server.IPsec = f2
        server.load_peers()
        check("读回后仍有 2 条记录", len(f2.peers()) == 2,
              "实际=%d" % len(f2.peers()))
        check("读回后全部放行", all(not p["blocked"] for p in f2.peers()))

        # 损坏的文件不应让服务崩掉
        with open(server.PEERS_FILE, "w", encoding="utf-8") as fh:
            fh.write("{ 这不是合法 JSON")
        f3 = FakeIpsec()
        server.IPsec = f3
        try:
            server.load_peers()
            check("损坏的 peers.json 不会抛异常", True)
        except Exception as exc:
            check("损坏的 peers.json 不会抛异常", False, repr(exc))
    finally:
        server.PEERS_FILE = real_peers_file
        server.IPsec = real_ipsec
        try:
            for name in os.listdir(tmpdir):
                os.remove(os.path.join(tmpdir, name))
            os.rmdir(tmpdir)
        except OSError:
            pass

    # ---- 直接测真实的 IpsecManager（不经过假后端）----
    # 这一步专门用来抓「假后端掩盖了真实实现里的 bug」：
    # 之前 touch() 里用了 time.time() 却没 import time，
    # 因为假后端覆盖了 touch，单测全绿但一上真机就报 name 'time' is not defined。
    print("\n[5] 真实 IpsecManager 的 touch / reset（不碰 netsh 的部分）")
    real = ipsec.IpsecManager(port=8021, prefix="192.168.40.")
    is_new = real.touch("192.168.40.11", note="tablet")
    check("touch 新 IP 返回 True", is_new is True)
    check("touch 后能查到该 IP", real.get_peer("192.168.40.11") is not None)
    got = real.get_peer("192.168.40.11")
    check("last_seen 被设成了合理的时间戳", got.last_seen > 1_600_000_000,
          "实际=%s" % got.last_seen)
    check("note 被记录", got.note == "tablet")
    check("touch 同一个 IP 返回 False", real.touch("192.168.40.11") is False)

    real.touch("192.168.40.12")
    real._peers["192.168.40.11"].blocked = True
    real._peers["192.168.40.12"].blocked = True
    real.reset_all_flags()
    check("reset_all_flags 后全部放行",
          all(not p["blocked"] for p in real.peers()))

    n = real.load_records([{"ip": "192.168.40.99", "last_seen": 1.0}])
    check("真实 load_records 可用", n == 1, "载入 %d 条" % n)

    # 真实模块用的每个名字都要能被解析到（抓漏 import）
    print("\n[6] 源码里用到的模块名都有 import（抓漏 import）")
    import ast
    for fname in ("ipsec.py", "server.pyw"):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), fname)
        tree = ast.parse(open(path, encoding="utf-8").read())
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    imported.add((a.asname or a.name).split(".")[0])
            elif isinstance(node, ast.ImportFrom):
                for a in node.names:
                    imported.add(a.asname or a.name)
        # 收集所有被赋值过的局部/全局名字，这些不是「漏 import 的模块」
        assigned = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                assigned.add(node.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef,
                                   ast.ClassDef)):
                assigned.add(node.name)
            elif isinstance(node, ast.arg):
                assigned.add(node.arg)
            elif isinstance(node, ast.ExceptHandler) and node.name:
                assigned.add(node.name)
            elif isinstance(node, (ast.For, ast.comprehension)):
                tgt = getattr(node, "target", None)
                if isinstance(tgt, ast.Name):
                    assigned.add(tgt.id)

        used = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                used.add(node.value.id)

        import builtins
        suspicious = {u for u in used
                      if u not in imported and u not in assigned
                      and not hasattr(builtins, u)}
        check("%s 没有用到未 import 的模块名" % fname, not suspicious,
              "可疑=%s" % sorted(suspicious) if suspicious else "")

    # ---- purge_leftovers 返回结构化结果 ----
    print("\n[7] purge_leftovers 返回结构化结果（不再靠异常区分权限）")
    res = ipsec.purge_leftovers(8021)
    check("返回值是 dict", isinstance(res, dict), "实际类型=%s" % type(res).__name__)
    for key in ("ok", "permission", "steps", "error"):
        check("结果含 %r 字段" % key, key in res)
    check("steps 是列表", isinstance(res.get("steps"), list))
    if not ipsec.check_admin():
        check("非管理员时 ok=False", res.get("ok") is False)
        check("非管理员时 permission=True", res.get("permission") is True)
        check("非管理员时不抛异常（能安全被调用方读取）", True)
    else:
        check("管理员时 ok=True", res.get("ok") is True)

    print("\n[8] 启动流程源码检查")
    src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "server.pyw"), encoding="utf-8").read()
    check("启动时调用了 purge_and_report()（清空黑名单）",
          "purge_and_report()" in src)
    check("启动时调用了 load_peers()", "load_peers()" in src)
    check("启动时调用了 friends_reset()", "friends_reset()" in src)
    # 「不用 taskkill」的正确判据是：没有任何**执行**结束进程的代码。
    # 日志里建议用户手工按 PID 结束是可以的（那由用户决定，且只针对自己）。
    import re as _re
    exec_kill = _re.findall(
        r'(subprocess|os\.system|os\.popen|Popen)\s*\([^)]*taskkill', src)
    check("代码里没有自动执行 taskkill", not exec_kill,
          "发现=%s" % exec_kill if exec_kill else "")
    check("没有对 pythonw 的批量结束（/im pythonw.exe 只出现在注释里）",
          all("rem" in ln.lower() or "#" in ln
              for ln in src.splitlines() if "/im pythonw" in ln.lower()),
          "有代码行在批量杀 pythonw")
    # 提权参数：ShellExecuteW 会自动把 exe 放最前面，参数里只能有脚本+标记。
    # 之前多传了一次 exe，导致双击 server.pyw 提权后静默退出。
    params = server.elevation_params(r"C:\带 空格\server.pyw")
    check("提权参数只含脚本与一次性标记（不重复传 exe）",
          params == '"C:\\带 空格\\server.pyw" --elevated-attempt'
          and "pythonw.exe" not in params,
          params)

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    for x in FAIL:
        print("  失败：%s" % x)
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
