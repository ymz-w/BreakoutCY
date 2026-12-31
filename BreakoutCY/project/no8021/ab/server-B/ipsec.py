# -*- coding: utf-8 -*-
"""
ipsec.py —— B 端 IPsec 管控模块

职责：用 netsh ipsec static 给「某个 A 端 IP」加上 / 摘掉
      「访问本机 8021 端口」的阻拦规则。

设计要点（2026-12-13 修复后）：
  * 每个 A 端 IP 独占一组按名字可识别的对象：
        筛选器列表  Block_A_8021_<该 A 的 IP>
        规则        Block_A_8021_<该 A 的 IP>_Rule
    所有 A 共用同一个策略 Block_A_8021_Policy 和同一个阻断动作
    Block_A_8021_Action。这样「谁被拦」在系统里一眼可辨，删除也能按名精确删。
  * **必须先加 filter、再加 rule**：
    netsh 在空的筛选器列表上建规则会报
        ERR IPsec[05022] : 在 FilterList 中没有名为 '...' 的筛选器
    并返回退出码 0（只在输出里打印 ERR）。上一版先建 rule 后加 filter，
    所以第一次「禁止访问」必然失败 —— 这就是 A 端看到的那条错误。
  * 不再用 `delete filter filterlist=... srcaddr=...` 按条件删 filter：
    netsh 要求给全 filterlist/srcaddr/dstaddr/protocol/dstport 的完整匹配条件，
    少给参数只会打印「一个或多个重要的参数没有输入」且退出码仍是 0。
    因此放行时直接按名字删掉该 IP 的 filterlist，干净且幂等。
  * netsh 的业务错误（对象不存在、语法错误等）**退出码也是 0**，
    所以错误判断必须看输出文本，不能只看 returncode。

兼容：旧版共享列表 Block_A_8021 / 规则 Block_A_8021_Rule 仍在清理范围内，
      手工跑过 no8021.bat / on8021.bat 的现场也能被启动清理收拾干净。

⚠ 所有 netsh ipsec 写操作都需要管理员权限。
  非管理员运行时会抛 IpsecPermissionError，调用方负责上报给 A 端。
"""

from __future__ import annotations

import ipaddress
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Dict, List, Optional

# --------------------------------------------------------------------------
# 常量：策略 / 动作 / 历史共享对象的名字保持不变，便于从旧版本平滑升级。
# --------------------------------------------------------------------------
POLICY_NAME = "Block_A_8021_Policy"
FILTERACTION_NAME = "Block_A_8021_Action"

# 旧版「所有 IP 挤在一个列表里」的名字。保留它，用于清理历史残留，
# 也用于兼容手工执行 no8021.bat 后的现场。
FILTERLIST_NAME = "Block_A_8021"
RULE_NAME = "Block_A_8021_Rule"

# 新版每个 IP 一个列表 / 规则，名字都以 Block_A_8021_ 开头。
FILTERLIST_PREFIX = FILTERLIST_NAME + "_"

DEFAULT_PORT = 8021
DEFAULT_PREFIX = "192.168.40."

# netsh 子进程超时（秒）。netsh ipsec 偶发卡顿，超时即报错而不是无限挂住。
NETSH_TIMEOUT = 25

_CREATE_NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW，避免 pythonw 下闪黑框


def filterlist_name(ip: str) -> str:
    """该 A 端 IP 独占的筛选器列表名，例如 Block_A_8021_192.168.40.11。"""
    return FILTERLIST_PREFIX + ip


def rule_name(ip: str) -> str:
    """该 A 端 IP 独占的规则名，例如 Block_A_8021_192.168.40.11_Rule。"""
    return filterlist_name(ip) + "_Rule"


def _is_our_filterlist(name: str) -> bool:
    """名字是否属于本服务的命名空间（含旧版共享列表）。"""
    return name == FILTERLIST_NAME or name.startswith(FILTERLIST_PREFIX)


class IpsecError(RuntimeError):
    """netsh 返回非零退出码，或输出里带 ERR。"""

    def __init__(self, message: str, *, argv: Optional[List[str]] = None,
                 returncode: int = 0, stdout: str = "", stderr: str = ""):
        super().__init__(message)
        self.argv = argv or []
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class IpsecPermissionError(IpsecError):
    """权限不足 —— 需要以管理员身份运行 B 端。"""


