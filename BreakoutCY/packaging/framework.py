# -*- coding: utf-8 -*-
"""Shared helpers for the packaging scripts.

The project layout is described in ``projects.json``.  All build scripts read
that registry, so renaming a project or adding a new one never needs edits
inside the copying logic itself.
"""

from __future__ import annotations

import fnmatch
import json
import shutil
import sys
from pathlib import Path

PACKAGING = Path(__file__).resolve().parent
ROOT = PACKAGING.parent
REGISTRY_PATH = PACKAGING / "projects.json"

STATIC_EXTS = {
    ".html", ".htm", ".css", ".js", ".mjs",
    ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".oga", ".ogg", ".wav",
    ".json",
}

EXCLUDE_DIRS = {
    "__pycache__", ".git", ".github", "node_modules",
    "test-artifacts", "Test-Artifacts", "_build", "fbvendor",
    "test", "tests", "tools", "docs", ".vscode", ".idea",
}
EXCLUDE_NAMES = {
    "nohup.out", ".DS_Store", "Thumbs.db", "AGENTS.md",
    "WebHeadless-cookies.json", "WebHeadless-downloads.json",
}
EXCLUDE_SUFFIXES = {".pyc", ".pyo", ".log", ".pid", ".status.json"}

# Files that are tests or developer tools.  ``show_ip.py`` is intentionally
# kept because simlan's setup/start/status scripts call it at runtime.
TEST_TOOL_NAMES = {
    "run_tests.bat", "selftest.py", "check_js.py", "check_admin_status.py",
    "lan_probe.py", "dump_netsh.py", "build.py",
}
TEST_TOOL_GLOBS = ("test_*.py", "test_*.js", "test_*.bat", "*_test.py")

# Static-only (afile) extra exclusions.
AFILE_EXCLUDE_NAMES = {
    "README.md", "README.txt", "LICENSE.txt", "AUTHORS",
    "build.py", "build-info.json",
}


def load_registry() -> dict:
    return json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))


def project_root(reg: dict) -> Path:
    return ROOT / reg["project_root"]


def is_runtime_artefact(name: str) -> bool:
    if name in EXCLUDE_NAMES:
        return True
    return any(name.endswith(sfx) for sfx in EXCLUDE_SUFFIXES)


def is_test_or_tool(name: str) -> bool:
    if name in TEST_TOOL_NAMES:
        return True
    return any(fnmatch.fnmatch(name, pat) for pat in TEST_TOOL_GLOBS)


def copy_tree(src: Path, dst: Path, *, mode: str, skip_dirs: set[str] | None = None) -> int:
    """Copy *src* into *dst*.

    mode:
      * ``static``  —— A 端分发包：只保留静态运行文件
      * ``client``  —— project-release 的 client-A：保留 README 等文档，去掉测试/工具
      * ``server``  —— 服务器包：去掉测试/工具/AGENTS/共享 doc
    """
    skip = EXCLUDE_DIRS | (skip_dirs or set())
    if src.is_dir() and src.name in {"test", "tests", "tools", "docs"}:
        # Explicitly requested directory (e.g. WebHeadless tests) is not used
        # by these scripts any more; release packages never contain tests.
        return 0
    count = 0
    dst.mkdir(parents=True, exist_ok=True)
    for item in sorted(src.iterdir()):
        if item.is_dir():
            if item.name in skip:
                continue
            count += copy_tree(item, dst / item.name, mode=mode, skip_dirs=skip)
            continue
        name = item.name
        if is_runtime_artefact(name):
            continue
        if name == "AGENTS.md":
            continue
        if mode == "static":
            if name in AFILE_EXCLUDE_NAMES:
                continue
            if item.suffix.lower() not in STATIC_EXTS:
                continue
        elif mode in {"client", "server"}:
            if is_test_or_tool(name):
                continue
            if mode == "server" and item.suffix.lower() == ".md" and name != "README.md":
                # Only project/component READMEs are documentation that is
                # useful in the server bundle; other notes are not shipped.
                continue
        else:
            raise ValueError(f"unknown mode: {mode}")
        shutil.copy2(item, dst / name)
        count += 1
    return count


