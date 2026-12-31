#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AnoVNC B-side service: a silent WebSocket <-> VNC bridge.

Listens on 0.0.0.0:6080 (WebSocket) and forwards every client to the
local TightVNC server on 127.0.0.1:5900.  It runs with pythonw.exe so no
console window is ever shown.

* multiple phones can connect at the same time (websockify is threaded);
* a named mutex guarantees only one instance;
* TightVNC is started automatically if it is installed but not running;
* everything is logged to AnoVNC-Server.log next to this file.

Configuration (optional): AnoVNC-server.json
    {
      "listen_host": "0.0.0.0",
      "listen_port": 6080,
      "vnc_host": "127.0.0.1",
      "vnc_port": 5900,
      "auto_start_tightvnc": true
    }
"""

from __future__ import annotations

import ctypes
import json
import os
import socket
import subprocess
import sys
import time
import traceback
from pathlib import Path

BASE = Path(__file__).resolve().parent
CONFIG_FILE = BASE / "AnoVNC-server.json"
LOG_FILE = BASE / "AnoVNC-Server.log"
STATUS_FILE = BASE / "AnoVNC-server.status.json"

DEFAULT_CONFIG = {
    "listen_host": "0.0.0.0",
    "listen_port": 6080,
    "vnc_host": "127.0.0.1",
    "vnc_port": 5900,
    "auto_start_tightvnc": True,
}

CREATE_NO_WINDOW = 0x08000000
ERROR_ALREADY_EXISTS = 183

_log_handle = None
_mutex = None


def _open_log():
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


def _redirect_std_streams():
    """pythonw.exe sets stdout/stderr to None; libraries expect streams."""
    if _log_handle is None:
        return
    if sys.stdout is None:
        sys.stdout = _log_handle
    if sys.stderr is None:
        sys.stderr = _log_handle


def log(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {message}"
    try:
        if _log_handle is not None:
            _log_handle.write(line + "\n")
            _log_handle.flush()
    except Exception:
        pass


def fatal_message(text: str) -> None:
    """Show a blocking message without a console (rare fatal errors only)."""
    try:
        ctypes.windll.user32.MessageBoxW(None, text, "AnoVNC Server", 0x10)
    except Exception:
        pass


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_FILE.exists():
        try:
            cfg.update(json.loads(CONFIG_FILE.read_text(encoding="utf-8")))
        except Exception as exc:
            log(f"config parse failed, using defaults: {exc}")
    else:
        try:
            CONFIG_FILE.write_text(
                json.dumps(cfg, ensure_ascii=False, indent=4) + "\n",
                encoding="utf-8",
            )
        except OSError:
            pass
    config = {}
    for key, default in DEFAULT_CONFIG.items():
        value = cfg.get(key, default)
        if isinstance(default, bool):
            config[key] = bool(value)
        elif isinstance(default, int):
            try:
                config[key] = int(value)
            except (TypeError, ValueError):
                config[key] = default
        else:
            config[key] = str(value)
    return config


def single_instance(port: int):
    """Return a held mutex handle, or None if another instance exists."""
    global _mutex
    try:
        kernel32 = ctypes.windll.kernel32
        _mutex = kernel32.CreateMutexW(None, False, f"Local\\AnoVNC-Server-{port}")
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            return None
        return _mutex
    except Exception as exc:
        log(f"mutex unavailable: {exc}")
        return True  # do not prevent startup because of a mutex problem


def port_open(host: str, port: int, timeout: float = 0.35) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _hidden_popen(args):
    try:
        return subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
    except OSError as exc:
        log(f"cannot run {args[0]}: {exc}")
        return None


def find_tvnserver() -> str | None:
    candidates = [
        r"C:\Program Files\TightVNC\tvnserver.exe",
        r"C:\Program Files (x86)\TightVNC\tvnserver.exe",
        os.path.expandvars(r"%ProgramFiles%\TightVNC\tvnserver.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\TightVNC\tvnserver.exe"),
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def ensure_tightvnc(cfg: dict) -> None:
    if port_open(cfg["vnc_host"], cfg["vnc_port"]):
        log(f"TightVNC is already listening on {cfg['vnc_host']}:{cfg['vnc_port']}")
        return
    if not cfg.get("auto_start_tightvnc", True):
        log("TightVNC is not running; auto_start_tightvnc is disabled")
        return

    log("TightVNC is not listening, trying to start it ...")
    exe = find_tvnserver()
    if exe:
        _hidden_popen([exe, "-start"])
    else:
        # A service install may exist even when the usual path is different.
        _hidden_popen(["sc", "start", "tvnserver"])
        _hidden_popen(["net", "start", "tvnserver"])

    deadline = time.time() + 6.0
    while time.time() < deadline:
        if port_open(cfg["vnc_host"], cfg["vnc_port"]):
            log("TightVNC started successfully")
            return
        time.sleep(0.5)
    log(
        "WARNING: TightVNC is still not listening on port "
        f"{cfg['vnc_port']}. Start TightVNC manually (tvnserver.exe) and "
        "make sure 'Allow loopback connections' is enabled."
    )


def write_status(cfg: dict, state: str) -> None:
    payload = {
        "app": "AnoVNC-Server",
        "state": state,
        "pid": os.getpid(),
        "listen": f"{cfg['listen_host']}:{cfg['listen_port']}",
        "vnc_target": f"{cfg['vnc_host']}:{cfg['vnc_port']}",
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    try:
        STATUS_FILE.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except OSError:
        pass


def run_proxy(cfg: dict) -> None:
    try:
        from websockify.websocketproxy import WebSocketProxy
    except Exception as exc:
        log(f"websockify import failed: {exc}")
        fatal_message(
            "未安装 Python 依赖 websockify。\n\n"
            "请先双击运行 setup.bat。\n\n"
            f"详细信息见：\n{LOG_FILE}"
        )
        raise SystemExit(2)

    proxy = WebSocketProxy(
        listen_host=cfg["listen_host"],
        listen_port=cfg["listen_port"],
        target_host=cfg["vnc_host"],
        target_port=cfg["vnc_port"],
        verbose=False,
        record="",
        web="",
        file_only=False,
        daemon=False,
        run_once=False,
        timeout=0,
        idle_timeout=0,
        traffic=False,
        tcp_keepalive=True,
    )
    proxy.start_server()


def main() -> int:
    _open_log()
    _redirect_std_streams()
    log("=" * 66)
    log("AnoVNC-Server starting")
    cfg = load_config()
    log(
        "listen %s:%s -> VNC %s:%s"
        % (cfg["listen_host"], cfg["listen_port"], cfg["vnc_host"], cfg["vnc_port"])
    )

    if single_instance(cfg["listen_port"]) is None:
        log("another AnoVNC-Server instance is already running; exiting")
        return 0

    if not port_open(cfg["vnc_host"], cfg["vnc_port"]):
        ensure_tightvnc(cfg)

    write_status(cfg, "starting")

    # Retry if the port is temporarily busy (e.g. a previous instance is
    # still shutting down).  A permanent error is written to the log.
    for attempt in range(1, 6):
        try:
            write_status(cfg, "running")
            log(f"WebSocket bridge listening on port {cfg['listen_port']}")
            run_proxy(cfg)
            log("websockify returned normally; stopping")
            break
        except SystemExit:
            raise
        except OSError as exc:
            log(f"attempt {attempt}: cannot start proxy: {exc}")
            time.sleep(2)
        except Exception:
            log("proxy crashed:\n" + traceback.format_exc())
            time.sleep(2)

    write_status(cfg, "stopped")
    log("AnoVNC-Server stopped")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        log("fatal error:\n" + traceback.format_exc())
        raise SystemExit(1)
