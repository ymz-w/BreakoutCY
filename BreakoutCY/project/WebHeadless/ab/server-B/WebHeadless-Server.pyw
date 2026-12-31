#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WebHeadless B-side server.

A headless Edge/Chromium is driven through Playwright.  Every phone that
connects gets its own browser context, tabs, and a CDP screencast that streams
JPEG frames over WebSocket.  Cookie preservation is configurable; download
tasks live at server level so they survive A disconnecting.

Protocol (text = JSON control, binary = tagged frame/chunk):
  client -> server
    {"t":"mouse","a":"move|down|up|click|wheel","x":0..1,"y":0..1,
     "button":"left|right|middle","dx":0,"dy":0}
    {"t":"key","key":"Enter"}          special key or combo, e.g. Control+a
    {"t":"text","text":"你好"}          committed IME text
    {"t":"nav","a":"goto|back|forward|reload","url":"..."}
    {"t":"tab","a":"new|close|activate","id":"t1"}
    {"t":"ping","ts":123}
    {"t":"cookie-mode","mode":"preserve|nocookie"}
    {"t":"audio-mode","enabled":true|false}  current-tab audio (limited)
    {"t":"cookie-list"} / {"t":"cookie-delete","cookies":[{"name","domain","path"}]}
    {"t":"cookie-clear"}
    {"t":"download-current"} / {"t":"resource-download","id":"r..."}
    {"t":"resources-get"}
    {"t":"clipboard-read","mode":"selection|page"}
    {"t":"downloads-get"}
    {"t":"download-save","id","folderPath","name"}   choose A-side location
    {"t":"download-transfer","id"}                  start A-side receiver
    {"t":"download-transfer-cancel","id","tid"}     abort only the transfer
    {"t":"download-done","id"}                      IndexedDB commit acknowledged
    {"t":"download-cancel","id"} / {"t":"download-retry","id"} / {"t":"download-remove","id"}
    {"t":"download-prompt","id"}
    {"t":"open-internal","page":"downloads|resources|cookies"}
    {"t":"view-source"}
    {"t":"upload-begin","id":"u1","token":"...","tid":N,"name":"...",
     "size":N,"mime":"..."} / {"t":"upload-end",...}
    {"t":"upload-commit","id":"u1","tokens":[...]} / {"t":"upload-cancel","id":"u1"}
    binary 0x03 + uint32 tid + bytes   upload chunk
  server -> client
    {"t":"hello", ...} / {"t":"state", "tabs":[...], ...}
    {"t":"pong","ts":...} / {"t":"error","message":"..."}
    {"t":"download","id","name","size","mime","url","page","title","source",
     "state","force"}                               ask A for a save location
    {"t":"downloads","items":[...],"version":N}     task list + progress
    {"t":"file-begin","id","tid","size","mime","name"} /
    {"t":"file-end","id","tid","sent","error"} / binary 0x02 + uint32 tid + bytes
    {"t":"upload-request","id","multiple","accept","url","title"}
    {"t":"upload-result","id","ok","count"|"message"}
    {"t":"cookie-mode","mode":"..."} / {"t":"cookies", "cookies":[...], "mode":"..."}
    {"t":"resources","items":[{"id","url","name","mime","size","kind","page"}], ...}
    {"t":"clipboard","ok":true,"text":"...","source":"copy|selection|page","truncated":false}
    {"t":"state","tabs":[...],"active":"t1","url":"...","loading":false,
     "cookieMode":"preserve|nocookie"}
    {"t":"audio","enabled":true,"tid":N} / {"t":"audio","enabled":false,"reason":"..."}
    binary 0x01 + JPEG frame of the active tab
    binary 0x04 + uint32 tid + WebM/Opus audio chunk of the active tab

Internal pages: B serves http://webheadless.local/downloads, /cookies and
/source as real tabs.  Their JSON API lives under /api/ and is handled by the
session's Playwright route; A never fetches HTTP directly.

No console window is ever shown (pythonw.exe).  See README.txt.
"""

from __future__ import annotations

import asyncio
import base64
import ctypes
import hashlib
import html
import json
import logging
import logging.handlers
import mimetypes
import os
import re
import shutil
import socket
import ssl
import struct
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
import uuid
from email.message import Message
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

BASE = Path(__file__).resolve().parent
CONFIG_FILE = BASE / "WebHeadless-server.json"
LOG_FILE = BASE / "WebHeadless-Server.log"
STATUS_FILE = BASE / "WebHeadless-server.status.json"
PID_FILE = BASE / "WebHeadless-server.pid"
COOKIE_FILE = BASE / "WebHeadless-cookies.json"
DOWNLOAD_DIR = BASE / "WebHeadless-downloads"
DOWNLOAD_META = BASE / "WebHeadless-downloads.json"
INTERNAL_DIR = BASE / "internal"

# The same server file runs on Windows (Edge/Chromium + pythonw) and on
# Android/Termux (system Chromium).  Keep every platform-specific branch here
# instead of scattering ctypes/windll calls through the code.
IS_WINDOWS = os.name == "nt"
IS_TERMUX = bool(os.environ.get("TERMUX_VERSION")) or (
    "com.termux" in os.environ.get("PREFIX", "")
)


def configure_termux_environment() -> None:
    """Fill the runtime variables the official Playwright wheel needs on Termux.

    Termux's Python wheel does not bundle a Node.js binary, so Playwright must
    be told where the system node lives.  setup-termux.sh also exports this
    while installing/checking; doing it here keeps a manual
    ``python WebHeadless-Server.pyw`` from a fresh shell working as well.
    An explicit user-provided value is never overwritten.
    """
    if not IS_TERMUX or os.environ.get("PLAYWRIGHT_NODEJS_PATH"):
        return
    prefix = os.environ.get("PREFIX") or "/data/data/com.termux/files/usr"
    candidates = [str(Path(prefix) / "bin" / "node")]
    found = shutil.which("node")
    if found:
        candidates.append(found)
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            os.environ["PLAYWRIGHT_NODEJS_PATH"] = candidate
            return


configure_termux_environment()

# History can grow forever; only the newest entries are kept.  Saved/canceled
# records are cheap (no payload), but browsers still pay for huge DOM lists.
DOWNLOAD_HISTORY_LIMIT = 240

DEFAULT_CONFIG = {
    "listen_host": "0.0.0.0",
    "listen_port": 8090,
    "homepage": "http://webheadless.local/",
    "viewport_width": 1280,
    "viewport_height": 800,
    "mobile": False,
    "max_fps": 15,
    "jpeg_quality": 70,
    "browser_channel": "auto" if IS_TERMUX else "msedge",
    "browser_executable": "",     # explicit Chromium/Chrome path; empty = auto
    "browser_single_process": False,  # Termux may need True (Android process limit)
    "ignore_https_errors": True,
    "cookie_mode": "preserve",   # preserve | nocookie
}

START_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WebHeadless</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Microsoft YaHei",sans-serif;color:#eaf2ff;background:radial-gradient(900px 500px at 15% 0%,#1d3a66,transparent 60%),radial-gradient(700px 500px at 100% 100%,#0d4a44,transparent 60%),#070b11;display:flex;align-items:center;justify-content:center;padding:28px}
.wrap{width:min(760px,100%)}
.brand{font-size:42px;font-weight:800;letter-spacing:-1.5px;background:linear-gradient(100deg,#fff,#8fc3ff 50%,#5ee7df);-webkit-background-clip:text;background-clip:text;color:transparent;line-height:1.05}
.sub{margin:10px 0 26px;color:#8b9bb4;font-size:14px;line-height:1.7}
.search{display:flex;gap:8px;padding:7px;border:1px solid rgba(255,255,255,.13);border-radius:16px;background:rgba(9,14,22,.72);box-shadow:0 18px 60px rgba(0,0,0,.35)}
.search input{flex:1;min-width:0;height:48px;padding:0 15px;border:0;outline:0;background:transparent;color:#eaf2ff;font-size:16px}
.search input::placeholder{color:#64748b}
.search button{width:86px;border:0;border-radius:11px;background:linear-gradient(100deg,#3d8bef,#2fd2c8);color:#04120f;font-size:14px;font-weight:700;cursor:pointer}
.links{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:9px;margin-top:19px}
.links a{display:flex;align-items:center;justify-content:center;height:48px;border:1px solid rgba(255,255,255,.09);border-radius:12px;background:rgba(255,255,255,.035);color:#bfd0e7;text-decoration:none;font-size:13px}
.links a:hover{background:rgba(255,255,255,.08);color:#fff}
.foot{display:flex;justify-content:space-between;gap:12px;margin-top:26px;color:#5e6b80;font-size:11px}
#clock{color:#9fb5d2;font-variant-numeric:tabular-nums}
@media(max-width:520px){body{padding:18px}.brand{font-size:34px}.search button{width:70px}.links{grid-template-columns:1fr 1fr}.foot{flex-direction:column}}
</style></head><body><div class="wrap">
<div class="brand">WebHeadless</div>
<p class="sub">你的 Windows 无头浏览器已经就绪。<br>搜索、输入网址，或者从下面的快捷入口开始。</p>
<form class="search" action="https://www.bing.com/search" method="get">
<input name="q" placeholder="搜索网页…" autocomplete="off" autofocus>
<button type="submit">搜索</button></form>
<div class="links">
<a href="/downloads">下载与嗅探</a><a href="/cookies">Cookie 管理</a>
<a href="https://www.bing.com">Bing</a><a href="https://www.baidu.com">百度</a>
<a href="https://github.com">GitHub</a><a href="https://www.wikipedia.org">Wikipedia</a>
</div>
<div class="foot"><span>WebHeadless · Windows 无头浏览器</span><span id="clock"></span></div>
</div><script>
function tick(){var d=new Date();var p=function(n){return n<10?'0'+n:n};document.getElementById('clock').textContent=d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds())}
tick();setInterval(tick,1000);
</script></body></html>"""

MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
)
DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0"
)
UA_MODES = {
    # Both modes intentionally share the session viewport.  The A device is an
    # Android tablet held in landscape, so switching the *UA* must never turn
    # the remote page into a portrait phone or change the canvas ratio.
    "mobile": {"ua": MOBILE_UA, "mobile": True, "label": "安卓 UA"},
    "desktop": {"ua": DESKTOP_UA, "mobile": False, "label": "桌面 UA"},
}
VERSION = "1.6"