# --------------------------------------------------------------------------
# netsh 输出判断
# --------------------------------------------------------------------------
# netsh ipsec 在「对象已存在」时同样打印 ERR 并返回非零退出码，
# 但对 add filterlist / add policy / add rule 这类幂等调用来说，
# 这恰恰是期望结果。
_EXISTS_MARKERS = (
    "already exists", "已经存在", "已存在",
    # 05020 的措辞是「名为 'X' 的规则已经在策略 'Y' 中存在」，
    # 中间夹了策略名，所以不能只匹配连续的「已经存在」。
    "中存在",
)

# 权限不足的准确措辞。注意不能只匹配「策略存储」：
# 「在策略存储中没有筛选器列表」是普通的“对象不存在”，不是权限错误。
_CN_PERMISSION_MARKERS = (
    "不能打开策略存储", "无法打开策略存储", "打开策略存储失败",
    "拒绝访问", "需要提升", "权限不足",
)
_EN_PERMISSION_MARKERS = (
    "unable to open policy store", "cannot open policy store",
    "access is denied", "requires elevation", "elevation required",
)

# netsh 某些语法错误不带 ERR 前缀，退出码也是 0，必须单独识别。
_CN_SYNTAX_MARKERS = (
    "语法不正确", "重要的参数没有输入", "参数没有输入",
)
_EN_SYNTAX_MARKERS = (
    "syntax is incorrect", "essential parameters", "syntax error",
)


def _is_already_exists(text: str) -> bool:
    low = text.lower()
    return any(m in low for m in _EXISTS_MARKERS)


def _is_permission_denied(text: str) -> bool:
    low = text.lower()
    return (any(m in text for m in _CN_PERMISSION_MARKERS)
            or any(m in low for m in _EN_PERMISSION_MARKERS))


def _looks_like_error(text: str) -> bool:
    """netsh 输出是否代表失败（不依赖退出码，netsh 业务错误也返回 0）。"""
    low = text.strip().lower()
    if not low:
        return False
    if low.startswith("err") or "err ipsec" in low:
        return True
    return (any(m in text for m in _CN_SYNTAX_MARKERS)
            or any(m in low for m in _EN_SYNTAX_MARKERS))


def _run_netsh(args: List[str], allow_exists: bool = False) -> str:
    """执行 `netsh <args...>`，失败抛异常。返回合并后的输出文本。

    allow_exists=True 时，「对象已存在」不算失败 —— 用于幂等的策略骨架创建。
    """
    argv = ["netsh"] + args
    try:
        proc = subprocess.run(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=NETSH_TIMEOUT,
            creationflags=_CREATE_NO_WINDOW,
        )
    except FileNotFoundError as exc:  # 理论上 Windows 必有 netsh
        raise IpsecError("找不到 netsh.exe", argv=argv) from exc
    except subprocess.TimeoutExpired as exc:
        raise IpsecError(
            "netsh 执行超时（%d 秒）" % NETSH_TIMEOUT, argv=argv
        ) from exc

    out = (proc.stdout or b"").decode("gbk", errors="replace").strip()

    # 关键：netsh 的业务错误退出码可能是 0，必须看输出文本。
    if proc.returncode != 0 or _looks_like_error(out):
        if allow_exists and _is_already_exists(out):
            # 幂等调用：对象本来就在，目的已达成
            return out
        if _is_permission_denied(out):
            raise IpsecPermissionError(
                "需要管理员权限才能修改 IPsec 策略",
                argv=argv, returncode=proc.returncode, stdout=out,
            )
        raise IpsecError(
            "netsh 执行失败：%s" % (out or ("退出码 %d" % proc.returncode)),
            argv=argv, returncode=proc.returncode, stdout=out,
        )
    return out


def _run_netsh_lenient(args: List[str]) -> str:
    """执行 netsh，忽略「对象不存在」之类的失败。用于清理阶段。"""
    try:
        return _run_netsh(args)
    except IpsecPermissionError:
        raise  # 权限问题是硬错误，必须让上层知道
    except IpsecError:
        return ""


def check_admin() -> bool:
    """当前进程是否具备管理员权限。"""
    try:
        import ctypes
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


# --------------------------------------------------------------------------
# netsh 输出解析
# --------------------------------------------------------------------------
# 真实中文 Windows 的标签是「源 IP 地址」，英文是「Source IP Address」；
# 旧代码只认 SrcAddr / 源地址，导致真机上永远读不到被拦 IP。
_SRCADDR_LINE_RE = re.compile(
    r"^\s*(?:Source\s+IP\s+Address|SrcAddr|源\s*IP\s*地址|源\s*地址)"
    r"\s*[:：]\s*(\S+)",
    re.IGNORECASE,
)

