#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ws_tunnel - WebSocket 隧道（B 端）
==================================

为什么需要它
------------
平板 A 以 file:// 打开页面时，浏览器会拦截发往局域网私有地址的
fetch / XHR：请求根本发不出去，页面只看到笼统的错误。但 A 上明确能
用的项目（AnoVNC 6080/6081/6082、无头浏览器）走的都是 WebSocket——
`ws://` 不做 CORS 预检，因此不受这条限制。

所以这里给 HTTP 服务**额外**开一条 WebSocket 通道：A 端把"请求"用
WebSocket 发过来，本模块在 B 端**本地回环**调用同一个 HTTP 服务，
再把响应原样发回去。B 端既有的 HTTP 路由一行都不用改。

协议（客户端 -> 服务端，文本帧 JSON）
------------------------------------
    {"id": 1, "method": "GET", "path": "/api/health"}
    {"id": 2, "method": "POST", "path": "/api/x",
     "body": "<base64>", "headers": {"Content-Type": "application/json"}}

服务端 -> 客户端
----------------
    {"id": 1, "status": 200, "headers": {...}, "body": "<base64>"}
    {"id": 1, "error": "..."}                      # 隧道自身出错

二进制帧用于大响应：先发一个 JSON 头帧（{"id":n,"status":..,"binary":true,
"length":N}），紧接着发 N 字节二进制帧，避免 base64 的 33% 膨胀。

