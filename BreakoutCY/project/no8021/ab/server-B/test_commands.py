# -*- coding: utf-8 -*-
"""
test_commands.py —— 用假的 IPsec 后端测试 server.pyw 的指令层

这样不需要管理员权限，也能验证：
  * block/unblock/status/list 的语义
  * 幂等（重复 block 不重复动 IPsec）
  * 状态在多个 A 端之间互不串台
  * 权限不足时给 A 端的错误话术

做法：把 server.pyw 里的 IPsec 换成记录调用的假对象。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec
import server

PASS, FAIL = [], []


def check(name: str, ok: bool, detail: str = "") -> None:
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


class FakeIpsec:
    """记录调用的假 IPsec 管理器。"""

    def __init__(self, admin=True):
        self.blocked = set()
        self.known = set()          # 见过的 A 端 IP
        self.calls = []
        self.last_error = ""
        self.admin = admin

    def block(self, ip):
        self.calls.append(("block", ip))
        if not self.admin:
            raise ipsec.IpsecPermissionError("需要管理员权限才能修改 IPsec 策略")
        self.blocked.add(ip)
        return ipsec.PeerState(ip=ip, blocked=True)

    def unblock(self, ip):
        self.calls.append(("unblock", ip))
        if not self.admin:
            raise ipsec.IpsecPermissionError("需要管理员权限才能修改 IPsec 策略")
        self.blocked.discard(ip)
        return ipsec.PeerState(ip=ip, blocked=False)

    def is_blocked(self, ip):
        return ip in self.blocked

    def peers(self):
        return [{"ip": i, "blocked": True, "last_seen": 0, "note": ""}
                for i in sorted(self.blocked)]

    def set_last_error(self, m):
        self.last_error = m

    def sync_from_system(self):
        """假实现：系统状态就是内存里那一份，直接返回即可。"""
        self.calls.append(("sync_from_system", None))
        return self.peers()

    def touch(self, ip, note=""):
        """登记 A 端；返回是否为新 IP。"""
        is_new = ip not in self.known
        self.known.add(ip)
        return is_new

    def reset_all_flags(self):
        self.blocked.clear()

    def load_records(self, records):
        for item in records:
            if item.get("ip"):
                self.known.add(item["ip"])
        return len(records)

    def clear_all(self):
        self.calls.append(("clear_all", None))
        self.blocked.clear()


class FakeWS:
    def __init__(self, ip):
        self.peer_ip = ip


def run(ip, cmd, fake):
    server.IPsec = fake
    server.ipsec.check_admin = lambda: fake.admin
    return server.handle_message(FakeWS(ip), {"id": 1, "cmd": cmd})


def main() -> int:
    print("=" * 66)
    print("B 端指令层测试（假 IPsec 后端）")
    print("=" * 66)

    # ---- 时有管理员权限 ----
    print("\n[1] 有管理员权限时的正常流程")
    f = FakeIpsec(admin=True)

    r = run("192.168.40.11", "hello", f)
    check("hello 应答 ok", r.get("ok") is True)
    check("hello 报告未禁止", r.get("blocked") is False)
    check("hello 回报识别到的 IP", r.get("ip") == "192.168.40.11")

    r = run("192.168.40.11", "block", f)
    check("block 后状态变为已禁止", r.get("blocked") is True)
    check("block 真的调用了 IPsec", ("block", "192.168.40.11") in f.calls)

    before = len(f.calls)
    r = run("192.168.40.11", "block", f)
    check("重复 block 是幂等的（不再调用 IPsec）",
          len(f.calls) == before and r.get("blocked") is True,
          "调用数 %d → %d" % (before, len(f.calls)))

    r = run("192.168.40.11", "status", f)
    check("status 反映已禁止", r.get("blocked") is True)

    r = run("192.168.40.11", "unblock", f)
    check("unblock 后状态变为放行", r.get("blocked") is False)

    before = len(f.calls)
    r = run("192.168.40.11", "unblock", f)
    check("重复 unblock 是幂等的", len(f.calls) == before and r.get("blocked") is False)

    # ---- 多个 A 端互不干扰 ----
    print("\n[2] 多个 A 端各自独立")
    f = FakeIpsec(admin=True)
    run("192.168.40.11", "block", f)
    run("192.168.40.12", "block", f)
    r11 = run("192.168.40.11", "status", f)
    r12 = run("192.168.40.12", "status", f)
    r13 = run("192.168.40.13", "status", f)
    check("A(.11) 已禁止", r11.get("blocked") is True)
    check("A(.12) 已禁止", r12.get("blocked") is True)
    check("A(.13) 未受影响，仍放行", r13.get("blocked") is False)

    run("192.168.40.11", "unblock", f)
    check("放行 .11 之后 .11 放行",
          run("192.168.40.11", "status", f).get("blocked") is False)
    check("放行 .11 不影响 .12",
          run("192.168.40.12", "status", f).get("blocked") is True)

    # ---- A 换 IP：新 IP 视为新身份 ----
    print("\n[3] A 端换 IP 的场景")
    f = FakeIpsec(admin=True)
    run("192.168.40.11", "block", f)
    r = run("192.168.40.77", "status", f)   # 换了 IP 的同一个 A
    check("换 IP 后按新来源对待（默认放行）", r.get("blocked") is False)
    check("旧 IP 的阻拦仍然记着",
          run("192.168.40.11", "status", f).get("blocked") is True)

    # ---- 非网段来源被拒 ----
    print("\n[4] 来源校验")
    f = FakeIpsec(admin=True)
    r = run("8.8.8.8", "block", f)
    check("外网来源被拒绝", r.get("ok") is False and "网段" in r.get("error", ""))
    check("外网来源没有触发 IPsec 调用", len(f.calls) == 0)
    r = run("127.0.0.1", "status", f)
    check("回环来源被拒绝", r.get("ok") is False)

    # ---- 无管理员权限 ----
    print("\n[5] B 端无管理员权限时的表现")
    f = FakeIpsec(admin=False)
    r = run("192.168.40.11", "block", f)
    check("block 失败并说明原因",
          r.get("ok") is False and "管理员" in r.get("error", ""),
          r.get("error", ""))
    r = run("192.168.40.11", "status", f)
    check("status 仍可读，并标注无管理员权限", r.get("ok") is True and r.get("admin") is False)
    check("status 带出 last_error 供界面显示", bool(r.get("last_error")))

    # ---- 未知指令 ----
    print("\n[6] 未知 / 空指令")
    f = FakeIpsec(admin=True)
    for cmd in ("", "drop_table", "BLOCK_IT"):
        r = run("192.168.40.11", cmd, f)
        check("指令 %r 被拒绝" % cmd, r.get("ok") is False)

    # ---- 写后回读：系统状态与预期不符时必须报告失败 ----
    print("\n[7] 写操作后回读系统状态")
    f = FakeIpsec(admin=True)
    run("192.168.40.11", "block", f)
    check("成功路径调用了 sync_from_system 回读",
          ("sync_from_system", None) in f.calls)

    class DriftIpsec(FakeIpsec):
        """模拟「netsh 说成功、但系统里其实没生效」的情况。"""

        def block(self, ip):
            self.calls.append(("block", ip))
            # 故意不把 ip 放进 blocked，制造不一致
            return ipsec.PeerState(ip=ip, blocked=False)

    f2 = DriftIpsec(admin=True)
    r = run("192.168.40.11", "block", f2)
    check("系统状态与预期不符时报 ok=False",
          r.get("ok") is False, r.get("error", ""))
    check("不符时给出可读原因", "回读" in r.get("error", "") or "不符" in r.get("error", ""),
          r.get("error", ""))

    # ---- 新 A 端默认放行 ----
    print("\n[8] 新 A 端默认放行（不会一上来就被拦）")
    f = FakeIpsec(admin=True)
    r = run("192.168.40.50", "status", f)
    check("首次见到的 A 端默认放行", r.get("blocked") is False)
    check("该 A 端已被登记", "192.168.40.50" in f.known)

    # ---- 多个 A 端各自独立（含持久化用的登记） ----
    print("\n[9] 多个 A 端并存")
    f = FakeIpsec(admin=True)
    for ip in ("192.168.40.11", "192.168.40.12", "192.168.40.13"):
        run(ip, "block", f)
    check("三个 A 端都被登记", len(f.known) == 3, "实际=%s" % sorted(f.known))
    check("三个 A 端都被拦", len(f.blocked) == 3, "实际=%s" % sorted(f.blocked))
    run("192.168.40.12", "unblock", f)
    check("只放行指定的那个", f.blocked == {"192.168.40.11", "192.168.40.13"},
          "实际=%s" % sorted(f.blocked))
    check("其余两个仍被拦",
          run("192.168.40.11", "status", f).get("blocked") is True
          and run("192.168.40.13", "status", f).get("blocked") is True)

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    for x in FAIL:
        print("  失败：%s" % x)
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