# 每个筛选器列表的标题行：中文「筛选器列表名称」，英文「FilterList Name」。
_FILTERLIST_NAME_RE = re.compile(
    r"^\s*(?:FilterList\s+Name|筛选器列表名称)\s*[:：]\s*(\S.*?)\s*$",
    re.IGNORECASE,
)


def _is_ipv4_literal(value: str) -> bool:
    """只认形如 192.168.40.11 的值，避免把 Me / Any / 掩码当成地址。"""
    if value.count(".") != 3:
        return False
    if value.startswith("255."):
        return False
    parts = value.split(".")
    try:
        return all(0 <= int(p) <= 255 for p in parts)
    except ValueError:
        return False


def parse_src_ips(netsh_output: str) -> List[str]:
    """从 `show filterlist` 的输出里抽出所有源地址（按出现顺序）。"""
    ips: List[str] = []
    for line in netsh_output.splitlines():
        m = _SRCADDR_LINE_RE.match(line)
        if not m:
            continue
        val = m.group(1)
        if _is_ipv4_literal(val):
            ips.append(val)
    return ips


def parse_filterlists(netsh_output: str) -> Dict[str, List[str]]:
    """把 `show filterlist all level=verbose` 解析成 {列表名: [源地址...]}。

    真实输出形如：
        筛选器列表名称         : Block_A_8021_192.168.40.11
        ...
        源 IP 地址             : 192.168.40.11
    英文系统则是 FilterList Name / Source IP Address。
    """
    result: Dict[str, List[str]] = {}
    current: Optional[str] = None
    for line in netsh_output.splitlines():
        m = _FILTERLIST_NAME_RE.match(line)
        if m:
            current = m.group(1).strip()
            result.setdefault(current, [])
            continue
        m = _SRCADDR_LINE_RE.match(line)
        if m and current is not None:
            val = m.group(1)
            if _is_ipv4_literal(val):
                result[current].append(val)
    return result


def _count_filters_for(netsh_output: str, ip: str) -> int:
    """数输出里源地址等于 ip 的条目数。"""
    return sum(1 for v in parse_src_ips(netsh_output) if v == ip)


def is_valid_lan_ip(ip: str, prefix: str = DEFAULT_PREFIX) -> bool:
    """只接受指定网段内的单播 IPv4 —— 拦住 0.0.0.0 / 广播 / 外网地址。"""
    try:
        addr = ipaddress.IPv4Address(ip)
    except (ipaddress.AddressValueError, ValueError):
        return False
    if addr.is_multicast or addr.is_loopback or addr.is_unspecified:
        return False
    if not ip.startswith(prefix):
        return False
    # 排除网段广播地址 …40.255
    if ip.endswith(".255") or ip.endswith(".0"):
        return False
    return True


# --------------------------------------------------------------------------
# 规则状态
# --------------------------------------------------------------------------
@dataclass
class PeerState:
    """一个 A 端 IP 的当前状态。"""

    ip: str
    blocked: bool = False
    last_seen: float = 0.0
    # A 端每次连接可能会换 IP，这里记录它自称的 last_octet 方便展示
    note: str = ""

    def to_dict(self) -> dict:
        return {
            "ip": self.ip,
            "blocked": self.blocked,
            "last_seen": self.last_seen,
            "note": self.note,
        }