def validate(reg: dict) -> list[str]:
    errors: list[str] = []
    pdir = project_root(reg)
    known = {p["id"] for p in reg["projects"]}
    if pdir.is_dir():
        ignored = {"__pycache__", ".git", ".github", ".vscode", ".idea"}
        actual = {d.name for d in pdir.iterdir() if d.is_dir() and d.name not in ignored}
        for unknown in sorted(actual - known):
            errors.append(
                f"项目目录 project/{unknown} 未在 packaging/projects.json 注册；"
                "请在 projects.json 的 projects 列表中加入它（或删除该目录）。"
            )
    else:
        errors.append(f"缺少项目根目录：{pdir}")

    a_names: dict[str, str] = {}
    for p in reg["projects"]:
        pid = p["id"]
        root = pdir / pid
        if not root.is_dir():
            errors.append(f"注册的项目不存在：project/{pid}")
            continue
        readme = root / p.get("readme", "README.md")
        if not readme.is_file():
            errors.append(f"project/{pid} 缺少 README：{p.get('readme', 'README.md')}")
        for a in p.get("a_packages", []):
            if not (root / a["source"]).is_dir():
                errors.append(f"project/{pid} 缺少 A 端目录：{a['source']}")
            if a["name"] in a_names:
                errors.append(
                    f"client-A 包名重复：{a['name']}（{a_names[a['name']]} 与 {pid}）"
                )
            a_names[a["name"]] = pid
        for s in p.get("servers", []):
            if not (root / s["source"]).is_dir():
                errors.append(f"project/{pid} 缺少服务器目录：{s['source']}")
        for f in p.get("root_files", []):
            if not (root / f).is_file():
                errors.append(f"project/{pid} 缺少根文件：{f}")
        rel = p.get("release", {})
        for c in rel.get("clients", []):
            if not (root / c["source"]).is_dir():
                errors.append(f"project/{pid} 缺少 release 客户端目录：{c['source']}")
        for s in rel.get("servers", []):
            if not (root / s["source"]).is_dir():
                errors.append(f"project/{pid} 缺少 release 服务器目录：{s['source']}")

    termux = reg.get("termux_server", {})
    seen_termux: set[str] = set()
    for entry in termux.get("projects", []):
        pid = entry.get("project")
        root = pdir / pid
        if pid in seen_termux:
            errors.append(f"termux_server 中项目重复：{pid}")
        seen_termux.add(pid)
        if not root.is_dir():
            errors.append(f"termux_server 引用的项目不存在：project/{pid}")
            continue
        for inc in entry.get("include", []):
            src = root / inc["src"]
            if not src.exists():
                errors.append(
                    f"termux_server/{entry.get('dir', pid)} 缺少文件或目录：{inc['src']}"
                )

    # Root README templates and any extra package files live in
    # packaging/assets/<output-dir>/ and are copied verbatim into each output.
    assets_root = PACKAGING / reg.get("assets", "assets")
    for meta in reg.get("outputs", {}).values():
        out_name = meta.get("dir")
        if not out_name:
            continue
        asset_dir = assets_root / out_name
        if not asset_dir.is_dir():
            errors.append(f"缺少发布包资源目录：{asset_dir.relative_to(PACKAGING)}")
        elif not (asset_dir / "README.md").is_file():
            errors.append(f"{asset_dir.relative_to(PACKAGING)} 缺少 README.md")
    installer = termux.get("root_installer")
    if installer:
        termux_out = reg.get("outputs", {}).get("termux_server", {}).get("dir", "")
        installer_path = assets_root / termux_out / installer
        if not installer_path.is_file():
            errors.append(
                f"缺少 Termux 根目录安装脚本资源：{installer_path.relative_to(PACKAGING)}"
            )

    share = reg.get("sharing", {})
    if share and share.get("from_a_package") not in a_names:
        errors.append(
            f"sharing.from_a_package={share.get('from_a_package')!r} 未在任何 a_packages 中定义"
        )
    return errors


def fail_on_errors(reg: dict) -> None:
    errors = validate(reg)
    if errors:
        for e in errors:
            print("[framework] " + e, file=sys.stderr)
        print("\n构建中止：项目框架校验失败。", file=sys.stderr)
        raise SystemExit(2)


def clean_dir(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)


def copy_asset_tree(reg: dict, output_key: str, out: Path) -> int:
    """Copy ``assets/<output-dir>/`` verbatim into the release root.

    Everything below that asset folder (README, root shell scripts, extra
    static files or directories) is overlaid onto the output root, preserving
    executable bits.  Missing folders are treated as empty; validation reports
    the required README so builders can still be used independently in tests.
    """
    assets_root = PACKAGING / reg.get("assets", "assets")
    out_name = reg["outputs"][output_key]["dir"]
    src = assets_root / out_name
    if not src.is_dir():
        return 0
    count = 0
    for item in sorted(src.rglob("*")):
        target = out / item.relative_to(src)
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        if not item.is_file():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)
        count += 1
    return count


def a_source_map(reg: dict) -> dict[str, Path]:
    pdir = project_root(reg)
    return {
        a["name"]: pdir / p["id"] / a["source"]
        for p in reg["projects"]
        for a in p.get("a_packages", [])
    }


def copy_include(proj_root: Path, dst: Path, include: list[dict]) -> int:
    """Copy an explicit Termux include list (files or static directories)."""
    count = 0
    for inc in include:
        src = proj_root / inc["src"]
        target = dst / inc.get("dest", src.name)
        if src.is_dir():
            count += copy_tree(src, target, mode="static")
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)
            count += 1
    return count
