#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""B <-> C 文件传输（B 端执行，A 端只下指令）
==========================================

A 端在文件桥上选“复制到另一台电脑”后，B 端在后台线程里直接把文件从
本机写到 C 端（或从 C 端读回本机）。字节不经过 A 端，因此大文件不会
占平板的内存，也不会受 A 端网络影响。

任务模型：
    POST /api/transfer          -> {"ok": true, "job": {...}}
    GET  /api/transfer/status   -> {"ok": true, "job": {...}}
    POST /api/transfer/cancel   -> {"ok": true}

只有标准库。C 端就是另一台 FileBridge 服务，用普通 HTTP 完成
list/stat/mkdir/upload/download/delete，不依赖 WebSocket。
"""
from __future__ import annotations

import http.client
import json
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

MIB = 1024 * 1024
MAX_DEPTH = 32


class TransferError(Exception):
    pass


class TransferCancelled(Exception):
    pass


# --------------------------------------------------------------- path helpers
def looks_windows(path: str) -> bool:
    p = str(path or "")
    return bool(re.match(r"^[A-Za-z]:[\\/]", p)) or "\\" in p


def join_path(directory: str, name: str) -> str:
    directory = str(directory or "")
    if not directory:
        return name
    sep = "\\" if looks_windows(directory) else "/"
    if directory.endswith(("\\", "/")):
        return directory + name
    return directory + sep + name


def base_name(path: str) -> str:
    p = str(path or "").rstrip("\\/")
    for sep in ("\\", "/"):
        idx = p.rfind(sep)
        if idx >= 0:
            return p[idx + 1:]
    return p


def split_ext(name: str) -> tuple[str, str]:
    idx = name.rfind(".")
    if idx > 0:
        return name[:idx], name[idx:]
    return name, ""


def unique_name(name: str, taken) -> str:
    """taken(candidate) -> True if taken; returns a free name."""
    if not taken(name):
        return name
    stem, ext = split_ext(name)
    for i in range(1, 10000):
        cand = "%s (%d)%s" % (stem, i, ext)
        if not taken(cand):
            return cand
    return "%s (%d)%s" % (stem, int(time.time()), ext)


# --------------------------------------------------------------- C HTTP client
class CClient:
    """通过 HTTP 访问 C 端的文件接口。"""

    def __init__(self, host: str, port: int, name: str = "", timeout: float = 30.0):
        self.host = host
        self.port = int(port)
        self.name = name or ("%s:%d" % (host, port))
        self.timeout = timeout

    def _url(self, path: str, params: dict | None = None) -> str:
        host = self.host
        if ":" in host and not host.startswith("["):
            host = "[" + host + "]"
        url = "http://%s:%d%s" % (host, self.port, path)
        if params:
            url += "?" + urllib.parse.urlencode(params)
        return url

    def _request_json(self, method: str, path: str, params: dict | None = None,
                      payload: dict | None = None, timeout: float | None = None) -> dict:
        data = None
        headers = {"Cache-Control": "no-store"}
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(self._url(path, params), data=data,
                                     method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            try:
                body = json.loads(raw.decode("utf-8", "replace") or "{}")
                msg = body.get("error") or ("HTTP %d" % exc.code)
            except ValueError:
                msg = "HTTP %d" % exc.code
            raise TransferError("%s: %s" % (self.name, msg))
        except (urllib.error.URLError, OSError) as exc:
            raise TransferError("无法连接 %s: %s" % (self.name, exc))
        try:
            body = json.loads(raw.decode("utf-8", "replace") or "{}")
        except ValueError:
            raise TransferError("%s 返回了无效数据" % self.name)
        if not body.get("ok", False):
            raise TransferError("%s: %s" % (self.name, body.get("error") or "操作失败"))
        return body

    # ---- queries
    def list(self, path: str) -> dict:
        return self._request_json("GET", "/api/list", {"path": path or ""})

    def stat(self, path: str) -> dict:
        return self._request_json("GET", "/api/stat", {"path": path})

    def mkdir(self, parent: str, name: str) -> dict:
        return self._request_json("POST", "/api/mkdir", payload={"path": parent, "name": name})

    def delete(self, paths: list[str]) -> dict:
        return self._request_json("POST", "/api/delete", payload={"paths": paths})

    # ---- byte transfer
    def upload_stream(self, directory: str, name: str, fileobj, size: int,
                      overwrite: bool = False, progress=None, cancelled=None) -> dict:
        conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
        query = urllib.parse.urlencode({
            "path": directory,
            "name": name,
            "overwrite": "1" if overwrite else "0",
        })
        status = 0
        raw = b""
        try:
            conn.putrequest("PUT", "/api/upload?" + query)
            conn.putheader("Content-Type", "application/octet-stream")
            conn.putheader("Content-Length", str(int(size)))
            conn.putheader("Connection", "close")
            conn.endheaders()
            sent = 0
            while sent < size:
                if cancelled and cancelled():
                    raise TransferCancelled()
                chunk = fileobj.read(min(MIB, size - sent))
                if not chunk:
                    raise TransferError("源文件在传输过程中被截断")
                conn.send(chunk)
                sent += len(chunk)
                if progress:
                    progress(len(chunk))
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
        except TransferCancelled:
            raise
        except (OSError, http.client.HTTPException) as exc:
            raise TransferError("上传到 %s 失败: %s" % (self.name, exc))
        finally:
            try:
                conn.close()
            except Exception:
                pass
        try:
            body = json.loads(raw.decode("utf-8", "replace") or "{}")
        except ValueError:
            body = {}
        if status < 200 or status >= 300 or not body.get("ok"):
            raise TransferError("%s 拒绝写入: %s" % (
                self.name, body.get("error") or ("HTTP %d" % status)))
        return body

    def upload_file(self, directory: str, name: str, src_path: str,
                    progress=None, cancelled=None) -> dict:
        size = os.path.getsize(src_path)
        with open(src_path, "rb") as fh:
            return self.upload_stream(directory, name, fh, size,
                                      progress=progress, cancelled=cancelled)

    def download_to(self, src_path: str, dest_path: str,
                    progress=None, cancelled=None) -> int:
        req = urllib.request.Request(
            self._url("/api/download", {"path": src_path}),
            headers={"Cache-Control": "no-store"},
        )
        tmp = dest_path + ".part"
        total = 0
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp, \
                    open(tmp, "wb") as fh:
                while True:
                    if cancelled and cancelled():
                        raise TransferCancelled()
                    chunk = resp.read(MIB)
                    if not chunk:
                        break
                    fh.write(chunk)
                    total += len(chunk)
                    if progress:
                        progress(len(chunk))
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, dest_path)
            return total
        except urllib.error.HTTPError as exc:
            raise TransferError("%s 拒绝读取: HTTP %d" % (self.name, exc.code))
        except (urllib.error.URLError, OSError) as exc:
            raise TransferError("从 %s 下载失败: %s" % (self.name, exc))
        finally:
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass


# --------------------------------------------------------------- job plumbing
class Job:
    def __init__(self, job_id: str, payload: dict, from_label: str, to_label: str):
        self.lock = threading.Lock()
        self.id = job_id
        self.cancelled = False
        self.data = {
            "id": job_id,
            "state": "queued",
            "fromLabel": from_label,
            "toLabel": to_label,
            "totalFiles": 0,
            "doneFiles": 0,
            "bytes": 0,
            "current": "",
            "error": "",
            "failed": 0,
            "results": [],
            "started": time.strftime("%Y-%m-%d %H:%M:%S"),
            "finished": "",
            "move": bool(payload.get("move")),
        }

    def update(self, **kw) -> None:
        with self.lock:
            self.data.update(kw)

    def bump(self, files: int = 0, nbytes: int = 0, current: str | None = None) -> None:
        with self.lock:
            if files:
                self.data["doneFiles"] += files
            if nbytes:
                self.data["bytes"] += nbytes
            if current is not None:
                self.data["current"] = current

    def add_planned(self, count: int = 1) -> None:
        with self.lock:
            self.data["totalFiles"] += count

    def add_result(self, result: dict) -> None:
        with self.lock:
            # Keep the payload bounded even for a huge folder: the A side only
            # needs counts plus a handful of examples.
            if len(self.data["results"]) < 200:
                self.data["results"].append(result)
            if not result.get("ok"):
                self.data["failed"] += 1

    def snapshot(self) -> dict:
        with self.lock:
            out = dict(self.data)
            out["results"] = list(self.data["results"])
            return out


# --------------------------------------------------------------- endpoints
class LocalEnd:
    kind = "b"

    def __init__(self, label: str):
        self.label = label

    def stat(self, path: str) -> dict:
        if not path:
            raise TransferError("缺少路径")
        if not os.path.exists(path):
            raise TransferError("路径不存在: %s" % path)
        is_dir = os.path.isdir(path)
        name = os.path.basename(path.rstrip("\\/")) or path
        return {
            "name": name,
            "path": path,
            "type": "dir" if is_dir else "file",
            "size": 0 if is_dir else os.path.getsize(path),
        }

    def list(self, path: str) -> list[dict]:
        out = []
        for name in os.listdir(path):
            full = os.path.join(path, name)
            try:
                # Never follow junctions/symlinks: a loop would be copied again
                # and again until the depth guard, and could escape the folder.
                if os.path.islink(full):
                    continue
                is_dir = os.path.isdir(full)
                out.append({
                    "name": name,
                    "path": full,
                    "type": "dir" if is_dir else "file",
                    "size": 0 if is_dir else os.path.getsize(full),
                })
            except OSError:
                continue
        return out

    def names(self, path: str) -> set[str]:
        try:
            return {n.casefold() for n in os.listdir(path)}
        except OSError:
            return set()

    def mkdir(self, parent: str, name: str) -> str:
        dest = join_path(parent, name)
        os.makedirs(dest, exist_ok=True)
        return dest

    def open_read(self, path: str):
        return open(path, "rb")

    def write_from(self, job: Job, src, src_path: str, dest_dir: str, name: str) -> str:
        dest = join_path(dest_dir, name)
        if src.kind == "c":
            src.client.download_to(
                src_path, dest,
                progress=lambda n: job.bump(nbytes=n),
                cancelled=lambda: job.cancelled,
            )
            return dest
        tmp = dest + ".part"
        try:
            with src.open_read(src_path) as reader, open(tmp, "wb") as writer:
                while True:
                    if job.cancelled:
                        raise TransferCancelled()
                    chunk = reader.read(MIB)
                    if not chunk:
                        break
                    writer.write(chunk)
                    job.bump(nbytes=len(chunk))
                writer.flush()
                os.fsync(writer.fileno())
            os.replace(tmp, dest)
            try:
                shutil.copystat(src_path, dest)
            except OSError:
                pass
            return dest
        finally:
            if os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass

    def remove(self, path: str) -> None:
        if os.path.isdir(path):
            shutil.rmtree(path)
        else:
            os.remove(path)


class RemoteEnd:
    kind = "c"

    def __init__(self, client: CClient):
        self.client = client
        self.label = client.name

    def stat(self, path: str) -> dict:
        return self.client.stat(path)

    def list(self, path: str) -> list[dict]:
        return self.client.list(path).get("entries") or []

    def names(self, path: str) -> set[str]:
        try:
            return {str(e.get("name", "")).casefold() for e in self.list(path)}
        except TransferError:
            return set()

    def mkdir(self, parent: str, name: str) -> str:
        self.client.mkdir(parent, name)
        return join_path(parent, name)

    def open_read(self, path: str):
        raise TransferError("C 端文件必须通过 HTTP 流式读取")

    def write_from(self, job: Job, src, src_path: str, dest_dir: str, name: str) -> str:
        dest = join_path(dest_dir, name)
        if src.kind == "c":
            tmpdir = tempfile.mkdtemp(prefix="fb-xfer-")
            tmp = os.path.join(tmpdir, "payload.bin")
            try:
                src.client.download_to(
                    src_path, tmp,
                    progress=lambda n: job.bump(nbytes=n),
                    cancelled=lambda: job.cancelled,
                )
                with open(tmp, "rb") as fh:
                    self.client.upload_stream(
                        dest_dir, name, fh, os.path.getsize(tmp),
                        progress=lambda n: job.bump(nbytes=n),
                        cancelled=lambda: job.cancelled,
                    )
            finally:
                shutil.rmtree(tmpdir, ignore_errors=True)
            return dest
        with src.open_read(src_path) as fh:
            size = os.fstat(fh.fileno()).st_size
            self.client.upload_stream(
                dest_dir, name, fh, size,
                progress=lambda n: job.bump(nbytes=n),
                cancelled=lambda: job.cancelled,
            )
        return dest

    def remove(self, path: str) -> None:
        self.client.delete([path])


# --------------------------------------------------------------- manager
class TransferManager:
    def __init__(self, log, devices, local_label: str = "B 端"):
        self.log = log
        self.devices = devices
        self.local_label = local_label
        self.lock = threading.RLock()
        self.jobs: dict[str, Job] = {}
        self.active_id = ""
        # Per-job cache of "names already present in this destination folder",
        # so a batch of files does not re-list the folder for every item.
        self._name_cache: dict[tuple[str, str], set[str]] = {}

    # ---- public API
    def submit(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        with self.lock:
            active = self.jobs.get(self.active_id) if self.active_id else None
            if active and active.data["state"] in ("queued", "running"):
                raise ValueError("已有传输任务在进行，请等它结束")
            src, dst, req = self._resolve(payload)
            job = Job(uuid.uuid4().hex[:12], payload, src.label, dst.label)
            self.jobs[job.id] = job
            self.active_id = job.id
            if len(self.jobs) > 24:
                for jid in list(self.jobs):
                    j = self.jobs[jid]
                    if jid != job.id and j.data["state"] not in ("queued", "running"):
                        del self.jobs[jid]
                        if len(self.jobs) <= 16:
                            break
        threading.Thread(
            target=self._run, args=(job, src, dst, req),
            name="fb-transfer-" + job.id, daemon=True,
        ).start()
        return job.snapshot()

    def status(self, job_id: str) -> dict:
        with self.lock:
            job = self.jobs.get(str(job_id or ""))
            if not job:
                raise ValueError("没有这个传输任务")
            return job.snapshot()

    def cancel(self, job_id: str) -> dict:
        with self.lock:
            job = self.jobs.get(str(job_id or ""))
            if not job:
                raise ValueError("没有这个传输任务")
            job.cancelled = True
            job.update(current="正在取消…")
            return job.snapshot()

    # ---- resolve request
    def _resolve(self, payload: dict):
        from_kind = str(payload.get("from") or "b").lower()
        to_kind = str(payload.get("to") or "c").lower()
        if from_kind not in ("b", "c") or to_kind not in ("b", "c"):
            raise ValueError("from/to 只能是 b 或 c")
        if from_kind == to_kind:
            raise ValueError("源和目标在同一端；同端请直接用移动功能")

        src = self._make_end(from_kind, payload.get("fromId"))
        dst = self._make_end(to_kind, payload.get("toId"))

        paths = payload.get("paths")
        if isinstance(paths, str):
            paths = [paths]
        if not isinstance(paths, list) or not paths:
            raise ValueError("缺少要传输的文件/文件夹")
        paths = [str(p) for p in paths if str(p).strip()][:50]
        if not paths:
            raise ValueError("缺少要传输的文件/文件夹")

        to_dir = str(payload.get("toDir") or "").strip()
        if not to_dir:
            raise ValueError("缺少目标文件夹")
        try:
            info = dst.stat(to_dir)
        except TransferError as exc:
            raise ValueError("目标文件夹无效: %s" % exc)
        if info.get("type") != "dir":
            raise ValueError("目标不是文件夹")
        return src, dst, {"paths": paths, "toDir": to_dir,
                          "move": bool(payload.get("move"))}

    def _make_end(self, kind: str, device_id) -> LocalEnd | RemoteEnd:
        if kind == "b":
            return LocalEnd(self.local_label)
        rec = self.devices.get(str(device_id or ""))
        if not rec:
            raise ValueError("未知的 C 端设备")
        client = CClient(rec["host"], rec["port"], rec.get("name") or rec["id"],
                         timeout=60)
        return RemoteEnd(client)

    # ---- worker
    def _run(self, job: Job, src, dst, req: dict) -> None:
        self._name_cache = {}
        job.update(state="running")
        self.log("传输开始 %s: %s -> %s (%d 项)" % (
            job.id, src.label, dst.label, len(req["paths"])))
        try:
            for raw in req["paths"]:
                if job.cancelled:
                    raise TransferCancelled()
                self._copy_any(job, src, dst, raw, req["toDir"], 0)
            if job.cancelled:
                raise TransferCancelled()
            if req["move"] and job.data["failed"] == 0:
                self._remove_sources(job, src, req["paths"])
            failed = job.data["failed"]
            job.update(
                state="done",
                current="",
                finished=time.strftime("%Y-%m-%d %H:%M:%S"),
                error="" if failed == 0 else ("%d 项失败" % failed),
            )
        except TransferCancelled:
            job.update(state="cancelled", current="",
                       finished=time.strftime("%Y-%m-%d %H:%M:%S"))
        except Exception as exc:
            self.log("传输失败 %s: %r" % (job.id, exc))
            job.update(state="error", error=str(exc), current="",
                       finished=time.strftime("%Y-%m-%d %H:%M:%S"))
        finally:
            self.log("传输结束 %s state=%s files=%d bytes=%d" % (
                job.id, job.data["state"], job.data["doneFiles"], job.data["bytes"]))

    def _copy_any(self, job: Job, src, dst, path: str, to_dir: str, depth: int) -> None:
        if depth > MAX_DEPTH:
            raise TransferError("目录层级过深，已停止")
        try:
            info = src.stat(path)
        except TransferError as exc:
            job.add_result({"path": path, "ok": False, "error": str(exc)})
            return

        if info.get("type") == "dir":
            job.update(current=info.get("name") or base_name(path))
            name = self._unique(dst, to_dir, info.get("name") or base_name(path))
            new_dir = dst.mkdir(to_dir, name)
            for entry in src.list(path):
                if job.cancelled:
                    raise TransferCancelled()
                self._copy_any(job, src, dst, entry["path"], new_dir, depth + 1)
            return

        name = self._unique(dst, to_dir, info.get("name") or base_name(path))
        job.add_planned(1)
        job.update(current=name)
        try:
            dest = dst.write_from(job, src, path, to_dir, name)
            job.bump(files=1)
            job.add_result({"path": path, "ok": True, "dest": dest})
            self.log("传输 %s -> %s" % (path, dest))
        except TransferCancelled:
            raise
        except Exception as exc:
            job.add_result({"path": path, "ok": False, "error": str(exc)})

    def _unique(self, dst, directory: str, name: str) -> str:
        key = (dst.kind, str(directory).casefold())
        taken = self._name_cache.get(key)
        if taken is None:
            taken = dst.names(directory)
            self._name_cache[key] = taken
        chosen = unique_name(name, lambda cand: cand.casefold() in taken)
        # Reserve it now: two files copied in one batch must not both choose
        # "report.txt" before either exists on disk.
        taken.add(chosen.casefold())
        return chosen

    def _remove_sources(self, job: Job, src, paths: list[str]) -> None:
        for path in paths:
            try:
                src.remove(path)
            except Exception as exc:
                job.add_result({
                    "path": path, "ok": False, "error": "删除源失败: %s" % exc})
