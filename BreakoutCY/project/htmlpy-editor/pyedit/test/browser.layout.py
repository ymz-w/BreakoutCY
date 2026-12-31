# -*- coding: utf-8 -*-
"""browser.layout.py —— 顶栏状态位置、输出区彻底收起、编辑器滚动到底。

用法：python test/browser.layout.py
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


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(INDEX)
        page.wait_for_timeout(1800)

        # 1. 状态徽标移到下方输出 / 终端面板的标题栏
        pos = page.evaluate("""() => {
          const badge = document.querySelector('#status-badge');
          return {
            exists: !!badge,
            inToolbar: !!(badge && badge.closest('#toolbar')),
            inPanelHead: !!(badge && badge.closest('#output-panel .panel-head')),
            text: badge ? badge.innerText : '',
          };
        }""")
        step('状态徽标位于下方终端栏（不在顶栏）',
             pos['exists'] and not pos['inToolbar'] and pos['inPanelHead'], repr(pos))

        # 2. 彻底收起只留标题栏
        collapsed = page.evaluate("""() => {
          const panel = document.querySelector('#output-panel');
          const head = panel.querySelector('.panel-head');
          const sp = document.querySelector('#splitter');
          document.querySelector('#panel-chevron').click();
          const pr = panel.getBoundingClientRect();
          const hr = head.getBoundingClientRect();
          return {
            collapsed: panel.classList.contains('collapsed'),
            panelH: pr.height, headH: hr.height,
            splitterDisplay: getComputedStyle(sp).display,
            headVisible: hr.height > 0,
          };
        }""")
        page.wait_for_timeout(300)
        collapsed2 = page.evaluate("""() => {
          const panel = document.querySelector('#output-panel');
          const head = panel.querySelector('.panel-head');
          return {
            collapsed: panel.classList.contains('collapsed'),
            panelH: panel.getBoundingClientRect().height,
            headH: head.getBoundingClientRect().height,
            splitterDisplay: getComputedStyle(document.querySelector('#splitter')).display,
          };
        }""")
        step('彻底收起时面板只剩标题栏',
             collapsed2['collapsed'] and collapsed2['headH'] > 0
             and collapsed2['panelH'] <= collapsed2['headH'] + 2
             and collapsed2['splitterDisplay'] == 'none', repr(collapsed2))
        page.click('#panel-chevron')
        page.wait_for_timeout(300)

        # 3. 编辑页滚到底后，最后一行可以滚到视口顶部
        long_code = '\n'.join('line_%03d = %d' % (i, i) for i in range(200)) + '\nprint("LAST_MARKER")'
        page.evaluate("""(code) => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          cm.setValue(code);
          cm.clearHistory();
          cm.refresh();
          const info = cm.getScrollInfo();
          cm.scrollTo(null, info.height + 100000);
        }""", long_code)
        page.wait_for_timeout(500)
        scroll = page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          const scroller = cm.getScrollerElement();
          const cr = scroller.getBoundingClientRect();
          const els = Array.from(document.querySelectorAll('.CodeMirror-line'));
          const last = els.find(el => el.textContent.indexOf('LAST_MARKER') >= 0);
          if (!last) return { found: false };
          const lr = last.getBoundingClientRect();
          // 底部 padding 区域不应该出现行号
          const nums = Array.from(document.querySelectorAll('.CodeMirror-linenumber'));
          const maxNumBottom = nums.reduce((m, el) => Math.max(m, el.getBoundingClientRect().bottom), -1e9);
          return {
            found: true,
            lastTopOffset: lr.top - cr.top,
            lastBottomOffset: lr.bottom - cr.top,
            scrollerH: cr.height,
            lineCount: cm.lineCount(),
            numCount: nums.length,
            maxNumBottom,
            lastBottom: lr.bottom,
          };
        }""")
        step('滚到底时最后一行可到视口顶部',
             scroll.get('found') and abs(scroll['lastTopOffset']) <= 6, repr(scroll))
        step('底部无实际行的 padding 不回显行号',
             scroll.get('found') and scroll['maxNumBottom'] <= scroll['lastBottom'] + 1,
             repr({k: scroll.get(k) for k in ('numCount', 'maxNumBottom', 'lastBottom')}))

        ctx.close()
        browser.close()

    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:5]))
    bad = [s for s in steps if not s['ok']]
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad or errors else 0


if __name__ == '__main__':
    sys.exit(main())
