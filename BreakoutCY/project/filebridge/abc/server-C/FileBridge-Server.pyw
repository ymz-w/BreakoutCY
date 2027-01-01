#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""FileBridge server (B 端 / C 端通用).

A dependency-free HTTP/JSON file manager and clipboard bridge for Windows.
Runs silently with pythonw.exe (no console window).

The same program runs on the B machine (the hub the phone connects to) and on
a C machine (a second PC that the phone reaches *through* B).  The role only
changes defaults (port, display name); every endpoint is available on both so
a C machine behaves exactly like a B machine to the phone.

Endpoints (all CORS enabled):
  GET  /api/info
  GET  /api/stat?path=...
  GET  /api/list?path=C:\Users
  GET  /api/download?path=...&inline=1        (supports HTTP Range)
  HEAD /api/download?path=...
  PUT  /api/upload?path=<dir>&name=<file>&overwrite=1   (raw request body)
  POST /api/mkdir      {"path": "...", "name": "..."}
  POST /api/newfile    {"path": "...", "name": "...", "content": "..."}
  POST /api/rename     {"path": "...", "name": "..."}
  POST /api/move       {"paths": ["..."], "to": "<dir>", "name": "<optional>"}
  POST /api/delete     {"paths": ["...", "..."]}
  GET  /api/read?path=...
  POST /api/write      {"path": "...", "text": "..."}
  GET  /api/clipboard
  POST /api/clipboard  {"text": "..."}
  POST /api/open       {"path": "..."}        (open on THIS PC, like a double-click)

B-side only (hub features):
  GET  /api/c/list                            linked C machines
  POST /api/c/add      {"host": "...", "port": 8071, "name": "..."}
  POST /api/c/remove   {"id": "host:port"}
  POST /api/c/ping     {"id": "host:port"}
  POST /api/transfer   {"from": "b"|"c", "fromId": "...", "to": ..., "paths": [...],
                        "toDir": "...", "move": false}
  GET  /api/transfer/status?id=...
  POST /api/transfer/cancel {"id": "..."}
  GET  /ws?device=<id>                        WebSocket proxy to a C machine

