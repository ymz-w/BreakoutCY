#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PyEdit 构建 / 检查脚本（Skulpt 版）。

用法：
    python build.py                  # 检查运行时资源 + 页面本地引用
    python build.py --clean-pyodide  # 删除不再使用的 vendor/pyodide（约 23MB）

运行时：Skulpt 1.2.0（纯 JavaScript，无需 wasm / 网络 / 后端）。
"""
import argparse
import re
import shutil
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
SKULPT = ROOT / 'vendor' / 'skulpt'
PYODIDE = ROOT / 'vendor' / 'pyodide'

ASSETS = [
    ('skulpt.min.js', 500_000),
    ('skulpt-stdlib.js', 350_000),
]

LOCAL_REF = re.compile(r'(?:src|href)\s*=\s*["\']([^"\'#?]+)["\']')


def human(n: int) -> str:
    if n < 1024:
        return f'{n} B'
    if n < 1024 * 1024:
        return f'{n / 1024:.0f} KB'
    return f'{n / 1024 / 1024:.1f} MB'


def check_assets() -> bool:
    ok = True
    print('==> 运行时资源（Skulpt）')
    for name, min_size in ASSETS:
        p = SKULPT / name
        if not p.exists():
            print(f'  [缺失] vendor/skulpt/{name}')
            ok = False
            continue
        size = p.stat().st_size
        flag = 'OK ' if size >= min_size else '异常'
        if size < min_size:
            ok = False
        print(f'  [{flag}] {name:20s} {human(size)}')
    return ok


def check_refs() -> bool:
    ok = True
    print('==> 页面引用')
    for page in ['index.html', 'migrate.html', 'selftest.html']:
        p = ROOT / page
        if not p.exists():
            print(f'  [缺失] {page}')
            ok = False
            continue
        html = p.read_text(encoding='utf-8')
        refs = [r for r in LOCAL_REF.findall(html) if not r.startswith(('http:', 'https:', 'data:', 'mailto:'))]
        missing = []
        for r in refs:
            if r.startswith('#'):
                continue
            if not (ROOT / r).exists():
                missing.append(r)
        if missing:
            ok = False
            print(f'  [引用缺失] {page}: ' + ', '.join(missing))
        else:
            print(f'  [OK ] {page}（{len(refs)} 个本地引用）')
    return ok


def runtime_files_note() -> None:
    """运行时是懒加载的（第一运行才拉），这里额外确认一下。"""
    print('==> 懒加载运行时')
    for name in ('skulpt.min.js', 'skulpt-stdlib.js'):
        p = SKULPT / name
        print(f'  [{"OK " if p.exists() else "缺失"}] runtime.js 会按需加载 vendor/skulpt/{name}')


def clean_pyodide() -> int:
    if not PYODIDE.exists():
        print('没有 vendor/pyodide，无需清理。')
        return 0
    total = sum(f.stat().st_size for f in PYODIDE.rglob('*') if f.is_file())
    shutil.rmtree(PYODIDE)
    print(f'已删除 vendor/pyodide（{human(total)}）。Pyodide 运行时不再被使用。')
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--clean-pyodide', action='store_true', help='删除不再使用的 vendor/pyodide')
    args = ap.parse_args()

    if args.clean_pyodide:
        return clean_pyodide()

    ok = check_assets()
    ok = check_refs() and ok
    runtime_files_note()
    print()
    print('检查结果：' + ('全部通过' if ok else '存在缺失，请先修复'))
    print('提示：整个 pyedit/ 文件夹拷到设备，用 file:// 打开 index.html 即可，无需联网。')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