class IpsecManager:
    """管理「哪些 A 端 IP 被阻拦」这一状态，并同步到 IPsec 策略。

    对外只暴露语义化操作：
        block(ip)    —— 阻拦该 IP 访问本机 8021
        unblock(ip)  —— 放行该 IP
        clear_all()  —— 删除整套策略（放行所有 A）
    """

    def __init__(self, port: int = DEFAULT_PORT, prefix: str = DEFAULT_PREFIX):
        self.port = int(port)
        self.prefix = prefix
        # 策略级操作（删除/新建/assign）必须串行，否则并发的 netsh 会互相踩
        self._lock = threading.RLock()
        self._peers: Dict[str, PeerState] = {}
        self.last_error: str = ""

    # ---------------- 查询 ----------------
    def peers(self) -> List[dict]:
        with self._lock:
            return [p.to_dict() for p in sorted(self._peers.values(),
                                                key=lambda x: _ip_sort_key(x.ip))]

    def is_blocked(self, ip: str) -> bool:
        with self._lock:
            st = self._peers.get(ip)
            return bool(st and st.blocked)

    def set_last_error(self, msg: str) -> None:
        with self._lock:
            self.last_error = msg or ""

    def touch(self, ip: str, note: str = "") -> bool:
        """登记一个 A 端出现过。返回 True 表示是首次见到的新 IP。

        新建的条目一律是「放行」—— 新 A 端默认可用，
        要拦它得由它自己发起 block。
        """
        with self._lock:
            st = self._peers.get(ip)
            is_new = st is None
            if is_new:
                st = PeerState(ip=ip, blocked=False)
                self._peers[ip] = st
            st.last_seen = time.time()
            if note:
                st.note = note
            return is_new

    def reset_all_flags(self) -> None:
        """把所有 A 端的 blocked 标记清成 False（不动系统策略）。

        供启动流程使用：配合 purge_leftovers 保证「启动即全部放行」。
        """
        with self._lock:
            for st in self._peers.values():
                st.blocked = False

    def get_peer(self, ip: str):
        with self._lock:
            return self._peers.get(ip)

    def load_records(self, records: List[dict]) -> int:
        """从保存的记录里恢复 A 端列表（只恢复展示信息，状态一律放行）。

        返回载入的条数。返回后所有条目的 blocked 都是 False ——
        因为启动时黑名单已被清空，历史记录不代表当前拦截状态。
        """
        loaded = 0
        with self._lock:
            for item in records:
                if not isinstance(item, dict):
                    continue
                ip = str(item.get("ip") or "")
                if not ip or not is_valid_lan_ip(ip, self.prefix):
                    continue
                st = self._peers.get(ip) or PeerState(ip=ip)
                try:
                    st.last_seen = float(item.get("last_seen") or 0)
                except (TypeError, ValueError):
                    st.last_seen = 0.0
                st.note = str(item.get("note") or "")
                st.blocked = False
                self._peers[ip] = st
                loaded += 1
        return loaded

    # ---------------- 内部：netsh 基本操作 ----------------
    def _show_filterlist(self, name: str) -> str:
        """取某个 filterlist 的详细输出；不存在时返回空串（不抛异常）。

        权限错误必须往上抛，不能伪装成「空列表」。
        """
        try:
            return _run_netsh(["ipsec", "static", "show", "filterlist",
                               "name=" + name, "level=verbose"])
        except IpsecPermissionError:
            raise
        except IpsecError:
            return ""

    def _list_our_filterlists(self) -> List[str]:
        """列出系统里所有属于本服务命名空间的 filterlist 名字。"""
        try:
            out = _run_netsh_lenient(["ipsec", "static", "show", "filterlist",
                                      "all", "level=verbose"])
        except IpsecPermissionError:
            raise
        names = [n for n in parse_filterlists(out) if _is_our_filterlist(n)]
        # 旧版共享列表即使没有被 show 出来也要记一笔，后面按名删是幂等的
        if FILTERLIST_NAME not in names:
            names.append(FILTERLIST_NAME)
        return names

    def _ensure_action_and_policy(self) -> None:
        """确保 filteraction / policy 存在。

        ⚠ 这里刻意不创建 rule：rule 必须等到该 IP 的 filter 加进去之后再建，
        否则 netsh 会报 05022（FilterList 里没有筛选器）。
        """
        _run_netsh(["ipsec", "static", "add", "filteraction",
                    "name=" + FILTERACTION_NAME, "action=block"],
                   allow_exists=True)
        _run_netsh(["ipsec", "static", "add", "policy",
                    "name=" + POLICY_NAME], allow_exists=True)

    def _ensure_rule(self, ip: str) -> None:
        """给该 IP 的 filterlist 建规则（必须在该列表已有 filter 之后调用）。"""
        _run_netsh(["ipsec", "static", "add", "rule",
                    "name=" + rule_name(ip),
                    "policy=" + POLICY_NAME,
                    "filterlist=" + filterlist_name(ip),
                    "filteraction=" + FILTERACTION_NAME],
                   allow_exists=True)

    def _assign_policy(self) -> None:
        _run_netsh(["ipsec", "static", "set", "policy",
                    "name=" + POLICY_NAME, "assign=y"], allow_exists=True)

    def _unassign_policy(self) -> None:
        _run_netsh_lenient(["ipsec", "static", "set", "policy",
                            "name=" + POLICY_NAME, "assign=n"])

    def _add_filter(self, ip: str) -> None:
        """给该 IP 的独占列表增加一条「访问本机 port 即阻断」的过滤器。"""
        _run_netsh([
            "ipsec", "static", "add", "filter",
            "filterlist=" + filterlist_name(ip),
            "srcaddr=" + ip,
            "dstaddr=me",
            "protocol=TCP",
            "dstport=%d" % self.port,
            "description=A-%s" % ip,
        ])

    def _delete_rule(self, ip: str) -> None:
        _run_netsh_lenient(["ipsec", "static", "delete", "rule",
                            "name=" + rule_name(ip),
                            "policy=" + POLICY_NAME])

    def _delete_filterlist(self, ip: str) -> None:
        _run_netsh_lenient(["ipsec", "static", "delete", "filterlist",
                            "name=" + filterlist_name(ip)])

    def _delete_legacy_filter(self, ip: str) -> None:
        """尽力删掉旧版共享列表里属于该 IP 的 filter。

        手工跑过 no8021.bat 之后系统里会有这种历史对象。
        netsh 删除 filter 必须给完整匹配条件，否则只会打印语法错误。
        """
        _run_netsh_lenient([
            "ipsec", "static", "delete", "filter",
            "filterlist=" + FILTERLIST_NAME,
            "srcaddr=" + ip,
            "dstaddr=me",
            "protocol=TCP",
            "dstport=%d" % self.port,
        ])

    # ---------------- 对外语义操作 ----------------
    def block(self, ip: str) -> PeerState:
        """阻拦 ip 访问本机 port。

        顺序必须是：动作/策略 → 该 IP 的 filterlist → filter → rule → assign。
        filter 先于 rule，是避开 05022 的关键。
        """
        if not is_valid_lan_ip(ip, self.prefix):
            raise ValueError("非法的 A 端地址：%s" % ip)
        with self._lock:
            self._ensure_action_and_policy()
            _run_netsh(["ipsec", "static", "add", "filterlist",
                        "name=" + filterlist_name(ip)], allow_exists=True)

            # 幂等：该 IP 的列表里已经有 filter 就不再重复加。
            if _count_filters_for(self._show_filterlist(filterlist_name(ip)),
                                  ip) == 0:
                self._add_filter(ip)

            self._ensure_rule(ip)
            self._assign_policy()

            st = self._peers.get(ip) or PeerState(ip=ip)
            st.blocked = True
            self._peers[ip] = st
            self.last_error = ""
            return st

    def unblock(self, ip: str) -> PeerState:
        """放行 ip。若整套策略里已无任何过滤器，顺手把策略也撤掉，保持干净。"""
        if not is_valid_lan_ip(ip, self.prefix):
            raise ValueError("非法的 A 端地址：%s" % ip)
        with self._lock:
            # 按名字精确删：规则先删（否则列表可能被规则引用），再删列表。
            self._delete_rule(ip)
            self._delete_filterlist(ip)
            self._delete_legacy_filter(ip)

            st = self._peers.get(ip) or PeerState(ip=ip)
            st.blocked = False
            self._peers[ip] = st
            # 没有别的 A 被拦了 → 整条策略摘掉，不留在系统里
            if not self._read_live_blocked_ips():
                self._remove_policy_silent()
            self.last_error = ""
            return st

    def clear_all(self) -> None:
        """删除整套阻拦策略 —— 等价于 on8021.bat。所有 A 恢复放行。"""
        with self._lock:
            self._remove_policy_silent()
            for st in self._peers.values():
                st.blocked = False
            self.last_error = ""

    def _remove_policy_silent(self) -> None:
        """拆除整套策略：先 unassign，再删 policy/action，最后删所有 filterlist。

        netsh 的对象有依赖关系：策略被 assign 时删不掉，必须先 assign=n。
        对象不存在时会报 ERR，这里一律忽略（清理要幂等）。
        新版每个 IP 一个 filterlist，所以删除前要先枚举出全部名字。
        """
        # 先枚举，避免删掉 policy 后列表被级联清掉、名字就查不到了。
        names = self._list_our_filterlists()
        self._unassign_policy()
        _run_netsh_lenient(["ipsec", "static", "delete", "policy",
                            "name=" + POLICY_NAME])
        _run_netsh_lenient(["ipsec", "static", "delete", "filteraction",
                            "name=" + FILTERACTION_NAME])
        for name in names:
            _run_netsh_lenient(["ipsec", "static", "delete", "filterlist",
                                "name=" + name])
        # 再兜底删一次旧版共享列表名（不存在时静默通过）
        _run_netsh_lenient(["ipsec", "static", "delete", "filterlist",
                            "name=" + FILTERLIST_NAME])

    # ---------------- 从系统现状回读 ----------------
    def sync_from_system(self) -> List[dict]:
        """从系统当前策略里读出「哪些 IP 正被拦」，覆盖内存状态。

        用于「B 端启动时清除遗留阻拦规则」之后的自检，
        以及手工跑过 bat 之后让服务端状态跟上现实。
        """
        with self._lock:
            live = self._read_live_blocked_ips()
            for ip in live:
                st = self._peers.get(ip) or PeerState(ip=ip)
                st.blocked = True
                self._peers[ip] = st
            for ip, st in self._peers.items():
                if ip not in live:
                    st.blocked = False
            return self.peers()

    def _read_live_blocked_ips(self) -> List[str]:
        """读系统里当前真正被拦的 IP 列表（只统计本服务命名空间，去重、按数值序）。"""
        try:
            out = _run_netsh_lenient(["ipsec", "static", "show", "filterlist",
                                      "all", "level=verbose"])
        except IpsecPermissionError:
            raise
        ips = set()
        for name, entries in parse_filterlists(out).items():
            if _is_our_filterlist(name):
                ips.update(entries)
        return sorted(ips, key=_ip_sort_key)