DEPRECATED_HOME_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WebHeadless</title></head>
<body style="margin:0;padding:28px;background:#070b11;color:#eaf2ff;font-family:system-ui,sans-serif">
<h1>WebHeadless</h1>
<p>旧版网页主页已废弃。新版主页、下载列表和 Cookie 管理由 A 端本地页面渲染。</p>
<p>请更新并重新拷贝整个 client-A 目录，然后彻底关闭旧标签页再打开 index.html。</p>
</body></html>"""

# Binary WebSocket framing.  Every binary frame now starts with a 1-byte tag:
#   0x01 + JPEG bytes                 screencast frame (server -> phone)
#   0x02 + 4-byte tid + file bytes    download chunk    (server -> phone)
#   0x03 + 4-byte tid + file bytes    upload chunk      (phone -> server)
#   0x04 + 4-byte tid + audio bytes   WebM/Opus audio   (server -> phone)
# The tag is what lets frames and file bytes share one socket without
# guessing which is which.
FRAME_JPEG = 0x01
FRAME_DOWNLOAD = 0x02
FRAME_UPLOAD = 0x03
FRAME_AUDIO = 0x04
FILE_CHUNK = 512 * 1024
CLIPBOARD_LIMIT = 100 * 1024
RESOURCE_LIMIT_PER_TAB = 160
ERROR_ALREADY_EXISTS = 183
CREATE_NO_WINDOW = 0x08000000

_logger = logging.getLogger("WebHeadless")
_logger.setLevel(logging.INFO)
_logger.propagate = False
LOG_MAX_BYTES = 2 * 1024 * 1024
LOG_BACKUPS = 3


class _LogStream:
    """Let redirected stdout/stderr survive log rotation."""

    def write(self, text):
        text = str(text or "")
        if text.strip():
            log(text.rstrip())
        return len(text)

    def flush(self):
        pass

    def isatty(self):
        return False


def open_log() -> None:
    try:
        for handler in list(_logger.handlers):
            _logger.removeHandler(handler)
            try:
                handler.close()
            except Exception:
                pass
        handler = logging.handlers.RotatingFileHandler(
            LOG_FILE,
            maxBytes=LOG_MAX_BYTES,
            backupCount=LOG_BACKUPS,
            encoding="utf-8",
        )
        handler.setFormatter(logging.Formatter("%(message)s"))
        # RotatingFileHandler only rolls over while emitting; roll an already
        # oversized file immediately so A can connect even after a long run.
        try:
            if LOG_FILE.exists() and LOG_FILE.stat().st_size > LOG_MAX_BYTES:
                handler.doRollover()
        except Exception:
            pass
        _logger.addHandler(handler)
    except OSError:
        pass


def redirect_std() -> None:
    if sys.stdout is None:
        sys.stdout = _LogStream()
    if sys.stderr is None:
        sys.stderr = _LogStream()


def log(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {message}"
    try:
        if _logger.handlers:
            _logger.info(line)
    except Exception:
        pass


def fatal_message(text: str) -> None:
    # MessageBoxW only exists on Windows.  On Termux/Linux the same text is
    # already in the log (and in the caller's terminal when one is attached).
    if not IS_WINDOWS:
        log(text)
        return
    try:
        ctypes.windll.user32.MessageBoxW(None, text, "WebHeadless Server", 0x10)
    except Exception:
        pass


def load_config() -> dict:
    raw = dict(DEFAULT_CONFIG)
    if CONFIG_FILE.exists():
        try:
            # utf-8-sig tolerates a BOM added by Windows editors/PowerShell.
            raw.update(json.loads(CONFIG_FILE.read_text(encoding="utf-8-sig")))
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
    if cfg.get("cookie_mode") not in ("preserve", "nocookie"):
        cfg["cookie_mode"] = "preserve"
    # Optional test/advanced override; keeps the on-disk config untouched.
    env_port = os.environ.get("WH_PORT", "").strip()
    if env_port:
        try:
            value = int(env_port)
            if 1 <= value <= 65535:
                cfg["listen_port"] = value
        except ValueError:
            log(f"ignoring invalid WH_PORT={env_port!r}")
    return cfg


def single_instance(port: int):
    if not IS_WINDOWS:
        # Windows uses a named mutex.  Elsewhere the TCP bind in Server.run()
        # is the single-instance guard; a second process fails to bind and
        # exits instead of silently killing the first one.
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, f"Local\\WebHeadless-Server-{port}")
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            return None
        return handle
    except Exception as exc:
        log(f"mutex unavailable: {exc}")
        return True


def port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.4):
            return True
    except OSError:
        return False


def ws_device_id(ws) -> str:
    """Extract the A-device id from the WebSocket URL (?wh_device=...)."""
    try:
        request = getattr(ws, "request", None)
        path = getattr(request, "path", "") if request is not None else getattr(ws, "path", "")
        query = parse_qs(urlparse(path or "").query)
        value = (query.get("wh_device") or [""])[0]
        value = str(value or "").strip()
        if value:
            return value[:80]
    except Exception:
        pass
    return ""


def normalize_url(value: str, homepage: str) -> str:
    url = (value or "").strip()
    if not url:
        return homepage
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url):
        return url
    if re.match(r"^(\d{1,3}\.){3}\d{1,3}(:\d+)?(?:/|$)", url) or url.startswith("localhost"):
        return "http://" + url
    if " " in url or "." not in url:
        return "https://www.bing.com/search?q=" + quote(url)
    return "https://" + url


def normalize_viewport(width, height) -> tuple[int, int]:
    """Keep the remote viewport landscape and within sane tablet bounds.

    The A device is always an Android tablet in landscape.  Resolution may be
    changed from the A-side settings, but a portrait request is normalised by
    swapping the axes instead of changing the canvas aspect ratio.
    """
    try:
        w = int(width)
    except (TypeError, ValueError):
        w = 1280
    try:
        h = int(height)
    except (TypeError, ValueError):
        h = 800
    if w < h:
        w, h = h, w
    w = max(640, min(3840, w))
    h = max(360, min(2160, h))
    if w < h:
        w, h = h, w
    return w, h


def write_status(cfg: dict, state: str, sessions: int = 0) -> None:
    try:
        STATUS_FILE.write_text(
            json.dumps(
                {
                    "app": "WebHeadless-Server",
                    "version": VERSION,
                    "state": state,
                    "pid": os.getpid(),
                    "listen": f"{cfg['listen_host']}:{cfg['listen_port']}",
                    "sessions": sessions,
                    "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass


def write_pid_file() -> None:
    """Record the real server process; only called after the port is bound."""
    try:
        PID_FILE.write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        pass


def remove_pid_file() -> None:
    try:
        if PID_FILE.read_text(encoding="utf-8").strip() == str(os.getpid()):
            PID_FILE.unlink()
    except OSError:
        pass


def cookie_key(cookie: dict) -> tuple:
    return (
        str(cookie.get("name", "")),
        str(cookie.get("domain", "")),
        str(cookie.get("path", "/")),
    )


class CookieJar:
    """Per-A-device cookie profiles, stored atomically in one JSON file.

    The file is intentionally separate from the browser's user profile: we
    only need cookies to survive reconnect/server restarts, and Playwright's
    context API can export/import them reliably.  Profiles are keyed by the
    stable A-device id so two tablets using "preserve" mode do not overwrite
    each other's login state.  Cookies are merged by (name, domain, path);
    removals are computed by each session against its last snapshot so a
    logout is persisted too.

    A top-level "cookies" array from older versions is kept as a migration
    seed: a device seen for the first time starts with a copy of those cookies.
    """

    def __init__(self, path: Path):
        self.path = path
        self._devices: dict[str, dict[tuple, dict]] = {}
        self._legacy: dict[tuple, dict] = {}
        self._modes: dict[str, str] = {}
        self._lock = asyncio.Lock()
        self._load()

    @staticmethod
    def _parse_items(items) -> dict[tuple, dict]:
        parsed: dict[tuple, dict] = {}
        if isinstance(items, list):
            for cookie in items:
                if not isinstance(cookie, dict):
                    continue
                if not cookie.get("name") or not cookie.get("domain"):
                    continue
                parsed[cookie_key(cookie)] = cookie
        return parsed

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                self._legacy = self._parse_items(raw)
            elif isinstance(raw, dict):
                self._legacy = self._parse_items(raw.get("cookies"))
                devices = raw.get("devices")
                if isinstance(devices, dict):
                    for device_id, items in devices.items():
                        if isinstance(items, list):
                            self._devices[str(device_id)] = self._parse_items(items)
                modes = raw.get("modes")
                if isinstance(modes, dict):
                    for device_id, mode in modes.items():
                        if mode in ("preserve", "nocookie"):
                            self._modes[str(device_id)] = mode
            total = sum(len(items) for items in self._devices.values())
            log(
                "cookie profiles loaded: %d devices, %d cookies "
                "(legacy seed %d)"
                % (len(self._devices), total, len(self._legacy))
            )
        except Exception as exc:
            log(f"cookie profile load failed: {exc}")
            self._devices = {}
            self._legacy = {}
            self._modes = {}

    def _device_items(self, device_id: str) -> dict[tuple, dict]:
        did = str(device_id or "")
        items = self._devices.get(did)
        if items is None:
            # First use of a device after an upgrade: copy the legacy/profile
            # seed, then keep this device independent from the others.
            items = {key: dict(value) for key, value in self._legacy.items()}
            self._devices[did] = items
        return items

    def _write(self) -> None:
        try:
            tmp = self.path.with_name(self.path.name + ".tmp")
            payload = {
                "app": "WebHeadless",
                "version": VERSION,
                "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
                "cookies": list(self._legacy.values()),
                "devices": {
                    device_id: list(items.values())
                    for device_id, items in self._devices.items()
                },
                "modes": dict(self._modes),
            }
            tmp.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            os.replace(tmp, self.path)
        except Exception as exc:
            log(f"cookie profile save failed: {exc}")

    async def get(self, device_id: str = "") -> list[dict]:
        async with self._lock:
            items = self._device_items(device_id)
            return [dict(c) for c in items.values()]

    async def merge(self, device_id: str, current: list[dict],
                    removed: set[tuple] | None = None) -> bool:
        async with self._lock:
            items = dict(self._device_items(device_id))
            changed = False
            for key in removed or ():
                if key in items:
                    items.pop(key, None)
                    changed = True
            for cookie in current:
                if not isinstance(cookie, dict):
                    continue
                key = cookie_key(cookie)
                if key in items and items[key] == cookie:
                    continue
                items[key] = cookie
                changed = True
            if changed:
                self._devices[str(device_id or "")] = items
                self._write()
            return changed

    async def remove(self, device_id: str, keys) -> None:
        async with self._lock:
            items = dict(self._device_items(device_id))
            changed = False
            for key in keys:
                if key in items:
                    items.pop(key, None)
                    changed = True
            if changed:
                self._devices[str(device_id or "")] = items
                self._write()

    async def clear(self, device_id: str = "") -> None:
        async with self._lock:
            did = str(device_id or "")
            if self._device_items(did):
                self._devices[did] = {}
                self._write()

    def mode(self, device_id: str, default: str = "preserve") -> str:
        mode = self._modes.get(str(device_id or ""), default)
        return mode if mode in ("preserve", "nocookie") else "preserve"

    async def set_mode(self, device_id: str, mode: str) -> None:
        if mode not in ("preserve", "nocookie"):
            return
        async with self._lock:
            self._modes[str(device_id or "")] = mode
            self._write()


class DownloadCanceled(Exception):
    """Raised inside the blocking HTTP reader when a task is canceled."""


def fetch_url_to_file(url: str, dest: str, headers: dict, insecure: bool,
                      cancel_event: threading.Event, progress_cb) -> dict:
    """Blocking, cancellable HTTP file fetch (runs in a worker thread)."""
    scheme = (urlparse(url).scheme or "").lower()
    context = ssl._create_unverified_context() if insecure and scheme == "https" else None
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=40, context=context) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            if status >= 400:
                raise RuntimeError(f"HTTP {status}")
            resp_headers = resp.headers
            raw_type = resp_headers.get("Content-Type") or ""
            mime = raw_type.split(";")[0].strip().lower()
            disposition = resp_headers.get("Content-Disposition") or ""
            final_url = resp.geturl() or url
            total = 0
            try:
                total = int(resp_headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            loaded = 0
            if progress_cb:
                progress_cb(0, total)
            with open(dest, "wb") as out:
                while True:
                    if cancel_event.is_set():
                        raise DownloadCanceled()
                    chunk = resp.read(FILE_CHUNK)
                    if not chunk:
                        break
                    if cancel_event.is_set():
                        raise DownloadCanceled()
                    out.write(chunk)
                    loaded += len(chunk)
                    if progress_cb:
                        progress_cb(loaded, total)
            return {
                "final_url": final_url,
                "mime": mime,
                "disposition": disposition,
                "size": os.path.getsize(dest),
            }
    except Exception:
        try:
            if os.path.exists(dest):
                os.remove(dest)
        except OSError:
            pass
        raise


class DownloadManager:
    """Server-level, persistent download task queue.

    Tasks are intentionally not owned by a WebSocket Session: an A-side
    disconnect must not stop a B-side download.  The payload stays in the
    dedicated download directory until A confirms a successful IndexedDB
    commit.  The JSON file only stores metadata and retry headers.
    """

    def __init__(self, directory: Path, meta_file: Path, cfg: dict):
        self.dir = directory
        self.meta_file = meta_file
        self.cfg = cfg
        self._lock = threading.RLock()
        self._tasks: dict[str, dict] = {}
        self._runtime: dict[str, dict] = {}
        self._version = 0
        self._pending_resume: list[str] = []
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        self._load()

    @property
    def version(self) -> int:
        with self._lock:
            return self._version

    def _bump(self) -> None:
        self._version += 1

    def _new_id(self) -> str:
        return "d" + str(int(time.time() * 1000)) + "-" + uuid.uuid4().hex[:6]

    def _payload_name(self, task_id: str) -> str:
        return task_id + ".bin"

    def _payload_path_unlocked(self, task: dict) -> Path:
        name = os.path.basename(str(task.get("payload") or self._payload_name(task["id"])))
        return self.dir / name

    def _remove_file(self, path: Path) -> None:
        try:
            if path.exists():
                path.unlink()
        except OSError:
            pass

    def _load(self) -> None:
        if not self.meta_file.exists():
            return
        try:
            raw = json.loads(self.meta_file.read_text(encoding="utf-8-sig"))
            items = raw.get("tasks") if isinstance(raw, dict) else raw
            if not isinstance(items, list):
                items = []
            for item in items:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                task = dict(item)
                task["id"] = str(task["id"])
                task.setdefault("name", "download.bin")
                task.setdefault("mime", "")
                task.setdefault("url", "")
                task.setdefault("page", "")
                task.setdefault("title", "")
                task.setdefault("source", "manual")
                task.setdefault("owner", "")
                task.setdefault("state", "queued")
                task.setdefault("size", 0)
                task.setdefault("loaded", 0)
                task.setdefault("error", "")
                task.setdefault("localAssigned", False)
                task.setdefault("destination", "")
                task.setdefault("destName", "")
                task.setdefault("canRetry", False)
                task.setdefault("requestHeaders", {})
                task.setdefault("payload", self._payload_name(task["id"]))
                task.setdefault("createdAt", time.time())
                task.setdefault("updatedAt", time.time())
                task.setdefault("startedAt", 0)
                task.setdefault("finishedAt", 0)
                task.setdefault("savedAt", 0)
                task["transferActive"] = False
                task["transferLoaded"] = 0
                payload = self.dir / os.path.basename(str(task.get("payload") or ""))
                if task["state"] == "queued" and \
                        task["source"] in ("manual", "resource", "current", "retry") and \
                        task.get("url"):
                    self._pending_resume.append(task["id"])
                if task["state"] == "downloading":
                    # Browser downloads cannot be resumed; manual fetches are
                    # restarted from zero without waiting for A to reconnect.
                    if task["source"] in ("manual", "resource", "current", "retry") and \
                            task.get("url"):
                        task["state"] = "queued"
                        task["loaded"] = 0
                        self._pending_resume.append(task["id"])
                    else:
                        task["state"] = "failed"
                        task["error"] = "B 端服务重启，下载中断，可重新下载"
                        task["updatedAt"] = time.time()
                        self._remove_file(payload)
                if task["state"] == "completed":
                    if not payload.exists():
                        task["state"] = "failed"
                        task["error"] = "B 端临时文件不存在，请重新下载"
                        task["updatedAt"] = time.time()
                if task["state"] == "saved" and payload.exists():
                    self._remove_file(payload)
                self._tasks[task["id"]] = task
            # Remove stale partial files from an interrupted manual fetch.
            for child in self.dir.glob("*.part"):
                self._remove_file(child)
            self._bump()
            self._persist_unlocked()
            log(f"download records loaded: {len(self._tasks)}")
        except Exception as exc:
            log(f"download records load failed: {exc}")
            self._tasks = {}

    def _persist_unlocked(self) -> None:
        try:
            tmp = self.meta_file.with_name(self.meta_file.name + ".tmp")
            payload = {
                "app": "WebHeadless",
                "version": VERSION,
                "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
                "tasks": list(self._tasks.values()),
            }
            tmp.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            os.replace(tmp, self.meta_file)
        except Exception as exc:
            log(f"download records save failed: {exc}")

    def _trim_locked(self) -> None:
        while len(self._tasks) > DOWNLOAD_HISTORY_LIMIT:
            oldest = None
            for tid, task in self._tasks.items():
                if task.get("state") == "downloading" or task.get("transferActive"):
                    continue
                if tid in self._runtime:
                    continue
                if oldest is None or task.get("createdAt", 0) < oldest[1].get("createdAt", 0):
                    oldest = (tid, task)
            if oldest is None:
                break
            tid, task = oldest
            self._remove_file(self._payload_path_unlocked(task))
            self._tasks.pop(tid, None)

    def _create_unlocked(self, name: str, mime: str, url: str, page: str, title: str,
                         source: str, state: str, size: int, headers: dict | None,
                         can_retry: bool, local_assigned: bool = False,
                         owner: str = "") -> dict:
        tid = self._new_id()
        now = time.time()
        task = {
            "id": tid,
            "name": safe_filename(name or "", "download.bin"),
            "mime": mime or "",
            "url": url or "",
            "page": page or "",
            "title": title or "",
            "source": source,
            "owner": str(owner or ""),
            "state": state,
            "size": int(size or 0),
            "loaded": 0,
            "error": "",
            "localAssigned": bool(local_assigned),
            "destination": "",
            "destName": "",
            "canRetry": bool(can_retry),
            "requestHeaders": dict(headers or {}),
            "payload": self._payload_name(tid),
            "createdAt": now,
            "updatedAt": now,
            "startedAt": now if state == "downloading" else 0,
            "finishedAt": 0,
            "savedAt": 0,
            "transferActive": False,
            "transferLoaded": 0,
        }
        self._tasks[tid] = task
        self._bump()
        self._trim_locked()
        self._persist_unlocked()
        return task

    def new_task(self, name: str, mime: str, url: str, page: str, title: str,
                 source: str = "manual", state: str = "queued", size: int = 0,
                 headers: dict | None = None, can_retry: bool = True,
                 local_assigned: bool = False, owner: str = "") -> str:
        with self._lock:
            task = self._create_unlocked(
                name, mime, url, page, title, source, state, size, headers,
                can_retry, local_assigned, owner,
            )
            return task["id"]

    @staticmethod
    def _owned_by(task: dict, owner: str | None) -> bool:
        """True when this task is visible to / controllable by that A device.

        Tasks created before device ownership existed have an empty owner and
        remain visible to all clients; the first assignment claims them.
        """
        if not owner or not task.get("owner"):
            return True
        return str(task.get("owner")) == str(owner)

    def _public_unlocked(self, task: dict) -> dict:
        payload = self._payload_path_unlocked(task)
        return {
            "id": task["id"],
            "name": task.get("name", ""),
            "mime": task.get("mime", ""),
            "url": str(task.get("url", ""))[:2048],
            "page": str(task.get("page", ""))[:2048],
            "title": task.get("title", ""),
            "source": task.get("source", "manual"),
            "state": task.get("state", "queued"),
            "size": int(task.get("size", 0) or 0),
            "loaded": int(task.get("loaded", 0) or 0),
            "error": task.get("error", ""),
            "localAssigned": bool(task.get("localAssigned")),
            "destination": task.get("destination", ""),
            "destName": task.get("destName", ""),
            "canRetry": bool(task.get("canRetry")),
            "available": task.get("state") == "completed" and payload.exists(),
            "transferActive": bool(task.get("transferActive")),
            "transferLoaded": int(task.get("transferLoaded", 0) or 0),
            "createdAt": task.get("createdAt", 0),
            "updatedAt": task.get("updatedAt", 0),
            "startedAt": task.get("startedAt", 0),
            "finishedAt": task.get("finishedAt", 0),
            "savedAt": task.get("savedAt", 0),
        }

    def get_public(self, task_id: str) -> dict | None:
        with self._lock:
            task = self._tasks.get(task_id)
            return self._public_unlocked(task) if task else None

    def snapshot(self, owner: str | None = None) -> tuple[int, list[dict]]:
        with self._lock:
            items = [
                self._public_unlocked(t) for t in self._tasks.values()
                if self._owned_by(t, owner)
            ]
            items.sort(key=lambda t: t.get("createdAt", 0), reverse=True)
            return self._version, items

    def needs_location_tasks(self, owner: str | None = None) -> list[dict]:
        with self._lock:
            items = [
                self._public_unlocked(t) for t in self._tasks.values()
                if self._owned_by(t, owner)
                and not t.get("localAssigned")
                and t.get("state") in ("queued", "downloading", "completed")
            ]
            items.sort(key=lambda t: t.get("createdAt", 0), reverse=True)
            return items

    def pending_resume_ids(self) -> list[str]:
        with self._lock:
            ids = list(self._pending_resume)
            self._pending_resume = []
            return ids

    def owns(self, task_id: str, owner: str | None) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            return bool(task) and self._owned_by(task, owner)

    def assign_location(self, task_id: str, folder_path: str, name: str,
                        owner: str | None = None):
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return None, "", "下载任务不存在"
            if not self._owned_by(task, owner):
                return None, "", "该下载任务属于其他设备"
            if task.get("state") in ("saved", "failed", "canceled"):
                return None, "", "下载任务已结束"
            previous = task.get("state", "")
            if owner and not task.get("owner"):
                task["owner"] = str(owner)
            task["localAssigned"] = True
            task["destination"] = str(folder_path or "")[:500]
            task["destName"] = str(name or "")[:160]
            task["updatedAt"] = time.time()
            self._bump()
            self._persist_unlocked()
            return self._public_unlocked(task), previous, ""

    def update_progress(self, task_id: str, loaded: int, total: int | None = None) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task or task.get("state") not in ("queued", "downloading"):
                return
            if total is not None and int(total or 0) > 0:
                task["size"] = int(total)
            task["loaded"] = max(0, int(loaded or 0))
            task["updatedAt"] = time.time()
            self._bump()

    def complete(self, task_id: str, size: int, mime: str = "") -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return False
            if task.get("state") == "canceled":
                return False
            task["state"] = "completed"
            task["size"] = int(size or 0)
            task["loaded"] = task["size"]
            if mime:
                task["mime"] = mime
            task["error"] = ""
            task["finishedAt"] = time.time()
            task["updatedAt"] = time.time()
            task["transferActive"] = False
            task["transferLoaded"] = 0
            self._bump()
            self._persist_unlocked()
            return True

    def fail(self, task_id: str, message: str) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return
            if task.get("state") == "canceled":
                return
            self._remove_file(self._payload_path_unlocked(task))
            task["state"] = "failed"
            task["error"] = str(message or "下载失败")[:300]
            task["updatedAt"] = time.time()
            task["transferActive"] = False
            task["transferLoaded"] = 0
            self._bump()
            self._persist_unlocked()

    def set_transfer(self, task_id: str, active: bool, loaded: int | None = None) -> None:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return
            task["transferActive"] = bool(active)
            if loaded is not None:
                task["transferLoaded"] = max(0, int(loaded))
            if not active:
                task["transferLoaded"] = 0
            task["updatedAt"] = time.time()
            self._bump()

    def payload_file(self, task_id: str) -> Path | None:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task or task.get("state") != "completed":
                return None
            path = self._payload_path_unlocked(task)
            return path if path.exists() else None

    def target_file(self, task_id: str) -> Path | None:
        with self._lock:
            task = self._tasks.get(task_id)
            return self._payload_path_unlocked(task) if task else None

    def mark_saved(self, task_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return False
            self._remove_file(self._payload_path_unlocked(task))
            task["state"] = "saved"
            task["savedAt"] = time.time()
            task["updatedAt"] = time.time()
            task["transferActive"] = False
            task["transferLoaded"] = 0
            task["error"] = ""
            self._bump()
            self._persist_unlocked()
            return True

    def remove_task(self, task_id: str, owner: str | None = None):
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return False, "任务不存在"
            if not self._owned_by(task, owner):
                return False, "该下载任务属于其他设备"
            if task.get("state") == "downloading" or task.get("transferActive"):
                return False, "任务正在进行，请先取消"
            self._remove_file(self._payload_path_unlocked(task))
            self._tasks.pop(task_id, None)
            self._bump()
            self._persist_unlocked()
            return True, ""

    def retry_task(self, task_id: str, owner: str | None = None):
        with self._lock:
            old = self._tasks.get(task_id)
            if not old:
                return "", "任务不存在"
            if not self._owned_by(old, owner):
                return "", "该下载任务属于其他设备"
            if not old.get("canRetry") or not old.get("url"):
                return "", "该下载没有可重试的地址"
            task = self._create_unlocked(
                old.get("name", "download.bin"), old.get("mime", ""),
                old.get("url", ""), old.get("page", ""), old.get("title", ""),
                "retry", "queued", 0, old.get("requestHeaders") or {},
                bool(old.get("canRetry")), False, old.get("owner", "") or str(owner or ""),
            )
            return task["id"], ""

    def register_cancel_callback(self, task_id: str, callback) -> None:
        with self._lock:
            runtime = self._runtime.setdefault(task_id, {})
            runtime["cancel_cb"] = callback

    def clear_runtime(self, task_id: str) -> None:
        with self._lock:
            self._runtime.pop(task_id, None)

    async def cancel_task(self, task_id: str, owner: str | None = None):
        callback = None
        remove_after = False
        with self._lock:
            task = self._tasks.get(task_id)
            if not task:
                return False, "任务不存在"
            if not self._owned_by(task, owner):
                return False, "该下载任务属于其他设备"
            state = task.get("state", "")
            if state == "saved":
                return False, "文件已经保存完成"
            if state == "canceled":
                return True, ""
            task["state"] = "canceled"
            task["error"] = "已取消"
            task["updatedAt"] = time.time()
            task["transferActive"] = False
            task["transferLoaded"] = 0
            runtime = self._runtime.get(task_id)
            if runtime:
                event = runtime.get("cancel_event")
                if event:
                    event.set()
                callback = runtime.get("cancel_cb")
            remove_after = True
            self._remove_file(self.dir / (self._payload_name(task_id) + ".part"))
            if remove_after:
                self._remove_file(self._payload_path_unlocked(task))
            self._bump()
            self._persist_unlocked()
        if callback:
            try:
                await callback()
            except Exception as exc:
                log(f"download cancel callback failed: {exc}")
        return True, ""

    async def start_download(self, task_id: str) -> bool:
        with self._lock:
            task = self._tasks.get(task_id)
            if not task or task.get("state") != "queued":
                return False
            if task_id in self._runtime:
                return False
            task["state"] = "downloading"
            task["loaded"] = 0
            task["error"] = ""
            task["startedAt"] = time.time()
            task["updatedAt"] = time.time()
            cancel_event = threading.Event()
            self._runtime[task_id] = {
                "cancel_event": cancel_event,
                "task": None,
                "cancel_cb": None,
            }
            payload = self._payload_path_unlocked(task)
            part = Path(str(payload) + ".part")
            url = task.get("url", "")
            headers = dict(task.get("requestHeaders") or {})
            self._bump()
            self._persist_unlocked()
        try:
            worker = asyncio.create_task(self._fetch_worker(
                task_id, url, str(part), str(payload), headers, cancel_event
            ))
            with self._lock:
                runtime = self._runtime.get(task_id)
                if runtime is not None:
                    runtime["task"] = worker
        except Exception as exc:
            self.fail(task_id, str(exc))
            self.clear_runtime(task_id)
            return False
        return True

    async def _fetch_worker(self, task_id: str, url: str, part: str, dest: str,
                            headers: dict, cancel_event: threading.Event) -> None:
        try:
            def progress(loaded: int, total: int) -> None:
                if cancel_event.is_set():
                    raise DownloadCanceled()
                self.update_progress(task_id, loaded, total)

            meta = await asyncio.to_thread(
                fetch_url_to_file, url, part, headers,
                bool(self.cfg.get("ignore_https_errors", True)),
                cancel_event, progress,
            )
            with self._lock:
                task = self._tasks.get(task_id)
                if not task or task.get("state") == "canceled" or cancel_event.is_set():
                    self._remove_file(Path(part))
                    return
            try:
                os.replace(part, dest)
            except OSError as exc:
                self.fail(task_id, "B 端落盘失败：" + str(exc)[:140])
                return
            self.complete(task_id, int(meta.get("size", 0)), meta.get("mime", ""))
        except DownloadCanceled:
            self._remove_file(Path(part))
        except asyncio.CancelledError:
            cancel_event.set()
            self._remove_file(Path(part))
            raise
        except Exception as exc:
            self._remove_file(Path(part))
            with self._lock:
                task = self._tasks.get(task_id)
                canceled = bool(task and task.get("state") == "canceled")
            if not canceled:
                self.fail(task_id, str(exc).split("\n")[0][:200])
        finally:
            with self._lock:
                self._runtime.pop(task_id, None)


MULTI_LABEL_SUFFIXES = {
    "co.uk", "org.uk", "ac.uk", "com.cn", "net.cn", "org.cn", "gov.cn",
    "com.hk", "com.tw", "com.mo", "co.jp", "ne.jp", "or.jp", "co.kr",
    "com.au", "net.au", "org.au", "com.sg", "com.my", "com.br", "co.in",
    "co.nz", "co.za", "com.mx", "com.tr", "com.vn", "co.id",
}


def cookie_site(domain: str) -> str:
    """A small eTLD-ish grouping key for the Cookie management page."""
    value = str(domain or "").strip().lower().lstrip(".")
    if not value:
        return "(未知站点)"
    if re.match(r"^\d{1,3}(?:\.\d{1,3}){3}$", value) or value == "localhost":
        return value
    parts = value.split(".")
    if len(parts) <= 2:
        return value
    if ".".join(parts[-2:]) in MULTI_LABEL_SUFFIXES:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


COPY_HOOK_JS = r"""
(function () {
    if (window.__whClipboardHooked) { return; }
    window.__whClipboardHooked = true;
    function send(text) {
        try {
            text = String(text == null ? '' : text);
            if (!text) { return; }
            if (typeof window.__whCopy === 'function') {
                window.__whCopy(text.slice(0, 200000));
            }
        } catch (e) {}
    }
    function selectedText() {
        try {
            var el = document.activeElement;
            if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                try {
                    if (typeof el.selectionStart === 'number' && el.selectionStart !== el.selectionEnd) {
                        return el.value.slice(el.selectionStart, el.selectionEnd);
                    }
                } catch (e) {}
            }
            var sel = window.getSelection ? window.getSelection() : null;
            return sel ? String(sel) : '';
        } catch (e) { return ''; }
    }
    function fromEvent(ev) {
        try {
            if (ev && ev.clipboardData && ev.clipboardData.getData) {
                var t = ev.clipboardData.getData('text/plain');
                if (t) { return t; }
            }
        } catch (e) {}
        return selectedText();
    }
    document.addEventListener('copy', function (ev) {
        var text = fromEvent(ev) || selectedText();
        if (text) { setTimeout(function () { send(text); }, 0); }
    }, true);
    document.addEventListener('cut', function (ev) {
        var text = fromEvent(ev) || selectedText();
        if (text) { setTimeout(function () { send(text); }, 0); }
    }, true);
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            var original = navigator.clipboard.writeText.bind(navigator.clipboard);
            Object.defineProperty(navigator.clipboard, 'writeText', {
                configurable: true,
                value: function (text) {
                    send(text);
                    return original(text);
                }
            });
        }
    } catch (e) {}
})();
"""

AUDIO_HOOK_JS = r"""
/*
 * Limited, page-level audio capture.
 *
 * It captures Web Audio graphs and same-origin <audio>/<video> elements.
 * Cross-origin media is intentionally not capturable: Chromium mutes
 * MediaElementAudioSourceNode/captureStream for cross-origin data unless the
 * site opts in with CORS.  This is the fallback path for browsers without
 * the newer CDP Page.startScreenRecording audio support.
 */
