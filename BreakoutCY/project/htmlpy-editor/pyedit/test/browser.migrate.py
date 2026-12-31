# -*- coding: utf-8 -*-
"""browser.migrate.py —— 验证 old 版数据迁移页（只读旧库、写 PyEditor/<项目>）。

用法：python test/browser.migrate.py
"""
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
MIGRATE = (ROOT / 'migrate.html').as_uri()
INDEX = (ROOT / 'index.html').as_uri()

steps = []
errors = []


def step(name, ok, detail=''):
    steps.append({'name': name, 'ok': bool(ok), 'detail': detail})
    print(('  OK  ' if ok else ' FAIL ') + name + (('  ← ' + detail) if detail else ''))


def text(page, sel):
    try:
        return page.inner_text(sel)
    except Exception:
        return ''


OLD_RECORDS = [
    {'id': 'f1', 'name': 'old_main.py', 'content': 'print("old main")\n', 'updatedAt': 1765000000000},
    {'id': 'f2', 'name': 'bad/name.py', 'content': 'x = 1\nprint(x)\n', 'updatedAt': 1765000001000},
    {'id': 'f3', 'name': 'empty.py', 'content': '', 'updatedAt': 1765000002000},
]


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1200, 'height': 860})
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))

        # 先访问同源页面，造出 old 库
        page.goto(INDEX)
        page.wait_for_timeout(1200)
        page.evaluate("""async (records) => {
          await new Promise((res, rej) => {
            const r = indexedDB.open('py_editor', 1);
            r.onupgradeneeded = () => { r.result.createObjectStore('files', { keyPath: 'id' }); };
            r.onerror = () => rej(r.error);
            r.onsuccess = () => {
              const db = r.result;
              const tx = db.transaction('files', 'readwrite');
              records.forEach(x => tx.objectStore('files').put(x));
              tx.oncomplete = () => { db.close(); res(); };
              tx.onerror = () => rej(tx.error);
            };
          });
        }""", OLD_RECORDS)

        page.goto(MIGRATE)
        page.wait_for_timeout(1200)
        rows = page.locator('#file-rows tr').count()
        step('识别旧库文件', rows == 3, 'rows=' + str(rows))
        step('展示旧库状态', '发现旧库' in text(page, '#db-state'), text(page, '#db-state'))

        page.click('#import-btn')
        try:
            page.wait_for_function(
                "() => document.querySelector('#result') && document.querySelector('#result').innerText.includes('完成：')",
                timeout=60000,
            )
        except Exception:
            pass
        res = text(page, '#result')
        step('第一次导入完成', '完成：导入 3' in res, res.replace('\n', ' | '))
        page.screenshot(path=str(ROOT / 'test' / 'shot-migrate.png'))

        # 检查目标目录 + 内容
        data = page.evaluate("""async () => {
          const open = () => new Promise((res, rej) => {
            const r = indexedDB.open('filebridge', 1);
            r.onupgradeneeded = () => { const s = r.result.createObjectStore('nodes', {keyPath:'id'}); s.createIndex('parent','parent'); };
            r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
          });
          const db = await open();
          const all = await new Promise((res, rej) => {
            const t = db.transaction('nodes','readonly');
            const q = t.objectStore('nodes').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
          });
          db.close();
          const root = all.find(n => n.name === 'PyEditor');
          const proj = all.find(n => n.name === '旧版导入');
          const files = all.filter(n => proj && n.parent === proj.id && n.type === 'file');
          const out = [];
          for (const f of files) {
            out.push({ name: f.name, size: f.size, text: f.blob ? await f.blob.text() : null });
          }
          return { root: !!root, proj: !!proj, files: out,
                   hasParts: all.some(n => n.parts) };
        }""")
        names = sorted(f['name'] for f in data['files'])
        step('PyEditor/旧版导入 结构', data['proj'], json.dumps(names, ensure_ascii=False))
        step('非法字符已清洗', 'bad_name.py' in names, str(names))
        step('内容正确', any(f['name'] == 'old_main.py' and f['text'] == 'print("old main")\n' for f in data['files']))

        # 旧库保持原样
        old = page.evaluate("""async () => {
          const db = await new Promise((res, rej) => {
            const r = indexedDB.open('py_editor');
            r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
          });
          const all = await new Promise((res, rej) => {
            const t = db.transaction('files','readonly');
            const q = t.objectStore('files').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
          });
          db.close();
          return all;
        }""")
        step('旧库未被删除/修改', len(old) == 3 and sorted(x['id'] for x in old) == ['f1', 'f2', 'f3'])

        # 再导入一次：应全部跳过
        page.click('#import-btn')
        res2 = ''
        for _ in range(120):
            page.wait_for_timeout(500)
            res2 = text(page, '#result')
            if '完成：' in res2:
                break
        step('重复导入会跳过', '导入 0' in res2 and '跳过 3' in res2, res2.replace('\n', ' | '))

        ctx.close()
        browser.close()

    bad = [s for s in steps if not s['ok']]
    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:3]))
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
