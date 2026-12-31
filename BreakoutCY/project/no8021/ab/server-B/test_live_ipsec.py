# -*- coding: utf-8 -*-
"""
test_live_ipsec.py —— 对真实系统的 IPsec 往返测试（需要管理员权限）

这是唯一能证明「禁止/放行真的生效」的测试。
非管理员运行会直接说明并退出，不会留下任何残留规则。

用法（以管理员身份运行）：
    python test_live_ipsec.py

它用一个几乎不可能真实存在的测试地址（默认 192.168.40.222），
跑完 block → 回读 → unblock → 回读 → 清理，全程清理干净。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec

TEST_IP = "192.168.40.222"
PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


def main() -> int:
    print("=" * 66)
    print("真实 IPsec 往返测试")
    print("=" * 66)

    if not ipsec.check_admin():
        print("\n⚠ 当前不是管理员，无法测试真实 IPsec 效果。")
        print("  请用管理员身份运行本脚本，或运行 start_b.bat 启动服务后")
        print("  在 A 端页面上实测。")
        return 2

    mgr = ipsec.IpsecManager(port=8021, prefix="192.168.40.")

    print("\n[0] 起始清理（确保干净）")
    try:
        mgr.clear_all()
        check("起始状态无策略残留", mgr._read_live_blocked_ips() == [])
    except Exception as exc:
        check("起始清理", False, repr(exc))
        return 1

    print("\n[1] 第一次 block（策略对象此前不存在）")
    try:
        mgr.block(TEST_IP)
        live = mgr._read_live_blocked_ips()
        check("block 后系统里能看到该 IP", TEST_IP in live, "实际=%s" % live)
        check("该 IP 有按名字可识别的筛选器列表",
              ipsec._count_filters_for(
                  mgr._show_filterlist(ipsec.filterlist_name(TEST_IP)),
                  TEST_IP) == 1,
              "实际=%s" % ipsec.filterlist_name(TEST_IP))
    except Exception as exc:
        check("第一次 block", False, repr(exc))
        mgr.clear_all()
        return 1

    print("\n[2] 第二次 block 另一个 IP（策略对象已存在 —— 之前的坑）")
    try:
        mgr.block("192.168.40.223")
        live = mgr._read_live_blocked_ips()
        check("策略已存在时仍能加新 IP",
              "192.168.40.223" in live and TEST_IP in live, "实际=%s" % live)
        check("第二个 IP 也有自己的筛选器列表",
              ipsec._count_filters_for(
                  mgr._show_filterlist(
                      ipsec.filterlist_name("192.168.40.223")),
                  "192.168.40.223") == 1)
    except Exception as exc:
        check("第二次 block（already exists 场景）", False, repr(exc))

    print("\n[3] 幂等：重复 block 同一 IP")
    try:
        mgr.block(TEST_IP)
        live = mgr._read_live_blocked_ips()
        check("重复 block 不产生重复过滤器",
              live.count(TEST_IP) <= 1 and TEST_IP in live, "实际=%s" % live)
    except Exception as exc:
        check("重复 block", False, repr(exc))

    print("\n[4] unblock 单个 IP")
    try:
        mgr.unblock(TEST_IP)
        live = mgr._read_live_blocked_ips()
        check("unblock 后该 IP 消失", TEST_IP not in live, "实际=%s" % live)
        check("另一个 IP 仍在（互不影响）", "192.168.40.223" in live)
        check("该 IP 的筛选器列表已被删掉",
              ipsec.filterlist_name(TEST_IP)
              not in ipsec.parse_filterlists(
                  ipsec._run_netsh_lenient(
                      ["ipsec", "static", "show", "filterlist", "all",
                       "level=verbose"])))
    except Exception as exc:
        check("unblock", False, repr(exc))

    print("\n[5] sync_from_system 与真实状态一致")
    try:
        synced = mgr.sync_from_system()
        blocked_ips = sorted(p["ip"] for p in synced if p["blocked"])
        live = sorted(mgr._read_live_blocked_ips())
        check("内存状态与系统状态一致", blocked_ips == live,
              "内存=%s 系统=%s" % (blocked_ips, live))
    except Exception as exc:
        check("sync_from_system", False, repr(exc))

    print("\n[6] clear_all 全清（对应 on8021.bat）")
    try:
        mgr.clear_all()
        live = mgr._read_live_blocked_ips()
        check("clear_all 后系统里再无该策略的过滤器", live == [], "实际=%s" % live)
    except Exception as exc:
        check("clear_all", False, repr(exc))

    print("\n[7] 确认策略对象本身已删除")
    try:
        out = ipsec._run_netsh_lenient(
            ["ipsec", "static", "show", "policy", "name=" + ipsec.POLICY_NAME])
        gone = (not out) or ("ERR" in out) or ("没有" in out) or ("not" in out.lower())
        check("策略 %s 已不存在" % ipsec.POLICY_NAME, gone,
              (out or "(空)")[:80])
    except Exception as exc:
        check("策略删除确认", False, repr(exc))

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    for f in FAIL:
        print("  失败：%s" % f)
    print("=" * 66)
    if FAIL:
        print("\n注意：测试地址是 %s / 192.168.40.223，不是真实设备。" % TEST_IP)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
