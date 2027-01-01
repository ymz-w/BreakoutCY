# -*- coding: utf-8 -*-
"""browser.iteration.py — 终端布局 / 拖到顶全屏 / 原生粘贴兜底 / os 根目录。

用法：python test/browser.iteration.py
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


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(INDEX)
        page.wait_for_timeout(1700)

        # 1. 输入条紧接终端标题栏，位于日志上方。
        page.click('.ptab[data-tab="repl"]')
        page.wait_for_timeout(250)
        pos = page.evaluate("""() => {
          const g = s => document.querySelector(s).getBoundingClientRect();
          const head = g('#output-panel .panel-head');
          const row = g('#repl-wrap .repl-row');
          const log = g('#repl-log');
          return {headBottom: head.bottom, rowTop: row.top, rowBottom: row.bottom,
                  logTop: log.top, input: g('#repl-input').height};
        }""")
        step('终端输入条接在终端标题栏下方、日志上方',
             abs(pos['rowTop'] - pos['headBottom']) <= 1 and
             pos['rowBottom'] <= pos['logTop'] + 1 and pos['input'] > 20, repr(pos))

        # 2. 把分隔条拉到工作区顶部 -> 自动全屏；退出后恢复原高度。
        before = page.evaluate("document.querySelector('#output-panel').getBoundingClientRect().height")
        main_top = page.evaluate("document.querySelector('#main').getBoundingClientRect().top")
        box = page.locator('#splitter').bounding_box()
        x = box['x'] + box['width'] / 2
        y = box['y'] + box['height'] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x, main_top + 8, steps=12)
        page.wait_for_timeout(100)
        page.mouse.up()
        page.wait_for_timeout(250)
        full = page.evaluate("""() => ({
          full: document.querySelector('#main').classList.contains('output-full'),
          inputVisible: !!document.querySelector('#repl-input').offsetParent,
          panelH: document.querySelector('#output-panel').getBoundingClientRect().height,
          mainH: document.querySelector('#main').getBoundingClientRect().height,
          btn: document.querySelector('#panel-full').textContent
        })""")
        step('分隔条拉到顶自动进入终端全屏，输入条仍可见',
             # 全屏面板占据顶栏（约 52px）以下的整个工作区
             full['full'] and full['inputVisible'] and full['panelH'] >= full['mainH'] - 60 and
             full['btn'] == '⤡', repr(full))
        page.click('#panel-full')
        page.wait_for_timeout(250)
        after = page.evaluate("""() => ({
          full: document.querySelector('#main').classList.contains('output-full'),
          h: document.querySelector('#output-panel').getBoundingClientRect().height,
          btn: document.querySelector('#panel-full').textContent
        })""")
        step('退出全屏后恢复拖动前高度', not after['full'] and
             abs(after['h'] - before) <= 3 and after['btn'] == '⤢',
             repr({'before': before, 'after': after}))

        # 3. 原生键盘 / 输入法粘贴没有 clipboardData 时，走 Clipboard API，
        #    不落到 contenteditable 原生多行插入，不能多出空行。
        page.evaluate("() => navigator.clipboard.writeText('x = 1\\r\\ny = 2\\r\\nz = 3')")
        page.wait_for_timeout(100)
        page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          cm.setValue(''); cm.focus();
          cm.getInputField().dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: new DataTransfer(), bubbles: true, cancelable: true
          }));
        }""")
        page.wait_for_timeout(350)
        pasted1 = cm_value(page)
        page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          cm.setValue(''); cm.focus();
          cm.getInputField().dispatchEvent(new InputEvent('beforeinput', {
            inputType: 'insertFromPaste', data: null, bubbles: true, cancelable: true
          }));
        }""")
        page.wait_for_timeout(350)
        pasted2 = cm_value(page)
        step('无 clipboardData 的 paste / beforeinput 粘贴都不产生空行',
             pasted1 == 'x = 1\ny = 2\nz = 3' and pasted2 == 'x = 1\ny = 2\nz = 3',
             repr({'paste': pasted1, 'beforeinput': pasted2}))

        # 4. os 的根目录 = 文件桥 IndexedDB 根；当前项目是 cwd；可写回库内其它目录。
        page.evaluate("""async () => {
          const db = await new Promise((res, rej) => {
            const r = indexedDB.open('filebridge', 1);
            r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
          });
          await new Promise((res, rej) => {
            const t = db.transaction('nodes', 'readwrite');
            const s = t.objectStore('nodes');
            s.put({id: 'ext_folder', parent: 'root', name: '外部共享', type: 'folder',
                   createdAt: Date.now(), updatedAt: Date.now()});
            s.put({id: 'ext_file', parent: 'ext_folder', name: 'shared.txt', type: 'file',
                   mime: 'text/plain', size: 5,
                   blob: new Blob(['HELLO'], {type: 'text/plain'}),
                   createdAt: Date.now(), updatedAt: Date.now()});
            t.oncomplete = () => res(); t.onerror = () => rej(t.error);
          });
          db.close();
        }""")
        code = '\n'.join([
            'import os',
            'print("CWD", os.getcwd())',
            'print("ROOTLIST", os.listdir("/"))',
            'print("SHARED", open("/外部共享/shared.txt").read())',
            'os.mkdir("/newrootdir")',
            'with open("/newrootdir/out.txt", "w") as f:',
            '    f.write("root-write")',
            'os.rename("/newrootdir/out.txt", "/newrootdir/renamed.txt")',
            'print("ABS", os.path.abspath("main.py"))',
            'print("RELTOOLS", "shout" in open("tools.py").read())',
            'print("UP", os.path.isfile("../示例项目/tools.py"))',
        ])
        page.evaluate("""(code) => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          cm.setValue(code); cm.clearHistory();
        }""", code)
        page.click('#run-btn')
        page.wait_for_function(
            "() => { const t = document.querySelector('#out').innerText;"
            " return t.includes('[完成 ') || t.includes('Traceback'); }",
            timeout=120000)
        out = page.inner_text('#out')
        step('os.getcwd 是当前项目、os.listdir("/") 看到文件桥根目录',
             'CWD /PyEditor/示例项目' in out and "ROOTLIST ['外部共享', 'PyEditor']" in out, out[-350:])
        step('绝对路径 / .. 可读写文件桥共享库内其它目录',
             'SHARED HELLO' in out and 'ABS /PyEditor/示例项目/main.py' in out and
             'RELTOOLS True' in out and 'UP True' in out)
        page.wait_for_timeout(400)
        saved = page.evaluate("""async () => {
          const db = await new Promise((res, rej) => {
            const r = indexedDB.open('filebridge', 1);
            r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
          });
          const all = await new Promise((res, rej) => {
            const q = db.transaction('nodes', 'readonly').objectStore('nodes').getAll();
            q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
          });
          db.close();
          const byId = {}; all.forEach(n => byId[n.id] = n);
          const path = n => { const a = []; while (n && n.id !== 'root') { a.unshift(n.name); n = byId[n.parent]; } return a.join('/'); };
          const hit = all.find(n => path(n) === 'newrootdir/renamed.txt');
          return hit && hit.blob ? await hit.blob.text() : null;
        }""")
        step('os 在文件桥根目录新建/改名/写入的内容回存 IndexedDB', saved == 'root-write', repr(saved))

        # 5. 中文速查包含 open / os 的 IndexedDB 说明。
        docs = page.evaluate("""() => JSON.stringify(window.CN_CHEATSHEET)""")
        step('中文速查补充 open / os 的 IndexedDB 特殊处理与使用说明',
             'open / os 与 IndexedDB' in docs and 'filebridge v1 / nodes' in docs and
             'os.getcwd()' in docs and 'IndexedDB 回存时机' in docs)

        ctx.close()
        browser.close()

    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:5]))
    bad = [s for s in steps if not s['ok']]
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad or errors else 0


if __name__ == '__main__':
    sys.exit(main())
