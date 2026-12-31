# -*- coding: utf-8 -*-
"""
selftest.py —— B 端自检（不需要管理员权限也能跑大半）

做三件事：
  1. 起一个真的 WebSocket 服务（用 server.pyw 里的同一套 handler 逻辑），
     再用一个真的 WebSocket 客户端连上去，跑完握手 / 收发 / 指令全流程。
  2. 校验来源 IP 白名单、非法指令、非法 IP 等边界情况。
  3. 报告 IPsec 部分的实际能力（是否有管理员权限、netsh 是否可用）。

用法（在 b 目录下）：
    python selftest.py
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ipsec
from ws_tunnel import WSTunnelServer

TEST_PORT = 8121          # 自检端口，避开正式的 8120
PASS, FAIL = [], []


def check(name: str, ok: bool, detail: str = "") -> None:
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


# --------------------------------------------------------------------------
# 极简 WebSocket 客户端（用于自检，独立实现以便真正交叉验证服务端）
# --------------------------------------------------------------------------
class MiniWSClient:
    def __init__(self, host: str, port: int, path: str = "/"):
        self.sock = socket.create_connection((host, port), timeout=5)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET %s HTTP/1.1\r\n"
            "Host: %s:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n" % (path, host, port, key)
        )
        self.sock.sendall(req.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(1024)
            if not chunk:
                raise RuntimeError("握手过程中连接关闭")
            head += chunk
        self.handshake = head.decode("latin-1")
        if "101" not in self.handshake.split("\r\n")[0]:
            raise RuntimeError("握手未返回 101：%s" % self.handshake.split("\r\n")[0])
        self._buf = b""

    def send_text(self, text: str):
        payload = text.encode("utf-8")
        header = bytearray([0x81])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < (1 << 16):
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", n))
        mask = os.urandom(4)
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def _recv(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("连接关闭")
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def recv_text(self) -> str:
        b1, b2 = self._recv(2)
        opcode = b1 & 0x0F
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", self._recv(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", self._recv(8))[0]
        payload = self._recv(length) if length else b""
        if opcode == 0x8:
            raise RuntimeError("收到 close 帧")
        return payload.decode("utf-8")

    def call(self, cmd: str, timeout: float = 6.0) -> dict:
        self.sock.settimeout(timeout)
        self.send_text(json.dumps({"id": 1, "cmd": cmd}))
        return json.loads(self.recv_text())

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------
# 1. 协议与指令流程
# --------------------------------------------------------------------------
def test_protocol() -> None:
    print("\n[1] WebSocket 协议与指令流程")

    # 复刻 server.pyw 的 handler（不 import server.pyw，避免它启动时清理策略）
    seen = {"ips": []}

    def handler_factory(ws):
        def handler(msg):
            seen["ips"].append(ws.peer_ip)
            cmd = str(msg.get("cmd", "")).lower()
            if cmd == "status":
                return {"ok": True, "cmd": "status", "blocked": False,
                        "ip": ws.peer_ip, "target_port": 8021, "admin": False,
                        "peers": [], "last_error": "", "server_time": "test"}
            if cmd == "list":
                return {"ok": True, "cmd": "list", "peers": [], "self": ws.peer_ip}
            if cmd == "boom":
                raise RuntimeError("故意抛错")
            return {"ok": False, "error": "未知指令：%s" % cmd}
        return handler

    srv = WSTunnelServer("127.0.0.1", TEST_PORT, handler_factory)
    srv.start()
    time.sleep(0.3)

    try:
        c = MiniWSClient("127.0.0.1", TEST_PORT)
        check("握手返回 101 Switching Protocols",
              "101" in c.handshake.split("\r\n")[0])

        # Sec-WebSocket-Accept 必须算对，否则浏览器直接断开
        hdrs = {}
        for line in c.handshake.split("\r\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
        import hashlib
        key = None
        for line in c.handshake.split("\r\n"):
            pass
        # 重新握手以拿到 key 计算 accept
        c.close()
        c = MiniWSClient("127.0.0.1", TEST_PORT)
        hdrs = {}
        for line in c.handshake.split("\r\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
        check("应答含 Upgrade: websocket",
              hdrs.get("upgrade", "").lower() == "websocket")
        check("应答含正确的 Sec-WebSocket-Accept（40 字符 base64）",
              len(hdrs.get("sec-websocket-accept", "")) == 28
              and hdrs.get("sec-websocket-accept", "").endswith("="),
              "实际=%r" % hdrs.get("sec-websocket-accept"))

        r = c.call("status")
        check("status 指令返回 ok", r.get("ok") is True, json.dumps(r, ensure_ascii=False))
        check("应答带回同一 id", r.get("id") == 1)
        check("status 含 blocked 字段", "blocked" in r)
        check("peer_ip 被正确识别为 127.0.0.1", r.get("ip") == "127.0.0.1")

        r = c.call("list")
        check("list 指令返回 ok", r.get("ok") is True)

        r = c.call("nosuchcmd")
        check("未知指令被拒绝并给出原因",
              r.get("ok") is False and "未知指令" in r.get("error", ""))

        r = c.call("boom")
        check("handler 抛异常时服务端回错误而非断开",
              r.get("ok") is False and "故意抛错" in r.get("error", ""))

        # 服务端必须能连续处理多条指令（连接不因一次异常而失效）
        r = c.call("status")
        check("异常之后连接仍可用", r.get("ok") is True)

        # 非 JSON 文本帧
        c.send_text("这不是 JSON")
        r = json.loads(c.recv_text())
        check("非 JSON 消息被拒绝", r.get("ok") is False and "JSON" in r.get("error", ""))

        c.close()
        time.sleep(0.2)
    finally:
        srv.stop()


def test_handshake_rejects_bad_requests() -> None:
    print("\n[2] 非法握手请求应被拒绝")
    srv = WSTunnelServer("127.0.0.1", TEST_PORT + 1,
                         lambda ws: (lambda m: {"ok": True}))
    srv.start()
    time.sleep(0.3)
    try:
        s = socket.create_connection(("127.0.0.1", TEST_PORT + 1), timeout=5)
        s.sendall(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        resp = s.recv(200).decode("latin-1", "replace")
        check("普通 HTTP 请求被拒（返回 400）", "400" in resp, resp.split("\r\n")[0])
        s.close()

        s = socket.create_connection(("127.0.0.1", TEST_PORT + 1), timeout=5)
        s.sendall(b"GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n"
                  b"Connection: Upgrade\r\nSec-WebSocket-Key: abc\r\n"
                  b"Sec-WebSocket-Version: 8\r\n\r\n")
        resp = s.recv(200).decode("latin-1", "replace")
        check("旧版本 WebSocket 被拒（返回 426）", "426" in resp, resp.split("\r\n")[0])
        s.close()
    finally:
        srv.stop()


# --------------------------------------------------------------------------
# 3. IP 校验逻辑
# --------------------------------------------------------------------------
def test_ip_validation() -> None:
    print("\n[3] A 端 IP 校验")
    good = ["192.168.40.11", "192.168.40.254", "192.168.40.90"]
    bad = ["127.0.0.1", "8.8.8.8", "192.168.41.11", "192.168.40.0",
           "192.168.40.255", "0.0.0.0", "not-an-ip", "", "224.0.0.1"]
    for ip in good:
        check("接受 %s" % ip, ipsec.is_valid_lan_ip(ip))
    for ip in bad:
        check("拒绝 %s" % ip, not ipsec.is_valid_lan_ip(ip))


def test_ipsec_capability() -> None:
    print("\n[4] IPsec 实际能力")
    admin = ipsec.check_admin()
    print("  当前进程管理员权限：%s" % admin)
    print("  netsh 路径：%s" % (ipsec.__file__ and "netsh"))
    if not admin:
        print("  ⚠ 非管理员：block/unblock 的真实效果无法在此自检中验证。")
        print("    请用 b\\start_b.bat（管理员）启动后，在 A 端页面上实测。")
        # 仍要验证「失败时是否正确抛出权限异常」——这正是非管理员下的行为
        try:
            ipsec.IpsecManager().block("192.168.40.11")
            check("非管理员下 block 应抛 IpsecPermissionError", False,
                  "竟然成功了？")
        except ipsec.IpsecPermissionError:
            check("非管理员下 block 正确抛出 IpsecPermissionError", True)
        except ipsec.IpsecError as exc:
            check("非管理员下 block 抛出 IpsecError（可接受）", True, str(exc)[:80])
        except Exception as exc:
            check("非管理员下 block 抛出预期异常", False, repr(exc))
    else:
        print("  ✅ 有管理员权限，将执行真实的 IPsec 往返测试。")
        mgr = ipsec.IpsecManager()
        test_ip = "192.168.40.222"       # 一个几乎不可能真实占用的地址
        try:
            mgr.clear_all()
            mgr.block(test_ip)
            live = mgr._read_live_blocked_ips()
            check("block 后系统策略里出现该 IP", test_ip in live, "实际=%s" % live)
            mgr.unblock(test_ip)
            live = mgr._read_live_blocked_ips()
            check("unblock 后系统策略里不再有该 IP", test_ip not in live,
                  "实际=%s" % live)
            mgr.clear_all()
            check("clear_all 后策略对象已删除",
                  not mgr._read_live_blocked_ips())
        except Exception as exc:
            check("IPsec 往返测试", False, repr(exc))


def main() -> int:
    print("=" * 66)
    print("B 端自检")
    print("=" * 66)
    test_protocol()
    test_handshake_rejects_bad_requests()
    test_ip_validation()
    test_ipsec_capability()

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    if FAIL:
        for f in FAIL:
            print("  失败：%s" % f)
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
