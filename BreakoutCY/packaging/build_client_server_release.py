#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the client/server split deployment tree
``packaging/client-server-release``.

Two flat halves are produced:

* ``client-A/`` —— 所有 A 端静态文件，按项目分目录（相当于原 afile）。
  另外包含 ``#sharing``（受限版 AnoVNC + GeoGebra）和 ``GeoGebra.ggb``。
* ``server/``   —— 所有 B/C 端程序，按项目分目录；不含客户端文件、测试和
  开发工具脚本，也不含共享 ``doc/`` 与 ``AGENTS.md``。

每次运行都会删除旧输出后重建。项目清单来自 ``packaging/projects.json``。
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

from framework import (
    PACKAGING,
    ROOT,
    a_source_map,
    clean_dir,
    copy_asset_tree,
    copy_tree,
    fail_on_errors,
    load_registry,
    project_root,
)


def copy_server_set(src: Path, dst: Path) -> None:
    copy_tree(src, dst, mode="server")


def build_client_a(reg: dict, out: Path) -> None:
    a_dir_name = reg["outputs"]["client_server"]["client_dir"]
    a_root = out / a_dir_name
    a_root.mkdir(parents=True)
    amap = a_source_map(reg)

    # Per-package skip_dirs (e.g. simlan's dist, to mirror the old afile).
    skip_map = {
        a["name"]: set(a.get("skip_dirs", []))
        for p in reg["projects"]
        for a in p.get("a_packages", [])
    }

    for name, src in amap.items():
        copy_tree(src, a_root / name, mode="static", skip_dirs=skip_map.get(name))
        print(f"[client-A] {name:16s} <- {src.relative_to(ROOT)}")

    share = reg.get("sharing", {})
    if share:
        src = amap[share["from_a_package"]]
        dst = a_root / share["dir"]
        copy_tree(src, dst, mode="static")
        entry = dst / share["entry_from"]
        if entry.exists():
            entry.replace(dst / share["entry_to"])
        ggb = PACKAGING / share["ggb_source"]
        if ggb.exists():
            shutil.copy2(ggb, dst / share["ggb_to"])
            print(f"[client-A] {share['dir']:16s} <- {src.relative_to(ROOT)} + GeoGebra")
        else:
            print(f"[warn] 缺少 {ggb}，#sharing 不含 {share['ggb_to']}")

    ggb = PACKAGING / share.get("ggb_source", "assets/GeoGebra.ggb") if share else None
    if ggb and ggb.exists():
        shutil.copy2(ggb, a_root / "GeoGebra.ggb")
    else:
        print("[warn] 缺少 packaging/assets/GeoGebra.ggb，client-A 根目录不含 GeoGebra.ggb")


def build_server(reg: dict, out: Path) -> None:
    s_root = out / reg["outputs"]["client_server"]["server_dir"]
    s_root.mkdir(parents=True)
    pdir = project_root(reg)

    for p in reg["projects"]:
        servers = p.get("servers", [])
        if not servers:
            continue
        base = s_root / p["id"]
        base.mkdir(parents=True)
        proj_root = pdir / p["id"]

        if len(servers) == 1:
            copy_server_set(proj_root / servers[0]["source"], base)
            # A component README would collide with the project README.
            component_readme = base / "README.md"
            if component_readme.exists():
                component_readme.replace(base / "README.server.md")
        else:
            for s in servers:
                copy_server_set(proj_root / s["source"], base / s["name"])

        readme = proj_root / p.get("readme", "README.md")
        if readme.exists():
            shutil.copy2(readme, base / "README.md")
        for f in p.get("root_files", []):
            srcf = proj_root / f
            if srcf.exists():
                shutil.copy2(srcf, base / f)
        print(f"[server]   {p['id']:16s} <- {len(servers)} server set(s)")


def main() -> int:
    reg = load_registry()
    fail_on_errors(reg)
    out = PACKAGING / reg["outputs"]["client_server"]["dir"]
    clean_dir(out)
    print(f"输出：{out}")
    build_client_a(reg, out)
    build_server(reg, out)
    assets = copy_asset_tree(reg, "client_server", out)
    print(f"[assets] client-server-release 根目录资源 <- {assets} files")

    files = [p for p in out.rglob("*") if p.is_file()]
    total = sum(p.stat().st_size for p in files)
    print(f"\n完成：{len(files)} files, {total / 1024 / 1024:.1f} MB")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    raise SystemExit(main())
