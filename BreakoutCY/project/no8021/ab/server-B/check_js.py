# -*- coding: utf-8 -*-
"""
check_js.py —— 没有 Node 时的 A 端 JS 兜底静态检查

做四件事：
  1. 逐字符扫描，确认引号 / 模板串 / 注释 / 正则 都正确闭合。
  2. 确认括号 () [] {} 成对且嵌套合法。
  3. 检查 index.html 引用的 js/css 文件都存在。
  4. 检查 HTML 里用到的 id 在 app.js 里都有对应（防止 getElementById 拿到 null）。

这不能替代真正的解析器，但足以挡住手写代码里最常见的语法失误。
"""

from __future__ import annotations

import os
import re
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
A_DIR = os.path.join(BASE, "client-A")

PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print("  [%s] %s%s" % ("PASS" if ok else "FAIL", name,
                           ("  —— " + detail) if detail else ""))


def scan_js(path: str):
    """返回 (错误列表, 注释里被跳过的位置集合)。"""
    src = open(path, encoding="utf-8").read()
    errors = []
    stack = []
    i, n = 0, len(src)
    line = 1
    # 记录哪些下标属于注释/字符串，供第 4 步排除
    PAIRS = {")": "(", "]": "[", "}": "{"}

    while i < n:
        ch = src[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        # 行注释
        if src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
            continue
        # 块注释
        if src.startswith("/*", i):
            j = src.find("*/", i + 2)
            if j < 0:
                errors.append("第 %d 行：块注释未闭合" % line)
                break
            line += src.count("\n", i, j)
            i = j + 2
            continue
        # 字符串
        if ch in "\"'`":
            quote = ch
            start_line = line
            i += 1
            closed = False
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                    continue
                if c == "\n":
                    line += 1
                    if quote != "`":       # 普通字符串不能跨行
                        errors.append("第 %d 行：%s 字符串未闭合" % (start_line, quote))
                        break
                if c == quote:
                    closed = True
                    i += 1
                    break
                i += 1
            if not closed:
                if not any("未闭合" in e for e in errors):
                    errors.append("第 %d 行：%s 字符串未闭合" % (start_line, quote))
                break
            continue
        # 正则字面量：粗略判定 —— 前一个非空字符是 = ( , : [ ! & | ? { } ; return
        if ch == "/":
            k = i - 1
            while k >= 0 and src[k] in " \t":
                k -= 1
            prev = src[k] if k >= 0 else ""
            if prev in "=(,:![&|?{};" or prev == "" or src[:k + 1].rstrip().endswith("return"):
                j = i + 1
                in_class = False
                closed = False
                while j < n:
                    c = src[j]
                    if c == "\\":
                        j += 2
                        continue
                    if c == "\n":
                        break
                    if c == "[":
                        in_class = True
                    elif c == "]":
                        in_class = False
                    elif c == "/" and not in_class:
                        closed = True
                        j += 1
                        break
                    j += 1
                if closed:
                    i = j
                    continue
        # 括号
        if ch in "([{":
            stack.append((ch, line))
        elif ch in ")]}":
            if not stack:
                errors.append("第 %d 行：多余的 %s" % (line, ch))
            else:
                op, ol = stack.pop()
                if op != PAIRS[ch]:
                    errors.append("第 %d 行：%s 与第 %d 行的 %s 不匹配"
                                  % (line, ch, ol, op))
        i += 1

    for op, ol in stack:
        errors.append("第 %d 行的 %s 未闭合" % (ol, op))
    return errors


def main() -> int:
    print("=" * 66)
    print("A 端静态检查")
    print("=" * 66)

    js_files = ["js/wstransport.js", "js/api.js", "js/app.js"]

    print("\n[1] JS 语法结构扫描")
    for rel in js_files:
        path = os.path.join(A_DIR, rel.replace("/", os.sep))
        errs = scan_js(path)
        check("%s 结构正常" % rel, not errs, "; ".join(errs[:3]))

    print("\n[2] index.html 引用检查")
    html = open(os.path.join(A_DIR, "index.html"), encoding="utf-8").read()
    refs = re.findall(r'(?:src|href)="([^"]+)"', html)
    check("HTML 里有资源引用", len(refs) >= 4, "找到 %d 个" % len(refs))
    for r in refs:
        if r.startswith("http"):
            check("不引用外链（file:// 下不可靠）：%s" % r, False)
            continue
        full = os.path.join(A_DIR, r.replace("/", os.sep))
        check("引用存在：%s" % r, os.path.isfile(full))

    print("\n[3] HTML id 与 app.js 的对应")
    ids = set(re.findall(r'id="([^"]+)"', html))
    app = open(os.path.join(A_DIR, "js", "app.js"), encoding="utf-8").read()
    used = set(re.findall(r"\$\('([^']+)'\)", app))
    missing = sorted(used - ids)
    check("app.js 用到的每个 id 都在 HTML 里存在", not missing,
          "缺失：%s" % missing if missing else "共 %d 个 id" % len(used))
    unused = sorted(ids - used - {"toast"})
    if unused:
        print("      （提示：HTML 里这些 id 未被 app.js 直接取用：%s）" % unused)

    print("\n[4] 平板兼容性检查（AB架构说明.md 第 6 节）")
    css = open(os.path.join(A_DIR, "css", "app.css"), encoding="utf-8").read()
    # 去掉注释再查，避免把说明文字误判成代码
    css_code = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    check("CSS 未使用 inset: 简写", not re.search(r"inset\s*:", css_code))
    check("CSS 未使用 vh 而用 dvh 作为最小高度",
          "100dvh" in css_code and not re.search(r"100vh", css_code))
    app_code = re.sub(r"/\*.*?\*/", "", app, flags=re.S)
    check("app.js 未使用 alert()/confirm() 弹窗",
          not re.search(r"(?<![\w.])alert\s*\(|(?<![\w.])confirm\s*\(", app_code))
    check("app.js 未使用 WebSocket 之外的网络通道（fetch/XHR）",
          not re.search(r"fetch\s*\(|XMLHttpRequest", app_code))

    print("\n" + "=" * 66)
    print("通过 %d 项，失败 %d 项" % (len(PASS), len(FAIL)))
    for f in FAIL:
        print("  失败：%s" % f)
    print("=" * 66)
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