(function () {
    if (window.top !== window) { return; }
    if (window.__whAudioHooked) { return; }
    window.__whAudioHooked = true;

    var OrigAudioContext = window.AudioContext || window.webkitAudioContext;
    if (!OrigAudioContext) { return; }

    var state = {
        mixer: null,
        mixDest: null,
        contexts: [],
        streams: [],
        pendingStreams: [],
        sourceKeys: {},
        elements: typeof WeakSet === 'function' ? new WeakSet() : null,
        contextSeq: 0,
        mediaSeq: 0,
        recorder: null,
        tid: '',
        chain: Promise.resolve(),
        connectHooked: false,
        wrapped: false
    };

    function resumeAll() {
        try {
            if (state.mixer && state.mixer.state === 'suspended') {
                state.mixer.resume();
            }
        } catch (e) {}
        for (var i = 0; i < state.contexts.length; i++) {
            try {
                if (state.contexts[i].state === 'suspended') {
                    state.contexts[i].resume();
                }
            } catch (e) {}
        }
    }

    function ensureMixer() {
        if (state.mixer) { return state.mixer; }
        try {
            state.mixer = new OrigAudioContext();
            state.mixDest = state.mixer.createMediaStreamDestination();
            connectPending();
            resumeAll();
        } catch (e) {
            state.mixer = null;
            state.mixDest = null;
        }
        return state.mixer;
    }

    function connectPending() {
        if (!state.mixer || !state.mixDest) { return; }
        while (state.pendingStreams.length) {
            var item = state.pendingStreams.shift();
            try {
                var source = state.mixer.createMediaStreamSource(item.stream);
                source.connect(state.mixDest);
                state.streams.push(source);
            } catch (e) {}
        }
    }

    function addStream(stream, key) {
        if (!stream || !stream.getAudioTracks ||
                !stream.getAudioTracks().length) { return; }
        if (key && state.sourceKeys[key]) { return; }
        if (key) { state.sourceKeys[key] = true; }
        state.pendingStreams.push({ stream: stream });
        if (state.mixer && state.mixDest) { connectPending(); }
    }

    function hookConnect() {
        if (state.connectHooked) { return; }
        state.connectHooked = true;
        var origConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (target) {
            var result = origConnect.apply(this, arguments);
            try {
                var ctx = this.context;
                if (ctx && ctx.__whDest && target === ctx.destination) {
                    var args = Array.prototype.slice.call(arguments, 1);
                    origConnect.apply(this, [ctx.__whDest].concat(args));
                }
            } catch (e) {}
            return result;
        };
    }

    function wrapAudioContext() {
        hookConnect();
        if (state.wrapped) { return; }
        state.wrapped = true;
        function WrappedAudioContext() {
            var ctx = Reflect.construct(
                OrigAudioContext,
                Array.prototype.slice.call(arguments)
            );
            try {
                var dest = ctx.createMediaStreamDestination();
                ctx.__whDest = dest;
                state.contexts.push(ctx);
                state.contextSeq += 1;
                addStream(dest.stream, 'ctx:' + state.contextSeq);
            } catch (e) {}
            return ctx;
        }
        WrappedAudioContext.prototype = OrigAudioContext.prototype;
        try { Object.setPrototypeOf(WrappedAudioContext, OrigAudioContext); } catch (e) {}
        try { window.AudioContext = WrappedAudioContext; } catch (e) {}
        if (window.webkitAudioContext) {
            try { window.webkitAudioContext = WrappedAudioContext; } catch (e) {}
        }
    }

    function hookElement(el) {
        if (!el || (el.tagName !== 'AUDIO' && el.tagName !== 'VIDEO')) { return; }
        if (state.elements && state.elements.has(el)) { return; }
        var stream = null;
        try {
            var cap = el.captureStream || el.mozCaptureStream;
            if (typeof cap === 'function') { stream = cap.call(el); }
        } catch (e) {
            // Cross-origin data or an element already wired into Web Audio.
            return;
        }
        if (!stream || !stream.getAudioTracks().length) { return; }
        if (state.elements) { state.elements.add(el); }
        state.mediaSeq += 1;
        addStream(stream, 'media:' + state.mediaSeq);
    }

    window.addEventListener('pointerdown', resumeAll, true);
    window.addEventListener('keydown', resumeAll, true);
    document.addEventListener('play', function (ev) { hookElement(ev.target); }, true);
    document.addEventListener('playing', function (ev) { hookElement(ev.target); }, true);

    function pickMime() {
        try {
            var list = [
                'audio/webm;codecs=opus',
                'audio/webm',
                'audio/ogg;codecs=opus'
            ];
            for (var i = 0; i < list.length; i++) {
                if (MediaRecorder.isTypeSupported(list[i])) { return list[i]; }
            }
        } catch (e) {}
        return '';
    }

    function blobToBase64(blob) {
        return new Promise(function (resolve) {
            try {
                var reader = new FileReader();
                reader.onload = function () {
                    var text = String(reader.result || '');
                    var comma = text.indexOf(',');
                    resolve(comma >= 0 ? text.slice(comma + 1) : '');
                };
                reader.onerror = function () { resolve(''); };
                reader.readAsDataURL(blob);
            } catch (e) { resolve(''); }
        });
    }

    function queueBlob(blob, tid) {
        state.chain = state.chain.then(function () {
            return blobToBase64(blob).then(function (data) {
                if (!data || state.tid !== tid) { return; }
                if (typeof window.__whAudioChunk !== 'function') { return; }
                return Promise.resolve(
                    window.__whAudioChunk(String(tid), data)
                ).catch(function () {});
            });
        }).catch(function () {});
    }

    window.__whAudioStart = function (tid) {
        try { window.__whAudioStop(); } catch (e) {}
        var mix = ensureMixer();
        if (!mix || !state.mixDest || typeof MediaRecorder !== 'function') {
            return false;
        }
        state.tid = String(tid);
        resumeAll();
        try {
            var mime = pickMime();
            var rec = mime
                ? new MediaRecorder(state.mixDest.stream, { mimeType: mime })
                : new MediaRecorder(state.mixDest.stream);
            state.recorder = rec;
            rec.ondataavailable = function (ev) {
                if (ev.data && ev.data.size) {
                    queueBlob(ev.data, state.tid);
                }
            };
            rec.start(250);
            try {
                var media = document.querySelectorAll('audio,video');
                for (var i = 0; i < media.length; i++) {
                    if (!media[i].paused) { hookElement(media[i]); }
                }
            } catch (e) {}
            return true;
        } catch (e) {
            state.recorder = null;
            state.tid = '';
            return false;
        }
    };

    window.__whAudioStop = function () {
        var rec = state.recorder;
        state.recorder = null;
        state.tid = '';
        if (rec) {
            try {
                rec.ondataavailable = null;
                rec.stop();
            } catch (e) {}
        }
        return true;
    };

    wrapAudioContext();
})();
"""


SNIFF_MIME_PREFIXES = ("video/", "audio/", "image/")
SNIFF_MIME_KINDS = {
    "application/pdf": "document",
    "application/msword": "document",
    "application/vnd.ms-excel": "document",
    "application/vnd.ms-powerpoint": "document",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "document",
    "application/epub+zip": "document",
    "text/plain": "document",
    "text/csv": "document",
    "application/json": "document",
    "application/xml": "document",
    "text/xml": "document",
    "application/zip": "archive",
    "application/x-zip-compressed": "archive",
    "application/x-rar-compressed": "archive",
    "application/vnd.rar": "archive",
    "application/x-7z-compressed": "archive",
    "application/x-tar": "archive",
    "application/gzip": "archive",
    "application/x-gzip": "archive",
    "application/vnd.android.package-archive": "installer",
    "application/x-msdownload": "installer",
    "application/x-msi": "installer",
    "application/vnd.apple.mpegurl": "video",
    "application/x-mpegurl": "video",
    "application/dash+xml": "video",
}
SNIFF_MIME_SKIP = ("text/html", "text/css", "javascript", "application/javascript",
                   "font/", "application/x-www-form-urlencoded", "text/event-stream")
SNIFF_EXT_KINDS = {
    "video": {"mp4", "m4v", "webm", "mkv", "avi", "mov", "flv", "wmv", "ts",
              "m3u8", "mpd"},
    "audio": {"mp3", "m4a", "wav", "flac", "ogg", "oga", "aac", "opus", "wma"},
    "image": {"jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "avif", "ico", "tif", "tiff"},
    "document": {"pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt",
                 "csv", "json", "xml", "epub", "rtf", "md"},
    "archive": {"zip", "rar", "7z", "tar", "gz", "bz2", "xz"},
    "installer": {"apk", "exe", "msi", "dmg", "pkg", "deb"},
}


def sniff_kind(mime: str, url: str) -> str:
    mime = (mime or "").split(";")[0].strip().lower()
    if mime and any(skip in mime for skip in SNIFF_MIME_SKIP):
        return ""
    if mime and any(mime.startswith(prefix) for prefix in SNIFF_MIME_PREFIXES):
        return mime.split("/", 1)[0]
    if mime in SNIFF_MIME_KINDS:
        return SNIFF_MIME_KINDS[mime]
    try:
        ext = os.path.splitext(urlparse(url).path)[1].lower().lstrip(".")
    except Exception:
        ext = ""
    if mime and mime.startswith("application/") and ext:
        for kind, extensions in SNIFF_EXT_KINDS.items():
            if ext in extensions:
                return kind
    if not mime:
        for kind, extensions in SNIFF_EXT_KINDS.items():
            if ext in extensions:
                return kind
    return ""


def safe_filename(name: str, fallback: str = "download.bin") -> str:
    name = str(name or "").replace("\\", "/").split("/")[-1].strip()
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)
    return name[:120] or fallback


def disposition_filename(value: str) -> str:
    if not value:
        return ""
    try:
        msg = Message()
        msg["content-disposition"] = value
        return msg.get_filename() or ""
    except Exception:
        return ""


def suggest_download_name(url: str, title: str = "", mime: str = "",
                          disposition: str = "") -> str:
    raw = disposition_filename(disposition)
    if not raw:
        try:
            parsed = urlparse(url)
            if (parsed.scheme or "").lower() in ("http", "https", "file"):
                raw = unquote(parsed.path.rsplit("/", 1)[-1])
        except Exception:
            raw = ""
    raw = safe_filename(raw, "") if raw else ""
    pure_mime = (mime or "").split(";")[0].strip().lower()
    if not raw:
        raw = safe_filename(title or "", "")
    if raw:
        base, ext = os.path.splitext(raw)
        if not ext:
            ext = mimetypes.guess_extension(pure_mime) if pure_mime else ""
            if ext == ".jpe":
                ext = ".jpg"
            raw = base + (ext or "")
    if not raw:
        raw = "download"
        ext = mimetypes.guess_extension(pure_mime) if pure_mime else ""
        raw += (ext or ".bin")
    return safe_filename(raw, "download.bin")


async def launch_browser(playwright, cfg: dict):
    args = [
        "--enable-gpu",
        "--disable-dev-shm-usage",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--no-first-run",
        "--no-default-browser-check",
        "--autoplay-policy=no-user-gesture-required",
    ]
    if IS_WINDOWS:
        args.insert(1, "--use-angle=d3d11")
    else:
        # Termux/Android cannot use the Windows ANGLE backend.  Chromium on
        # Android usually needs its sandbox disabled because Termux has no
        # usable SUID/userns sandbox.
        args = [a for a in args if a != "--enable-gpu"]
        if IS_TERMUX:
            args.extend(["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"])
        if bool(cfg.get("browser_single_process")):
            # Android 12+ limits background child processes; this keeps
            # Chromium below the phantom-process killer threshold.
            args.append("--single-process")

    wanted_executable = (
        str(cfg.get("browser_executable") or "").strip()
        or str(os.environ.get("WH_BROWSER") or "").strip()
    )
    executable_candidates = []
    if wanted_executable:
        executable_candidates.append(wanted_executable)
    if not IS_WINDOWS:
        for name in (
            "chromium", "chromium-browser", "google-chrome",
            "google-chrome-stable", "chrome", "microsoft-edge",
        ):
            found = shutil.which(name)
            if found and found not in executable_candidates:
                executable_candidates.append(found)
    if IS_TERMUX:
        # The x11-repo package installs chromium as ``chromium-browser``.
        # Check $PREFIX/bin directly too, so the server still finds it when
        # launched from an environment with a reduced PATH (and without the
        # convenience ``chromium`` symlink created by setup-termux.sh).
        prefix = os.environ.get("PREFIX") or "/data/data/com.termux/files/usr"
        for name in ("chromium", "chromium-browser"):
            candidate = str(Path(prefix) / "bin" / name)
            if Path(candidate).exists() and candidate not in executable_candidates:
                executable_candidates.append(candidate)

    # On Android/Termux there is no Edge and Playwright's bundled Linux
    # Chromium is not a Termux executable, so prefer a real system browser.
    if IS_TERMUX:
        for executable in executable_candidates:
            if not Path(executable).exists():
                continue
            try:
                browser = await playwright.chromium.launch(
                    headless=True, executable_path=executable, args=args
                )
                log(f"browser launched: {executable}")
                return browser, executable
            except Exception as exc:
                log(f"browser executable {executable} unavailable: {exc}")

    channels = []
    wanted = (cfg.get("browser_channel") or "").strip()
    if wanted and wanted.lower() != "auto":
        channels.append(wanted)
    for name in ("msedge", "chrome"):
        if name not in channels:
            channels.append(name)
    for channel in channels:
        try:
            browser = await playwright.chromium.launch(
                headless=True, channel=channel, args=args
            )
            log(f"browser launched: {channel}")
            return browser, channel
        except Exception as exc:
            log(f"browser channel {channel} unavailable: {exc}")
    for executable in executable_candidates:
        if not Path(executable).exists():
            continue
        try:
            browser = await playwright.chromium.launch(
                headless=True, executable_path=executable, args=args
            )
            log(f"browser launched: {executable}")
            return browser, executable
        except Exception as exc:
            log(f"browser executable {executable} unavailable: {exc}")
    try:
        browser = await playwright.chromium.launch(headless=True, args=args)
        log("browser launched: bundled chromium")
        return browser, "chromium"
    except Exception as exc:
        log(f"bundled chromium launch failed: {exc}")
        raise


class Session:
    def __init__(self, server: "Server", ws, device_id: str = ""):
        self.server = server
        self.ws = ws
        # Stable per-A-device id (from the WebSocket query string).  Download
        # prompts, task lists and cancel/remove operations are scoped to it so
        # two tablets connected to the same B server do not fight over tasks.
        self.device_id = str(device_id or "").strip()[:80] or ("s-" + uuid.uuid4().hex[:10])
        self.cfg = server.cfg
        self.context = None
        self.tabs: dict[str, object] = {}
        self.active = ""
        self._tab_seq = 0
        self._closed = False
        self._close_lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()
        self._state_task = None
        self._state_lock = asyncio.Lock()
        self._cdp = None
        self._cdp_page = None
        self._pending_frame = None
        self._sender_task = None
        self._frames = 0
        self._tasks: set[asyncio.Task] = set()
        # Browser download completion must survive A's WebSocket closing; these
        # tasks keep the browser context alive until they finish.
        self._browser_tasks: set[asyncio.Task] = set()
        self._fallback = False
        self._watchdog_task = None
        self._last_state_sig = None
        self._accept_pages = False
        self._nav_seq = 0
        self._tab_loading: dict[str, bool] = {}
        self._tab_load_seq: dict[str, int] = {}
        self._tab_ua: dict[str, str] = {}
        self._tabs_lock = asyncio.Lock()
        self._tab_cmd_lock = asyncio.Lock()
        self._mode_lock = asyncio.Lock()
        self._activate_lock = asyncio.Lock()
        self._adopt_lock = asyncio.Lock()
        self.ua_mode = "mobile" if self.cfg.get("mobile", True) else "desktop"
        self.viewport_w, self.viewport_h = normalize_viewport(
            self.cfg["viewport_width"], self.cfg["viewport_height"]
        )
        # Downloads / uploads (phone <-> B-side headless browser).
        self._dl_tid = 0
        self._up_seq = 0
        self._upload = None
        self._io_dir = tempfile.mkdtemp(prefix="wh-io-")
        # Cookie persistence ("preserve") vs. ephemeral sessions ("nocookie").
        default_mode = "preserve" if self.cfg.get("cookie_mode") == "preserve" else "nocookie"
        self.cookie_mode = self.server.cookie_jar.mode(self.device_id, default_mode)
        self._cookie_seen: dict[tuple, dict] = {}
        self._cookie_lock = asyncio.Lock()
        # Resource sniffing: tab id -> {url: item}.  Only the active tab's
        # list is shown, but every tab keeps its own entries.
        self._sniff: dict[str, dict[str, dict]] = {}
        self._tab_sniff_url: dict[str, str] = {}
        self._download_hints: dict[str, dict] = {}
        self._active_transfer_task = None
        self._active_transfer_id = ""
        self._source_seq = 0
        self._source_snapshots: dict[str, dict] = {}
        self._viewport_lock = asyncio.Lock()
        # Current-tab audio (limited Web Audio / same-origin media capture).
        self.audio_enabled = False
        self._audio_tid = 0
        self._audio_page = None
        self._audio_started = False
        self._audio_lock = asyncio.Lock()
        self._audio_send_lock = asyncio.Lock()

    # ---------------------------------------------------------------- setup
    async def run(self) -> None:
        await self.setup()
        await self.recv_loop()

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self._tasks.add(task)

        def _done(t):
            self._tasks.discard(t)
            if t.cancelled():
                return
            try:
                exc = t.exception()
            except Exception:
                exc = None
            if exc is not None:
                log(f"task failed: {exc!r}")

        task.add_done_callback(_done)
        return task

    def _spawn_browser(self, coro) -> None:
        """Like _spawn, but intentionally not canceled on A disconnect."""
        task = asyncio.create_task(coro)
        self._browser_tasks.add(task)

        def _done(t):
            self._browser_tasks.discard(t)
            if t.cancelled():
                return
            try:
                exc = t.exception()
            except Exception:
                exc = None
            if exc is not None:
                log(f"browser download task failed: {exc!r}")

        task.add_done_callback(_done)

    async def setup(self) -> None:
        cfg = self.cfg
        width, height = normalize_viewport(self.viewport_w, self.viewport_h)
        mobile = bool(cfg["mobile"])
        self.ua_mode = "mobile" if mobile else "desktop"
        self.viewport_w, self.viewport_h = width, height
        self.context = await self.server.browser.new_context(
            viewport={"width": width, "height": height},
            device_scale_factor=1,
            is_mobile=mobile,
            has_touch=mobile,
            user_agent=MOBILE_UA if mobile else DESKTOP_UA,
            locale="zh-CN",
            timezone_id="Asia/Shanghai",
            ignore_https_errors=bool(cfg["ignore_https_errors"]),
        )
        await self.context.expose_binding("__whCopy", self._clipboard_binding)
        await self.context.add_init_script(COPY_HOOK_JS)
        await self.context.expose_binding("__whAudioChunk", self._audio_binding)
        await self.context.add_init_script(AUDIO_HOOK_JS)
        if self.cookie_mode == "preserve":
            try:
                saved = await self.server.cookie_jar.get(self.device_id)
                if saved:
                    await self.context.add_cookies(saved)
                self._cookie_seen = {cookie_key(c): c for c in saved}
                log(f"session: loaded {len(saved)} cookies from profile")
            except Exception as exc:
                log(f"session: cookie profile load into context failed: {exc}")
        await self.context.route(
            "http://webheadless.local/**", self._route_home
        )
        await self.context.route(
            "http://webheadless.local/", self._route_home
        )
        self.context.on("page", self._on_context_page)
        log("session: context created")
        self._accept_pages = False
        page = await self.context.new_page()
        log("session: first page created")
        self._tab_seq = 1
        self.tabs["t1"] = page
        self.active = "t1"
        self._tab_ua["t1"] = self.ua_mode
        self._tab_loading["t1"] = True
        self._hook_page("t1", page)
        self._accept_pages = True
        await self.attach_screencast(page)
        log(f"session: screencast attached (fallback={self._fallback})")
        # hello is deliberately sent only after the screencast is attached:
        # from this point on the receive loop is about to run, so a client
        # that reacts to hello can navigate immediately without racing setup.
        await self.send_json(
            {
                "t": "hello",
                "version": VERSION,
                "deviceId": self.device_id,
                "viewport": {"w": width, "h": height},
                "mobile": mobile,
                "ua": self.ua_mode,
                "homepage": cfg["homepage"],
                "app": "WebHeadless",
                "cookieMode": self.cookie_mode,
            }
        )
        log("session: hello sent")
        await self.send_state()
        self._spawn(self._periodic_state())
        if self.cookie_mode == "preserve":
            self._spawn(self._periodic_cookies())
        await self._send_downloads_snapshot()
        self._spawn(self._prompt_pending_downloads())
        # The A-side native home page is the user-visible start page.  The
        # hidden remote tab stays blank until A enters a URL or opens a tab.
        self._spawn_nav(page, "goto", "about:blank")
        log(f"session open from {self.ws.remote_address}")

    # ------------------------------------------------------------- plumbing
    async def send_json(self, payload: dict) -> None:
        if self._closed:
            return
        try:
            text = json.dumps(payload, ensure_ascii=False)
            async with self._send_lock:
                await self.ws.send(text)
        except Exception as exc:
            log(f"send_json failed: {exc}")
            await self.close()

    async def _send_raw(self, payload: bytes) -> None:
        if self._closed:
            return
        try:
            async with self._send_lock:
                await self.ws.send(payload)
        except Exception as exc:
            log(f"send_bytes failed: {exc}")
            await self.close()

    async def send_bytes(self, data: bytes) -> None:
        await self._send_raw(data)

    async def send_frame(self, jpeg: bytes) -> None:
        await self._send_raw(bytes([FRAME_JPEG]) + jpeg)

    async def send_download_chunk(self, tid: int, data: bytes) -> None:
        await self._send_raw(bytes([FRAME_DOWNLOAD]) + struct.pack("!I", tid) + data)

    async def send_audio_chunk(self, tid: int, data: bytes) -> None:
        await self._send_raw(bytes([FRAME_AUDIO]) + struct.pack("!I", tid) + data)

    def active_page(self):
        return self.tabs.get(self.active)

    def _hook_page(self, tid: str, page) -> None:
        def changed(*_args):
            self._schedule_state()

        def ready(*_args):
            # domcontentloaded is enough to end the "loading" UI state.  The
            # page may still be fetching images, but it is already usable and
            # frames keep arriving.
            if self._tab_loading.get(tid):
                self._tab_loading[tid] = False
            self._schedule_state()

        def navigated(frame):
            if frame != page.main_frame:
                return
            url = frame.url or ""
            if re.match(r"^(edge|chrome|devtools|chrome-extension|moz-extension):", url, re.I):
                self._spawn(self._drop_internal(tid, page))
                return
            clean = url.split("#", 1)[0]
            previous = self._tab_sniff_url.get(tid)
            if previous is not None and previous != clean:
                self._sniff.pop(tid, None)
            self._tab_sniff_url[tid] = clean
            changed()

        try:
            page.on("domcontentloaded", ready)
            page.on("load", ready)
            page.on("framenavigated", navigated)
            page.on("response", lambda response: self._sniff_response(tid, page, response))
            page.on("popup", lambda popup: self._spawn(self._adopt_page(popup)))
            page.on("close", lambda: self._spawn(self._page_closed(tid)))
            page.on("crash", lambda: self._spawn(self._page_crashed(tid, page)))
            # Real browser downloads and <input type=file> choosers are turned
            # into phone-side IndexedDB save/pick dialogs instead of being
            # left to the invisible B-side browser.
            page.on("download", lambda dl: self._spawn_browser(self._handle_download(page, dl)))
            page.on("filechooser", lambda fc: self._spawn(self._handle_filechooser(page, fc)))
        except Exception as exc:
            log(f"page hooks failed: {exc}")

    def _tab_id_for_page(self, page) -> str:
        for tid, candidate in list(self.tabs.items()):
            if candidate is page:
                return tid
        return ""

    def _on_context_page(self, page) -> None:
        # Popups are handled from _hook_page; context level catches
        # window.open() even when it is not attached to the opener.  The
        # first page created during setup is registered explicitly.
        if not self._accept_pages or self._closed or page in self.tabs.values():
            return
        self._spawn(self._adopt_page(page))

    async def _adopt_page(self, page) -> None:
        if self._closed or page in self.tabs.values():
            return
        # A download makes Edge open its internal downloads hub
        # (edge://downloads-hub/) as a popup. Adopting that would switch the
        # phone to a browser-UI page with a tiny window and break the next
        # touch. Give the popup a moment to reveal its real URL, then ignore
        # (and close) browser-internal pages.
        try:
            # The download hub first appears as about:blank and only then
            # navigates to edge://downloads-hub/. Poll briefly for the real URL.
            for _ in range(8):
                if page.is_closed():
                    return
                if page.url and page.url != "about:blank":
                    break
                await asyncio.sleep(0.15)
        except asyncio.CancelledError:
            raise
        if self._closed or page.is_closed() or page in self.tabs.values():
            return
        async with self._adopt_lock:
            if self._closed or page.is_closed() or page in self.tabs.values():
                return
            url = page.url or ""
            if re.match(r"^(edge|chrome|devtools|chrome-extension|moz-extension):", url, re.I):
                log(f"ignore internal popup {url[:60]}")
                try:
                    await page.close()
                except Exception:
                    pass
                return
            async with self._tabs_lock:
                if self._closed or page.is_closed() or page in self.tabs.values():
                    return
                self._tab_seq += 1
                tid = f"t{self._tab_seq}"
                self.tabs[tid] = page
                self._tab_loading[tid] = False
                self._tab_sniff_url[tid] = (page.url or "").split("#", 1)[0]
            self._hook_page(tid, page)
            await self.activate(tid)

    async def _drop_internal(self, tid: str, page) -> None:
        """Close a tab that turned out to be browser UI (download hub etc.)."""
        switch_to = ""
        need_new = False
        async with self._tabs_lock:
            if self._closed or self.tabs.get(tid) is not page:
                return
            log(f"drop internal tab {tid} {(page.url or '')[:60]}")
            self.tabs.pop(tid, None)
            self._tab_loading.pop(tid, None)
            self._tab_load_seq.pop(tid, None)
            self._tab_ua.pop(tid, None)
            self._sniff.pop(tid, None)
            self._tab_sniff_url.pop(tid, None)
            if not self.tabs:
                self.active = ""
                need_new = True
            elif self.active == tid:
                self.active = next(iter(self.tabs))
                switch_to = self.active
        try:
            await page.close()
        except Exception:
            pass
        if need_new:
            self._spawn(self._new_tab("about:blank", activate=True))
        elif switch_to:
            try:
                await self.activate(switch_to)
            except Exception as exc:
                log(f"activate after internal drop failed: {exc}")
        await self.send_state()

    async def _page_closed(self, tid: str) -> None:
        switch_to = ""
        need_new = False
        page = self.tabs.get(tid)
        audio_closed = page is not None and self._audio_page is page
        async with self._tabs_lock:
            if self._closed or tid not in self.tabs:
                return
            self.tabs.pop(tid, None)
            self._tab_loading.pop(tid, None)
            self._tab_load_seq.pop(tid, None)
            self._tab_ua.pop(tid, None)
            self._sniff.pop(tid, None)
            self._tab_sniff_url.pop(tid, None)
            if not self.tabs:
                need_new = True
                self.active = ""
            elif self.active == tid:
                self.active = next(iter(self.tabs))
                switch_to = self.active
        if audio_closed:
            self._audio_page = None
            self._audio_started = False
        if need_new:
            self._spawn(self._new_tab("about:blank", activate=True))
        elif switch_to:
            try:
                await self.activate(switch_to)
            except Exception as exc:
                log(f"activate after tab close failed: {exc}")
        await self.send_state()

    async def _page_crashed(self, tid: str, page) -> None:
        if self._closed or self.tabs.get(tid) is not page:
            return
        log(f"tab {tid} crashed")
        await self.send_json(
            {"t": "error", "message": "标签页崩溃，已关闭并恢复。"}
        )
        await self.close_tab(tid)

    def _schedule_state(self) -> None:
        if self._closed:
            return
        if self._state_task is None or self._state_task.done():
            self._state_task = asyncio.create_task(self._delayed_state())

    async def _delayed_state(self) -> None:
        try:
            await asyncio.sleep(0.18)
            await self.send_state()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log(f"state error: {exc}")

    async def send_state(self) -> None:
        if self._closed:
            return
        async with self._state_lock:
            tabs = []
            for tid, page in list(self.tabs.items()):
                title = await self._page_title(page)
                try:
                    url = page.url
                except Exception:
                    url = ""
                tabs.append(
                    {
                        "id": tid,
                        "title": title or "新标签页",
                        "url": url,
                        "active": tid == self.active,
                        "loading": bool(self._tab_loading.get(tid)),
                    }
                )
            page = self.active_page()
            try:
                current_url = page.url if page else ""
            except Exception:
                current_url = ""
            await self.send_json(
                {
                    "t": "state",
                    "tabs": tabs,
                    "active": self.active,
                    "viewport": {
                        "w": self.viewport_w,
                        "h": self.viewport_h,
                    },
                    "ua": self.ua_mode,
                    "homepage": self.cfg["homepage"],
                    "url": current_url,
                    "cookieMode": self.cookie_mode,
                    "loading": bool(self._tab_loading.get(self.active)),
                }
            )

    async def _page_title(self, page) -> str:
        try:
            title = await asyncio.wait_for(page.title(), timeout=0.7)
            return str(title or "")[:80]
        except Exception:
            return ""

    async def _periodic_state(self) -> None:
        while not self._closed:
            await asyncio.sleep(2.0)
            try:
                items = []
                for tid, page in list(self.tabs.items()):
                    try:
                        url = page.url
                    except Exception:
                        url = ""
                    title = await self._page_title(page)
                    items.append((tid, url, title, bool(self._tab_loading.get(tid))))
                sig = (self.active, tuple(items))
                if sig != self._last_state_sig:
                    self._last_state_sig = sig
                    await self.send_state()
            except asyncio.CancelledError:
                raise
            except Exception:
                pass

    # ------------------------------------------------------------- streaming
    async def attach_screencast(self, page) -> None:
        if self._closed:
            return
        await self.detach_screencast()
        self._cdp_page = page
        self._frames = 0
        self._fallback = False
        try:
            cdp = await self.context.new_cdp_session(page)
            self._cdp = cdp
            cdp.on("Page.screencastFrame", lambda params: self._on_frame(cdp, params))
            await cdp.send("Page.enable")
            await cdp.send(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": int(self.cfg["jpeg_quality"]),
                    "maxWidth": self.viewport_w,
                    "maxHeight": self.viewport_h,
                    "everyNthFrame": 1,
                },
            )
            self._watchdog_task = asyncio.create_task(self._watchdog(cdp, page))
        except Exception as exc:
            log(f"screencast attach failed: {exc}")
            self._fallback = True
            self._spawn(self._screenshot_loop(page))

    async def detach_screencast(self) -> None:
        if self._watchdog_task:
            self._watchdog_task.cancel()
            self._watchdog_task = None
        if self._sender_task:
            self._sender_task.cancel()
            self._sender_task = None
        self._pending_frame = None
        cdp = self._cdp
        self._cdp = None
        if cdp is not None:
            try:
                await asyncio.wait_for(cdp.send("Page.stopScreencast"), timeout=1.0)
            except Exception:
                pass
            # Do not block a tab switch on detach(); frames from the old
            # session are ignored by the cdp identity check in _on_frame.
            try:
                asyncio.create_task(self._detach_cdp_quietly(cdp))
            except Exception:
                pass

    async def _detach_cdp_quietly(self, cdp) -> None:
        # Detaching can race with session/tab teardown.  Consume the expected
        # "No session with given id" error so asyncio does not print a huge
        # traceback into the log on every tab switch / reconnect.
        try:
            await cdp.detach()
        except Exception:
            pass

    async def _ack(self, cdp, session_id) -> None:
        try:
            await cdp.send("Page.screencastFrameAck", {"sessionId": session_id})
        except Exception:
            pass

    def _on_frame(self, cdp, params: dict) -> None:
        if self._closed or cdp is not self._cdp:
            return
        self._frames += 1
        try:
            data = base64.b64decode(params.get("data", ""))
        except Exception:
            return
        if not data:
            return
        self._pending_frame = data
        self._spawn(self._ack(cdp, params.get("sessionId")))
        if self._sender_task is None or self._sender_task.done():
            self._sender_task = asyncio.create_task(self._send_frames())

    async def _send_frames(self) -> None:
        while not self._closed and self._pending_frame is not None:
            frame_data = self._pending_frame
            self._pending_frame = None
            await self.send_frame(frame_data)
            if self._pending_frame is None:
                break
            # Cap the frame rate; the newest frame always wins.
            await asyncio.sleep(1.0 / max(1, int(self.cfg["max_fps"])))

    async def _watchdog(self, cdp, page) -> None:
        try:
            await asyncio.sleep(2.2)
            if self._closed or self._fallback or page is not self.active_page():
                return
            if self._frames == 0:
                log("screencast produced no frames; using CDP screenshot fallback")
                self._fallback = True
                try:
                    await cdp.send("Page.stopScreencast")
                except Exception:
                    pass
                self._spawn(self._screenshot_loop(page))
        except asyncio.CancelledError:
            raise

    async def _screenshot_loop(self, page) -> None:
        cdp = self._cdp
        interval = max(0.22, 1.0 / max(2, min(4, int(self.cfg["max_fps"]))))
        while (
            not self._closed
            and self._fallback
            and page is self.active_page()
            and self._cdp is cdp
            and cdp is not None
        ):
            try:
                result = await cdp.send(
                    "Page.captureScreenshot",
                    {
                        "format": "jpeg",
                        "quality": int(self.cfg["jpeg_quality"]),
                        "fromSurface": False,
                        "captureBeyondViewport": False,
                    },
                )
                data = base64.b64decode(result.get("data", ""))
                if data:
                    await self.send_frame(data)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log(f"screenshot fallback: {exc}")
                await asyncio.sleep(1.0)
            await asyncio.sleep(interval)

    # ------------------------------------------------------------- navigation
    def _spawn_nav(self, page, action: str, url: str = "") -> None:
        """Start a navigation without blocking the WebSocket receive loop."""
        if self._closed:
            return
        tid = self._tab_id_for_page(page)
        if not tid:
            return
        self._nav_seq += 1
        token = self._nav_seq
        self._tab_load_seq[tid] = token
        self._tab_loading[tid] = True
        self._spawn(self._run_nav(page, tid, action, url, token))

    async def _run_nav(self, page, tid: str, action: str, url: str, token: int) -> None:
        error = ""
        try:
            if action == "goto":
                target = normalize_url(url, self.cfg["homepage"])
                await page.goto(target, wait_until="domcontentloaded", timeout=45000)
            elif action == "home":
                await page.goto(
                    self.cfg["homepage"], wait_until="domcontentloaded", timeout=45000
                )
            elif action == "back":
                await page.go_back(wait_until="domcontentloaded", timeout=20000)
            elif action == "forward":
                await page.go_forward(wait_until="domcontentloaded", timeout=20000)
            elif action == "reload":
                await page.reload(wait_until="domcontentloaded", timeout=30000)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error = str(exc).split("\n")[0][:180]
        # A newer navigation supersedes this one; its result/error is noise.
        current = self._tab_load_seq.get(tid) == token and self.tabs.get(tid) is page
        if not current or self._closed:
            return
        self._tab_loading[tid] = False
        if error:
            await self.send_json({"t": "error", "message": "打开失败: " + error})
        if self.audio_enabled and page is self.active_page() and not self._closed:
            await self._audio_start()
        await self.send_state()

    async def _new_tab(self, url: str, activate: bool = True) -> None:
        if self._closed:
            return
        try:
            page = await self.context.new_page()
        except Exception as exc:
            await self.send_json(
                {"t": "error", "message": "新建标签页失败：" + str(exc)[:140]}
            )
            return
        # The context "page" event may already have adopted this page while
        # new_page() was awaiting; reuse that tab id instead of duplicating.
        tid = None
        for key, value in self.tabs.items():
            if value is page:
                tid = key
                break
        if tid is None:
            async with self._tabs_lock:
                for key, value in self.tabs.items():
                    if value is page:
                        tid = key
                        break
                if tid is None:
                    self._tab_seq += 1
                    tid = f"t{self._tab_seq}"
                    self.tabs[tid] = page
                    self._tab_sniff_url[tid] = (page.url or "").split("#", 1)[0]
            self._hook_page(tid, page)
        # Mark it loading before activate() publishes state: the client then
        # knows the blank tab is about to navigate instead of deciding that a
        # loaded-but-blank page is stuck.
        self._tab_loading[tid] = True
        try:
            await self._ensure_tab_ua(tid, page)
        except Exception as exc:
            log(f"apply ua on new tab failed: {exc}")
        if activate:
            await self.activate(tid)
        else:
            await self.send_state()
        self._spawn_nav(page, "goto", url)

    async def activate(self, tid: str) -> None:
        page = self.tabs.get(tid)
        if page is None or self._closed:
            return
        async with self._activate_lock:
            if self._closed or self.tabs.get(tid) is not page:
                return
            # _adopt_page and _new_tab can both request the same tab; only
            # the first one needs to rebuild the screencast.
            if self.active == tid and self._cdp_page is page and self._cdp is not None:
                await self.send_state()
                return
            self.active = tid
            try:
                await self._ensure_tab_ua(tid, page)
            except Exception as exc:
                log(f"apply ua on activate failed: {exc}")
            await self.attach_screencast(page)
            await self.send_state()
            try:
                await page.bring_to_front()
            except Exception:
                pass
            if self.audio_enabled and not self._closed:
                await self._audio_start()

    async def close_tab(self, tid: str) -> None:
        page = self.tabs.get(tid)
        if page is None:
            return
        try:
            await page.close()
        except Exception:
            pass
        if tid in self.tabs:
            await self._page_closed(tid)

    async def _open_internal(self, page_kind: str) -> None:
        targets = {
            "downloads": "http://webheadless.local/downloads",
            "resources": "http://webheadless.local/downloads?tab=resources",
            "sniffer": "http://webheadless.local/downloads?tab=resources",
            "cookies": "http://webheadless.local/cookies",
        }
        url = targets.get((page_kind or "downloads").lower(), targets["downloads"])
        await self._new_tab(url, activate=True)

    async def _make_source_snapshot(self):
        page = self.active_page()
        if page is None:
            return "", None
        try:
            source = await page.content()
            title = await self._page_title(page)
            url = page.url
        except Exception as exc:
            await self.send_json({"t": "error", "message": "读取页面源码失败：" + str(exc)[:120]})
            return "", None
        truncated = False
        if len(source) > 4 * 1024 * 1024:
            source = source[:4 * 1024 * 1024] + "\n\n<!-- 源码过长，已截断 -->"
            truncated = True
        self._source_seq += 1
        sid = f"s{self._source_seq}"
        snapshot = {
            "title": title,
            "url": url,
            "source": source,
            "truncated": truncated,
        }
        self._source_snapshots[sid] = snapshot
        while len(self._source_snapshots) > 12:
            oldest = next(iter(self._source_snapshots))
            self._source_snapshots.pop(oldest, None)
        return sid, snapshot

    async def _view_source(self) -> None:
        sid, snapshot = await self._make_source_snapshot()
        if not sid:
            return
        await self._new_tab(
            "http://webheadless.local/source?id=" + quote(sid), activate=True
        )

    async def _source_get(self) -> None:
        """Return the snapshot over WebSocket for the A-side native source page."""
        sid, snapshot = await self._make_source_snapshot()
        if not sid or snapshot is None or self._closed:
            return
        await self.send_json(
            {
                "t": "source",
                "id": sid,
                "title": snapshot.get("title", ""),
                "url": snapshot.get("url", ""),
                "source": snapshot.get("source", ""),
                "truncated": bool(snapshot.get("truncated")),
            }
        )

    def _render_source_page(self, snapshot: dict) -> str:
        safe_title = html.escape(snapshot.get("title", "") or "未命名页面")
        safe_url = html.escape(snapshot.get("url", "") or "")
        safe_source = html.escape(snapshot.get("source", "") or "")
        note = " · 内容过长，已截断" if snapshot.get("truncated") else ""
        return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>查看源码 · {safe_title}</title>
<link rel="stylesheet" href="/internal.css">
</head><body class="page-source-page">
<div class="page-wrap wide">
  <header class="page-head">
    <div class="page-brand">WebHeadless</div>
    <nav class="page-nav"><a href="/">主页</a><a href="/downloads">下载与嗅探</a><a href="/cookies">Cookie</a></nav>
  </header>
  <div class="page-title-row">
    <div><h1>查看源码</h1><p class="page-sub">{safe_title} · {safe_url}{html.escape(note)}</p></div>
  </div>
  <div class="source-tip">这是打开源码时的页面 HTML 快照；脚本运行后的 DOM 可能与此不同。</div>
  <pre class="source-code">{safe_source}</pre>
</div>
</body></html>"""

    async def _route_home(self, route) -> None:
        request = route.request
        parsed = urlparse(request.url)
        path = parsed.path
        try:
            if path.startswith("/api/"):
                try:
                    body = json.loads(request.post_data) if request.post_data else {}
                except Exception:
                    body = {}
                if not isinstance(body, dict):
                    body = {}
                status, payload = await self._handle_internal_api(path, request.method, body)
                await route.fulfill(
                    status=status,
                    content_type="application/json; charset=utf-8",
                    headers={"Cache-Control": "no-store"},
                    body=json.dumps(payload, ensure_ascii=False),
                )
                return
            if path == "/":
                body = DEPRECATED_HOME_PAGE
                ctype = "text/html; charset=utf-8"
            elif path in ("/downloads", "/cookies"):
                filename = "downloads.html" if path == "/downloads" else "cookies.html"
                body = (INTERNAL_DIR / filename).read_text(encoding="utf-8")
                ctype = "text/html; charset=utf-8"
            elif path in ("/internal.css", "/downloads.js", "/cookies.js"):
                body = (INTERNAL_DIR / path.lstrip("/")).read_text(encoding="utf-8")
                if path.endswith(".css"):
                    ctype = "text/css; charset=utf-8"
                else:
                    ctype = "application/javascript; charset=utf-8"
            elif path == "/source":
                sid = (parse_qs(parsed.query).get("id") or [""])[0]
                snapshot = self._source_snapshots.get(sid)
                if not snapshot:
                    await route.fulfill(
                        status=404,
                        content_type="text/html; charset=utf-8",
                        body="<h1>源码快照已失效</h1>",
                    )
                    return
                body = self._render_source_page(snapshot)
                ctype = "text/html; charset=utf-8"
            elif path == "/favicon.ico":
                await route.fulfill(status=204, body="")
                return
            else:
                await route.fulfill(
                    status=404,
                    content_type="text/html; charset=utf-8",
                    body="<h1>404</h1>",
                )
                return
            await route.fulfill(
                status=200,
                content_type=ctype,
                headers={"Cache-Control": "no-store"},
                body=body,
            )
        except Exception as exc:
            log(f"internal route failed {path}: {exc}")
            try:
                await route.fulfill(
                    status=500,
                    content_type="text/plain; charset=utf-8",
                    body="Internal page failed: " + str(exc)[:200],
                )
            except Exception:
                try:
                    await route.abort()
                except Exception:
                    pass

    async def _resource_list(self) -> list[dict]:
        items = []
        seen = set()
        order = [self.active] + [tid for tid in self._sniff if tid != self.active]
        for tid in order:
            for item in reversed(list(self._sniff.get(tid, {}).values())):
                key = item.get("url")
                if not key or key in seen:
                    continue
                seen.add(key)
                entry = dict(item)
                entry.setdefault("tab", tid)
                items.append(entry)
        return items

    async def _cookie_api_payload(self) -> dict:
        cookies = await self.context.cookies()
        items = self._cookie_payload(cookies)
        return {
            "ok": True,
            "cookies": items,
            "total": len(items),
            "mode": self.cookie_mode,
        }

    async def _handle_internal_api(self, path: str, method: str, body: dict):
        manager = self.server.downloads
        if path == "/api/downloads" and method == "GET":
            version, items = manager.snapshot(self.device_id)
            return 200, {"ok": True, "version": version, "items": items}
        match = re.match(r"^/api/downloads/([^/]+)/(cancel|retry|remove|prompt)$", path)
        if match:
            if method != "POST":
                return 405, {"ok": False, "message": "method not allowed"}
            task_id = unquote(match.group(1))
            action = match.group(2)
            if action == "cancel":
                ok, message = await self.server.cancel_download_task(
                    task_id, self.device_id
                )
                return (200 if ok else 409), {"ok": ok, "message": message}
            if action == "remove":
                ok, message = manager.remove_task(task_id, self.device_id)
                return (200 if ok else 409), {"ok": ok, "message": message}
            if action == "retry":
                new_id, message = manager.retry_task(task_id, self.device_id)
                if not new_id:
                    return 409, {"ok": False, "message": message}
                await manager.start_download(new_id)
                await self._send_download_prompt(new_id, force=False)
                return 200, {"ok": True, "id": new_id}
            # prompt for saving an already completed task
            if not manager.owns(task_id, self.device_id):
                return 409, {"ok": False, "message": "该下载任务属于其他设备"}
            task = manager.get_public(task_id)
            if not task or task.get("state") in ("saved", "failed", "canceled"):
                return 409, {"ok": False, "message": "下载任务已结束"}
            await self._send_download_prompt(task_id, force=True)
            return 200, {"ok": True}
        if path == "/api/resources" and method == "GET":
            return 200, {"ok": True, "items": await self._resource_list()}
        match = re.match(r"^/api/resources/([^/]+)/download$", path)
        if match:
            if method != "POST":
                return 405, {"ok": False, "message": "method not allowed"}
            rid = unquote(match.group(1))
            item, page = self._find_resource(rid)
            if not item:
                return 404, {"ok": False, "message": "资源已失效，请刷新列表"}
            referer = ""
            title = ""
            if page is not None:
                try:
                    referer = page.url
                    title = await self._page_title(page)
                except Exception:
                    referer, title = "", ""
            task_id = await self._create_manual_task(
                item["url"], item.get("name") or "resource", item.get("mime") or "",
                int(item.get("size") or 0), "resource", referer, title, can_retry=True,
            )
            return 200, {"ok": True, "id": task_id}
        if path == "/api/cookies" and method == "GET":
            return 200, await self._cookie_api_payload()
        if path == "/api/cookies/site-delete" and method == "POST":
            site = str(body.get("site", "") or "")
            if not site:
                return 400, {"ok": False, "message": "缺少站点"}
            cookies = await self.context.cookies()
            targets = [
                {"name": c.get("name", ""), "domain": c.get("domain", ""),
                 "path": c.get("path", "/")}
                for c in cookies if cookie_site(c.get("domain", "")) == site
            ]
            if targets:
                await self._handle_cookie_delete({"cookies": targets})
            return 200, await self._cookie_api_payload()
        if path == "/api/cookies/delete" and method == "POST":
            raw = body.get("cookies")
            if isinstance(raw, list) and raw:
                await self._handle_cookie_delete({"cookies": raw})
            return 200, await self._cookie_api_payload()
        if path == "/api/cookies/clear" and method == "POST":
            await self._handle_cookie_clear()
            return 200, await self._cookie_api_payload()
        return 404, {"ok": False, "message": "not found"}

    async def _ensure_tab_ua(self, tid: str, page) -> None:
        if self._tab_ua.get(tid) == self.ua_mode:
            return
        await self._apply_ua(page, self.ua_mode, False)
        self._tab_ua[tid] = self.ua_mode

    async def _apply_emulation(self, page, mode: str, width: int, height: int,
                               reload_page: bool = False) -> None:
        info = UA_MODES.get(mode, UA_MODES["mobile"])
        # A dedicated CDP session avoids interfering with the screencast
        # session that owns the Page domain frame stream.
        cdp = await self.context.new_cdp_session(page)
        try:
            await page.set_viewport_size({"width": width, "height": height})
        except Exception:
            pass
        await cdp.send(
            "Emulation.setUserAgentOverride",
            {"userAgent": info["ua"], "acceptLanguage": "zh-CN"},
        )
        await cdp.send(
            "Emulation.setDeviceMetricsOverride",
            {
                "width": width,
                "height": height,
                "deviceScaleFactor": 1,
                "mobile": bool(info["mobile"]),
                "screenWidth": width,
                "screenHeight": height,
            },
        )
        try:
            await cdp.send(
                "Emulation.setTouchEmulationEnabled",
                {"enabled": bool(info["mobile"]), "maxTouchPoints": 5 if info["mobile"] else 1},
            )
        except Exception:
            pass
        if reload_page:
            try:
                await page.reload(wait_until="domcontentloaded", timeout=30000)
            except Exception:
                pass
        try:
            await cdp.detach()
        except Exception:
            pass

    async def _apply_ua(self, page, mode: str, reload_page: bool = False) -> None:
        await self._apply_emulation(
            page, mode, self.viewport_w, self.viewport_h, reload_page
        )

    async def set_mode(self, mode: str) -> None:
        if mode not in UA_MODES or self._closed:
            return
        targets = [
            (tid, page) for tid, page in list(self.tabs.items())
            if page is not None
        ]
        if not targets:
            return
        old_mode = self.ua_mode
        self.ua_mode = mode
        tokens = {}
        for tid, _page in targets:
            self._nav_seq += 1
            tokens[tid] = self._nav_seq
            self._tab_load_seq[tid] = self._nav_seq
            self._tab_loading[tid] = True
        ok = True
        try:
            async with self._activate_lock:
                # UA is a session-wide setting: update every existing tab,
                # not just the currently active one.  Each page is reloaded
                # so pages that read navigator.userAgent at startup also pick
                # up the new value.
                for tid, page in targets:
                    if self._closed or page.is_closed() or tid not in self.tabs:
                        continue
                    try:
                        await self._apply_ua(page, mode, True)
                        self._tab_ua[tid] = mode
                    except Exception as exc:
                        ok = False
                        log(f"apply UA to tab {tid} failed: {exc}")
                active = self.active_page()
                if active is not None:
                    await self.attach_screencast(active)
        except Exception as exc:
            self.ua_mode = old_mode
            if not self._closed:
                log(f"set_mode failed: {exc}")
                await self.send_json({"t": "error", "message": "切换视图失败：" + str(exc)[:120]})
            ok = False
        for tid, token in tokens.items():
            if self._tab_load_seq.get(tid) == token:
                self._tab_loading[tid] = False
        if self.audio_enabled and not self._closed:
            await self._audio_start()
        await self.send_state()
        if ok and not self._closed:
            await self.send_json(
                {"t": "toast", "message": "已切换为" + UA_MODES[mode]["label"]}
            )

    async def set_viewport(self, width, height) -> None:
        """Change this session's remote resolution without touching other A devices."""
        new_w, new_h = normalize_viewport(width, height)
        if self._closed:
            return
        async with self._viewport_lock:
            if (new_w, new_h) == (self.viewport_w, self.viewport_h):
                await self.send_json(
                    {"t": "viewport", "width": new_w, "height": new_h}
                )
                await self.send_state()
                return
            old_w, old_h = self.viewport_w, self.viewport_h
            try:
                async with self._activate_lock:
                    for page in list(self.tabs.values()):
                        try:
                            if not page.is_closed():
                                await self._apply_emulation(
                                    page, self.ua_mode, new_w, new_h, False
                                )
                        except Exception as exc:
                            log(f"apply viewport to tab failed: {exc}")
                    self.viewport_w, self.viewport_h = new_w, new_h
                    active = self.active_page()
                    if active is not None:
                        await self.attach_screencast(active)
                        # The page may be static, in which case screencast does
                        # not emit a fresh frame on reattach.  Push one snapshot
                        # so the A-side canvas immediately reflects the new size.
                        try:
                            shot = await self._cdp.send(
                                "Page.captureScreenshot",
                                {
                                    "format": "jpeg",
                                    "quality": int(self.cfg["jpeg_quality"]),
                                    "fromSurface": False,
                                    "captureBeyondViewport": False,
                                },
                            )
                            data = base64.b64decode(shot.get("data", ""))
                            if data:
                                await self.send_frame(data)
                        except Exception as exc:
                            log(f"viewport snapshot failed: {exc}")
            except Exception as exc:
                self.viewport_w, self.viewport_h = old_w, old_h
                if not self._closed:
                    log(f"set_viewport failed: {exc}")
                    await self.send_json(
                        {"t": "error", "message": "修改分辨率失败：" + str(exc)[:120]}
                    )
                return
            await self.send_json({"t": "viewport", "width": new_w, "height": new_h})
            await self.send_state()
            await self.send_json(
                {"t": "toast", "message": f"分辨率已调整为 {new_w}×{new_h}（仅本设备）"}
            )
            log(f"viewport -> {new_w}x{new_h} for device {self.device_id}")

    # ------------------------------------------------------------- audio
    async def _audio_stop_unlocked(self, notify: bool = True) -> None:
        page = self._audio_page
        self._audio_page = None
        self._audio_started = False
        if page is not None:
            try:
                if not page.is_closed():
                    await asyncio.wait_for(
                        page.evaluate(
                            "() => !!(window.__whAudioStop && window.__whAudioStop())"
                        ),
                        timeout=1.5,
                    )
            except Exception:
                pass
        if notify and not self._closed:
            await self.send_json({"t": "audio", "enabled": False})

    async def _audio_stop(self, notify: bool = True) -> None:
        async with self._audio_lock:
            await self._audio_stop_unlocked(notify)

    async def _audio_start(self) -> None:
        async with self._audio_lock:
            if not self.audio_enabled or self._closed:
                return
            await self._audio_stop_unlocked(False)
            page = self.active_page()
            if page is None:
                await self.send_json(
                    {"t": "audio", "enabled": False, "reason": "当前没有活动标签页"}
                )
                return
            self._audio_tid += 1
            tid = self._audio_tid
            self._audio_page = page
            self._audio_started = False
            # Announce the tid before starting the page recorder so an early
            # chunk can never arrive before A knows which stream it belongs to.
            await self.send_json({"t": "audio", "enabled": True, "tid": tid})
            ok = False
            try:
                ok = bool(await asyncio.wait_for(
                    page.evaluate(
                        "(tid) => !!(window.__whAudioStart && "
                        "window.__whAudioStart(String(tid)))",
                        tid,
                    ),
                    timeout=3.0,
                ))
            except Exception as exc:
                log(f"audio start failed: {exc}")
            if ok and self.audio_enabled and self._audio_page is page:
                self._audio_started = True
            else:
                if self._audio_page is page:
                    self._audio_page = None
                if not self._closed:
                    await self.send_json(
                        {
                            "t": "audio",
                            "enabled": False,
                            "reason": "当前页面暂时不支持音频捕获",
                        }
                    )

    async def _run_set_audio(self, enabled: bool) -> None:
        self.audio_enabled = bool(enabled)
        if self.audio_enabled:
            await self._audio_start()
        else:
            await self._audio_stop(True)

    # ------------------------------------------------------- downloads
    @staticmethod
    def _safe_name(name: str, fallback: str = "download.bin") -> str:
        return safe_filename(name, fallback)

    async def _handle_download(self, page, download) -> None:
        """Register a browser download as a B-side background task.

        Playwright gives us no progress API, so we bind the download to the
        browser-level CDP progress GUID (when available) before calling
        save_as().  The file is written to the server-level download store, not
        the session temp dir, and Session.close waits for this coroutine.
        """
        manager = self.server.downloads
        task_id = ""
        target = None
        try:
            url = download.url or ""
            hints = self._download_hints.get(url) or {}
            raw_name = (
                download.suggested_filename
                or (hints.get("name") if hints else "")
                or os.path.basename(urlparse(url).path)
                or ""
            )
            try:
                title = await self._page_title(page)
            except Exception:
                title = ""
            mime = (hints.get("mime") if hints else "") or mimetypes.guess_type(raw_name)[0] or ""
            name = safe_filename(
                raw_name or suggest_download_name(url, title, mime), "download.bin"
            )
            size = int((hints or {}).get("size") or 0)
            page_url = ""
            try:
                page_url = page.url
            except Exception:
                page_url = ""
            headers = await self._download_headers(url, page_url)
            scheme = (urlparse(url).scheme or "").lower()
            can_retry = scheme in ("http", "https", "data", "file")
            task_id = manager.new_task(
                name, mime, url, page_url, title, source="browser",
                state="downloading", size=size, headers=headers,
                can_retry=can_retry, owner=self.device_id,
            )
            target = manager.target_file(task_id)
            guid = ""
            try:
                guid = self.server.claim_download_guid(download, url, raw_name)
            except Exception:
                guid = ""
            if guid:
                self.server.bind_download_progress(task_id, guid)

            async def cancel_cb():
                try:
                    await download.cancel()
                except Exception:
                    pass
            manager.register_cancel_callback(task_id, cancel_cb)
            await self._send_download_prompt(task_id, force=False)
            if target is None:
                raise RuntimeError("download storage unavailable")
            current = manager.get_public(task_id)
            if not current or current.get("state") == "canceled":
                try:
                    target.unlink()
                except OSError:
                    pass
                return
            await asyncio.wait_for(download.save_as(str(target)), timeout=7200)
            try:
                final_size = target.stat().st_size
            except OSError:
                final_size = size
            if manager.complete(task_id, final_size, mime):
                log(f"browser download ready {task_id} {name} {final_size} bytes")
            else:
                try:
                    target.unlink()
                except OSError:
                    pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            public = manager.get_public(task_id) if task_id else None
            if public and public.get("state") not in ("canceled", "saved"):
                if "cancel" in str(exc).lower() and public.get("state") == "canceled":
                    pass
                else:
                    manager.fail(task_id, str(exc).split("\n")[0][:200])
            if target is not None:
                try:
                    target.unlink()
                except OSError:
                    pass
            if task_id:
                log(f"browser download failed {task_id}: {exc}")
        finally:
            if task_id:
                manager.clear_runtime(task_id)

    async def _download_headers(self, url: str, referer: str) -> dict:
        headers = {
            "User-Agent": MOBILE_UA if self.ua_mode == "mobile" else DESKTOP_UA,
            "Accept": "*/*",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Accept-Encoding": "identity",
        }
        scheme = (urlparse(url).scheme or "").lower()
        if referer and urlparse(referer).scheme in ("http", "https"):
            headers["Referer"] = referer
        if scheme in ("http", "https") and self.context is not None:
            try:
                cookies = await self.context.cookies(urls=[url])
                if cookies:
                    headers["Cookie"] = "; ".join(
                        f"{c.get('name', '')}={c.get('value', '')}" for c in cookies
                    )
            except Exception as exc:
                log(f"download cookie lookup failed: {exc}")
        return headers

    async def _send_download_prompt(self, task_id: str, force: bool = False) -> None:
        if self._closed:
            return
        if not self.server.downloads.owns(task_id, self.device_id):
            return
        task = self.server.downloads.get_public(task_id)
        if not task:
            return
        if task.get("state") in ("saved", "failed", "canceled"):
            return
        if task.get("localAssigned") and not force:
            return
        await self.send_json(
            {
                "t": "download",
                "id": task["id"],
                "name": task["name"],
                "size": task["size"],
                "mime": task["mime"],
                "url": task["url"],
                "page": task["page"],
                "title": task["title"],
                "source": task["source"],
                "state": task["state"],
                "force": bool(force),
            }
        )

    async def _send_downloads_snapshot(self) -> None:
        if self._closed:
            return
        version, items = self.server.downloads.snapshot(self.device_id)
        await self.send_json({"t": "downloads", "items": items, "version": version})

    async def _prompt_pending_downloads(self) -> None:
        if self._closed:
            return
        for task in self.server.downloads.needs_location_tasks(self.device_id):
            await self._send_download_prompt(task["id"], force=False)

    async def _create_manual_task(self, url: str, name: str, mime: str, size: int,
                                  source: str, referer: str, title: str,
                                  can_retry: bool = True) -> str:
        headers = await self._download_headers(url, referer)
        task_id = self.server.downloads.new_task(
            name, mime, url, referer, title, source=source, state="queued",
            size=size, headers=headers, can_retry=can_retry, owner=self.device_id,
        )
        # The B-side download must not wait for A to pick a local save folder:
        # A may close the file sheet, leave, or lose its connection.  The save
        # location is only needed later for the IndexedDB transfer.
        await self.server.downloads.start_download(task_id)
        await self._send_download_prompt(task_id, force=False)
        return task_id

    def _create_inline_task(self, name: str, data: bytes, mime: str, url: str,
                            page: str, title: str) -> str:
        manager = self.server.downloads
        task_id = manager.new_task(
            name, mime, url, page, title, source="current", state="queued",
            size=len(data), headers={}, can_retry=False, owner=self.device_id,
        )
        target = manager.target_file(task_id)
        if target is None:
            raise RuntimeError("download storage unavailable")
        target.write_bytes(data)
        manager.complete(task_id, len(data), mime)
        return task_id

    async def _download_current(self) -> None:
        page = self.active_page()
        if page is None:
            return
        try:
            url = page.url
            title = await self._page_title(page)
        except Exception:
            url, title = "", ""
        if not url or url == "about:blank":
            await self.send_json({"t": "error", "message": "当前没有可下载的地址"})
            return
        scheme = (urlparse(url).scheme or "").lower()
        if url.startswith("blob:"):
            await self.send_json(
                {"t": "error", "message": "当前是 blob: 地址，无法直接下载；请尝试资源嗅探"}
            )
            return
        if (urlparse(url).hostname or "").lower() == "webheadless.local":
            try:
                source = await page.content()
                data = source.encode("utf-8")
                name = suggest_download_name(url, title, "text/html", "")
                task_id = self._create_inline_task(
                    name, data, "text/html; charset=utf-8", url, url, title
                )
                await self._send_download_prompt(task_id, force=False)
            except Exception as exc:
                await self.send_json(
                    {"t": "error", "message": "下载当前页面失败：" + str(exc)[:140]}
                )
            return
        if scheme not in ("http", "https", "data", "file"):
            await self.send_json(
                {"t": "error", "message": "该地址无法直接下载（仅支持 http/https/data/file）"}
            )
            return
        name = suggest_download_name(url, title, "", "")
        mime = mimetypes.guess_type(name)[0] or ""
        try:
            task_id = await self._create_manual_task(
                url, name, mime, 0, "current", url, title, can_retry=True
            )
            if task_id and not self._closed:
                await self.send_json(
                    {"t": "toast", "message": "请选择保存位置，确认后开始后台下载"}
                )
        except Exception as exc:
            await self.send_json(
                {"t": "error", "message": "下载当前地址失败：" + str(exc)[:140]}
            )

    def _find_resource(self, rid: str):
        if not rid:
            return None, None
        for tid, bucket in list(self._sniff.items()):
            for candidate in bucket.values():
                if candidate.get("id") == rid or candidate.get("url") == rid:
                    page = self.tabs.get(tid)
                    return candidate, page
        return None, None

    async def _handle_resource_download(self, rid: str) -> None:
        log(f"resource download request id={rid[:24]}")
        item, page = self._find_resource(rid)
        if not item:
            log(f"resource not found: {rid[:24]}")
            await self.send_json({"t": "error", "message": "该资源已失效，请刷新资源列表"})
            return
        referer = ""
        title = ""
        if page is not None:
            try:
                referer = page.url
                title = await self._page_title(page)
            except Exception:
                referer, title = "", ""
        try:
            task_id = await self._create_manual_task(
                item["url"], item.get("name") or "resource", item.get("mime") or "",
                int(item.get("size") or 0), "resource", referer, title,
                can_retry=True,
            )
            if task_id and not self._closed:
                await self.send_json(
                    {"t": "toast", "message": "请选择保存位置，确认后开始后台下载"}
                )
        except Exception as exc:
            await self.send_json(
                {"t": "error", "message": "资源下载失败：" + str(exc)[:140]}
            )

    # --------------------------------------------------- resource sniffing
    def _sniff_response(self, tid: str, page, response) -> None:
        if self._closed:
            return
        try:
            url = response.url or ""
            if not url or url.startswith(("data:", "blob:", "about:", "edge://", "chrome://")):
                return
            if (urlparse(url).hostname or "").lower() == "webheadless.local":
                return
            status = int(response.status or 0)
            if status >= 400 or status == 204:
                return
            headers = response.headers or {}
            mime = (headers.get("content-type") or "").split(";")[0].strip().lower()
            disposition = headers.get("content-disposition") or ""
            size = 0
            try:
                size = int(headers.get("content-length") or 0)
            except (TypeError, ValueError):
                size = 0
            try:
                hint_name = disposition_filename(disposition)
                if not hint_name:
                    hint_name = unquote(urlparse(url).path.rsplit("/", 1)[-1])
                self._download_hints[url] = {
                    "size": size,
                    "mime": mime,
                    "name": safe_filename(hint_name, ""),
                }
                while len(self._download_hints) > 1024:
                    self._download_hints.pop(next(iter(self._download_hints)), None)
            except Exception:
                pass
            kind = sniff_kind(mime, url)
            if not kind and disposition:
                # /download?id=123 with an octet-stream body is still a useful
                # resource when Content-Disposition carries a real filename.
                dname = disposition_filename(disposition)
                if dname:
                    kind = sniff_kind(mime, "http://local/" + dname)
            if not kind:
                return
            # Very small unknown binary blobs are usually beacons/telemetry.
            if kind == "other" and not size:
                return
            try:
                guessed = mimetypes.guess_type(urlparse(url).path)[0] or ""
            except Exception:
                guessed = ""
            item = {
                "id": "r" + hashlib.sha1(url.encode("utf-8", "replace")).hexdigest()[:12],
                "url": url,
                "name": suggest_download_name(url, "", mime, disposition),
                "mime": mime or guessed,
                "size": size,
                "kind": kind,
                "page": page.url if page else "",
                "tab": tid,
            }
            if not item["name"]:
                return
            bucket = self._sniff.setdefault(tid, {})
            if url in bucket:
                del bucket[url]
            bucket[url] = item
            while len(bucket) > RESOURCE_LIMIT_PER_TAB:
                bucket.pop(next(iter(bucket)), None)
        except Exception:
            pass

    async def _send_resources(self) -> None:
        page = self.active_page()
        tid = self.active
        if page is None:
            return
        items = list(reversed(list(self._sniff.get(tid, {}).values())))
        try:
            url = page.url
            title = await self._page_title(page)
        except Exception:
            url, title = "", ""
        await self.send_json(
            {
                "t": "resources",
                "items": items,
                "activeTab": tid,
                "url": url[:2048],
                "title": title,
                "count": len(items),
            }
        )

    async def _download_assign(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        folder_path = str(msg.get("folderPath", ""))[:500]
        name = str(msg.get("name", ""))[:160]
        manager = self.server.downloads
        task, previous, error = manager.assign_location(
            task_id, folder_path, name, self.device_id
        )
        if not task:
            await self.send_json({"t": "error", "message": error or "下载任务不存在"})
            await self._send_downloads_snapshot()
            return
        if previous == "queued":
            await manager.start_download(task_id)
        await self._send_downloads_snapshot()
        log(f"download assigned {task_id} -> {folder_path}/{name}")

    async def _download_transfer(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        if not task_id or self._closed:
            return
        if not self.server.downloads.owns(task_id, self.device_id):
            await self._send_downloads_snapshot()
            return
        if self._active_transfer_task is not None and not self._active_transfer_task.done():
            return
        manager = self.server.downloads
        task = manager.get_public(task_id)
        if (
            not task
            or task.get("state") != "completed"
            or not task.get("localAssigned")
            or not task.get("available")
        ):
            await self._send_downloads_snapshot()
            return
        if task.get("transferActive"):
            return
        manager.set_transfer(task_id, True, 0)
        self._dl_tid += 1
        tid = self._dl_tid
        self._active_transfer_id = task_id
        self._active_transfer_task = self._spawn(
            self._stream_download_task(task_id, tid)
        )

    async def _stream_download_task(self, task_id: str, tid: int) -> None:
        manager = self.server.downloads
        sent = 0
        error = ""
        try:
            path = manager.payload_file(task_id)
            task = manager.get_public(task_id)
            if path is None or not task:
                error = "B 端临时文件不存在"
                return
            size = int(task.get("size", 0) or 0)
            await self.send_json(
                {
                    "t": "file-begin",
                    "id": task_id,
                    "tid": tid,
                    "size": size,
                    "mime": task.get("mime", ""),
                    "name": task.get("name", ""),
                }
            )
            with open(path, "rb") as fh:
                while not self._closed:
                    chunk = await asyncio.to_thread(fh.read, FILE_CHUNK)
                    if not chunk:
                        break
                    await self.send_download_chunk(tid, chunk)
                    sent += len(chunk)
                    manager.set_transfer(task_id, True, sent)
            if not self._closed:
                if size and sent != size:
                    error = f"B 端文件长度不一致（发送 {sent} / {size}）"
                await self.send_json(
                    {
                        "t": "file-end",
                        "id": task_id,
                        "tid": tid,
                        "sent": sent,
                        "error": error,
                    }
                )
            log(f"download stream {task_id} -> phone ({sent} bytes)")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error = str(exc).split("\n")[0][:180]
            log(f"download stream failed {task_id}: {exc}")
            if not self._closed:
                try:
                    await self.send_json(
                        {
                            "t": "file-end",
                            "id": task_id,
                            "tid": tid,
                            "sent": sent,
                            "error": error,
                        }
                    )
                except Exception:
                    pass
        finally:
            manager.set_transfer(task_id, False, 0)
            if self._active_transfer_id == task_id:
                self._active_transfer_id = ""
                self._active_transfer_task = None

    async def _download_transfer_cancel(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        tid = int(msg.get("tid", 0) or 0)
        if not self._active_transfer_id:
            return
        if task_id and task_id != self._active_transfer_id:
            return
        task = self._active_transfer_task
        if task is not None and not task.done():
            task.cancel()
        if tid:
            self.server.downloads.set_transfer(self._active_transfer_id, False, 0)

    async def cancel_transfer_for_task(self, task_id: str) -> None:
        if self._active_transfer_id and self._active_transfer_id == task_id:
            task = self._active_transfer_task
            if task is not None and not task.done():
                task.cancel()
                try:
                    await asyncio.gather(task, return_exceptions=True)
                except Exception:
                    pass

    async def _download_saved(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        manager = self.server.downloads
        if not manager.owns(task_id, self.device_id):
            await self._send_downloads_snapshot()
            return
        if manager.mark_saved(task_id):
            log(f"download saved by A: {task_id}")
        await self._send_downloads_snapshot()

    async def _download_cancel_task(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        if task_id:
            ok, error = await self.server.cancel_download_task(task_id, self.device_id)
            if not ok and error:
                await self.send_json({"t": "error", "message": error})
        await self._send_downloads_snapshot()

    async def _download_retry(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        manager = self.server.downloads
        new_id, error = manager.retry_task(task_id, self.device_id)
        if not new_id:
            await self.send_json({"t": "error", "message": error or "重新下载失败"})
            await self._send_downloads_snapshot()
            return
        await manager.start_download(new_id)
        await self._send_download_prompt(new_id, force=False)
        await self._send_downloads_snapshot()

    async def _download_remove(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        ok, error = self.server.downloads.remove_task(task_id, self.device_id)
        if not ok:
            await self.send_json({"t": "error", "message": error or "删除失败"})
        await self._send_downloads_snapshot()

    async def _download_force_prompt(self, msg: dict) -> None:
        task_id = str(msg.get("id", ""))
        if not self.server.downloads.owns(task_id, self.device_id):
            await self.send_json({"t": "error", "message": "该下载任务属于其他设备"})
            return
        task = self.server.downloads.get_public(task_id)
        if not task or task.get("state") in ("saved", "failed", "canceled"):
            await self.send_json({"t": "error", "message": "下载任务已结束"})
            return
        await self._send_download_prompt(task_id, force=True)

    # ----------------------------------------------------------- clipboard
    async def _audio_binding(self, source, tid, b64) -> None:
        if self._closed or not self.audio_enabled:
            return
        page = source.get("page") if isinstance(source, dict) else None
        if page is None or page is not self._audio_page:
            return
        try:
            tid_int = int(tid)
        except (TypeError, ValueError):
            return
        if tid_int != self._audio_tid:
            return
        try:
            data = base64.b64decode(str(b64 or ""), validate=False)
        except Exception:
            return
        if not data or len(data) > 2 * 1024 * 1024:
            return
        async with self._audio_send_lock:
            if (
                self._closed
                or not self.audio_enabled
                or page is not self._audio_page
                or tid_int != self._audio_tid
            ):
                return
            await self.send_audio_chunk(tid_int, data)

    def _clipboard_binding(self, source, text) -> None:
        if self._closed:
            return
        page = source.get("page") if isinstance(source, dict) else None
        log(f"clipboard binding called ({len(str(text or ''))} chars)")
        self._spawn(self._emit_clipboard(str(text or ""), "copy", page))

    async def _emit_clipboard(self, text: str, source: str, page=None) -> None:
        if self._closed or not text:
            return
        if page is not None and page is not self.active_page():
            log("clipboard ignored from background page")
            # A background tab must not be able to overwrite the clipboard
            # panel while the user is looking at another page.
            return
        if page is None:
            page = self.active_page()
        if page is None:
            return
        try:
            url = page.url
        except Exception:
            url = ""
        title = await self._page_title(page)
        truncated = len(text) > CLIPBOARD_LIMIT
        text = text[:CLIPBOARD_LIMIT]
        await self.send_json(
            {
                "t": "clipboard",
                "ok": True,
                "text": text,
                "source": source,
                "truncated": truncated,
                "url": url[:2048],
                "title": title,
            }
        )

    async def _handle_clipboard_read(self, mode: str) -> None:
        page = self.active_page()
        if page is None:
            return
        if mode == "page":
            script = """() => {
                const body = document.body || document.documentElement;
                return body ? (body.innerText || body.textContent || '') : '';
            }"""
        else:
            script = """() => {
                const el = document.activeElement;
                if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
                    try {
                        if (typeof el.selectionStart === 'number' && el.selectionStart !== el.selectionEnd) {
                            return el.value.slice(el.selectionStart, el.selectionEnd);
                        }
                    } catch (e) {}
                }
                const sel = window.getSelection ? window.getSelection() : null;
                return sel ? String(sel) : '';
            }"""
        try:
            text = await asyncio.wait_for(page.evaluate(script), timeout=5.0)
        except Exception as exc:
            if not self._closed:
                await self.send_json(
                    {"t": "clipboard", "ok": False, "message": "读取页面文字失败：" + str(exc)[:120]}
                )
            return
        text = str(text or "")
        if not text.strip():
            await self.send_json(
                {
                    "t": "clipboard",
                    "ok": False,
                    "message": "当前页面没有选中文字" if mode != "page" else "当前页面没有可读取的文字",
                }
            )
            return
        await self._emit_clipboard(text, "page" if mode == "page" else "selection", page)

    # ------------------------------------------------------------- cookies
    async def _save_cookie_profile_unlocked(self) -> bool:
        if self.context is None:
            return False
        cookies = await self.context.cookies()
        current = {cookie_key(c): c for c in cookies}
        removed = set(self._cookie_seen) - set(current)
        self._cookie_seen = current
        return await self.server.cookie_jar.merge(self.device_id, cookies, removed)

    async def _sync_cookie_profile(self) -> bool:
        if self._closed or self.cookie_mode != "preserve" or self.context is None:
            return False
        async with self._cookie_lock:
            return await self._save_cookie_profile_unlocked()

    async def _periodic_cookies(self) -> None:
        while not self._closed:
            await asyncio.sleep(2.0)
            try:
                changed = await self._sync_cookie_profile()
                if changed:
                    await self._send_cookie_profile()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log(f"periodic cookie save failed: {exc}")

    @staticmethod
    def _cookie_payload(cookies: list[dict]) -> list[dict]:
        items = []
        for cookie in sorted(
            cookies, key=lambda c: (str(c.get("domain", "")), str(c.get("path", "")), str(c.get("name", "")))
        ):
            value = str(cookie.get("value", "") or "")
            items.append(
                {
                    "name": str(cookie.get("name", "")),
                    "domain": str(cookie.get("domain", "")),
                    "site": cookie_site(cookie.get("domain", "")),
                    "path": str(cookie.get("path", "/")),
                    "secure": bool(cookie.get("secure")),
                    "httpOnly": bool(cookie.get("httpOnly")),
                    "sameSite": str(cookie.get("sameSite", "") or ""),
                    "session": float(cookie.get("expires", -1) or -1) <= 0,
                    "expires": float(cookie.get("expires", -1) or -1),
                    "valuePreview": value[:8] + ("…" if len(value) > 8 else ""),
                    "valueLength": len(value),
                }
            )
        return items

    @staticmethod
    def _full_cookie_payload(cookies: list[dict]) -> list[dict]:
        """Cookie fields needed to restore a Playwright context on A-side reconnect.

        The normal UI payload deliberately hides values; this one is only
        sent over the LAN WebSocket and stored in A-side localStorage so a
        B-side update/reinstall does not lose login state.
        """
        allowed = (
            "name", "value", "domain", "path", "expires",
            "httpOnly", "secure", "sameSite",
        )
        items = []
        for cookie in cookies:
            if not isinstance(cookie, dict) or not cookie.get("name") or not cookie.get("domain"):
                continue
            item = {}
            for key in allowed:
                if key in cookie:
                    item[key] = cookie.get(key)
            items.append(item)
        return items

    async def _cookies_message(self) -> dict:
        cookies = await self.context.cookies()
        items = self._cookie_payload(cookies)
        return {
            "t": "cookies",
            "ok": True,
            "cookies": items,
            "total": len(items),
            "mode": self.cookie_mode,
            "profile": self._full_cookie_payload(cookies),
        }

    async def _send_cookie_profile(self) -> None:
        if self.context is None or self._closed or self.cookie_mode != "preserve":
            return
        try:
            cookies = await self.context.cookies()
        except Exception as exc:
            log(f"cookie profile read failed: {exc}")
            return
        await self.send_json(
            {
                "t": "cookie-profile",
                "mode": self.cookie_mode,
                "cookies": self._full_cookie_payload(cookies),
            }
        )

    async def _send_cookies(self) -> None:
        if self.context is None or self._closed:
            return
        async with self._cookie_lock:
            payload = await self._cookies_message()
        await self.send_json(payload)

    @staticmethod
    def _cookie_targets(msg: dict) -> set[tuple]:
        targets: set[tuple] = set()
        raw = msg.get("cookies")
        if not isinstance(raw, list):
            return targets
        for item in raw[:500]:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name", ""))
            domain = str(item.get("domain", ""))
            path = str(item.get("path", "/"))
            if name and domain:
                targets.add((name, domain, path or "/"))
        return targets

    async def _handle_cookie_list(self) -> None:
        await self._send_cookies()

    async def _handle_cookie_delete(self, msg: dict) -> None:
        targets = self._cookie_targets(msg)
        if not targets or self._closed:
            await self._send_cookies()
            return
        async with self._cookie_lock:
            cookies = await self.context.cookies()
            keep = [c for c in cookies if cookie_key(c) not in targets]
            if len(keep) != len(cookies):
                await self.context.clear_cookies()
                if keep:
                    await self.context.add_cookies(keep)
            if self.cookie_mode == "preserve":
                # The baseline still has the removed keys; the helper turns
                # that difference into a deletion in the shared profile.
                await self._save_cookie_profile_unlocked()
            else:
                self._cookie_seen = {cookie_key(c): c for c in keep}
            payload = {
                "t": "cookies",
                "ok": True,
                "cookies": self._cookie_payload(keep),
                "total": len(keep),
                "mode": self.cookie_mode,
                "profile": self._full_cookie_payload(keep),
            }
        await self.send_json(payload)
        log(f"cookies deleted: {len(cookies) - len(keep)}")

    async def _handle_cookie_clear(self) -> None:
        if self._closed:
            return
        async with self._cookie_lock:
            await self.context.clear_cookies()
            self._cookie_seen = {}
            if self.cookie_mode == "preserve":
                await self.server.cookie_jar.clear(self.device_id)
            payload = {
                "t": "cookies",
                "ok": True,
                "cookies": [],
                "total": 0,
                "mode": self.cookie_mode,
                "profile": [],
            }
        await self.send_json(payload)
        log("all cookies cleared")

    async def _handle_cookie_mode(self, mode: str) -> None:
        if mode not in ("preserve", "nocookie"):
            await self.send_json({"t": "error", "message": "未知的 Cookie 模式"})
            return
        if mode == self.cookie_mode:
            await self.send_json({"t": "cookie-mode", "mode": mode})
            await self.send_state()
            return
        if self.context is None:
            return
        old = self.cookie_mode
        error = ""
        try:
            async with self._cookie_lock:
                if old == "preserve":
                    await self._save_cookie_profile_unlocked()
                await self.context.clear_cookies()
                if mode == "preserve":
                    saved = await self.server.cookie_jar.get(self.device_id)
                    if saved:
                        await self.context.add_cookies(saved)
                    self._cookie_seen = {cookie_key(c): c for c in saved}
                else:
                    self._cookie_seen = {}
                self.cookie_mode = mode
        except Exception as exc:
            error = str(exc).split("\n")[0][:140]
            log(f"cookie mode switch failed: {exc}")
        if error:
            if not self._closed:
                await self.send_json({"t": "error", "message": "切换 Cookie 模式失败：" + error})
            return
        # Cookie mode is per A device; do not overwrite the server default or
        # another connected tablet's behavior.
        await self.server.cookie_jar.set_mode(self.device_id, mode)
        await self.send_json({"t": "cookie-mode", "mode": mode})
        await self.send_state()
        await self.send_json(
            {
                "t": "toast",
                "message": (
                    "已切换为保留 Cookie：已载入保存的登录状态"
                    if mode == "preserve"
                    else "已切换为无 Cookie 模式：断开后不会保留 Cookie"
                ),
            }
        )
        log(f"cookie mode -> {mode}")

    async def _handle_cookie_restore(self, msg: dict) -> None:
        """Refill a fresh B-side context from the A-side local cookie copy.

        A stores the full cookie profile in its own localStorage.  When B is
        updated/reinstalled and its profile is empty (or missing a recent
        cookie), A sends it after hello.  Existing B-side cookies win, so this
        is a safe additive restore rather than a rollback.
        """
        if self._closed or self.context is None:
            return
        mode = str(msg.get("mode", "") or "")
        if mode in ("preserve", "nocookie") and mode != self.cookie_mode:
            await self._handle_cookie_mode(mode)
        if self._closed or self.cookie_mode != "preserve":
            return
        raw = msg.get("cookies")
        if not isinstance(raw, list):
            return
        current = await self.server.cookie_jar.get(self.device_id)
        seen = {cookie_key(c) for c in current}
        missing = []
        now = time.time()
        for entry in raw[:2000]:
            cookie = self._full_cookie_payload([entry])
            if not cookie:
                continue
            item = cookie[0]
            try:
                if float(item.get("expires", -1) or -1) > 0 and \
                        float(item.get("expires", -1) or -1) < now:
                    continue
            except (TypeError, ValueError):
                pass
            key = cookie_key(item)
            if key in seen:
                continue
            seen.add(key)
            missing.append(item)
        if missing:
            async with self._cookie_lock:
                await self.server.cookie_jar.merge(self.device_id, missing)
                try:
                    await self.context.add_cookies(missing)
                except Exception as exc:
                    log(f"cookie restore add failed: {exc}")
                self._cookie_seen = {
                    cookie_key(c): c
                    for c in await self.server.cookie_jar.get(self.device_id)
                }
            log(f"cookies restored from A: {len(missing)}")
        await self._send_cookies()

    # --------------------------------------------------------- uploads
    async def _handle_filechooser(self, page, chooser) -> None:
        """A page asked for a file: route it to the phone's IndexedDB picker."""
        if self._closed:
            return
        if self._upload:
            await self._cancel_upload(self._upload, "新的上传请求已取代它")
        self._up_seq += 1
        uid = f"u{self._up_seq}"
        folder = os.path.join(self._io_dir, uid)
        try:
            os.makedirs(folder, exist_ok=True)
        except Exception:
            folder = self._io_dir
        accept = ""
        try:
            accept = await chooser.element.get_attribute("accept") or ""
        except Exception:
            accept = ""
        self._upload = {
            "id": uid,
            "chooser": chooser,
            "dir": folder,
            "files": {},
            "tokens": [],
            "current": None,
            "fh": None,
            "tid": 0,
            "page": page,
        }
        title = ""
        try:
            title = (await page.title())[:80]
        except Exception:
            title = ""
        log(f"upload request {uid} multiple={chooser.is_multiple()} accept={accept}")
        await self.send_json(
            {
                "t": "upload-request",
                "id": uid,
                "multiple": bool(chooser.is_multiple()),
                "accept": accept[:200],
                "url": page.url,
                "title": title,
            }
        )

    async def _cancel_upload(self, up: dict, reason: str = "") -> None:
        if not up:
            return
        try:
            await up["chooser"].set_files([])
        except Exception:
            pass
        try:
            if up.get("fh"):
                up["fh"].close()
        except Exception:
            pass
        shutil.rmtree(up["dir"], ignore_errors=True)
        if self._upload is up:
            self._upload = None
        try:
            await self.send_json(
                {"t": "upload-cancel", "id": up["id"], "message": reason}
            )
        except Exception:
            pass

    def _upload_by_id(self, uid: str):
        up = self._upload
        if not up or up["id"] != uid:
            return None
        return up

    async def _upload_begin(self, msg: dict) -> None:
        up = self._upload_by_id(str(msg.get("id", "")))
        if not up:
            return
        token = str(msg.get("token", ""))[:64]
        if not token:
            return
        name = self._safe_name(msg.get("name"), "upload.bin")
        # Keep the ORIGINAL basename: the web page sees the file name. Put each
        # token in its own folder so two same-named selections do not collide.
        tdir = os.path.join(up["dir"], token)
        try:
            os.makedirs(tdir, exist_ok=True)
        except Exception:
            tdir = up["dir"]
        path = os.path.join(tdir, name)
        try:
            fh = open(path, "wb")
        except Exception as exc:
            await self.send_json(
                {"t": "upload-result", "id": up["id"], "ok": False,
                 "message": "无法创建临时文件：" + str(exc)[:100]}
            )
            return
        up["fh"] = fh
        up["current"] = token
        up["tid"] = int(msg.get("tid", 0) or 0)
        up["files"][token] = {
            "path": path,
            "name": name,
            "size": int(msg.get("size", 0) or 0),
            "mime": str(msg.get("mime", "") or ""),
        }

    async def _upload_end(self, msg: dict) -> None:
        up = self._upload_by_id(str(msg.get("id", "")))
        if not up:
            return
        token = str(msg.get("token", ""))
        if token and token == up.get("current"):
            try:
                up["fh"].close()
            except Exception:
                pass
            up["fh"] = None
            up["current"] = None
            up["tokens"].append(token)

    async def _upload_commit(self, msg: dict) -> None:
        up = self._upload_by_id(str(msg.get("id", "")))
        if not up:
            return
        tokens = [str(t) for t in (msg.get("tokens") or []) if str(t) in up["files"]]
        paths = [up["files"][t]["path"] for t in tokens]
        if not paths:
            await self._cancel_upload(up, "没有可上传的文件")
            return
        try:
            await up["chooser"].set_files(paths)
            await self.send_json(
                {"t": "upload-result", "id": up["id"], "ok": True,
                 "count": len(paths)}
            )
            log(f"upload committed {up['id']} files={len(paths)}")
        except Exception as exc:
            log(f"upload commit failed: {exc}")
            await self.send_json(
                {"t": "upload-result", "id": up["id"], "ok": False,
                 "message": str(exc)[:160]}
            )
        finally:
            folder = up["dir"]
            if self._upload is up:
                self._upload = None
            # The page reads the files after set_files(); keep them for a
            # while, then remove the temp folder.
            asyncio.get_event_loop().call_later(
                120, lambda p=folder: shutil.rmtree(p, ignore_errors=True)
            )

    async def _upload_cancel(self, msg: dict) -> None:
        up = self._upload_by_id(str(msg.get("id", "")))
        if up:
            await self._cancel_upload(up, "用户取消")

    async def _handle_binary(self, raw: bytes) -> None:
        if not raw:
            return
        if raw[0] != FRAME_UPLOAD or len(raw) < 5:
            return
        tid = struct.unpack("!I", raw[1:5])[0]
        up = self._upload
        if not up or not up.get("fh") or tid != up.get("tid"):
            return
        try:
            await asyncio.to_thread(up["fh"].write, raw[5:])
        except Exception as exc:
            log(f"upload chunk write failed: {exc}")

    # ------------------------------------------------------------------ input
    async def handle(self, msg: dict) -> None:
        if self._closed:
            return
        kind = msg.get("t", "")
        if kind == "ping":
            await self.send_json({"t": "pong", "ts": msg.get("ts")})
            return
        if kind == "hello":
            await self.send_state()
            return
        # Settings / tool requests do not depend on there being an active tab,
        # and several of them can take long enough that they must not block
        # the receive loop.
        if kind == "mode":
            self._spawn(self._run_set_mode(str(msg.get("mode", "mobile"))))
            return
        if kind == "viewport":
            self._spawn(self._run_set_viewport(msg.get("width"), msg.get("height")))
            return
        if kind == "audio-mode":
            self._spawn(self._run_set_audio(bool(msg.get("enabled"))))
            return
        if kind == "tab":
            self._spawn(self._handle_tab_command(msg))
            return
        if kind == "download-current":
            self._spawn(self._download_current())
            return
        if kind == "downloads-get":
            self._spawn(self._send_downloads_snapshot())
            return
        if kind == "resource-download":
            self._spawn(self._handle_resource_download(str(msg.get("id", ""))))
            return
        if kind == "resources-get":
            self._spawn(self._send_resources())
            return
        if kind == "clipboard-read":
            self._spawn(self._handle_clipboard_read(str(msg.get("mode", "selection"))))
            return
        if kind == "cookie-list":
            self._spawn(self._handle_cookie_list())
            return
        if kind == "cookie-restore":
            self._spawn(self._handle_cookie_restore(msg))
            return
        if kind == "cookie-delete":
            self._spawn(self._handle_cookie_delete(msg))
            return
        if kind == "cookie-clear":
            self._spawn(self._handle_cookie_clear())
            return
        if kind == "cookie-mode":
            self._spawn(self._handle_cookie_mode(str(msg.get("mode", ""))))
            return
        if kind == "open-internal":
            self._spawn(self._open_internal(str(msg.get("page", "downloads"))))
            return
        if kind == "view-source":
            self._spawn(self._view_source())
            return
        if kind == "source-get":
            self._spawn(self._source_get())
            return
        # ---- file transfer (downloads / uploads)
        if kind == "download-save":
            await self._download_assign(msg)
            return
        if kind == "download-cancel":
            await self._download_cancel_task(msg)
            return
        if kind in ("download-done", "download-saved"):
            await self._download_saved(msg)
            return
        if kind == "download-transfer":
            await self._download_transfer(msg)
            return
        if kind == "download-transfer-cancel":
            await self._download_transfer_cancel(msg)
            return
        if kind == "download-retry":
            await self._download_retry(msg)
            return
        if kind == "download-remove":
            await self._download_remove(msg)
            return
        if kind == "download-prompt":
            await self._download_force_prompt(msg)
            return
        if kind == "upload-begin":
            await self._upload_begin(msg)
            return
        if kind == "upload-end":
            await self._upload_end(msg)
            return
        if kind == "upload-commit":
            await self._upload_commit(msg)
            return
        if kind == "upload-cancel":
            await self._upload_cancel(msg)
            return
        page = self.active_page()
        if page is None:
            return
        if kind == "mouse":
            await self.handle_mouse(page, msg)
            return
        if kind == "key":
            key = str(msg.get("key", ""))[:40]
            if key:
                try:
                    await page.keyboard.press(key)
                except Exception as exc:
                    log(f"key failed: {exc}")
            return
        if kind == "text":
            text = str(msg.get("text", ""))
            if text:
                try:
                    await page.keyboard.insert_text(text[:2000])
                except Exception as exc:
                    log(f"text failed: {exc}")
            return
        if kind == "nav":
            action = msg.get("a", "")
            if action not in ("goto", "back", "forward", "reload", "home"):
                return
            self._spawn_nav(page, action, str(msg.get("url", "")))
            return

    async def _run_set_mode(self, mode: str) -> None:
        async with self._mode_lock:
            await self.set_mode(mode)

    async def _run_set_viewport(self, width, height) -> None:
        await self.set_viewport(width, height)

    async def _handle_tab_command(self, msg: dict) -> None:
        action = str(msg.get("a", ""))
        tid = str(msg.get("id", ""))
        log(f"tab command action={action} id={tid}")
        async with self._tab_cmd_lock:
            try:
                if action == "new":
                    await self._new_tab(str(msg.get("url") or "about:blank"))
                elif action == "close":
                    target = tid or self.active
                    if target not in self.tabs:
                        await self.send_state()
                        return
                    await self.close_tab(target)
                elif action == "activate":
                    if tid not in self.tabs:
                        await self.send_json(
                            {"t": "error", "message": "标签页不存在，已刷新列表"}
                        )
                        await self.send_state()
                        return
                    await self.activate(tid)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log(f"tab command failed: {exc}")
                await self.send_json(
                    {"t": "error", "message": "标签页操作失败：" + str(exc)[:120]}
                )
                await self.send_state()

    async def handle_mouse(self, page, msg: dict) -> None:
        try:
            x = max(0.0, min(1.0, float(msg.get("x", 0.5))))
            y = max(0.0, min(1.0, float(msg.get("y", 0.5))))
        except (TypeError, ValueError):
            return
        size = page.viewport_size or {
            "width": int(self.cfg["viewport_width"]),
            "height": int(self.cfg["viewport_height"]),
        }
        px = x * size["width"]
        py = y * size["height"]
        action = msg.get("a", "")
        button = msg.get("button", "left")
        if button not in ("left", "right", "middle"):
            button = "left"
        try:
            if action == "move":
                await page.mouse.move(px, py)
            elif action == "down":
                await page.mouse.move(px, py)
                await page.mouse.down(button=button)
            elif action == "up":
                await page.mouse.move(px, py)
                await page.mouse.up(button=button)
            elif action == "click":
                await page.mouse.move(px, py)
                await page.mouse.down(button=button)
                await page.mouse.up(button=button)
            elif action == "wheel":
                dx = float(msg.get("dx", 0) or 0)
                dy = float(msg.get("dy", 0) or 0)
                await page.mouse.move(px, py)
                await page.mouse.wheel(dx, dy)
        except Exception as exc:
            log(f"mouse failed: {exc}")

    # ------------------------------------------------------------------- loop
    async def recv_loop(self) -> None:
        try:
            async for raw in self.ws:
                if isinstance(raw, bytes):
                    await self._handle_binary(raw)
                    continue
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if isinstance(msg, dict):
                    await self.handle(msg)
        except Exception as exc:
            log(f"recv loop ended: {exc}")

    async def close(self) -> None:
        if self._closed:
            return
        self.audio_enabled = False
        try:
            await self._audio_stop(False)
        except Exception:
            pass
        async with self._close_lock:
            if self._closed:
                return
            # Persist the cookie profile before tearing the context down.
            if self.cookie_mode == "preserve" and self.context is not None:
                try:
                    await self._sync_cookie_profile()
                except Exception as exc:
                    log(f"final cookie save failed: {exc}")
            self._closed = True
        for task in list(self._tasks):
            task.cancel()
        self._tasks.clear()
        try:
            await self.detach_screencast()
        except Exception:
            pass
        if self._upload:
            try:
                if self._upload.get("fh"):
                    self._upload["fh"].close()
            except Exception:
                pass
            shutil.rmtree(self._upload.get("dir", ""), ignore_errors=True)
            self._upload = None
        shutil.rmtree(self._io_dir, ignore_errors=True)
        # Real browser downloads are owned by Playwright, whose Download
        # object dies with the BrowserContext.  Never close the context while
        # one is still being saved: an A disconnect must not kill a B-side
        # download that may be picked up after A reconnects.
        waited = 0
        while self._browser_tasks:
            pending = list(self._browser_tasks)
            if waited == 0:
                log(f"waiting for {len(pending)} browser download(s) to finish")
            await asyncio.gather(*pending, return_exceptions=True)
            waited += 1
        try:
            if self.context is not None:
                await self.context.close()
        except Exception:
            pass
        self.server.sessions.discard(self)
        write_status(self.cfg, "running", len(self.server.sessions))
        log("session closed")


class Server:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.browser = None
        self.playwright = None
        self.sessions: set[Session] = set()
        self.cookie_jar = CookieJar(COOKIE_FILE)
        self.downloads = DownloadManager(DOWNLOAD_DIR, DOWNLOAD_META, cfg)
        self._browser_cdp = None
        self._download_ticker_task = None
        self._download_guid_meta: dict[str, dict] = {}
        self._download_progress: dict[str, dict] = {}
        self._download_task_by_guid: dict[str, str] = {}

    def _on_browser_download_will_begin(self, params: dict) -> None:
        guid = str(params.get("guid", "") or "")
        if not guid:
            return
        self._download_guid_meta[guid] = {
            "guid": guid,
            "url": str(params.get("url", "") or ""),
            "suggested": str(params.get("suggestedFilename", "") or ""),
            "at": time.time(),
        }
        while len(self._download_guid_meta) > 256:
            oldest = min(self._download_guid_meta.items(), key=lambda kv: kv[1].get("at", 0))
            old_guid = oldest[0]
            self._download_guid_meta.pop(old_guid, None)
            self._download_progress.pop(old_guid, None)
            self._download_task_by_guid.pop(old_guid, None)

    def _on_browser_download_progress(self, params: dict) -> None:
        guid = str(params.get("guid", "") or "")
        if not guid:
            return
        self._download_progress[guid] = dict(params)
        task_id = self._download_task_by_guid.get(guid)
        if not task_id:
            return
        try:
            total = int(params.get("totalBytes", 0) or 0)
            received = int(params.get("receivedBytes", 0) or 0)
            self.downloads.update_progress(task_id, received, total if total > 0 else None)
        except Exception:
            pass

    def claim_download_guid(self, download, url: str, suggested: str) -> str:
        guid = ""
        try:
            artifact = download._impl_obj._artifact
            initializer = getattr(artifact, "_initializer", None) or {}
            raw_path = initializer.get("absolutePath") or initializer.get("path") or ""
            candidate = os.path.basename(str(raw_path))
            if candidate and candidate in self._download_guid_meta:
                guid = candidate
        except Exception:
            guid = ""
        if not guid:
            for candidate, meta in list(self._download_guid_meta.items()):
                if candidate in self._download_task_by_guid:
                    continue
                if meta.get("url") != url:
                    continue
                if suggested and meta.get("suggested") and meta.get("suggested") != suggested:
                    continue
                guid = candidate
                break
        return guid

    def bind_download_progress(self, task_id: str, guid: str) -> None:
        if not guid:
            return
        self._download_task_by_guid[guid] = task_id
        params = self._download_progress.get(guid)
        if params:
            try:
                total = int(params.get("totalBytes", 0) or 0)
                received = int(params.get("receivedBytes", 0) or 0)
                self.downloads.update_progress(task_id, received, total if total > 0 else None)
            except Exception:
                pass

    async def _setup_browser_download_progress(self) -> None:
        try:
            cdp = await self.browser.new_browser_cdp_session()
            cdp.on("Browser.downloadWillBegin", self._on_browser_download_will_begin)
            cdp.on("Browser.downloadProgress", self._on_browser_download_progress)
            await cdp.send(
                "Browser.setDownloadBehavior",
                {"behavior": "default", "eventsEnabled": True},
            )
            self._browser_cdp = cdp
            log("browser download progress enabled")
        except Exception as exc:
            log(f"browser download progress unavailable: {exc}")

    async def _download_ticker(self) -> None:
        last_version = -1
        while True:
            try:
                await asyncio.sleep(0.65)
                version = self.downloads.version
                if version == last_version:
                    continue
                last_version = version
                for sess in list(self.sessions):
                    if sess._closed:
                        continue
                    try:
                        _, items = self.downloads.snapshot(sess.device_id)
                        payload = {"t": "downloads", "items": items, "version": version}
                        await asyncio.wait_for(sess.send_json(payload), timeout=1.5)
                    except Exception:
                        pass
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log(f"download ticker: {exc}")

    async def cancel_download_task(self, task_id: str, owner: str | None = None):
        if not self.downloads.owns(task_id, owner):
            return False, "该下载任务属于其他设备"
        for sess in list(self.sessions):
            try:
                await sess.cancel_transfer_for_task(task_id)
            except Exception:
                pass
        return await self.downloads.cancel_task(task_id, owner)

    async def handler(self, ws) -> None:
        session = Session(self, ws, device_id=ws_device_id(ws))
        self.sessions.add(session)
        write_status(self.cfg, "running", len(self.sessions))
        try:
            await session.run()
        except Exception:
            log("session crashed:\n" + traceback.format_exc())
        finally:
            await session.close()

    async def run(self) -> None:
        import websockets
        from playwright.async_api import async_playwright

        async with async_playwright() as playwright:
            self.playwright = playwright
            self.browser, channel = await launch_browser(playwright, self.cfg)
            await self._setup_browser_download_progress()
            self._download_ticker_task = asyncio.create_task(self._download_ticker())
            for task_id in self.downloads.pending_resume_ids():
                log(f"resuming assigned manual download {task_id}")
                asyncio.create_task(self.downloads.start_download(task_id))
            write_status(self.cfg, "running", 0)
            log(
                "WebSocket listening on %s:%s (browser=%s)"
                % (self.cfg["listen_host"], self.cfg["listen_port"], channel)
            )
            async with websockets.serve(
                self.handler,
                self.cfg["listen_host"],
                int(self.cfg["listen_port"]),
                max_size=8 * 1024 * 1024,
                compression=None,
                ping_interval=20,
                ping_timeout=25,
            ):
                # Write the pid only after the TCP bind succeeds, so a second
                # instance cannot overwrite the pid of the running one.
                write_pid_file()
                write_status(self.cfg, "running", 0)
                await asyncio.Future()


def main() -> int:
    open_log()
    redirect_std()
    log("=" * 66)
    log(f"WebHeadless-Server {VERSION} starting")
    cfg = load_config()
    log(
        "listen %s:%s homepage=%s viewport=%sx%s mobile=%s"
        % (
            cfg["listen_host"],
            cfg["listen_port"],
            cfg["homepage"],
            cfg["viewport_width"],
            cfg["viewport_height"],
            cfg["mobile"],
        )
    )

    if single_instance(cfg["listen_port"]) is None:
        log("another instance is already running; exiting")
        return 0

    try:
        import playwright  # noqa: F401
        import websockets  # noqa: F401
    except Exception as exc:
        log(f"dependency missing: {exc}")
        setup_hint = (
            "请先在 Termux 中运行 bash setup-termux.sh。"
            if IS_TERMUX
            else "请先双击运行 setup.bat。"
        )
        fatal_message(
            "缺少 Python 依赖（playwright / websockets）。\n\n"
            f"{setup_hint}\n\n"
            f"详细信息见：\n{LOG_FILE}"
        )
        return 2

    try:
        asyncio.run(Server(cfg).run())
    except KeyboardInterrupt:
        pass
    except Exception:
        log("fatal error:\n" + traceback.format_exc())
        fatal_message(
            "WebHeadless 启动失败。\n\n"
            "常见原因：Edge/Chromium 无法启动，或端口被占用。\n"
            f"详细信息见：\n{LOG_FILE}"
        )
        return 1
    finally:
        remove_pid_file()
        write_status(cfg, "stopped", 0)
        log("server stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