def _ip_sort_key(ip: str):
    try:
        return tuple(int(x) for x in ip.split("."))
    except ValueError:
        return (999, 999, 999, 999)


# --------------------------------------------------------------------------
# 启动时清理遗留规则
# --------------------------------------------------------------------------
def purge_leftovers(port: int = DEFAULT_PORT,
                    policy_name: str = POLICY_NAME) -> dict:
    """B 端启动时调用：删除上次运行可能遗留的阻拦规则。

    只动我们自己命名空间里的对象（Block_A_8021*），不碰系统里别的策略。

    返回结构化结果，而不是抛异常：
        {"ok": bool, "permission": bool, "steps": [...], "error": str}

    ⚠ 为什么不抛异常：调用方需要「先判断权限、再决定怎么报告」。
      早期版本先打印「清理完成」再抛权限异常，日志里就出现了
      「清理完成」紧跟「清理失败」这种自相矛盾的记录。
      这里一次返回全部信息，调用方只报告一次、且报得准。
    """
    steps: List[str] = []
    result = {"ok": True, "permission": False, "steps": steps, "error": ""}

    # 先探一下权限，避免后面每一步都失败四次、日志刷屏
    if not check_admin():
        result["ok"] = False
        result["permission"] = True
        result["error"] = "缺少管理员权限"
        return result

    def step(desc: str, args: List[str]) -> None:
        try:
            _run_netsh(args)
            steps.append("ok: " + desc)
        except IpsecPermissionError:
            result["ok"] = False
            result["permission"] = True
            result["error"] = "缺少管理员权限"
            steps.append("denied: " + desc)
        except IpsecError as exc:
            # 对象不存在属于正常情况（首次运行 / 已经清干净）
            steps.append("skip: %s (%s)" % (desc, exc))

    # 先枚举出所有本服务的 filterlist，避免删 policy 后级联清掉、名字丢失
    try:
        listing = _run_netsh_lenient(["ipsec", "static", "show", "filterlist",
                                      "all", "level=verbose"])
    except IpsecPermissionError:
        result["ok"] = False
        result["permission"] = True
        result["error"] = "缺少管理员权限"
        return result
    our_lists = [n for n in parse_filterlists(listing) if _is_our_filterlist(n)]
    if FILTERLIST_NAME not in our_lists:
        our_lists.append(FILTERLIST_NAME)

    # 先摘掉赋值，否则后续删除会被依赖挡住
    step("unassign %s" % policy_name,
         ["ipsec", "static", "set", "policy", "name=" + policy_name, "assign=n"])
    step("delete policy %s" % policy_name,
         ["ipsec", "static", "delete", "policy", "name=" + policy_name])
    step("delete filteraction %s" % FILTERACTION_NAME,
         ["ipsec", "static", "delete", "filteraction", "name=" + FILTERACTION_NAME])
    for name in our_lists:
        step("delete filterlist %s" % name,
             ["ipsec", "static", "delete", "filterlist", "name=" + name])
    # 再兜底一次旧版共享列表名（不存在时静默通过）
    step("delete filterlist %s" % FILTERLIST_NAME,
         ["ipsec", "static", "delete", "filterlist", "name=" + FILTERLIST_NAME])
    return result
