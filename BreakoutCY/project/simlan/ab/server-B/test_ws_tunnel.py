#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WebSocket 隧道自测。不需要启动 PhiraHub —— 用内置的假 HTTP 服务做后端。

覆盖：握手、文本帧、掩码、分片、ping/pong、大响应走二进制帧、错误路径。
"""

import json
import os
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ws_tunnel  # noqa: E402

PASS = []
FAIL = []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("  ok   " if cond else "  FAIL ") + name + (("  -- " + str(detail)) if detail and not cond else ""))


# ------------------------------------------------------------ 假后端
class FakeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.startswith("/api/health"):
            body = json.dumps({"ok": True, "name": "FakeHub"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path.startswith("/big"):
            body = b"A" * 200000
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path.startswith("/boom"):
            body = b'{"error":"nope"}'
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"hi")

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        data = self.rfile.read(n)
        body = json.dumps({"echo": data.decode("utf-8", "replace")}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


backend = ThreadingHTTPServer(("127.0.0.1", 0), FakeHandler)
backend.daemon_threads = True
BACKEND_PORT = backend.server_address[1]
threading.Thread(target=backend.serve_forever, daemon=True).start()


# ------------------------------------- 一个最小 HTTP 服务，带 WS 升级钩子
class TunnelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_GET(self):
        if ws_tunnel.try_upgrade(self, BACKEND_PORT, log=lambda m: None, timeout=30):
            return
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")


front = ThreadingHTTPServer(("127.0.0.1", 0), TunnelHandler)
front.daemon_threads = True
FRONT_PORT = front.server_address[1]
threading.Thread(target=front.serve_forever, daemon=True).start()


# ------------------------------------------------------------- WS 客户端
class Client:
    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=15)
        key = "dGhlIHNhbXBsZSBub25jZQ=="
        req = (
            "GET /ws HTTP/1.1\r\n"
            "Host: 127.0.0.1:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (port, key)
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("握手被关闭")
            buf += chunk
        self.handshake = buf.split(b"\r\n\r\n")[0].decode("latin-1")
        self.rest = buf.split(b"\r\n\r\n", 1)[1]

    def _recv_exact(self, n, pre=b""):
        out = pre
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise RuntimeError("连接关闭")
            out += chunk
        return out

    def send_frame(self, payload, opcode=0x1, mask=True, fin=True):
        b0 = (0x80 if fin else 0) | opcode
        header = bytearray([b0])
        n = len(payload)
        flag = 0x80 if mask else 0
        if n < 126:
            header.append(flag | n)
        elif n < 65536:
            header.append(flag | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(flag | 127)
            header.extend(struct.pack("!Q", n))
        if mask:
            mk = b"\x11\x22\x33\x44"
            header.extend(mk)
            payload = bytes(payload[i] ^ mk[i % 4] for i in range(len(payload)))
        self.sock.sendall(bytes(header) + payload)

    def recv_frame(self):
        head = self._recv_exact(2, self.rest)
        self.rest = b""
        b0, b1 = head[0], head[1]
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            head2 = self._recv_exact(2)
            length = struct.unpack("!H", head2)[0]
        elif length == 127:
            head2 = self._recv_exact(8)
            length = struct.unpack("!Q", head2)[0]
        mk = self._recv_exact(4) if masked else b""
        payload = self._recv_exact(length) if length else b""
        if masked and payload:
            payload = bytes(payload[i] ^ mk[i % 4] for i in range(len(payload)))
        return opcode, payload

    def request(self, obj):
        self.send_frame(json.dumps(obj).encode())
        op, payload = self.recv_frame()
        return op, payload

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


print("=" * 62)
print("WebSocket 隧道自测")
print("=" * 62)

# 1. 握手
c = Client(FRONT_PORT)
check("握手返回 101", "101" in c.handshake, c.handshake)
expected = ws_tunnel.compute_accept("dGhlIHNhbXBsZSBub25jZQ==")
check("Sec-WebSocket-Accept 正确", expected in c.handshake, c.handshake)

# 2. 简单 GET
op, payload = c.request({"id": 1, "method": "GET", "path": "/api/health"})
msg = json.loads(payload.decode())
import base64 as _b64
check("GET /api/health 状态 200", msg.get("status") == 200, msg)
body = _b64.b64decode(msg.get("body") or "")
check("健康检查内容正确", json.loads(body.decode()).get("name") == "FakeHub", body)

# 3. POST 带 body
raw = _b64.b64encode(b"hello").decode()
op, payload = c.request({"id": 2, "method": "POST", "path": "/api/echo",
                         "body": raw,
                         "headers": {"Content-Type": "text/plain"}})
msg = json.loads(payload.decode())
echoed = json.loads(_b64.b64decode(msg.get("body") or b"").decode())
check("POST body 正确回送", echoed.get("echo") == "hello", echoed)

# 4. 404 不抛异常
op, payload = c.request({"id": 3, "method": "GET", "path": "/boom"})
msg = json.loads(payload.decode())
check("404 作为状态码返回", msg.get("status") == 404, msg)

# 5. 大响应走二进制帧
c.send_frame(json.dumps({"id": 4, "method": "GET", "path": "/big"}).encode())
op, payload = c.recv_frame()
head = json.loads(payload.decode())
check("大响应标记 binary", head.get("binary") is True, head)
check("大响应长度正确", head.get("length") == 200000, head)
got = b""
ended = False
while not ended:
    op, chunk = c.recv_frame()
    if op == 0x1:
        tail = json.loads(chunk.decode())
        if tail.get("end"):
            ended = True
            break
        raise AssertionError("意外的文本帧: %r" % tail)
    got += chunk
check("大响应内容完整", len(got) == 200000 and got[:1] == b"A", len(got))
check("大响应有结束标记", ended, ended)

# 6. ping/pong
c.send_frame(b"pingme", opcode=0x9)
op, payload = c.recv_frame()
check("ping 得到 pong", op == 0xA and payload == b"pingme", (op, payload))

# 7. 分片文本帧
part1 = json.dumps({"id": 5, "method": "GET", "path": "/a"}).encode()
half = len(part1) // 2
c.send_frame(part1[:half], opcode=0x1, fin=False)
c.send_frame(part1[half:], opcode=0x0, fin=True)
op, payload = c.recv_frame()
msg = json.loads(payload.decode())
check("分片帧正确合并", msg.get("id") == 5 and msg.get("status") == 200, msg)

# 8. 错误路径：非法 base64
op, payload = c.request({"id": 6, "method": "POST", "path": "/x", "body": "!!!not-base64"})
msg = json.loads(payload.decode())
check("非法 base64 返回 error", "error" in msg, msg)

# 9. 普通 HTTP 请求不受影响
c.close()
import urllib.request as _u
with _u.urlopen("http://127.0.0.1:%d/normal" % FRONT_PORT, timeout=5) as r:
    check("普通 HTTP GET 仍正常", r.status == 200, r.status)

# 10. 大响应后连接可继续复用
c2 = Client(FRONT_PORT)
op, payload = c2.request({"id": 7, "method": "GET", "path": "/api/health"})
check("新连接仍可用", json.loads(payload.decode()).get("status") == 200)
c2.close()

print("-" * 62)
print("通过 %d / %d" % (len(PASS), len(PASS) + len(FAIL)))
if FAIL:
    print("失败：", FAIL)
sys.exit(1 if FAIL else 0)
