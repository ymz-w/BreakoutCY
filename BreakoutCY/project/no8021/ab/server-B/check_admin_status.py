# -*- coding: utf-8 -*-
"""
check_admin_status.py —— 检查正在运行的 B 端是否具备管理员权限

用法：python check_admin_status.py

原理：连一下 8120，问 B 端「你自己是不是管理员」。
      这比在本机看进程更准，因为它问的就是服务进程自身。
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from selftest import MiniWSClient


def main() -> int:
    # 必须用局域网 IP 连：B 端只服务 192.168.40.*，
    # 从 127.0.0.1 连会被来源校验直接拒掉，问不到真实状态。
    host = sys.argv[1] if len(sys.argv) > 1 else "192.168.40.90"
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 8120

    try:
        c = MiniWSClient(host, port)
    except Exception as exc:
        print("连不上 B 端 %s:%d —— %s" % (host, port, exc))
        print("B 端还没启动？请先运行 start_b.bat")
        return 1

    try:
        r = c.call("status")
        print(json.dumps(r, ensure_ascii=False, indent=2))
        print("-" * 60)

        if r.get("ok") is False:
            # 被拒绝（例如用了 127.0.0.1）不等于「没有管理员权限」，要分开说
            print("⚠ B 端拒绝了这次查询：%s" % r.get("error"))
            print("  请改用局域网 IP 重试，例如：")
            print("      python check_admin_status.py 192.168.40.90")
            return 1

        if r.get("admin"):
            print("✅ B 端【有】管理员权限 —— 禁止/放行可以正常生效。")
            return 0
        print("❌ B 端【没有】管理员权限 —— 禁止/放行会失败。")
        print("   请关掉当前服务，改用 start_b.bat 启动：")
        print("       taskkill /f /im pythonw.exe")
        print("       然后双击 start_b.bat，在 UAC 弹窗选「是」")
        return 2
    finally:
        c.close()


if __name__ == "__main__":
    sys.exit(main())
