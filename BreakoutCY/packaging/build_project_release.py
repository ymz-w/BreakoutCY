#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the flattened ``packaging/project-release`` package.

Unlike ``client-server-release`` (which separates every A-side file from every
server file), this package keeps each project together:

    project-release/<project>/client-A/...
    project-release/<project>/server-B/...
    project-release/<project>/README.md

No ``AGENTS.md``, no ``doc/`` folder, no tests and no developer tools are
included.  Project metadata comes from ``packaging/projects.json``.  The root
README and any extra root files come from ``packaging/assets/project-release/``;
the README's ``{{PROJECT_LIST}}`` placeholder is replaced with the generated
project table.
"""

from __future__ import annotations

import shutil
import sys

from framework import (
    PACKAGING,
    clean_dir,
    copy_asset_tree,
    copy_tree,
    fail_on_errors,
    load_registry,
    project_root,
)


def build_project(reg: dict, p: dict, out) -> None:
    pdir = project_root(reg)
    proj_root = pdir / p["id"]
    rel = p.get("release")
    if not rel:
        print(f"[skip] {p['id']}: 未配置 project release")
        return
    dest = out / rel["name"]
    dest.mkdir(parents=True)

    for c in rel.get("clients", []):
        copy_tree(proj_root / c["source"], dest / c["name"], mode="client")
    for s in rel.get("servers", []):
        copy_tree(proj_root / s["source"], dest / s["name"], mode="server")

    readme = proj_root / p.get("readme", "README.md")
    if readme.exists():
        shutil.copy2(readme, dest / "README.md")
    for f in p.get("root_files", []):
        srcf = proj_root / f
        if srcf.exists():
            shutil.copy2(srcf, dest / f)

    parts = [c["name"] for c in rel.get("clients", [])] + [
        s["name"] for s in rel.get("servers", [])
    ]
    print(f"[project] {rel['name']:16s} <- {', '.join(parts)}")


def main() -> int:
    reg = load_registry()
    fail_on_errors(reg)
    out_dir = reg["outputs"]["project"]["dir"]
    out = PACKAGING / out_dir
    clean_dir(out)
    print(f"输出：{out}")
    for p in reg["projects"]:
        build_project(reg, p, out)

    assets = copy_asset_tree(reg, "project", out)
    print(f"[assets] project-release 根目录资源 <- {assets} files")

    rows = []
    for p in reg["projects"]:
        rel = p.get("release")
        if not rel:
            continue
        parts = [c["name"] for c in rel.get("clients", [])] + [
            s["name"] for s in rel.get("servers", [])
        ]
        rows.append(f"| `{rel['name']}/` | {p.get('title', p['id'])} | {'、'.join(parts)} |")
    table = "\n".join(
        ["| 目录 | 项目 | 内容 |", "|---|---|---|", *rows]
    )
    readme_path = out / "README.md"
    text = readme_path.read_text(encoding="utf-8") if readme_path.exists() else ""
    if "{{PROJECT_LIST}}" in text:
        text = text.replace("{{PROJECT_LIST}}", table)
    else:
        text = text.rstrip() + "\n\n## 项目列表\n\n" + table
    readme_path.write_text(text.rstrip() + "\n", encoding="utf-8")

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
