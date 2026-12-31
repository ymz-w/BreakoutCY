# -*- coding: utf-8 -*-
"""
ws_tunnel.py —— B 端 WebSocket 服务端（可复用）

为什么要自己写：A 端是 Chrome + file:// 页面，只能走 ws://。
B 端环境不保证有 pip 包（websockets / flask-sock 等），
所以这里只用标准库实现 RFC 6455 的服务端所需部分。

本项目的消息语义比通用 HTTP 隧道更简单：A → B 发 JSON 指令，
B → A 回 JSON 应答。但保留了 AB架构说明.md 第 3 节的 id 关联约定：
每条请求都带 id，应答原样带回 id，A 端据此配对。

安全/健壮性要点：
  * 校验 Sec-WebSocket-Key / Version，非 13 版拒绝。
  * 只接受 text 帧作为指令；ping 自动回 pong；close 正常收尾。
  * 单帧上限 MAX_FRAME，防止 A 端发超大帧把 B 端内存打爆。
"""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import struct
import threading
from typing import Callable, Optional

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BIN = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

MAX_FRAME = 1 << 20          # 单帧 1MB —— 本项目指令都是小 JSON，够用
RECV_TIMEOUT = None          # 长连接，不设读超时；靠 TCP keepalive 保活


class WSClosed(Exception):
    """对端正常/异常关闭。"""


# --------------------------------------------------------------------------
# 握手
# --------------------------------------------------------------------------
def _read_http_head(sock: socket.socket, limit: int = 16384) -> str:
    """读到 \\r\\n\\r\\n 为止，返回请求头文本。"""
    buf = bytearray()
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(1024)
        if not chunk:
            raise WSClosed("连接在握手前关闭")
        buf.extend(chunk)
        if len(buf) > limit:
            raise WSClosed("握手请求头过大")
    return buf.decode("latin-1")


