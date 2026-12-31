#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""C 端中继（B 端专用，标准库实现）
==================================

A 端只能连 B 端；要让 A 端用上 C 端，B 端做两件事：

1. **设备登记**：A 端输入 C 端的 IP/端口，B 端先用普通 HTTP
   ``GET /api/info`` 探测，确认对面确实是 FileBridge，再记到
   ``FileBridge-devices.json``。
2. **WebSocket 代理**：A 端连 ``ws://B:8070/ws?device=<id>``，B 端先与 C 端
   建立一条真正的 WebSocket 连接（``ws://C:8071/ws``），再把两边的字节
   原样对拷。

这样 A 端看到的 C 端就是“另一个 FileBridge”，下载、上传、剪贴板、
在 C 上打开文件等全部沿用同一套协议，B 端不需要理解任何业务帧。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import select
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_HEAD = 64 * 1024
DEFAULT_PROBE_TIMEOUT = 4.0


class ProxyError(Exception):
    """C 端连接/握手失败。"""


def compute_accept(key: str) -> str:
    return base64.b64encode(
        hashlib.sha1((key + GUID).encode("ascii")).digest()
    ).decode("ascii")


def normalize_host(host: str) -> str:
    host = str(host or "").strip()
    # Accept a pasted URL too: http://192.168.1.5:8071/
    host = re.sub(r"^[a-zA-Z]+://", "", host)
    host = host.split("/")[0]
    if host.startswith("[") and "]" in host:  # [::1]:8070
        host = host[1:host.index("]")]
    elif host.count(":") == 1:
        host = host.split(":")[0]
    return host.strip()


def http_base(host: str, port: int) -> str:
    h = host
    if ":" in h and not h.startswith("["):
        h = "[" + h + "]"
    return "http://%s:%d" % (h, int(port))


def http_get_json(host: str, port: int, path: str,
                  params: dict | None = None,
                  timeout: float = DEFAULT_PROBE_TIMEOUT) -> dict:
    url = http_base(host, port) + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Cache-Control": "no-store"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", "replace")
        except Exception:
            pass
        raise ProxyError("C 端返回 HTTP %d %s" % (exc.code, detail[:200]))
    except (urllib.error.URLError, OSError) as exc:
        raise ProxyError("无法连接 C 端: %s" % (exc,))
    try:
        return json.loads(raw.decode("utf-8", "replace") or "{}")
    except ValueError:
        raise ProxyError("C 端返回的不是 JSON")


def probe(host: str, port: int, timeout: float = DEFAULT_PROBE_TIMEOUT) -> dict:
    """确认 host:port 上跑的是 FileBridge；返回它的 /api/info。"""
    info = http_get_json(host, port, "/api/info", {"_t": int(time.time())},
                         timeout=timeout)
    if not isinstance(info, dict) or not info.get("ok"):
        raise ProxyError("目标不是 FileBridge 服务")
    if str(info.get("app") or "") != "FileBridge":
        raise ProxyError("目标不是 FileBridge 服务（app=%r）" % (info.get("app"),))
    return info


def ws_connect(host: str, port: int, path: str = "/ws",
               timeout: float = 6.0) -> socket.socket:
    """以客户端身份与 C 端完成 WebSocket 握手，返回裸 socket。

    之后的帧由两端原样转发：A 端发来的每一帧本来就是“客户端 -> 服务端”
    的掩码帧，C 端会照常解析；C 端回的帧是“服务端 -> 客户端”的非掩码帧，
    A 端也照常解析。B 端不需要解码任何一帧。
    """
    sock = socket.create_connection((host, int(port)), timeout=timeout)
    try:
        sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_hdr = host
        if ":" in host and not host.startswith("["):
            host_hdr = "[" + host + "]"
        req = (
            "GET %s HTTP/1.1\r\n"
            "Host: %s:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n"
        ) % (path, host_hdr, int(port), key)
        sock.sendall(req.encode("ascii"))

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise ProxyError("C 端在握手阶段关闭了连接")
            buf += chunk
            if len(buf) > MAX_HEAD:
                raise ProxyError("C 端握手响应头过大")

        head, _, rest = buf.partition(b"\r\n\r\n")
        lines = head.decode("iso-8859-1", "replace").split("\r\n")
        status = lines[0] if lines else ""
        if " 101 " not in (status + " "):
            raise ProxyError("C 端拒绝了 WebSocket 升级: %s" % status[:120])
        headers = {}
        for line in lines[1:]:
            k, _, v = line.partition(":")
            if k:
                headers[k.strip().lower()] = v.strip()
        if headers.get("sec-websocket-accept") != compute_accept(key):
            raise ProxyError("C 端握手校验失败（Accept 不匹配）")
        if rest:
            raise ProxyError("C 端握手响应后带有意外数据")
        sock.settimeout(None)
        return sock
    except Exception:
        try:
            sock.close()
        except OSError:
            pass
        raise


