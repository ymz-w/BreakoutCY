# -*- coding: utf-8 -*-
"""
lan_probe.py —— 在 B 端本机验证「A 端会走的真实那条路」

用局域网 IP（默认 192.168.40.90）而不是 127.0.0.1 去连 8120，
确认服务确实对局域网开放、且指令流程可用。
这是 AB架构说明.md 第 8 节排错顺序里的第 1、2 步。

用法：python lan_probe.py [ip] [port]
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from selftest import MiniWSClient   # 复用自检里那个独立实现的客户端

PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


def main() -> int:
    ip = sys.argv[1] if len(sys.argv) > 1 else "192.168.40.90"
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 8120

    print("=" * 66)
    print("B 端局域网可达性探测：%s:%d" % (ip, port))
    print("=" * 66)

    try:
        c = MiniWSClient(ip, port)
    except Exception as exc:
        check("通过局域网 IP 建立 WebSocket 连接", False, repr(exc))
        print("\n  排查：B 端服务起了吗？绑定的是 0.0.0.0 吗？IP 填对了吗？")
        return 1

    check("通过局域网 IP 建立 WebSocket 连接", True)
    check("握手返回 101", "101" in c.handshake.split("\r\n")[0])

    try:
        r = c.call("status")
        check("status 指令可用", r.get("ok") is True)
        check("B 端如实报告自身识别到的来源 IP",
              r.get("ip") == ip, "B 端看到 %s（本机自连，应为本机 LAN IP）" % r.get("ip"))
        print("\n  status 原文：%s" % json.dumps(r, ensure_ascii=False))
        check("B 端报告目标端口为 8021", r.get("target_port") == 8021)
        print("  B 端管理员权限：%s" % r.get("admin"))
        if not r.get("admin"):
            print("  ⚠ B 端无管理员权限 —— 禁止/放行会失败，请用 start_b.bat 重启。")

        r = c.call("list")
        check("list 指令可用", r.get("ok") is True)
    finally:
        c.close()

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
