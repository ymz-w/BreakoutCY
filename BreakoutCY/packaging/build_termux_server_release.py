#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the Termux-only server package ``packaging/termux-server-release``.

Only the server half of the selected projects is included (currently simlan
and WebHeadless).  There are no client files, no Windows .bat launchers, no
tests and no developer tools.  The package root gets its README, one-click
``install-termux.sh`` and any other manually placed files from
``packaging/assets/termux-server-release/``.

The include lists live in ``projects.json`` under ``termux_server``.
"""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

from framework import (
    PACKAGING,
    clean_dir,
    copy_asset_tree,
    copy_include,
    fail_on_errors,
    load_registry,
    project_root,
)


def main() -> int:
    reg = load_registry()
    fail_on_errors(reg)
    out = PACKAGING / reg["outputs"]["termux_server"]["dir"]
    clean_dir(out)
    print(f"输出：{out}")

    pdir = project_root(reg)
    project_by_id = {p["id"]: p for p in reg["projects"]}
    termux = reg.get("termux_server", {})
    for entry in termux.get("projects", []):
        pid = entry["project"]
        proj_root = pdir / pid
        dest = out / entry.get("dir", pid)
        n = copy_include(proj_root, dest, entry.get("include", []))
        title = project_by_id.get(pid, {}).get("title", pid)
        print(f"[termux] {entry.get('dir', pid):16s} <- {title} ({n} files/dirs)")

    assets = copy_asset_tree(reg, "termux_server", out)
    print(f"[assets] termux-server-release 根目录资源 <- {assets} files")

    # Keep the ready-to-transfer zip next to the directory in sync with it.
    zip_path = PACKAGING / (out.name + ".zip")
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in sorted(out.rglob("*")):
            if item.is_file():
                zf.write(item, (Path(out.name) / item.relative_to(out)).as_posix())
    print(f"[zip] {zip_path.name} <- {out.name}/")

    files = [f for f in out.rglob("*") if f.is_file()]
    total = sum(f.stat().st_size for f in files)
    print(f"\n完成：{len(files)} files, {total / 1024 / 1024:.1f} MB")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    raise SystemExit(main())
