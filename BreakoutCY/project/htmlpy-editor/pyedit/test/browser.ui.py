# -*- coding: utf-8 -*-
"""browser.ui.py —— 真实 Edge 下验证 UI 交互（项目/目录/文件/REPL/速查）。

用法：python test/browser.ui.py
"""
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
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


def row(page, name):
    return page.locator('.node-row', has_text=name).first


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(INDEX)
        page.wait_for_timeout(1800)

        # 1 新建项目
        page.click('#project-btn')
        page.wait_for_timeout(200)
        page.click('#project-new')
        page.fill('#ib-input', '测试项目')
        page.click('#ib-ok')
        page.wait_for_timeout(1500)
        step('新建项目', text(page, '#project-name') == '测试项目', text(page, '#project-name'))
        step('新项目含 main.py', 'main.py' in text(page, '#tree'))

        # 2 新建目录
        page.click('#new-folder')
        page.fill('#ib-input', 'pkg')
        page.click('#ib-ok')
        page.wait_for_timeout(900)
        step('新建目录 pkg', 'pkg' in text(page, '#tree'))

        # 3 在 pkg 里新建文件
        row(page, 'pkg').click()
        page.wait_for_timeout(300)
        page.click('#new-file')
        page.fill('#ib-input', 'mod.py')
        page.click('#ib-ok')
        page.wait_for_timeout(900)
        step('在目录内建文件', 'mod.py' in text(page, '#tree'))
        step('目录路径提示', text(page, '#target-dir') == '/pkg', text(page, '#target-dir'))

        # 4 重命名
        row(page, 'mod.py').locator('.more').click()
        page.wait_for_timeout(200)
        page.locator('.node-actions button', has_text='重命名').first.click()
        page.fill('#ib-input', 'util.py')
        page.click('#ib-ok')
        page.wait_for_timeout(900)
        step('重命名文件', 'util.py' in text(page, '#tree') and 'mod.py' not in text(page, '#tree'))

        # 5 删除
        row(page, 'util.py').locator('.more').click()
        page.locator('.node-actions button', has_text='删除').first.click()
        page.wait_for_timeout(300)
        page.click('#ib-ok')
        page.wait_for_timeout(900)
        step('删除文件', 'util.py' not in text(page, '#tree'))

        # 6 设为入口
        row(page, 'main.py').locator('.more').click()
        page.locator('.node-actions button', has_text='设为入口').first.click()
        page.wait_for_timeout(600)
        step('设为入口', '入口' in text(page, '#tree'))

        # 7 侧栏折叠 / 输出全屏
        page.click('#menu-btn')
        page.wait_for_timeout(400)
        hidden = page.evaluate("document.querySelector('#sidebar').classList.contains('hidden')")
        page.click('#menu-btn')
        page.wait_for_timeout(400)
        step('侧栏折叠/展开', hidden)
        page.click('#panel-full')
        page.wait_for_timeout(300)
        step('输出区全屏', page.evaluate("document.querySelector('#main').classList.contains('output-full')"))
        page.click('#panel-full')
        page.wait_for_timeout(200)

        # 8 中文速查
        page.click('#more-btn')
        page.click('#docs-btn')
        page.wait_for_timeout(400)
        opened = page.evaluate("document.querySelector('#docs-view').classList.contains('open')")
        page.fill('#docs-search', 'split')
        page.wait_for_timeout(300)
        docs = text(page, '#docs-body')
        step('中文速查打开+搜索', opened and 'split' in docs.lower(), docs[:80].replace('\n', ' | '))
        page.screenshot(path=str(ROOT / 'test' / 'shot-docs.png'))
        page.click('#docs-close')
        page.wait_for_timeout(300)

        # 9 REPL
        page.click('.ptab[data-tab="repl"]')
        page.wait_for_timeout(300)
        page.fill('#repl-input', 'x = 21')
        page.press('#repl-input', 'Enter')
        # 首次要加载运行时（~1s），等 x = 21 真正被喂进去再发下一行
        try:
            page.wait_for_function(
                "() => document.querySelector('#repl-log').innerText.includes('>>> x = 21')",
                timeout=180000,
            )
        except Exception:
            pass
        page.fill('#repl-input', 'print(x * 2)')
        page.press('#repl-input', 'Enter')
        t0 = time.time()
        repl = ''
        while time.time() - t0 < 60:
            page.wait_for_timeout(500)
            repl = text(page, '#repl-log')
            if '42' in repl:
                break
        step('终端：加载 + 执行', '42' in repl, repl[-160:].replace('\n', ' | '))

        page.fill('#repl-input', 'def triple(n):')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(400)
        prompt_more = text(page, '#repl-prompt')
        page.fill('#repl-input', '    return n * 3')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(300)
        page.fill('#repl-input', '')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(500)
        page.fill('#repl-input', 'triple(14)')
        page.press('#repl-input', 'Enter')
        page.wait_for_timeout(800)
        repl2 = text(page, '#repl-log')
        step('终端：多行块', prompt_more.strip() == '...' and '42' in repl2[-80:], repl2[-100:].replace('\n', ' | '))
        page.screenshot(path=str(ROOT / 'test' / 'shot-repl.png'))

        # 10 切回示例项目
        page.click('#project-btn')
        page.wait_for_timeout(200)
        page.locator('.project-item', has_text='示例项目').click()
        page.wait_for_timeout(1200)
        step('切换项目', text(page, '#project-name') == '示例项目', text(page, '#project-name'))

        # 11 删除测试项目
        page.click('#project-btn')
        page.click('#project-delete')
        page.wait_for_timeout(200)
        page.click('#ib-ok')
        page.wait_for_timeout(1200)
        remaining = page.inner_text('#project-list') if page.locator('#project-panel').is_visible() else ''
        step('删除项目', '测试项目' not in remaining, remaining.replace('\n', ' | '))

        ctx.close()
        browser.close()

    bad = [s for s in steps if not s['ok']]
    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:5]))
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
