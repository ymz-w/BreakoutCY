#!/usr/bin/env python3
"""Build the AnoVNC-limited A-side (client-A-limited) folder.

The output (ab/client-A-limited) is a pure static, multi-file site that works when index.html is
opened directly through file://.  It uses the noVNC core RFB client only --
there is no noVNC UI, no sidebar and no on-screen scroll/keyboard pad.

The noVNC module graph is bundled once into a classic IIFE script by esbuild,
because ES modules cannot be loaded from file://.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NOVNC = ROOT.parent / "noVNC"
SRC = ROOT / "src"
OUT = ROOT.parents[1] / "ab" / "client-A-limited"
ESBUILD = ROOT.parents[1] / "tools" / "esbuild" / "node_modules" / "@esbuild" / "win32-x64" / "esbuild.exe"
STAGE = ROOT.parents[1] / "tools" / "_build" / "novnc-limited"

VERSION = "1.0.0-AnoVNC-limited"


def log(message: str) -> None:
    print(f"[build-limited] {message}")


def copy_static() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "app").mkdir(parents=True)

    for name in ("index.html", "app.css"):
        shutil.copy2(SRC / name, OUT / name)
    for name in ("app.js",):
        shutil.copy2(SRC / name, OUT / "app" / name)

    for name in ("LICENSE.txt", "AUTHORS"):
        source = NOVNC / name
        if source.exists():
            shutil.copy2(source, OUT / name)


def build_bundle() -> None:
    if not ESBUILD.exists():
        raise RuntimeError(
            f"esbuild not found at {ESBUILD}. Run: npm install esbuild --prefix {ROOT.parents[1] / 'tools' / 'esbuild'}"
        )
    out_file = OUT / "app" / "rfb.bundle.js"
    STAGE.mkdir(parents=True, exist_ok=True)
    staged = STAGE / "rfb.bundle.js"
    cmd = [
        str(ESBUILD),
        str(SRC / "bundle-entry.js"),
        "--bundle",
        "--format=iife",
        "--target=es2020",
        "--charset=utf8",
        "--legal-comments=none",
        f"--outfile={staged}",
    ]
    log("bundling noVNC RFB core with esbuild ...")
    started = time.time()
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        sys.stderr.write(proc.stdout.decode("utf-8", "replace"))
        sys.stderr.write(proc.stderr.decode("utf-8", "replace"))
        raise RuntimeError("esbuild failed")
    # Do not let esbuild rename its temporary output: the sandbox's
    # delete-child protection can reject that rename.
    shutil.copyfile(staged, out_file)
    log(f"bundle ok: {out_file.stat().st_size / 1024:.1f} KiB in {time.time() - started:.1f}s")


def write_readme() -> None:
    text = """AnoVNC 受限版 - A 端（手机 / 平板）

这是什么
--------
只观看的 noVNC 客户端：
  * 没有 noVNC 侧边栏，没有滚动条浮窗，也没有屏幕键盘；
  * 共享模式（shared=true）；
  * 默认本地缩放（scaleViewport=true, resizeSession=false）；
  * 只观看（viewOnly=true），鼠标和键盘都不会发送到 B 端；
  * 质量 6、压缩 2（noVNC 默认值）；
  * 连接断开后自动重连。

使用方法
--------
1. 把整个 client-A-limited 文件夹拷贝到安卓设备（内部存储任意目录）。
2. 用 Chrome / Edge 打开 index.html（file:// 直接打开，无需服务器）。
3. 首次使用可点“自动寻找”：程序会按 1 到 100 的顺序尝试
   （最多同时探测 4 个地址），每个 IP 都试 6080 / 6081 / 6082 三个端口，
   找到第一个可用 IP 后不再发起新的探测，并保留该 IP 上所有可用端口。
   安卓 Chrome 有时会把本机 IP 隐藏成 mDNS 名称；此时程序会使用
   输入框 IP 的前三段，或上次保存 IP 的网段，最后回退到 192.168.40。
4. 也可以直接输入 B 端 IP，点“访问”；程序会先探测三个端口。
5. 找到地址后，点“访问 IP:端口”。需要密码时，先自动尝试一次默认密码
   177404 和用户自己输入过并保存的密码（相同则不重复尝试）；都失败后
   才弹出密码输入框（只提示“请输入密码”，不再显示默认密码）。
   手动输入的密码错误时继续留在密码框并提示重试；输入正确后该密码会
   自动保存，下次连接继续自动尝试。
6. 连接后直接全屏观看，没有顶部悬浮栏；断开后自动重连，也可以点“停止重连”。

保存
----
IP 和可用端口保存在浏览器 localStorage（host / port 与 AnoVNC 原版共用，
另有 anvnc-limited.ports 记录端口列表）。下次打开会先探测一次上次的地址；
如果仍然可用，就直接显示对应的端口按钮。
用户自己输入并验证成功的密码保存在 anvnc-limited.password.v1（用户名保存在
anvnc-limited.username.v1），默认密码 177404 不会写入保存的密码。

说明
----
* 纯静态多文件，不依赖 CDN，file:// 下不需要 fetch / XHR。
* 探测端口使用 WebSocket 握手（与 noVNC 实际连接同一条通道），
  不会触发 VNC 密码框；只有点击“访问”后才会进入凭证界面。
* 本项目复用 AnoVNC 目录下的 noVNC 1.7.0 源码构建（MPL-2.0）。
* 慢速网络/测试可用查询参数覆盖探测超时，例如
  index.html?probe_timeout=5000&scan_timeout=3000&scan_batch=4
  （默认：probe_timeout=3000，scan_timeout=3000，scan_batch=4）。
"""
    (OUT / "README.txt").write_text(text, encoding="utf-8")


def write_build_info() -> None:
    info = {
        "name": "AnoVNC-limited",
        "version": VERSION,
        "built_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "source": "noVNC 1.7.0 core RFB (from ../noVNC)",
        "bundle": "esbuild iife (es2018)",
        "protocol": "file:// static multi-file",
    }
    (OUT / "build-info.json").write_text(
        json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def main() -> int:
    log(f"source: {NOVNC}")
    log(f"output: {OUT}")
    copy_static()
    build_bundle()
    write_readme()
    write_build_info()
    log("done")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