The A side is a pure file:// static application; it stores downloaded files
in IndexedDB and can work fully offline afterwards.
"""

from __future__ import annotations

import ctypes
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import uuid
from ctypes import wintypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

# WebSocket tunnel: lets the tablet reach this server over ws:// when the
# browser blocks file:// -> private-IP fetch. Purely additive - if the module
# is missing the HTTP service still works exactly as before.
try:
    import ws_tunnel
except Exception:  # pragma: no cover - defensive
    ws_tunnel = None

try:
    import cproxy
except Exception:  # pragma: no cover - defensive
    cproxy = None

try:
    import transfer
except Exception:  # pragma: no cover - defensive
    transfer = None

BASE = Path(__file__).resolve().parent


def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name)
    return Path(raw) if raw else default


CONFIG_FILE = _env_path("FB_CONFIG", BASE / "FileBridge-server.json")
LOG_FILE = _env_path("FB_LOG", BASE / "FileBridge-Server.log")
STATUS_FILE = _env_path("FB_STATUS", BASE / "FileBridge-server.status.json")
DEVICES_FILE = _env_path("FB_DEVICES", BASE / "FileBridge-devices.json")
VERSION = "2.0"

DEFAULT_CONFIG = {
    "listen_host": "0.0.0.0",
    "listen_port": 8070,
    "allow_delete": True,
    "allow_open": True,
    "device_name": "",
    "role": "b",
}

ERROR_ALREADY_EXISTS = 183
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0042
# Cap for /api/read and /api/write: the editor loads whole files into memory.
MAX_EDIT_BYTES = 4 * 1024 * 1024

_log_handle = None
_clipboard_lock = threading.Lock()


# 64-bit safe Win32 signatures: without these ctypes truncates HANDLEs to
# 32-bit ints and clipboard access silently corrupts.
def _configure_win32() -> None:
    if os.name != "nt":
        return
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    user32.OpenClipboard.argtypes = [ctypes.c_void_p]
    user32.OpenClipboard.restype = ctypes.c_bool
    user32.CloseClipboard.restype = ctypes.c_bool
    user32.EmptyClipboard.restype = ctypes.c_bool
    user32.GetClipboardData.argtypes = [ctypes.c_uint]
    user32.GetClipboardData.restype = ctypes.c_void_p
    user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
    user32.SetClipboardData.restype = ctypes.c_void_p
    kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = ctypes.c_void_p
    kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
    kernel32.GlobalUnlock.restype = ctypes.c_bool
    kernel32.GlobalFree.argtypes = [ctypes.c_void_p]
    kernel32.GlobalFree.restype = ctypes.c_void_p


_configure_win32()


# --------------------------------------------------------------------- log
def open_log() -> None:
    global _log_handle
    try:
        if LOG_FILE.exists() and LOG_FILE.stat().st_size > 2 * 1024 * 1024:
            old = LOG_FILE.with_suffix(".log.1")
            try:
                if old.exists():
                    old.unlink()
                LOG_FILE.rename(old)
            except OSError:
                pass
        _log_handle = open(LOG_FILE, "a", encoding="utf-8", buffering=1)
    except OSError:
        _log_handle = None


def log(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {message}"
    try:
        if _log_handle is not None:
            _log_handle.write(line + "\n")
            _log_handle.flush()
    except Exception:
        pass


def redirect_std() -> None:
    if _log_handle is None:
        return
    if sys.stdout is None:
        sys.stdout = _log_handle
    if sys.stderr is None:
        sys.stderr = _log_handle


def load_config() -> dict:
    raw = dict(DEFAULT_CONFIG)
    if CONFIG_FILE.exists():
        try:
            # utf-8-sig tolerates a BOM, which Notepad and some editors add.
            loaded = json.loads(CONFIG_FILE.read_text(encoding="utf-8-sig"))
            if isinstance(loaded, dict):
                raw.update(loaded)
        except Exception as exc:
            log(f"config parse failed: {exc}")
    else:
        try:
            CONFIG_FILE.write_text(
                json.dumps(raw, ensure_ascii=False, indent=4) + "\n",
                encoding="utf-8",
            )
        except OSError:
            pass
    cfg = {}
    for key, default in DEFAULT_CONFIG.items():
        value = raw.get(key, default)
        if isinstance(default, bool):
            cfg[key] = bool(value)
        elif isinstance(default, int):
            try:
                cfg[key] = int(value)
            except (TypeError, ValueError):
                cfg[key] = default
        else:
            cfg[key] = str(value)
    # Optional extras (kept out of DEFAULT_CONFIG so the on-disk file stays
    # minimal, but honoured when present).
    cfg["open_dry_run"] = bool(raw.get("open_dry_run", False))
    return cfg


def device_label(cfg: dict) -> str:
    name = str(cfg.get("device_name") or "").strip()
    if name:
        return name[:80]
    try:
        return socket.gethostname() or "FileBridge"
    except Exception:
        return "FileBridge"


def single_instance(port: int):
    try:
        kernel32 = ctypes.windll.kernel32
        name = f"Local\\FileBridge-Server-{port}"
        handle = kernel32.CreateMutexW(None, False, name)
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            return None
        return handle
    except Exception:
        return True


def write_status(cfg: dict, state: str) -> None:
    try:
        STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
        STATUS_FILE.write_text(
            json.dumps(
                {
                    "app": "FileBridge-Server",
                    "version": VERSION,
                    "role": cfg.get("role", "b"),
                    "name": device_label(cfg),
                    "state": state,
                    "pid": os.getpid(),
                    "listen": f"{cfg['listen_host']}:{cfg['listen_port']}",
                    "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass


# --------------------------------------------------------------- clipboard
def _clipboard_open():
    user32 = ctypes.windll.user32
    for _ in range(12):
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.05)
    return False


def get_clipboard_text() -> str:
    with _clipboard_lock:
        ok = False
        try:
            if not _clipboard_open():
                return ""
            ok = True
            handle = ctypes.windll.user32.GetClipboardData(CF_UNICODETEXT)
            if not handle:
                return ""
            kernel32 = ctypes.windll.kernel32
            ptr = kernel32.GlobalLock(handle)
            if not ptr:
                return ""
            try:
                return ctypes.wstring_at(ptr)
            finally:
                kernel32.GlobalUnlock(handle)
        except Exception as exc:
            log(f"clipboard read failed: {exc}")
            return ""
        finally:
            if ok:
                try:
                    ctypes.windll.user32.CloseClipboard()
                except Exception:
                    pass


def set_clipboard_text(text: str) -> None:
    with _clipboard_lock:
        kernel32 = ctypes.windll.kernel32
        user32 = ctypes.windll.user32
        data = (text or "").encode("utf-16-le") + b"\x00\x00"
        if not _clipboard_open():
            raise RuntimeError("剪贴板被其他程序占用，请稍后重试")
        try:
            if not user32.EmptyClipboard():
                raise RuntimeError("无法清空剪贴板")
            handle = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
            if not handle:
                raise RuntimeError("无法分配剪贴板内存")
            ptr = kernel32.GlobalLock(handle)
            if not ptr:
                kernel32.GlobalFree(handle)
                raise RuntimeError("无法锁定剪贴板内存")
            try:
                ctypes.memmove(ptr, data, len(data))
            finally:
                kernel32.GlobalUnlock(handle)
            if not user32.SetClipboardData(CF_UNICODETEXT, handle):
                kernel32.GlobalFree(handle)
                raise RuntimeError("写入剪贴板失败")
            # Ownership of the HGLOBAL now belongs to the clipboard.
        finally:
            try:
                user32.CloseClipboard()
            except Exception:
                pass


# --------------------------------------------------------------- filesystem
def drives() -> list[str]:
    result = []
    try:
        mask = ctypes.windll.kernel32.GetLogicalDrives()
        for i in range(26):
            if mask & (1 << i):
                result.append(f"{chr(65 + i)}:\\")
    except Exception:
        pass
    return result


def quick_locations() -> list[dict]:
    home = Path.home()
    candidates = [
        ("主目录", home),
        ("桌面", home / "Desktop"),
        ("下载", home / "Downloads"),
        ("文档", home / "Documents"),
        ("图片", home / "Pictures"),
    ]
    out = []
    seen = set()
    for label, path in candidates:
        try:
            if path.exists() and str(path).lower() not in seen:
                seen.add(str(path).lower())
                out.append({"name": label, "path": str(path), "type": "dir"})
        except OSError:
            pass
    return out


SAFE_NAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_name(name: str) -> str:
    name = (name or "").strip()
    name = SAFE_NAME_RE.sub("_", name)
    # Windows forbids trailing dots/spaces, but leading dots are valid
    # (e.g. ".env", ".gitignore") and should be preserved.
    name = name.rstrip(" .")
    if not name or name in (".", ".."):
        raise ValueError("非法文件名")
    return name[:180]


def describe(path: Path, entry_type: str | None = None) -> dict:
    try:
        st = path.stat()
    except OSError:
        st = None
    is_dir = entry_type == "dir" or (entry_type is None and path.is_dir())
    name = path.name
    if not name and path.drive:
        name = path.drive + "\\"
    ext = "" if is_dir else path.suffix.lower().lstrip(".")
    mime = ""
    if not is_dir:
        mime = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
    return {
        "name": name or str(path),
        "path": str(path),
        "type": "dir" if is_dir else "file",
        "size": 0 if is_dir or st is None else st.st_size,
        "mtime": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime)) if st else "",
        "ext": ext,
        "mime": mime,
        "hidden": bool(name.startswith(".")) or bool(getattr(st, "st_file_attributes", 0) & 2),
    }


def list_dir(path_str: str) -> dict:
    path_str = (path_str or "").strip()
    if not path_str:
        entries = []
        for d in drives():
            p = Path(d)
            item = describe(p, "dir")
            item["name"] = d
            item["type"] = "drive"
            entries.append(item)
        quick = quick_locations()
        entries.extend(quick)
        return {
            "kind": "dir",
            "path": "",
            "parent": None,
            "entries": entries,
            "quick": quick,
            "drives": drives(),
        }

    p = Path(path_str)
    if not p.exists():
        raise FileNotFoundError(path_str)
    if p.is_file():
        return {"kind": "file", "path": str(p), "parent": str(p.parent),
                "entries": [describe(p)], "quick": []}

    entries = []
    try:
        children = list(p.iterdir())
    except PermissionError:
        raise
    for child in children:
        try:
            entries.append(describe(child))
        except OSError:
            continue
    entries.sort(key=lambda e: (0 if e["type"] != "file" else 1, e["name"].casefold()))
    parent = ""
    if p.parent != p:
        parent = str(p.parent)
    return {
        "kind": "dir",
        "path": str(p),
        "parent": parent,
        "entries": entries,
        "quick": quick_locations(),
    }


def search_dir(path_str: str, query: str, max_depth=3) -> dict:
    """Deep, read-only filename search below path_str.

    `max_depth` counts folder levels BELOW the starting folder:
      0 = only the entries currently listed, 1 = also direct subfolders, ...
    Folders whose own name matches are returned as well, so the A side can
    jump straight to them.  The walk is clamped (depth <= 20, at most 2000
    folders scanned and 500 hits), which keeps a deep search from locking the
    server or flooding the tablet when a broad keyword matches everything.
    """
    path_str = (path_str or "").strip()
    q = (query or "").strip().casefold()
    try:
        depth = int(max_depth)
    except (TypeError, ValueError):
        depth = 3
    depth = max(0, min(depth, 20))
    result = {
        "kind": "search",
        "path": path_str,
        "query": query or "",
        "depth": depth,
        "entries": [],
        "scannedDirs": 0,
        "truncated": False,
    }
    if not q:
        return result

    # At "This PC" only the drive / quick-location names are searchable.
    # Walking whole drives here would be an accidental full-disk scan.
    if not path_str:
        for item in list_dir("")["entries"]:
            if q in str(item.get("name") or "").casefold():
                item = dict(item)
                item["searchParent"] = ""
                result["entries"].append(item)
        return result

    root = Path(path_str)
    if not root.exists():
        raise FileNotFoundError(path_str)
    if root.is_file():
        if q in root.name.casefold():
            item = describe(root, "file")
            item["searchParent"] = str(root.parent)
            result["entries"].append(item)
        return result

    queue = [(root, 0)]
    visited = set()
    while queue:
        folder, level = queue.pop(0)
        real = os.path.normcase(os.path.realpath(str(folder)))
        if real in visited:
            continue
        visited.add(real)
        result["scannedDirs"] = len(visited)
        if len(visited) > 2000:
            result["truncated"] = True
            break
        try:
            children = list(folder.iterdir())
        except OSError:
            continue
        for child in children:
            try:
                entry = describe(child)
            except OSError:
                continue
            if q in str(entry.get("name") or "").casefold():
                hit = dict(entry)
                hit["searchParent"] = str(folder)
                result["entries"].append(hit)
                if len(result["entries"]) >= 500:
                    result["truncated"] = True
                    break
            if entry.get("type") == "dir" and level < depth:
                queue.append((child, level + 1))
        if result["truncated"]:
            break
    return result


# -------------------------------------------------------------------- http
class Handler(BaseHTTPRequestHandler):
    server_version = "FileBridge/" + VERSION
    protocol_version = "HTTP/1.1"

    # ---- helpers -----------------------------------------------------
    def log_message(self, fmt, *args):
        log("%s %s" % (self.address_string(), fmt % args))

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, X-Filename, X-Overwrite, Range",
        )
        self.send_header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Content-Disposition, Accept-Ranges",
        )
        # Chrome on Android blocks fetch() from file:// (Origin: null) to a
        # private LAN IP unless the preflight opts in with this header.  Without
        # it the request fails before it is ever sent, which the WebView reports
        # like a broken/404 endpoint.  AnoVNC and WebHeadless never hit this
        # because they speak plain WebSocket, which has no CORS preflight.
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")

    def _json(self, obj, status: int = 200, close: bool = False):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if close:
                # An error may happen before the request body was consumed
                # (large PUT).  Close so the unread bytes cannot be parsed
                # as a second HTTP request on this keep-alive connection.
                self.close_connection = True
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _err(self, status: int, message: str):
        self._json({"ok": False, "error": message}, status, close=True)

    def _query(self) -> dict:
        parsed = urlparse(self.path)
        return parse_qs(parsed.query)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 2 * 1024 * 1024:
            raise ValueError("请求体无效")
        body = self.rfile.read(length)
        data = json.loads(body.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("请求体必须是 JSON 对象")
        return data

    def _server_label(self) -> str:
        return device_label(self.server.cfg)

    # ---- C 端 WebSocket 代理 -----------------------------------------
    def _maybe_proxy_ws(self) -> bool:
        """If this is `ws://.../ws?device=<id>`, proxy the socket to that C.

        Returns True when the request was handled here.
        """
        if ws_tunnel is None or cproxy is None:
            return False
        if not ws_tunnel.is_websocket_request(self.headers):
            return False
        parsed = urlparse(self.path)
        if parsed.path.rstrip("/") != "/ws":
            return False
        qs = parse_qs(parsed.query)
        dev_id = str((qs.get("device") or [""])[0]).strip()
        if not dev_id:
            return False

        rec = self.server.devices.get(dev_id)
        if not rec:
            self._err(404, "未知的 C 端设备: %s" % dev_id)
            return True
        try:
            upstream = cproxy.ws_connect(rec["host"], rec["port"], "/ws", timeout=6.0)
        except Exception as exc:
            log("C 端代理连接失败 %s: %r" % (dev_id, exc))
            self._err(502, "无法连接 C 端「%s」: %s" % (rec.get("name") or dev_id, exc))
            return True
        try:
            self.wfile.write(ws_tunnel.handshake_response(self.headers))
            self.wfile.flush()
        except Exception as exc:
            log("C 端代理握手写回失败: %r" % (exc,))
            try:
                upstream.close()
            except OSError:
                pass
            return True

        try:
            self.close_connection = True
        except Exception:
            pass
        log("C 端代理已建立 %s (%s:%s)" % (
            rec.get("name") or dev_id, rec["host"], rec["port"]))
        try:
            cproxy.pump(self.connection, upstream, log)
        finally:
            log("C 端代理已断开 %s" % (rec.get("name") or dev_id,))
        return True

    # ---- HTTP verbs --------------------------------------------------
    def do_OPTIONS(self):
        try:
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        # The C proxy must run before the local tunnel: `?device=` means the
        # bytes belong to another machine.
        if self._maybe_proxy_ws():
            return
        # A WebSocket upgrade arrives as a GET with an Upgrade header; hand the
        # socket to the tunnel before any HTTP routing happens.
        if ws_tunnel is not None and ws_tunnel.try_upgrade(
                self, self.server.server_address[1], log=log, timeout=600):
            return
        try:
            path = urlparse(self.path).path
            qs = self._query()
            if path in ("/", "/api", "/api/info", "/api/health", "/api/ping"):
                role = str(self.server.cfg.get("role") or "b")
                self._json(
                    {
                        "ok": True,
                        "app": "FileBridge",
                        "version": VERSION,
                        "role": role,
                        "device_name": self._server_label(),
                        "hostname": socket.gethostname(),
                        "drives": drives(),
                        "home": str(Path.home()),
                        "quick": quick_locations(),
                        "features": [
                            "open", "stat", "clipboard", "transfer", "c-proxy",
                            "batch-delete", "deep-search",
                        ],
                        "endpoints": [
                            "/api/list", "/api/stat", "/api/download", "/api/upload",
                            "/api/mkdir", "/api/newfile", "/api/rename", "/api/move",
                            "/api/delete", "/api/read", "/api/write", "/api/clipboard",
                            "/api/open", "/api/c/list", "/api/transfer", "/api/search",
                        ],
                    }
                )
                return
            if path.rstrip("/") == "/favicon.ico":
                # Browsers probe this automatically; answering 204 keeps the
                # log free of confusing 404 noise while diagnosing A's link.
                self.send_response(204)
                self._cors()
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path == "/api/list":
                self._json({"ok": True, **list_dir(qs.get("path", [""])[0])})
                return
            if path == "/api/search":
                self._json({"ok": True, **search_dir(
                    qs.get("path", [""])[0],
                    qs.get("q", [""])[0],
                    qs.get("depth", ["3"])[0],
                )})
                return
            if path == "/api/stat":
                raw = (qs.get("path") or [""])[0]
                if not raw:
                    raise ValueError("缺少 path 参数")
                p = Path(raw)
                if not p.exists():
                    raise FileNotFoundError(raw)
                self._json({"ok": True, **describe(p)})
                return
            if path == "/api/download":
                self._download(qs, head=False)
                return
            if path == "/api/read":
                self._read_text(qs, head=False)
                return
            if path == "/api/clipboard":
                self._json({"ok": True, "text": get_clipboard_text()})
                return
            if path == "/api/c/list":
                self._json({
                    "ok": True,
                    "self": {"name": self._server_label(),
                             "role": str(self.server.cfg.get("role") or "b")},
                    "devices": self.server.devices.list(),
                })
                return
            if path == "/api/transfer/status":
                jid = (qs.get("id") or [""])[0]
                self._json({"ok": True, "job": self.server.transfers.status(jid)})
                return
            if path == "/api/status":
                self._json(
                    {
                        "ok": True,
                        "version": VERSION,
                        "role": str(self.server.cfg.get("role") or "b"),
                        "name": self._server_label(),
                        "pid": os.getpid(),
                        "drives": drives(),
                        "devices": len(self.server.devices.list()),
                    }
                )
                return
            self._err(404, "未知接口")
        except FileNotFoundError as exc:
            self._err(404, f"路径不存在: {exc}")
        except PermissionError:
            self._err(403, "没有权限访问该路径")
        except ValueError as exc:
            self._err(400, str(exc))
        except Exception as exc:
            log("GET failed:\n" + traceback.format_exc())
            self._err(500, str(exc))

    def do_HEAD(self):
        try:
            if urlparse(self.path).path == "/api/download":
                self._download(self._query(), head=True)
            else:
                self.send_response(200)
                self._cors()
                self.send_header("Content-Length", "0")
                self.end_headers()
        except Exception:
            try:
                self.send_response(500)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except Exception:
                pass

    def do_PUT(self):
        try:
            if urlparse(self.path).path == "/api/upload":
                self._upload(self._query())
                return
            self._err(404, "未知接口")
        except FileNotFoundError as exc:
            self._err(404, f"目录不存在: {exc}")
        except PermissionError:
            self._err(403, "没有写入权限")
        except ValueError as exc:
            self._err(400, str(exc))
        except Exception as exc:
            log("PUT failed:\n" + traceback.format_exc())
            self._err(500, str(exc))

    def do_POST(self):
        # Same tunnel hook as GET: a WebSocket handshake may arrive as POST too.
        if ws_tunnel is not None and ws_tunnel.try_upgrade(
                self, self.server.server_address[1], log=log, timeout=600):
            return
        try:
            path = urlparse(self.path).path
            if path == "/api/mkdir":
                self._mkdir(self._read_json())
                return
            if path == "/api/newfile":
                self._newfile(self._read_json())
                return
            if path == "/api/rename":
                self._rename(self._read_json())
                return
            if path == "/api/move":
                self._move(self._read_json())
                return
            if path == "/api/delete":
                self._delete(self._read_json())
                return
            if path == "/api/write":
                self._write_text(self._read_json())
                return
            if path == "/api/clipboard":
                data = self._read_json()
                set_clipboard_text(str(data.get("text", "")))
                self._json({"ok": True})
                return
            if path == "/api/open":
                self._open_path(self._read_json())
                return
            if path == "/api/c/add":
                self._c_add(self._read_json())
                return
            if path == "/api/c/remove":
                data = self._read_json()
                removed = self.server.devices.remove(str(data.get("id", "")))
                self._json({"ok": True, "removed": removed})
                return
            if path == "/api/c/ping":
                data = self._read_json()
                self._json({"ok": True, **self.server.devices.touch(str(data.get("id", "")))})
                return
            if path == "/api/transfer":
                job = self.server.transfers.submit(self._read_json())
                self._json({"ok": True, "job": job})
                return
            if path == "/api/transfer/cancel":
                data = self._read_json()
                self._json({"ok": True,
                            "job": self.server.transfers.cancel(str(data.get("id", "")))})
                return
            self._err(404, "未知接口")
        except FileNotFoundError as exc:
            self._err(404, f"路径不存在: {exc}")
        except PermissionError as exc:
            self._err(403, str(exc) or "没有权限")
        except ValueError as exc:
            self._err(400, str(exc))
        except Exception as exc:
            log("POST failed:\n" + traceback.format_exc())
            self._err(500, str(exc))

    # ---- operations --------------------------------------------------
    def _download(self, qs: dict, head: bool):
        path_str = qs.get("path", [""])[0]
        if not path_str:
            raise ValueError("缺少 path 参数")
        p = Path(path_str)
        if not p.exists():
            raise FileNotFoundError(path_str)
        if p.is_dir():
            raise ValueError("不能下载文件夹")
        size = p.stat().st_size
        mime = mimetypes.guess_type(str(p))[0] or "application/octet-stream"
        inline = qs.get("inline", ["0"])[0] in ("1", "true", "yes")
        filename = p.name
        disposition = ("inline" if inline else "attachment") + \
            "; filename=\"" + re.sub(r'[^A-Za-z0-9._-]', "_", filename) + \
            "\"; filename*=UTF-8''" + quote(filename, safe="")

        start, end = 0, max(0, size - 1)
        status = 200
        range_header = self.headers.get("Range")
        if range_header:
            m = re.match(r"bytes=(\d*)-(\d*)$", range_header.strip())
            if not m:
                raise ValueError("Range 格式无效")
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            elif m.group(2):
                start = max(0, size - int(m.group(2)))
                end = size - 1
            if start >= size or start > end:
                self.send_response(416)
                self._cors()
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            end = min(end, size - 1)
            length = end - start + 1
            status = 206
        else:
            length = size

        try:
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(length))
            self.send_header("Content-Disposition", disposition)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "private, max-age=30")
            self.send_header("X-Content-Type-Options", "nosniff")
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if head:
                return
            with open(p, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _upload(self, qs: dict):
        dir_str = qs.get("path", [""])[0]
        if not dir_str:
            raise ValueError("缺少 path 参数")
        target_dir = Path(dir_str)
        if not target_dir.exists() or not target_dir.is_dir():
            raise FileNotFoundError(dir_str)
        name = qs.get("name", [""])[0] or unquote(self.headers.get("X-Filename", ""))
        name = safe_name(Path(name).name)
        overwrite = (qs.get("overwrite", ["0"])[0] in ("1", "true", "yes")) or \
            (self.headers.get("X-Overwrite", "0") == "1")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ValueError("缺少 Content-Length")
        try:
            length = int(raw_length)
        except ValueError:
            raise ValueError("Content-Length 无效")
        if length < 0:
            raise ValueError("Content-Length 无效")

        dest = target_dir / name
        if dest.exists() and dest.is_dir():
            raise ValueError("同名文件夹已存在")
        if dest.exists() and not overwrite:
            raise ValueError("同名文件已存在（未允许覆盖）")

        tmp = target_dir / f".{name}.{uuid.uuid4().hex}.part"
        try:
            remaining = length
            with open(tmp, "wb") as f:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError("上传中断")
                    f.write(chunk)
                    remaining -= len(chunk)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, dest)
        except Exception:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
            raise
        st = dest.stat()
        self._json(
            {
                "ok": True,
                "path": str(dest),
                "name": dest.name,
                "size": st.st_size,
            }
        )

    def _newfile(self, data: dict):
        parent = Path(str(data.get("path", "")))
        if not parent.exists() or not parent.is_dir():
            raise FileNotFoundError(str(parent))
        name = safe_name(str(data.get("name", "")))
        dest = parent / name
        if dest.exists():
            raise ValueError("同名文件或文件夹已存在")
        content = data.get("content", "")
        if content is None:
            content = ""
        dest.write_text(str(content), encoding="utf-8")
        self._json({"ok": True, "path": str(dest), "name": dest.name, "size": dest.stat().st_size})

    def _mkdir(self, data: dict):
        parent = Path(str(data.get("path", "")))
        if not parent.exists() or not parent.is_dir():
            raise FileNotFoundError(str(parent))
        name = safe_name(str(data.get("name", "")))
        dest = parent / name
        if dest.exists():
            raise ValueError("同名文件或文件夹已存在")
        dest.mkdir()
        self._json({"ok": True, "path": str(dest)})

    def _rename(self, data: dict):
        src = Path(str(data.get("path", "")))
        if not src.exists():
            raise FileNotFoundError(str(src))
        if src.parent == src:
            raise ValueError("不能重命名磁盘根目录")
        name = safe_name(str(data.get("name", "")))
        dest = src.parent / name
        if dest.exists() and dest != src:
            raise ValueError("目标名称已存在")
        src.rename(dest)
        self._json({"ok": True, "path": str(dest), "name": dest.name})

    def _move(self, data: dict):
        """Move files/folders into another directory (per-item results).

        Every item is validated on its own so one bad entry (name clash,
        folder moved into itself) never blocks the rest of the batch.
        """
        paths = data.get("paths")
        if not isinstance(paths, list) or not paths:
            raise ValueError("缺少 paths")
        if len(paths) > 100:
            raise ValueError("一次最多移动 100 项")

        to_raw = str(data.get("to", "") or "").strip()
        if not to_raw:
            raise ValueError("缺少目标目录")
        target = Path(to_raw)
        if not target.exists():
            raise FileNotFoundError(f"目标目录不存在: {to_raw}")
        if not target.is_dir():
            raise ValueError("目标不是文件夹")

        # An optional new name only makes sense for a single item.
        new_name = data.get("name")
        if new_name is not None and str(new_name).strip():
            if len(paths) != 1:
                raise ValueError("重命名只能用于单个项目")
            new_name = safe_name(str(new_name))
        else:
            new_name = None

        results = []
        for raw in paths:
            p = Path(str(raw))
            try:
                if not p.exists():
                    raise FileNotFoundError("源不存在")
                if p.parent == p:
                    raise ValueError("不能移动磁盘根目录")

                dest = target / (new_name if new_name else p.name)
                if dest == p:
                    raise ValueError("源和目标相同")
                # Refuse to move a folder into itself (or a descendant):
                # that would recurse forever and destroy the tree.
                if p.is_dir():
                    try:
                        dest.relative_to(p)
                    except ValueError:
                        pass
                    else:
                        raise ValueError("不能把文件夹移动到它自己里面")
                if dest.exists():
                    raise ValueError("目标处已有同名项目")

                shutil.move(str(p), str(dest))
                results.append({
                    "path": str(p),
                    "ok": True,
                    "newPath": str(dest),
                    "name": dest.name,
                })
            except Exception as exc:
                results.append({"path": str(p), "ok": False, "error": str(exc)})

        moved = sum(1 for r in results if r["ok"])
        self._json({"ok": True, "results": results, "moved": moved})

    def _read_text(self, qs: dict, head: bool = False):
        """Return a text file's contents for the online editor."""
        raw = (qs.get("path") or [""])[0]
        if not raw:
            raise ValueError("缺少 path 参数")
        p = Path(raw)
        if not p.exists() or p.is_dir():
            raise FileNotFoundError(raw)
        size = p.stat().st_size
        if size > MAX_EDIT_BYTES:
            raise ValueError("文件过大，无法在线编辑")
        data = p.read_bytes()
        text = None
        encoding = "utf-8"
        # UTF-8 first, then GBK for legacy Chinese files.
        for enc in ("utf-8-sig", "utf-8", "gbk", "latin-1"):
            try:
                text = data.decode(enc)
                encoding = enc
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ValueError("无法识别文本编码")
        self._json({"ok": True, "path": str(p), "text": text,
                    "encoding": encoding, "size": size})

    def _write_text(self, data: dict):
        """Save edited text back to disk atomically."""
        p = Path(str(data.get("path", "")))
        if not p.exists() or p.is_dir():
            raise FileNotFoundError(str(p))
        if p.stat().st_size > MAX_EDIT_BYTES:
            raise ValueError("文件过大，无法在线编辑")
        text = data.get("text", "")
        if not isinstance(text, str):
            raise ValueError("text 必须是字符串")
        # Write to a sibling temp file then replace, so a failed write cannot
        # truncate the user's original.
        tmp = p.parent / f".{p.name}.{uuid.uuid4().hex}.tmp"
        try:
            tmp.write_text(text, encoding="utf-8", newline="")
            os.replace(tmp, p)
        except Exception:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
            raise
        self._json({"ok": True, "path": str(p), "size": p.stat().st_size})

    def _delete(self, data: dict):
        if not self.server.cfg.get("allow_delete", True):
            raise PermissionError("服务端已禁用删除")
        paths = data.get("paths")
        if not isinstance(paths, list) or not paths:
            raise ValueError("缺少 paths")
        if len(paths) > 2000:
            raise ValueError("一次最多删除 2000 项，请分批操作")
        results = []
        seen = set()
        for raw in paths:
            raw_key = str(raw)
            if raw_key in seen:
                continue
            seen.add(raw_key)
            p = Path(str(raw))
            try:
                if p.parent == p:
                    results.append({"path": str(p), "ok": False, "error": "不能删除磁盘根目录"})
                elif p.is_dir():
                    shutil.rmtree(p)
                    results.append({"path": str(p), "ok": True})
                elif p.exists():
                    p.unlink()
                    results.append({"path": str(p), "ok": True})
                else:
                    results.append({"path": str(p), "ok": False, "error": "不存在"})
            except Exception as exc:
                results.append({"path": str(p), "ok": False, "error": str(exc)})
        deleted = sum(1 for item in results if item.get("ok"))
        self._json({
            "ok": True,
            "results": results,
            "deleted": deleted,
            "failed": len(results) - deleted,
        })

    # ---- "open on this PC" -------------------------------------------
    def _open_path(self, data: dict):
        """Open a file/folder exactly as a double-click on THIS machine would.

        `os.startfile` is ShellExecute: .txt opens the associated editor,
        .pyw runs with pythonw, .exe runs the program, folders open Explorer.
        That is precisely the requested "remote-control this PC to open it".
        """
        cfg = self.server.cfg
        if not cfg.get("allow_open", True):
            raise PermissionError("服务端已禁用「在本机打开」")
        raw = str(data.get("path") or "").strip()
        if not raw:
            raise ValueError("缺少 path 参数")
        p = Path(raw)
        if not p.exists():
            raise FileNotFoundError(raw)
        if cfg.get("open_dry_run"):
            log("OPEN (dry-run) %s" % p)
            self._json({"ok": True, "path": str(p), "dry_run": True})
            return
        try:
            if os.name == "nt":
                os.startfile(str(p))  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open", str(p)], close_fds=True)
        except OSError as exc:
            log("OPEN failed %s: %r" % (p, exc))
            raise ValueError("系统无法打开这个文件（可能没有关联程序）: %s" % exc)
        log("OPEN %s" % p)
        self._json({"ok": True, "path": str(p)})

    # ---- C devices ----------------------------------------------------
    def _c_add(self, data: dict):
        host = str(data.get("host") or "").strip()
        port = data.get("port", 8071)
        name = str(data.get("name") or "").strip()
        rec = self.server.devices.add(host, port, name)
        self._json({"ok": True, "device": rec})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, handler, cfg):
        self.cfg = cfg
        devices_file = Path(cfg.get("_devices_file") or DEVICES_FILE)
        self.devices = (
            cproxy.DeviceRegistry(devices_file, log)
            if cproxy is not None else None
        )
        if self.devices is None:
            raise RuntimeError("cproxy.py 缺失，无法启用 C 端")
        self.transfers = (
            transfer.TransferManager(log, self.devices, device_label(cfg))
            if transfer is not None else None
        )
        if self.transfers is None:
            raise RuntimeError("transfer.py 缺失，无法启用传输")
        super().__init__(addr, handler)


