# -*- coding: utf-8 -*-
"""
dump_netsh.py —— 把本机 netsh 的真实输出原样打出来（需要管理员权限）

用来确认 netsh 输出的实际字段名（中文系统的标签与英文不同），
好让解析逻辑对着真实格式写，而不是对着猜的格式写。

用法（管理员）：
    python dump_netsh.py
"""

from __future__ import annotations

import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec

CREATE_NO_WINDOW = 0x08000000


def raw(args):
    """直接调 netsh，不抛异常，原样返回（含退出码）。"""
    argv = ["netsh"] + args
    p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                       timeout=25, creationflags=CREATE_NO_WINDOW)
    return p.returncode, (p.stdout or b"").decode("gbk", errors="replace")


def show(title, args):
    rc, out = raw(args)
    print("\n" + "=" * 70)
    print("$ netsh %s" % " ".join(args))
    print("退出码 = %d" % rc)
    print("-" * 70)
    print(out.rstrip() if out.strip() else "(无输出)")
    print("=" * 70)


def main() -> int:
    print("管理员权限：%s" % ipsec.check_admin())
    if not ipsec.check_admin():
        print("⚠ 需要管理员权限才能看到策略存储的真实内容。")
        print("  请以管理员身份重新运行本脚本。")
        return 2

    # 建一个测试策略，看真实输出长什么样
    test_ip = "192.168.40.222"
    mgr = ipsec.IpsecManager()
    try:
        print("\n>>> 先清理旧测试对象...")
        mgr.clear_all()
        print(">>> 建立测试策略（含一个过滤器 %s）..." % test_ip)
        mgr.block(test_ip)
        print(">>> 已 block %s" % test_ip)
    except Exception as exc:
        print(">>> block 失败：%r" % exc)
        return 1

    test_list = ipsec.filterlist_name(test_ip)
    show("filterlist verbose", ["ipsec", "static", "show", "filterlist",
                                "name=" + test_list, "level=verbose"])
    show("filterlist normal", ["ipsec", "static", "show", "filterlist",
                               "name=" + test_list])
    show("all filterlists", ["ipsec", "static", "show", "filterlist", "all"])
    show("policy", ["ipsec", "static", "show", "policy",
                    "name=" + ipsec.POLICY_NAME])

    print("\n>>> 用我们的解析函数读一次：")
    print("  _read_live_blocked_ips() = %s" % mgr._read_live_blocked_ips())
    print("  列表 %s 里 %s 的条数 = %s"
          % (test_list, test_ip,
             ipsec._count_filters_for(mgr._show_filterlist(test_list), test_ip)))
    print("  （若上面两个都不含 %s，说明解析逻辑与真实格式不匹配）" % test_ip)

    print("\n>>> 清理测试数据...")
    mgr.clear_all()
    print(">>> 完成，已清理。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
