# -*- coding: utf-8 -*-
"""browser.e2e.py —— 用真实 Edge（Playwright）跑一遍关键链路。

覆盖：
  1. file:// 下打开 index.html，能建/读到 filebridge（IndexedDB）
  2. 首次运行自动建「示例项目」，文件树正确
  3. 点「运行」→ Skulpt 懒加载 → 多文件 import 输出正确
  4. 新建文件、输入内容、自动保存进 IndexedDB
  5. 截图（供人看 UI）

用法：python test/browser.e2e.py [--out path.json]
"""
import argparse
import json
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
INDEX = (ROOT / 'index.html').as_uri()


def text_of(page, sel):
    try:
        return page.inner_text(sel)
    except Exception:
        return ''


def run():
    result = {'ok': False, 'steps': [], 'console': [], 'errors': []}

    def step(name, ok, detail=''):
        result['steps'].append({'name': name, 'ok': bool(ok), 'detail': detail})
        print(('  OK  ' if ok else ' FAIL ') + name + (('  ← ' + detail) if detail else ''))

    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        page = ctx.new_page()
        page.on('console', lambda m: result['console'].append(m.type + ': ' + m.text))
        page.on('pageerror', lambda e: (result['errors'].append(str(e)),
                                        result['console'].append('PAGEERROR: ' + str(e))))

        page.goto(INDEX)
        page.wait_for_timeout(1500)

        proj = text_of(page, '#project-name')
        step('页面启动 + 项目名', proj not in ('', '加载中…'), 'project=' + proj)

        tree = text_of(page, '#tree')
        step('示例项目文件树', 'main.py' in tree and 'tools.py' in tree, tree.replace('\n', ' | ')[:160])

        # IndexedDB：文件桥结构
        db = page.evaluate("""async () => {
          const names = (await indexedDB.databases()).map(d => d.name + ':v' + d.version);
          const open = () => new Promise((res, rej) => {
            const r = indexedDB.open('filebridge', 1);
            r.onupgradeneeded = () => { const s = r.result.createObjectStore('nodes', {keyPath:'id'}); s.createIndex('parent','parent'); };
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
          const db = await open();
          const all = await new Promise((res, rej) => {
            const t = db.transaction('nodes','readonly');
            const q = t.objectStore('nodes').getAll();
            q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
          });
          db.close();
          return {
            dbs: names,
            nodes: all.map(n => ({name: n.name, type: n.type, parent: n.parent, size: n.size,
                                  hasBlob: !!n.blob, blobType: n.blob && n.blob.type})),
          };
        }""")
        result['db'] = db
        fb = [n for n in db['nodes'] if n['name'] == 'PyEditor']
        step('filebridge 库已创建', any(x.startswith('filebridge') for x in db['dbs']), str(db['dbs']))
        step('PyEditor 隔离目录', bool(fb), 'nodes=' + str(len(db['nodes'])))

        # 运行
        t0 = time.time()
        page.click('#run-btn')
        out = ''
        for _ in range(180):
            page.wait_for_timeout(1000)
            out = text_of(page, '#out')
            if '[完成 ' in out or 'Traceback (most recent call last)' in out or '[退出码' in out:
                break
        elapsed = round(time.time() - t0, 1)
        result['run_output'] = out
        step('Skulpt 运行示例项目', 'PYEDIT!' in out and '[完成 ' in out, out[-260:].replace('\n', ' | '))

        # 新建文件
        page.click('#new-file')
        page.wait_for_timeout(300)
        page.fill('#ib-input', 'extra.py')
        page.click('#ib-ok')
        page.wait_for_timeout(800)
        tree2 = text_of(page, '#tree')
        step('新建文件 extra.py', 'extra.py' in tree2)

        # 输入并等自动保存
        page.click('.CodeMirror')
        page.keyboard.type('print("written by e2e")')
        page.wait_for_timeout(1400)
        saved = page.evaluate("""async () => {
          const open = () => new Promise((res, rej) => {
            const r = indexedDB.open('filebridge', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
          });
          const db = await open();
          const all = await new Promise((res, rej) => {
            const t = db.transaction('nodes','readonly');
            const q = t.objectStore('nodes').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
          });
          db.close();
          const n = all.find(x => x.name === 'extra.py');
          if (!n) return null;
          return {size: n.size, mime: n.mime, text: n.blob ? await n.blob.text() : null};
        }""")
        result['saved'] = saved
        step('自动保存进 IndexedDB', bool(saved and saved.get('text') and 'written by e2e' in saved['text']),
             json.dumps(saved, ensure_ascii=False)[:180])

        # 切回 main.py 再跑一次，确认二次运行与多文件 import 仍正常
        page.locator('.node-row', has_text='main.py').first.click()
        page.wait_for_timeout(600)
        page.click('#clear-btn')
        page.click('#run-btn')
        try:
            page.wait_for_function(
                "() => { const t = document.querySelector('#out').innerText; return t.includes('[完成 ') || t.includes('Traceback'); }",
                timeout=120000,
            )
        except Exception:
            pass
        out2 = text_of(page, '#out')
        step('二次运行不崩', '[完成 ' in out2 and 'PYEDIT!' in out2, out2[-160:].replace('\n', ' | '))

        page.screenshot(path=str(ROOT / 'test' / 'shot-index.png'), full_page=False)
        ctx.close()
        browser.close()

    result['ok'] = all(s['ok'] for s in result['steps'])
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='')
    args = ap.parse_args()
    res = run()
    if args.out:
        pathlib.Path(args.out).write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding='utf-8')
    print('\n%d/%d steps passed' % (sum(1 for s in res['steps'] if s['ok']), len(res['steps'])))
    sys.exit(0 if res['ok'] else 1)


if __name__ == '__main__':
    main()
