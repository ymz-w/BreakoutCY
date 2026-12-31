#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the WS tunnel streams large downloads instead of buffering them.

The user reported that a ~1GB video would not open. The cause was that the
tunnel read the ENTIRE file into memory before sending any of it.

This downloads a large file over the real tunnel and records the B-side
process's peak working set, so "it streams now" is a measurement rather than
a claim.

Run the server first, then:  python test_stream.py
"""
import json
import os
import socket
import struct
import subprocess
import sys
import base64
import time
from pathlib import Path

HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = int(os.environ.get("FB_PORT", "8070"))
BIG = Path(__file__).resolve().parent / "test-office" / "big.bin"

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


# ------------------------------------------------------------ WS plumbing
def ws_connect(host, port, timeout=60):
    s = socket.create_connection((host, port), timeout=timeout)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        "GET /ws HTTP/1.1\r\n"
        "Host: %s:%d\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ) % (host, port, key)
    s.sendall(req.encode())
    # Read the handshake response headers.
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = s.recv(4096)
        if not chunk:
            raise RuntimeError("handshake closed")
        buf += chunk
    if b"101" not in buf.split(b"\r\n")[0]:
        raise RuntimeError("handshake failed: " + buf[:120].decode("latin1"))
    return s


def send_text(s, text):
    payload = text.encode("utf-8")
    header = bytearray([0x81])
    n = len(payload)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack("!H", n)
    else:
        header.append(0x80 | 127)
        header += struct.pack("!Q", n)
    mask = os.urandom(4)
    header += mask
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    s.sendall(bytes(header) + masked)


def recv_frame(s):
    """Return (opcode, payload_bytes)."""
    def readn(n):
        out = b""
        while len(out) < n:
            c = s.recv(n - len(out))
            if not c:
                raise RuntimeError("closed")
            out += c
        return out

    b0, b1 = readn(2)
    opcode = b0 & 0x0F
    length = b1 & 0x7F
    if length == 126:
        length = struct.unpack("!H", readn(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", readn(8))[0]
    return opcode, readn(length) if length else b""


def b_pid():
    """PID of the process listening on the FileBridge port."""
    out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True).stdout
    for line in out.splitlines():
        if "LISTENING" in line and (":%d" % PORT) in line:
            return int(line.split()[-1])
    return None


def peak_mem_mb(pid):
    """Peak working set of the process, in MB."""
    ps = (
        "$p = Get-Process -Id %d -ErrorAction SilentlyContinue;"
        "if ($p) { [math]::Round($p.PeakWorkingSet64/1MB,1) }" % pid
    )
    out = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                         capture_output=True, text=True).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return None


def ensure_fixture(mb=300):
    """Create the large fixture if it is absent, so the test is self-contained.

    It is deleted after a successful run to keep the workspace small.
    """
    BIG.parent.mkdir(parents=True, exist_ok=True)
    if BIG.is_file() and BIG.stat().st_size == mb * 1024 * 1024:
        return True
    print("creating fixture: %d MB ..." % mb)
    block = b"\0" * (1024 * 1024)
    with open(BIG, "wb") as f:
        for _ in range(mb):
            f.write(block)
    return BIG.is_file()


def main():
    if not ensure_fixture():
        print("could not create fixture: %s" % BIG)
        return 1
    size = BIG.stat().st_size
    print("fixture: %.1f MB" % (size / 1048576.0))

    pid = b_pid()
    print("server pid: %s" % pid)
    before = peak_mem_mb(pid) if pid else None
    print("peak WS before: %s MB" % before)

    s = ws_connect(HOST, PORT)
    # URL-encode the path so Windows backslashes and spaces survive.
    from urllib.parse import quote
    send_text(s, json.dumps({
        "id": 1, "method": "GET",
        "path": "/api/download?path=" + quote(str(BIG)),
        "headers": {},
    }))

    # Read frames: expect a binary header, then chunks, then {end:true}.
    header = None
    received = 0
    chunks = 0
    t0 = time.time()
    while True:
        opcode, payload = recv_frame(s)
        if opcode == 0x1:                      # text
            msg = json.loads(payload.decode("utf-8"))
            if msg.get("error"):
                check("stream completed without error", False, msg["error"])
                break
            if msg.get("binary"):
                header = msg
            if msg.get("end"):
                break
        elif opcode == 0x2:                    # binary
            received += len(payload)
            chunks += 1
        elif opcode == 0x8:
            break
    elapsed = time.time() - t0
    s.close()

    check("binary header received", header is not None)
    if header:
        check("header declares the real length",
              header.get("length") == size,
              "%s vs %s" % (header.get("length"), size))
        check("header keeps content-disposition",
              any(k.lower() == "content-disposition" for k in (header.get("headers") or {})),
              str(list((header.get("headers") or {}).keys())))
        check("header does NOT leak content-length",
              not any(k.lower() == "content-length" for k in (header.get("headers") or {})))

    check("all bytes arrived", received == size, "%d / %d" % (received, size))
    check("arrived in many chunks (streamed)", chunks > 5, "chunks=%d" % chunks)
    print("       %.1f MB in %d chunks, %.1fs (%.0f MB/s)"
          % (received / 1048576.0, chunks, elapsed,
             (received / 1048576.0) / max(elapsed, 1e-6)))

    after = peak_mem_mb(pid) if pid else None
    print("peak WS after: %s MB" % after)

    # The decisive assertion: a 300MB stream must NOT cost 300MB of B-side RSS.
    if before is not None and after is not None:
        growth = after - before
        print("       server peak growth: %.1f MB" % growth)
        check("server did NOT buffer the whole file (growth << file size)",
              growth < size / 1048576.0 * 0.5,
              "grew %.1f MB for a %.1f MB file" % (growth, size / 1048576.0))

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    # Keep the workspace small; the fixture is regenerated on the next run.
    if not failed:
        try:
            BIG.unlink()
            print("(fixture removed)")
        except OSError:
            pass
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