仅使用标准库。帧解析按 RFC 6455 实现（支持分片、掩码、ping/pong、关闭）。
"""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import struct
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# 单条隧道请求的最大请求体，以及单次回环请求的最大响应体。
MAX_BODY = 64 * 1024 * 1024

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


class WSError(Exception):
    pass


# --------------------------------------------------------------- 握手
def compute_accept(key: str) -> str:
    sha = hashlib.sha1((key + GUID).encode("ascii")).digest()
    return base64.b64encode(sha).decode("ascii")


def is_websocket_request(headers) -> bool:
    """headers 为 email.message.Message 或 dict，大小写不敏感。"""
    try:
        upgrade = (headers.get("Upgrade") or "").strip().lower()
        connection = (headers.get("Connection") or "").lower()
        key = headers.get("Sec-WebSocket-Key")
    except Exception:
        return False
    return upgrade == "websocket" and "upgrade" in connection and bool(key)


def handshake_response(headers) -> bytes:
    key = headers.get("Sec-WebSocket-Key")
    accept = compute_accept(key.strip())
    return (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: " + accept + "\r\n"
        "\r\n"
    ).encode("ascii")


# --------------------------------------------------------- 帧 编/解码
def encode_frame(payload: bytes, opcode: int = OP_TEXT) -> bytes:
    """服务端 -> 客户端：不加掩码（RFC 6455 要求服务端不得掩码）。"""
    header = bytearray()
    header.append(0x80 | opcode)  # FIN + opcode
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


def encode_text(text: str) -> bytes:
    return encode_frame(text.encode("utf-8"), OP_TEXT)


def encode_binary(data: bytes) -> bytes:
    return encode_frame(data, OP_BINARY)


def encode_close(code: int = 1000) -> bytes:
    return encode_frame(struct.pack("!H", code), OP_CLOSE)


def _read_exact(sock, n: int) -> bytes:
    chunks = []
    remaining = n
    while remaining > 0:
        chunk = sock.recv(min(65536, remaining))
        if not chunk:
            raise WSError("连接已关闭")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_frame(sock):
    """读一个完整帧（自动合并分片）。

    返回 (opcode, payload)。控制帧原样返回，由调用方决定怎么处理。
    """
    frag_op = None
    frag = []

    while True:
        head = _read_exact(sock, 2)
        b0, b1 = head[0], head[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F

        if length == 126:
            length = struct.unpack("!H", _read_exact(sock, 2))[0]
        elif length == 127:
            length = struct.unpack("!Q", _read_exact(sock, 8))[0]

        if length > MAX_BODY:
            raise WSError("帧过大: %d" % length)

        mask = _read_exact(sock, 4) if masked else b""
        payload = _read_exact(sock, length) if length else b""
        if masked and payload:
            payload = bytes(payload[i] ^ mask[i % 4] for i in range(len(payload)))

        # 控制帧不允许分片，且必须 FIN
        if opcode in (OP_CLOSE, OP_PING, OP_PONG):
            return opcode, payload

        if opcode == OP_CONT:
            if frag_op is None:
                raise WSError("意外的续帧")
            frag.append(payload)
        else:
            frag_op = opcode
            frag = [payload]

        if fin:
            return frag_op or OP_TEXT, b"".join(frag)


# ------------------------------------------------------- 本地 HTTP 回环
def _local_request(base_url: str, method: str, path: str, body: bytes,
                   headers: dict, timeout: float):
    """在 B 端本机回环调用同一个 HTTP 服务，取回 (status, headers, body)。"""
    url = base_url.rstrip("/") + path
    req = urllib.request.Request(url, data=body if body else None, method=method)
    for k, v in (headers or {}).items():
        if k.lower() in ("host", "connection", "content-length",
                         "upgrade", "sec-websocket-key",
                         "sec-websocket-version", "sec-websocket-extensions"):
            continue
        try:
            req.add_header(k, v)
        except Exception:
            pass
    if body and not req.has_header("Content-Type"):
        req.add_header("Content-Type", "application/octet-stream")

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        payload = exc.read() if exc.fp else b""
        return exc.code, dict(exc.headers.items()) if exc.headers else {}, payload


def _local_request_stream(base_url: str, method: str, path: str, body: bytes,
                          headers: dict, timeout: float):
    """同 _local_request，但返回可迭代的响应对象而不是整个 body。

    大文件（例如接近 1GB 的视频）必须走这条路：先把整个文件读进内存再切片
    发送，意味着 B 端要常驻一份与文件等大的内存。调用方负责在 with 块内消费
    返回值。
    """
    url = base_url.rstrip("/") + path
    req = urllib.request.Request(url, data=body if body else None, method=method)
    for k, v in (headers or {}).items():
        if k.lower() in ("host", "connection", "content-length",
                         "upgrade", "sec-websocket-key",
                         "sec-websocket-version", "sec-websocket-extensions"):
            continue
        try:
            req.add_header(k, v)
        except Exception:
            pass
    if body and not req.has_header("Content-Type"):
        req.add_header("Content-Type", "application/octet-stream")

    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        return exc


class WSTunnel:
    """把一个已握手的 WebSocket 连接，变成对本地 HTTP 服务的隧道。"""

    def __init__(self, sock, base_url: str, log=None, timeout: float = 180.0):
        self.sock = sock
        self.base_url = base_url
        self.log = log or (lambda *_a, **_k: None)
        self.timeout = timeout
        self.send_lock = threading.Lock()
        self.alive = True

    # ---- 发送
    def _send_raw(self, data: bytes) -> None:
        with self.send_lock:
            self.sock.sendall(data)

    def send_json(self, obj) -> None:
        self._send_raw(encode_text(json.dumps(obj, ensure_ascii=False)))

    def send_binary_chunk(self, data: bytes) -> None:
        self._send_raw(encode_binary(data))

    # ---- 主循环
    def serve_forever(self) -> None:
        try:
            while self.alive:
                try:
                    opcode, payload = read_frame(self.sock)
                except WSError:
                    break
                except (ConnectionResetError, ConnectionAbortedError, OSError):
                    break

                if opcode == OP_CLOSE:
                    try:
                        self._send_raw(encode_close())
                    except Exception:
                        pass
                    break
                if opcode == OP_PING:
                    try:
                        self._send_raw(encode_frame(payload, OP_PONG))
                    except Exception:
                        break
                    continue
                if opcode == OP_PONG:
                    continue
                if opcode == OP_TEXT:
                    try:
                        msg = json.loads(payload.decode("utf-8"))
                    except Exception:
                        self.send_json({"error": "无法解析的请求"})
                        continue
                    self._handle(msg)
                # 客户端不应发二进制帧；忽略即可
        finally:
            self.alive = False
            try:
                self.sock.close()
            except Exception:
                pass

    # ---- 流式处理下载：整个文件从不驻留内存
    def _handle_streaming(self, msg: dict) -> None:
        """把 /api/download 的响应边读边发，而不是先读满再发。

        之前这里也走通用路径：本地回环把整个文件 read() 进内存，再按
        512KB 切片。一个 1GB 的视频就意味着 B 端常驻 1GB，紧接着 A 端还要
        把全部分片再拼成一份 1GB 的 ArrayBuffer + Blob——两端一起爆。现在
        B 端只保留一个 512KB 的窗口。
        """
        req_id = msg.get("id")
        method = str(msg.get("method") or "GET").upper()
        path = str(msg.get("path") or "/")
        headers = msg.get("headers") or {}

        raw_body = msg.get("body")
        body = b""
        if raw_body:
            try:
                body = base64.b64decode(raw_body)
            except Exception:
                self.send_json({"id": req_id, "error": "body 不是合法 base64"})
                return

        resp = None
        try:
            resp = _local_request_stream(self.base_url, method, path, body,
                                         headers, self.timeout)

            # HTTPError 也带 fp，需要同样处理（例如 404 的 JSON 错误体）。
            if isinstance(resp, urllib.error.HTTPError):
                status = resp.code
                resp_headers = dict(resp.headers.items()) if resp.headers else {}
            else:
                status = resp.status
                resp_headers = dict(resp.headers.items())

            # Content-Length 必须透传成 total，A 端靠它显示进度和总量；
            # 其余逐跳首部丢弃。
            total = 0
            keep = {}
            for k, v in resp_headers.items():
                lk = k.lower()
                if lk == "content-length":
                    try:
                        total = int(v)
                    except ValueError:
                        total = 0
                    continue
                if lk in ("transfer-encoding", "connection", "keep-alive",
                          "content-encoding"):
                    continue
                keep[k] = v

            self.log("WS STREAM %s %s -> %s (%d bytes)" % (method, path, status, total))

            self.send_json({
                "id": req_id, "status": status, "headers": keep,
                "binary": True, "length": total,
            })

            if method == "HEAD":
                self.send_json({"id": req_id, "end": True})
                return

            step = 512 * 1024
            sent = 0
            while True:
                chunk = resp.read(step)
                if not chunk:
                    break
                self.send_binary_chunk(chunk)
                sent += len(chunk)
            # 结束标记必须有，否则客户端会一直等下去。
            self.log("WS STREAM done %s sent=%d" % (path, sent))
            self.send_json({"id": req_id, "end": True})
        except Exception as exc:
            self.log("WS STREAM 失败 %s %s: %r" % (method, path, exc))
            try:
                self.send_json({"id": req_id, "error": "流式下载失败: %s" % exc})
            except Exception:
                pass
        finally:
            if resp is not None:
                try:
                    resp.close()
                except Exception:
                    pass

    # ---- 处理一条请求
    def _handle(self, msg: dict) -> None:
        req_id = msg.get("id")
        method = str(msg.get("method") or "GET").upper()
        path = str(msg.get("path") or "/")
        headers = msg.get("headers") or {}

        # 下载走流式：不把整个文件读进内存。
        if path.split("?")[0].rstrip("/") == "/api/download" and method in ("GET", "HEAD"):
            return self._handle_streaming(msg)

        raw_body = msg.get("body")
        body = b""
        if raw_body:
            try:
                body = base64.b64decode(raw_body)
            except Exception:
                self.send_json({"id": req_id, "error": "body 不是合法 base64"})
                return

        try:
            status, resp_headers, data = _local_request(
                self.base_url, method, path, body, headers, self.timeout)
        except Exception as exc:
            self.log("WS TUNNEL 回环失败 %s %s: %r" % (method, path, exc))
            self.send_json({"id": req_id, "error": "回环请求失败: %s" % exc})
            return

        keep = {}
        for k, v in resp_headers.items():
            if k.lower() in ("content-length", "transfer-encoding", "connection",
                             "keep-alive", "content-encoding"):
                continue
            keep[k] = v

        self.log("WS %s %s -> %s (%d bytes)" % (method, path, status, len(data)))

        # SEE ALSO: _handle_streaming below, used for /api/download, which
        # never buffers the whole file.

        # 大响应走二进制帧，避免 base64 膨胀。
        # 必须再发一个 end 标记，否则客户端无法知道二进制流何时结束。
        if len(data) > 64 * 1024:
            self.send_json({
                "id": req_id, "status": status, "headers": keep,
                "binary": True, "length": len(data),
            })
            view = memoryview(data)
            step = 512 * 1024
            for off in range(0, len(data), step):
                self.send_binary_chunk(bytes(view[off:off + step]))
            self.send_json({"id": req_id, "end": True})
        else:
            self.send_json({
                "id": req_id, "status": status, "headers": keep,
                "body": base64.b64encode(data).decode("ascii"),
                "binary": False,
            })


# ------------------------------------------------------------ 接入 HTTP
def try_upgrade(handler, local_port: int, log=None, timeout: float = 180.0) -> bool:
    """在 BaseHTTPRequestHandler 里尝试把当前连接升级为 WebSocket。

    成功返回 True（连接已被接管，调用方不要再写响应）。
    不是 WebSocket 请求返回 False（调用方按普通 HTTP 处理）。
    """
    if not is_websocket_request(handler.headers):
        return False

    try:
        handler.wfile.write(handshake_response(handler.headers))
        handler.wfile.flush()
    except Exception as exc:
        if log:
            log("WS 握手写入失败: %r" % (exc,))
        return False

    # 这条连接不再走 HTTP 语义
    try:
        handler.close_connection = True
    except Exception:
        pass

    base_url = "http://127.0.0.1:%d" % local_port
    tunnel = WSTunnel(handler.connection, base_url, log=log, timeout=timeout)
    if log:
        log("WS 隧道已建立 (%s)" % (handler.client_address,))
    tunnel.serve_forever()
    if log:
        log("WS 隧道已关闭 (%s)" % (handler.client_address,))
    return True
