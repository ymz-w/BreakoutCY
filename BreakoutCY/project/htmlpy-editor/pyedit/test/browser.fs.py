# -*- coding: utf-8 -*-
"""browser.fs.py —— 验证 Python open() / os 文件操作与 IndexedDB 写回。

用法：python test/browser.fs.py
"""
import pathlib
import sys

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
INDEX = (ROOT / 'index.html').as_uri()

steps = []
errors = []


def step(name, ok, detail=''):
    steps.append({'name': name, 'ok': bool(ok), 'detail': detail})
    print(('  OK  ' if ok else ' FAIL ') + name + (('  <- ' + detail) if detail else ''))


def cm_value(page):
    return page.evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue()")


def set_code(page, code):
    page.evaluate("""(code) => {
      const cm = document.querySelector('.CodeMirror').CodeMirror;
      cm.setValue(code);
      cm.clearHistory();
    }""", code)


def tree_text(page):
    try:
        return page.inner_text('#tree')
    except Exception:
        return ''


def run_code(page, code):
    set_code(page, code)
    try:
        page.click('#clear-btn')
    except Exception:
        pass
    page.click('#run-btn')
    try:
        page.wait_for_function(
            "() => { const t = document.querySelector('#out').innerText;"
            " return t.includes('[完成 ') || t.includes('Traceback') || t.includes('OSError'); }",
            timeout=120000,
        )
    except Exception:
        pass
    return page.inner_text('#out')


def node_text(page, name):
    return page.evaluate("""async (name) => {
      const open = () => new Promise((res, rej) => {
        const r = indexedDB.open('filebridge', 1);
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      const db = await open();
      const all = await new Promise((res, rej) => {
        const t = db.transaction('nodes','readonly');
        const q = t.objectStore('nodes').getAll();
        q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
      });
      db.close();
      const n = all.find(x => x.name === name);
      if (!n) return null;
      return n.blob ? await n.blob.text() : null;
    }""", name)


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(INDEX)
        page.wait_for_timeout(1800)

        # 1. open() 读项目已有文件，写 / 追加新文件
        out = run_code(page, '\n'.join([
            'with open("tools.py", "r") as f:',
            '    data = f.read()',
            'print("READ_TOOLS", "sum_to" in data)',
            'with open("out.txt", "w") as f:',
            '    f.write("hello")',
            'with open("out.txt", "a") as f:',
            '    f.write("\\nworld")',
            'with open("out.txt", "r") as f:',
            '    print("OUT", repr(f.read()))',
            'with open("kw.txt", mode="w") as f:',
            '    f.write("KW")',
            'with open("kw.txt", mode="r") as f:',
            '    print("KW", f.read())',
            'with open("plus.txt", "w+") as f:',
            '    f.write("abc")',
            '    f.seek(0)',
            '    print("PLUS", f.read())',
            'with open("plus.txt", "r+") as f:',
            '    f.seek(1)',
            '    f.write("X")',
            '    f.seek(0)',
            '    print("RPLUS", f.read())',
            '',
        ]))
        step('open() 能读项目已有文件', 'READ_TOOLS True' in out, out[-260:].replace('\n', ' | '))
        step('open() 能写和追加', "'hello\\nworld'" in out, out[-200:].replace('\n', ' | '))
        step('open() 支持关键字参数 mode=', 'KW KW' in out, out[-200:].replace('\n', ' | '))
        step('open() 支持 w+ / r+ 读写', 'PLUS abc' in out and 'RPLUS aXc' in out,
             out[-260:].replace('\n', ' | '))

        page.wait_for_timeout(300)
        step('新建文件出现在文件树', 'out.txt' in tree_text(page), tree_text(page).replace('\n', ' | ')[:160])
        saved = node_text(page, 'out.txt')
        step('写出的文件落库 IndexedDB', saved == 'hello\nworld', repr(saved))

        # 2. 在编辑器里打开 Python 写出的文件
        page.locator('.node-row', has_text='out.txt').first.click()
        page.wait_for_timeout(600)
        step('编辑器能打开写出的文件', cm_value(page) == 'hello\nworld', repr(cm_value(page)))
        page.locator('.node-row', has_text='main.py').first.click()
        page.wait_for_timeout(500)

        # 3. 读不存在的文件应报错而不是卡住
        out2 = run_code(page, 'open("no_such_file.txt", "r")\n')
        step('打开不存在文件报 OSError', 'No such file' in out2, out2[-180:].replace('\n', ' | '))

        # 4. os 文件操作：mkdir / listdir / isfile / rename / remove / rmdir
        out3 = run_code(page, '\n'.join([
            'import os',
            'os.mkdir("newdir")',
            'with open("newdir/a.txt", "w") as f:',
            '    f.write("A")',
            'print("ISFILE", os.path.isfile("newdir/a.txt"), os.path.isdir("newdir"))',
            'print("IN_LIST", "newdir" in os.listdir("."))',
            'os.rename("newdir/a.txt", "newdir/b.txt")',
            'print("RENAMED", os.path.isfile("newdir/b.txt"), os.path.exists("newdir/a.txt"))',
            '',
        ]))
        step('os 模块可用（mkdir/listdir/isfile/rename）',
             'ISFILE True True' in out3 and 'IN_LIST True' in out3 and 'RENAMED True False' in out3,
             out3[-300:].replace('\n', ' | '))
        page.wait_for_timeout(300)
        tree3 = tree_text(page)
        step('os 新建目录/重命名结果同步到文件树', 'newdir' in tree3 and 'b.txt' in tree3 and 'a.txt' not in tree3,
             tree3.replace('\n', ' | ')[:200])
        step('重命名后的文件内容正确', node_text(page, 'b.txt') == 'A', repr(node_text(page, 'b.txt')))

        out4 = run_code(page, '\n'.join([
            'import os',
            'os.remove("newdir/b.txt")',
            'os.rmdir("newdir")',
            'print("REMOVED", os.path.exists("newdir"))',
            '',
        ]))
        step('os.remove / os.rmdir', 'REMOVED False' in out4, out4[-200:].replace('\n', ' | '))
        page.wait_for_timeout(300)
        step('删除结果同步到文件树', 'newdir' not in tree_text(page), tree_text(page).replace('\n', ' | ')[:160])

        # 5. 终端（REPL）里用 open() 写文件，也会落回 IndexedDB
        page.click('.ptab[data-tab="repl"]')
        page.wait_for_timeout(300)
        page.fill('#repl-input', 'with open("repl.txt", "w") as f:')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(1500)
        page.fill('#repl-input', '    f.write("from repl")')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(300)
        page.fill('#repl-input', '')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(1500)
        step('终端里 open() 写出的文件出现在树中', 'repl.txt' in tree_text(page),
             tree_text(page).replace('\n', ' | ')[:160])
        step('终端写出的文件落库 IndexedDB', node_text(page, 'repl.txt') == 'from repl',
             repr(node_text(page, 'repl.txt')))

        ctx.close()
        browser.close()

    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:5]))
    bad = [s for s in steps if not s['ok']]
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad or errors else 0


if __name__ == '__main__':
    sys.exit(main())