def perform_handshake(sock: socket.socket) -> dict:
    """完成服务端握手，返回请求信息 {path, headers}。失败抛 WSClosed。"""
    head = _read_http_head(sock)
    lines = head.split("\r\n")
    request_line = lines[0] if lines else ""
    parts = request_line.split()
    if len(parts) < 3 or parts[0].upper() != "GET":
        sock.sendall(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
        raise WSClosed("不是合法的 WebSocket 升级请求")

    path = parts[1]
    headers = {}
    for line in lines[1:]:
        if not line:
            continue
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        headers[k.strip().lower()] = v.strip()

    key = headers.get("sec-websocket-key")
    upgrade = headers.get("upgrade", "").lower()
    if not key or "websocket" not in upgrade:
        sock.sendall(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
        raise WSClosed("缺少 Sec-WebSocket-Key 或 Upgrade 头")
    if headers.get("sec-websocket-version", "") != "13":
        sock.sendall(b"HTTP/1.1 426 Upgrade Required\r\n"
                     b"Sec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n")
        raise WSClosed("只支持 WebSocket 13 版")

    accept = base64.b64encode(
        hashlib.sha1((key + GUID).encode("ascii")).digest()
    ).decode("ascii")

    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: " + accept + "\r\n"
        "\r\n"
    )
    sock.sendall(resp.encode("ascii"))
    return {"path": path, "headers": headers}


# --------------------------------------------------------------------------
# 帧编解码
# --------------------------------------------------------------------------
def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise WSClosed("连接在读取帧时关闭")
        buf.extend(chunk)
    return bytes(buf)


def recv_frame(sock: socket.socket):
    """读一帧，返回 (opcode, payload: bytes, fin: bool)。

    A → B 的帧必须带掩码（RFC 要求客户端发掩码），这里强制校验。
    """
    b1, b2 = _recv_exact(sock, 2)
    fin = bool(b1 & 0x80)
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F

    if length == 126:
        length = struct.unpack("!H", _recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(sock, 8))[0]

    if length > MAX_FRAME:
        raise WSClosed("帧过大：%d 字节" % length)
    if not masked:
        raise WSClosed("客户端帧必须带掩码")

    mask = _recv_exact(sock, 4)
    payload = bytearray(_recv_exact(sock, length)) if length else bytearray()
    for i in range(length):
        payload[i] ^= mask[i & 3]
    return opcode, bytes(payload), fin


def send_frame(sock: socket.socket, opcode: int, payload: bytes = b"") -> None:
    """服务端发帧（不加掩码），带发送锁保证线程安全。"""
    header = bytearray()
    header.append(0x80 | opcode)
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < (1 << 16):
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    with _send_lock_for(sock):
        sock.sendall(bytes(header) + payload)


_send_locks: dict = {}
_send_locks_guard = threading.Lock()


def _send_lock_for(sock: socket.socket) -> threading.Lock:
    """每个 socket 一把发送锁 —— 多线程回包时不至于把帧交错写坏。"""
    key = id(sock)
    with _send_locks_guard:
        lock = _send_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _send_locks[key] = lock
        return lock


def send_json(sock: socket.socket, obj: dict) -> None:
    send_frame(sock, OP_TEXT, json.dumps(obj, ensure_ascii=False).encode("utf-8"))


def send_close(sock: socket.socket, code: int = 1000, reason: str = "") -> None:
    payload = struct.pack("!H", code) + reason.encode("utf-8")[:120]
    try:
        send_frame(sock, OP_CLOSE, payload)
    except OSError:
        pass


# --------------------------------------------------------------------------
# 连接封装
# --------------------------------------------------------------------------
class WSConnection:
    """一条已握手的 A 端连接。"""

    def __init__(self, sock: socket.socket, peer_ip: str, path: str):
        self.sock = sock
        self.peer_ip = peer_ip          # ← 唯一可信的 A 端身份来源
        self.path = path
        self.alive = True
        self._handler: Optional[Callable[[dict], Optional[dict]]] = None

    def set_handler(self, handler: Callable[[dict], Optional[dict]]) -> None:
        self._handler = handler

    def send(self, obj: dict) -> None:
        if self.alive:
            send_json(self.sock, obj)

    def close(self, code: int = 1000, reason: str = "") -> None:
        self.alive = False
        send_close(self.sock, code, reason)
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

    # ---------------- 主循环 ----------------
    def serve_forever(self) -> None:
        """读 A 端指令，交给 handler 处理，把返回值回给 A 端。

        handler 返回 None 表示「不需要应答」（少见）；
        返回 dict 则自动补上 id 后发出。
        """
        try:
            self.sock.settimeout(RECV_TIMEOUT)
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            while self.alive:
                opcode, payload, fin = recv_frame(self.sock)

                if opcode == OP_CLOSE:
                    self.alive = False
                    try:  # 回一个 close 完成挥手
                        send_frame(self.sock, OP_CLOSE, payload[:2])
                    except OSError:
                        pass
                    break
                if opcode == OP_PING:
                    send_frame(self.sock, OP_PONG, payload)
                    continue
                if opcode == OP_PONG:
                    continue
                if opcode in (OP_TEXT, OP_CONT):
                    self._handle_text(payload)
                    continue
                # 二进制帧：本项目指令全是 JSON，忽略即可
        except (WSClosed, OSError, ConnectionError):
            pass
        except Exception as exc:  # 兜底：单连接异常不该拖垮服务
            try:
                self.send({"id": None, "ok": False,
                           "error": "服务端内部错误：%s" % exc})
            except Exception:
                pass
        finally:
            self.alive = False
            try:
                self.sock.close()
            except OSError:
                pass

    def _handle_text(self, payload: bytes) -> None:
        try:
            msg = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send({"id": None, "ok": False, "error": "消息不是合法 JSON"})
            return
        if not isinstance(msg, dict):
            self.send({"id": None, "ok": False, "error": "消息必须是 JSON 对象"})
            return

        req_id = msg.get("id")
        if self._handler is None:
            self.send({"id": req_id, "ok": False, "error": "无处理器"})
            return
        try:
            result = self._handler(msg)
        except Exception as exc:
            self.send({"id": req_id, "ok": False, "error": str(exc)})
            return
        if result is None:
            return
        if "id" not in result:
            result["id"] = req_id
        self.send(result)


# --------------------------------------------------------------------------
# 服务器
# --------------------------------------------------------------------------
class WSTunnelServer:
    """极简 WebSocket 服务器：只做握手 + 每连接一个线程。"""

    def __init__(self, host: str, port: int,
                 handler_factory: Callable[[WSConnection], Callable],
                 on_log: Optional[Callable[[str], None]] = None):
        self.host = host
        self.port = port
        self._handler_factory = handler_factory
        self._log = on_log or (lambda m: None)
        self._srv: Optional[socket.socket] = None
        self._stop = threading.Event()

    def start(self) -> None:
        """绑定并开始接收连接。绑定失败（端口被占）会抛 OSError。"""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((self.host, self.port))
        srv.listen(16)
        self._srv = srv
        threading.Thread(target=self._accept_loop, daemon=True,
                         name="ws-accept").start()

    def _accept_loop(self) -> None:
        assert self._srv is not None
        self._srv.settimeout(1.0)
        while not self._stop.is_set():
            try:
                conn, addr = self._srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._serve_conn, args=(conn, addr),
                             daemon=True, name="ws-conn").start()

    def _serve_conn(self, conn: socket.socket, addr) -> None:
        peer_ip = addr[0]
        try:
            info = perform_handshake(conn)
        except (WSClosed, OSError):
            try:
                conn.close()
            except OSError:
                pass
            return

        self._log("A 端接入 %s（%s）" % (peer_ip, info.get("path", "/")))
        ws = WSConnection(conn, peer_ip, info.get("path", "/"))
        try:
            ws.set_handler(self._handler_factory(ws))
        except Exception as exc:
            self._log("建立处理器失败：%s" % exc)
            ws.close(1011, "server error")
            return
        try:
            ws.serve_forever()
        finally:
            self._log("A 端断开 %s" % peer_ip)

    def stop(self) -> None:
        self._stop.set()
        if self._srv is not None:
            try:
                self._srv.close()
            except OSError:
                pass


def port_in_use(host: str, port: int) -> bool:
    """检测端口是否已被占用 —— 用于「单一实例」判断。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.settimeout(1.0)
        return s.connect_ex((host if host != "0.0.0.0" else "127.0.0.1", port)) == 0
    finally:
        s.close()