def main() -> int:
    open_log()
    redirect_std()
    log("=" * 66)
    log(f"FileBridge-Server {VERSION} starting")
    cfg = load_config()

    # Command-line / environment overrides, mainly for running two nodes on
    # one machine (tests, or trying B and C side by side).
    if os.environ.get("FB_HOST"):
        cfg["listen_host"] = os.environ["FB_HOST"]
    if os.environ.get("FB_PORT"):
        try:
            cfg["listen_port"] = int(os.environ["FB_PORT"])
        except ValueError:
            log("FB_PORT 不是数字，忽略")
    if os.environ.get("FB_ROLE"):
        cfg["role"] = os.environ["FB_ROLE"]
    if os.environ.get("FB_NAME"):
        cfg["device_name"] = os.environ["FB_NAME"]
    if os.environ.get("FB_OPEN_DRYRUN") == "1":
        cfg["open_dry_run"] = True

    log(f"role={cfg.get('role')} name={device_label(cfg)} "
        f"listen {cfg['listen_host']}:{cfg['listen_port']}")

    if single_instance(cfg["listen_port"]) is None:
        log("another instance is already running; exiting")
        return 0

    try:
        server = Server(
            (cfg["listen_host"], cfg["listen_port"]),
            Handler,
            cfg,
        )
    except OSError as exc:
        log(f"bind failed: {exc}")
        try:
            ctypes.windll.user32.MessageBoxW(
                None,
                f"无法监听端口 {cfg['listen_port']}，可能已被占用。\n\n{LOG_FILE}",
                "FileBridge Server",
                0x10,
            )
        except Exception:
            pass
        return 1

    write_status(cfg, "running")
    log(f"listening on {cfg['listen_host']}:{cfg['listen_port']}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        write_status(cfg, "stopped")
        log("server stopped")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        log("fatal error:\n" + traceback.format_exc())
        raise SystemExit(1)