def pump(a: socket.socket, b: socket.socket, log=None,
         idle_timeout: float = 60.0) -> None:
    """双向原样转发，直到任意一端关闭。"""
    sockets = [a, b]
    try:
        while True:
            try:
                ready, _, _ = select.select(sockets, [], [], idle_timeout)
            except (OSError, ValueError):
                break
            if not ready:
                # No traffic. Do not close: an open page may legitimately sit
                # idle for a long time; WebSocket pings are forwarded as data.
                continue
            for src in ready:
                try:
                    data = src.recv(65536)
                except (ConnectionResetError, ConnectionAbortedError, OSError):
                    data = None
                if not data:
                    return
                dst = b if src is a else a
                try:
                    dst.sendall(data)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return
    finally:
        for s in sockets:
            try:
                s.close()
            except OSError:
                pass
        if log:
            log("C 端代理连接已关闭")


def safe_printable(text: str) -> str:
    return re.sub(r"[\x00-\x1f]", " ", str(text or ""))


class DeviceRegistry:
    """C 端设备列表，持久化到 JSON，供 A 端切换与代理使用。"""

    def __init__(self, path, log=None):
        self.path = path
        self.log = log or (lambda *_a, **_k: None)
        self.lock = threading.RLock()
        self.devices = {}
        self.load()

    # ---- persistence
    def load(self) -> None:
        try:
            if not self.path.exists():
                return
            raw = json.loads(self.path.read_text(encoding="utf-8-sig"))
            items = raw.get("devices") if isinstance(raw, dict) else raw
            if not isinstance(items, list):
                return
            for item in items:
                if not isinstance(item, dict):
                    continue
                host = normalize_host(item.get("host"))
                try:
                    port = int(item.get("port"))
                except (TypeError, ValueError):
                    continue
                if not host or not 0 < port < 65536:
                    continue
                cid = str(item.get("id") or "").strip() or self.make_id(host, port)
                self.devices[cid.lower()] = {
                    "id": self.make_id(host, port),
                    "host": host,
                    "port": port,
                    "name": str(item.get("name") or cid)[:80],
                    "version": str(item.get("version") or ""),
                    "last_ok": str(item.get("last_ok") or ""),
                    "added": str(item.get("added") or ""),
                }
        except Exception as exc:
            self.log("读取 C 端设备列表失败: %r" % (exc,))
            self.devices = {}

    def save(self) -> None:
        with self.lock:
            data = {"devices": list(self.devices.values())}
            try:
                tmp = self.path.with_name(self.path.name + ".tmp")
                tmp.write_text(
                    json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
                os.replace(tmp, self.path)
            except OSError as exc:
                self.log("保存 C 端设备列表失败: %r" % (exc,))

    # ---- queries
    @staticmethod
    def make_id(host: str, port: int) -> str:
        return "%s:%d" % (normalize_host(host).lower(), int(port))

    def list(self) -> list[dict]:
        with self.lock:
            # Keep the order in which the devices were registered: the A end
            # numbers C machines by this order ("C 端 1", "C 端 2", ...), and
            # devices already present in an old FileBridge-devices.json keep
            # their original added/insertion order.  sorting by name here
            # would shuffle the numbering whenever a custom name is changed.
            items = [dict(v) for v in self.devices.values()]
            return sorted(items, key=lambda d: str(d.get("added") or ""))

    def get(self, cid: str) -> dict | None:
        key = str(cid or "").strip().lower()
        with self.lock:
            rec = self.devices.get(key)
            return dict(rec) if rec else None

    # ---- mutations
    def add(self, host: str, port: int, name: str = "") -> dict:
        host = normalize_host(host)
        try:
            port = int(port)
        except (TypeError, ValueError):
            raise ValueError("端口必须是数字")
        if not host:
            raise ValueError("请填写 C 端 IP 或主机名")
        if not 0 < port < 65536:
            raise ValueError("端口超出范围（1-65535）")
        if len(host) > 253:
            raise ValueError("主机名过长")

        try:
            info = probe(host, port)
        except ProxyError as exc:
            raise ValueError(str(exc))
        cid = self.make_id(host, port)
        cname = str(name or "").strip()
        if not cname:
            cname = str(info.get("device_name") or info.get("hostname") or cid)
        record = {
            "id": cid,
            "host": host,
            "port": port,
            "name": cname[:80],
            "version": str(info.get("version") or ""),
            "last_ok": time.strftime("%Y-%m-%d %H:%M:%S"),
            "added": time.strftime("%Y-%m-%d %H:%M:%S"),
        }
        with self.lock:
            old = self.devices.get(cid.lower())
            if old and old.get("added"):
                record["added"] = old["added"]
            self.devices[cid.lower()] = record
        self.save()
        self.log("登记 C 端 %s (%s:%d)" % (record["name"], host, port))
        return record

    def remove(self, cid: str) -> bool:
        key = str(cid or "").strip().lower()
        with self.lock:
            existed = self.devices.pop(key, None) is not None
        if existed:
            self.save()
            self.log("移除 C 端 %s" % cid)
        return existed

    def touch(self, cid: str) -> dict:
        rec = self.get(cid)
        if not rec:
            raise ValueError("未知的 C 端设备")
        try:
            info = probe(rec["host"], rec["port"])
        except ProxyError as exc:
            raise ValueError(str(exc))
        with self.lock:
            live = self.devices.get(cid.lower())
            if live:
                live["last_ok"] = time.strftime("%Y-%m-%d %H:%M:%S")
                live["version"] = str(info.get("version") or live.get("version") or "")
                # Keep the name the user chose; only new registrations take
                # the name advertised by the C machine.
                rec = dict(live)
        self.save()
        return {"device": rec, "info": info}
