#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end test for the B hub: C relay, native open, B<->C transfer.

Everything runs in-process on 127.0.0.1 with ephemeral ports, so the test
needs no running service and never touches the real 8070/8071 instances.

Run:  python test_hub.py
"""
import base64
import importlib.util
import json
import os
import shutil
import socket
import struct
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
PC_B = HERE.parent / "server-B"
sys.path.insert(0, str(PC_B))

import ws_tunnel  # noqa: E402  (server-B is on sys.path)
import cproxy  # noqa: E402

# The server is a .pyw; load it by path under a plain module name.
_spec = importlib.util.spec_from_file_location("fb_server", str(PC_B / "FileBridge-Server.pyw"))
fb_server = importlib.util.module_from_spec(_spec)
sys.modules["fb_server"] = fb_server
_spec.loader.exec_module(fb_server)

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name +
          (("  -- " + str(detail)) if detail else ""))


# --------------------------------------------------------------- HTTP helper
def call(base, method, path, payload=None, raw=None, ctype="application/json"):
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
    elif raw is not None:
        data = raw
    req = urllib.request.Request(base + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read()
            return resp.status, body
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def call_json(base, method, path, payload=None):
    status, body = call(base, method, path, payload)
    try:
        return status, json.loads(body.decode("utf-8", "replace") or "{}")
    except ValueError:
        return status, {"raw": body[:200]}


def wait_job(base, job_id, timeout=30.0):
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        _, body = call_json(base, "GET", "/api/transfer/status?id=" + job_id)
        last = body.get("job") or {}
        if last.get("state") not in ("queued", "running"):
            return last
        time.sleep(0.15)
    return last


# ------------------------------------------------------------ WS client bits
def ws_handshake(host, port, path):
    sock = socket.create_connection((host, port), timeout=10)
    sock.settimeout(20)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    req = (
        "GET %s HTTP/1.1\r\n"
        "Host: %s:%d\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ) % (path, host, port, key)
    sock.sendall(req.encode("ascii"))
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise AssertionError("WS 握手时连接被关闭")
        buf += chunk
    head, _, _rest = buf.partition(b"\r\n\r\n")
    lines = head.decode("iso-8859-1").split("\r\n")
    if " 101 " not in (lines[0] + " "):
        raise AssertionError("WS 握手失败: " + lines[0])
    headers = {}
    for line in lines[1:]:
        k, _, v = line.partition(":")
        headers[k.strip().lower()] = v.strip()
    if headers.get("sec-websocket-accept") != ws_tunnel.compute_accept(key):
        raise AssertionError("WS Accept 不匹配")
    return sock


def encode_client_frame(payload: bytes, opcode: int = 1) -> bytes:
    header = bytearray([0x80 | opcode])
    n = len(payload)
    mask = os.urandom(4)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", n))
    header.extend(mask)
    masked = bytes(payload[i] ^ mask[i % 4] for i in range(n))
    return bytes(header) + masked


def ws_read(sock):
    opcode, payload = ws_tunnel.read_frame(sock)
    if opcode == ws_tunnel.OP_CLOSE:
        raise AssertionError("WS 被关闭")
    if opcode != ws_tunnel.OP_TEXT:
        raise AssertionError("期望 JSON 帧，收到 opcode=%d" % opcode)
    msg = json.loads(payload.decode("utf-8"))
    if msg.get("error"):
        raise AssertionError(msg["error"])
    if msg.get("binary"):
        total = int(msg.get("length") or 0)
        chunks = []
        got = 0
        while True:
            op2, p2 = ws_tunnel.read_frame(sock)
            if op2 == ws_tunnel.OP_TEXT:
                end = json.loads(p2.decode("utf-8"))
                if end.get("end"):
                    break
                continue
            chunks.append(p2)
            got += len(p2)
        data = b"".join(chunks)
        if total and len(data) != total:
            raise AssertionError("二进制长度不符: %d != %d" % (len(data), total))
        return msg, data
    body = msg.get("body")
    return msg, (base64.b64decode(body) if body else b"")


def ws_request(sock, rid, method, path, body=None):
    payload = {"id": rid, "method": method, "path": path}
    if body is not None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        payload["body"] = base64.b64encode(raw).decode("ascii")
        payload["headers"] = {"Content-Type": "application/json"}
    sock.sendall(encode_client_frame(json.dumps(payload, ensure_ascii=False).encode("utf-8")))
    return ws_read(sock)


# --------------------------------------------------------------- test fixture
def start_server(role, name, tag, tmp_root):
    cfg = {
        "listen_host": "127.0.0.1",
        "listen_port": 0,
        "allow_delete": True,
        "allow_open": True,
        "device_name": name,
        "role": role,
        "open_dry_run": True,
        "_devices_file": str(tmp_root / (tag + "-devices.json")),
    }
    srv = fb_server.Server(("127.0.0.1", 0), fb_server.Handler, cfg)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, srv.server_address[1]


def main():
    tmp_root = Path(tempfile.mkdtemp(prefix="fb-hub-"))
    bdir = tmp_root / "b-files"
    cdir = tmp_root / "c-files"
    bdir.mkdir()
    cdir.mkdir()
    (bdir / "from-b.txt").write_text("hello from B", encoding="utf-8")
    big = cdir / "big.bin"
    big.write_bytes(bytes(range(256)) * 12000)  # ~3 MB
    (cdir / "from-c.txt").write_text("hello from C", encoding="utf-8")

    cb = cc = None
    try:
        cc, cport = start_server("c", "TestC", "c", tmp_root)
        cb, bport = start_server("b", "TestB", "b", tmp_root)
        B = "http://127.0.0.1:%d" % bport
        C = "http://127.0.0.1:%d" % cport

        # ---- device registry
        order_path = tmp_root / "order-devices.json"
        order_path.write_text(json.dumps({"devices": [
            {"id": "10.0.0.2:8071", "host": "10.0.0.2", "port": 8071,
             "name": "Z 设备", "added": "2026-01-01 10:00:00"},
            {"id": "10.0.0.1:8071", "host": "10.0.0.1", "port": 8071,
             "name": "A 设备", "added": "2026-01-02 10:00:00"},
        ]}, ensure_ascii=False), encoding="utf-8")
        order_reg = cproxy.DeviceRegistry(order_path)
        order = [d["id"] for d in order_reg.list()]
        check("C 列表按连接时间（added）排序，而不是按名称",
              order == ["10.0.0.2:8071", "10.0.0.1:8071"], order)

        status, body = call_json(B, "POST", "/api/c/add",
                                 {"host": "127.0.0.1", "port": cport, "name": "客厅"})
        dev = body.get("device") or {}
        cid = dev.get("id", "")
        check("B 能探测并登记 C", status == 200 and cid == "127.0.0.1:%d" % cport,
              body)
        check("C 的显示名来自 A 端的命名", dev.get("name") == "客厅", dev)
        status, body = call_json(B, "GET", "/api/c/list")
        check("C 列表包含刚登记的设备",
              status == 200 and len(body.get("devices") or []) == 1, body)
        status, body = call_json(B, "POST", "/api/c/ping", {"id": cid})
        check("测试 C 端可用且保留自定义名称",
              status == 200 and (body.get("device") or {}).get("name") == "客厅",
              body)

        # ---- WebSocket proxy to C
        dev_q = urllib.parse.quote(cid, safe="")
        ws = ws_handshake("127.0.0.1", bport, "/ws?device=" + dev_q)
        try:
            msg, raw = ws_request(ws, 1, "GET", "/api/info")
            info = json.loads(raw.decode("utf-8"))
            check("A 经 B 拿到的 /api/info 来自 C",
                  info.get("device_name") == "TestC", info.get("device_name"))

            msg, raw = ws_request(ws, 2, "GET",
                                  "/api/list?path=" + urllib.parse.quote(str(cdir)))
            listing = json.loads(raw.decode("utf-8"))
            names = [e["name"] for e in listing.get("entries") or []]
            check("A 经 B 能列 C 的目录", "big.bin" in names and "from-c.txt" in names,
                  names)

            msg, data = ws_request(ws, 3, "GET",
                                   "/api/download?path=" + urllib.parse.quote(str(big)))
            check("A 经 B 下载 C 的大文件（二进制帧）", data == big.read_bytes(),
                  "%d bytes" % len(data))

            upload = b"uploaded through B"
            # PUT body must be raw base64 in the request frame, not JSON-wrapped.
            payload = {
                "id": 5, "method": "PUT",
                "path": "/api/upload?path=%s&name=%s&overwrite=0" % (
                    urllib.parse.quote(str(cdir)), urllib.parse.quote("up.txt")),
                "headers": {"Content-Type": "application/octet-stream"},
                "body": base64.b64encode(upload).decode("ascii"),
            }
            ws.sendall(encode_client_frame(
                json.dumps(payload, ensure_ascii=False).encode("utf-8")))
            msg, raw = ws_read(ws)
            up = json.loads(raw.decode("utf-8"))
            check("A 经 B 上传到 C", up.get("ok") and (cdir / "up.txt").read_bytes() == upload,
                  up)

            # Native open on C (dry-run so no window is launched).
            msg, raw = ws_request(ws, 6, "POST", "/api/open",
                                  body={"path": str(cdir / "from-c.txt")})
            opened = json.loads(raw.decode("utf-8"))
            check("在 C 上打开文件（dry-run）", opened.get("ok") and opened.get("dry_run"),
                  opened)

            # Clipboard endpoint is per machine; both must answer.
            msg, raw = ws_request(ws, 7, "GET", "/api/clipboard")
            check("C 的剪贴板接口可用", b'"ok"' in raw and b'"text"' in raw)
        finally:
            try:
                ws.close()
            except OSError:
                pass

        # ---- unknown C: the proxy must refuse before upgrading
        try:
            ws_handshake("127.0.0.1", bport, "/ws?device=nope")
            check("未知 C 端会被拒绝", False)
        except AssertionError as exc:
            check("未知 C 端会被拒绝", "404" in str(exc) or "失败" in str(exc), exc)

        # ---- B -> C transfer
        status, body = call_json(B, "POST", "/api/transfer", {
            "from": "b", "to": "c", "toId": cid,
            "paths": [str(bdir / "from-b.txt")], "toDir": str(cdir),
        })
        job = wait_job(B, (body.get("job") or {}).get("id", ""))
        check("B -> C 传输完成", job.get("state") == "done" and job.get("failed") == 0,
              job)
        check("B -> C 文件内容正确",
              (cdir / "from-b.txt").read_text(encoding="utf-8") == "hello from B")

        # Same name again: must auto-rename, not overwrite.
        status, body = call_json(B, "POST", "/api/transfer", {
            "from": "b", "to": "c", "toId": cid,
            "paths": [str(bdir / "from-b.txt")], "toDir": str(cdir),
        })
        job = wait_job(B, (body.get("job") or {}).get("id", ""))
        check("重名传输自动改名", job.get("state") == "done" and
              (cdir / "from-b (1).txt").exists(), job)

        # ---- C -> B transfer
        status, body = call_json(B, "POST", "/api/transfer", {
            "from": "c", "fromId": cid, "to": "b",
            "paths": [str(cdir / "from-c.txt")], "toDir": str(bdir),
        })
        job = wait_job(B, (body.get("job") or {}).get("id", ""))
        check("C -> B 传输完成", job.get("state") == "done" and job.get("failed") == 0,
              job)
        check("C -> B 文件内容正确",
              (bdir / "from-c.txt").read_text(encoding="utf-8") == "hello from C")

        # ---- folder transfer keeps its shape
        sub = bdir / "folder"
        sub.mkdir()
        (sub / "inner.txt").write_text("inner", encoding="utf-8")
        status, body = call_json(B, "POST", "/api/transfer", {
            "from": "b", "to": "c", "toId": cid,
            "paths": [str(sub)], "toDir": str(cdir),
        })
        job = wait_job(B, (body.get("job") or {}).get("id", ""))
        check("文件夹递归传输", job.get("state") == "done" and
              (cdir / "folder" / "inner.txt").read_text(encoding="utf-8") == "inner",
              job)

        # ---- remove
        status, body = call_json(B, "POST", "/api/c/remove", {"id": cid})
        check("移除 C 端", status == 200 and body.get("removed") is True, body)

        # ------------------------------------------------------------ summary
        failed = [r for r in results if not r[1]]
        print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
        return 1 if failed else 0
    finally:
        for srv in (cb, cc):
            if srv is not None:
                try:
                    srv.shutdown()
                    srv.server_close()
                except Exception:
                    pass
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
