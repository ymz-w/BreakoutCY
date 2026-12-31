# -*- coding: utf-8 -*-
"""browser.features.py —— Edge 下验证本次迭代：
顶栏快捷符号/撤回/缩进、选中批量缩进、复制粘贴不多空行、字符串前缀高亮、超时设置。

用法：python test/browser.features.py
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
    print(('  OK  ' if ok else ' FAIL ') + name + (('  <- ' + detail) if detail else ''))


def cm_value(page):
    return page.evaluate("document.querySelector('.CodeMirror').CodeMirror.getValue()")


def set_code(page, code):
    page.evaluate("""(code) => {
      const cm = document.querySelector('.CodeMirror').CodeMirror;
      cm.setValue(code);
      cm.clearHistory();
    }""", code)


def set_cursor(page, line, ch):
    page.evaluate("""([line, ch]) => {
      const cm = document.querySelector('.CodeMirror').CodeMirror;
      cm.focus();
      cm.setCursor({line, ch});
    }""", [line, ch])


def set_selection(page, a, b):
    page.evaluate("""([a, b]) => {
      const cm = document.querySelector('.CodeMirror').CodeMirror;
      cm.focus();
      cm.setSelection(a, b);
    }""", [a, b])


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        ctx = browser.new_context(viewport={'width': 1280, 'height': 840})
        try:
            ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
        except Exception:
            pass
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(INDEX)
        page.wait_for_timeout(1800)

        # 1. old 版顶栏控件都在
        info = page.evaluate("""() => {
          const syms = Array.from(document.querySelectorAll('#toolbar [data-insert]')).map(b => b.dataset.insert);
          const pairs = Array.from(document.querySelectorAll('#toolbar [data-pair]')).map(b => b.dataset.pair);
          const tb = document.querySelector('#toolbar');
          const run = document.querySelector('#run-btn').getBoundingClientRect();
          return {
            syms, pairs,
            undo: !!document.querySelector('#undo-btn'),
            tab: !!document.querySelector('#tab-btn'),
            sel: !!document.querySelector('#sel-tools'),
            overflowX: getComputedStyle(tb).overflowX,
            runLeft: run.left, runRight: run.right,
          };
        }""")
        need = {'+', '-', '.', ':', ',', ';', '#', '\\', '_', '@', '"', "'"}
        step('顶栏快捷符号齐全（含 .）', need.issubset(set(info['syms'])) and len(info['pairs']) == 3,
             'symbols=%d' % len(info['syms']))
        step('顶栏有撤回 / Tab / 选中工具', info['undo'] and info['tab'] and info['sel'])
        step('顶栏可横向滚动，运行按钮始终在可视区', info['overflowX'] == 'auto' and info['runRight'] <= 1280 and info['runLeft'] >= 0,
             '%s..%s' % (round(info['runLeft']), round(info['runRight'])))

        # 2. 快捷符号插入到光标处
        ok = True
        details = []
        for sym in ['+', '-', '.', ':']:
            set_code(page, 'x = 1')
            set_cursor(page, 0, 5)
            page.locator('#toolbar [data-insert="%s"]' % sym).click()
            val = cm_value(page)
            if val != 'x = 1' + sym:
                ok = False
                details.append('%s -> %r' % (sym, val))
        step('快捷符号插入光标处', ok, '; '.join(details))

        # 3. 成对括号：光标落在中间
        set_code(page, 'print')
        set_cursor(page, 0, 5)
        page.locator('#toolbar [data-pair="()"]').click()
        pair = page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          return {value: cm.getValue(), ch: cm.getCursor().ch};
        }""")
        step('括号成对插入且光标在中间', pair['value'] == 'print()' and pair['ch'] == 6,
             repr(pair))

        # 4. Tab 按钮：无选区插入 4 空格；撤回按钮
        set_code(page, 'abc')
        set_cursor(page, 0, 0)
        page.click('#tab-btn')
        tabbed = cm_value(page)
        set_code(page, 'a = 1')
        set_cursor(page, 0, 5)
        page.locator('#toolbar [data-insert="+"]').click()
        changed = cm_value(page)
        page.click('#undo-btn')
        undone = cm_value(page)
        step('Tab 按钮插入 4 空格', tabbed == '    abc', repr(tabbed))
        step('撤回按钮恢复刚插入的内容', changed == 'a = 1+' and undone == 'a = 1', repr(undone))

        # 5. 选中工具出现 + 批量缩进 / 撤回缩进
        set_code(page, 'if x:\nprint(1)\nprint(2)\n')
        set_selection(page, {'line': 0, 'ch': 0}, {'line': 2, 'ch': 8})
        page.wait_for_timeout(200)
        visible = page.locator('#sel-tools').is_visible()
        sel_pos = page.evaluate("""() => {
          const s = document.querySelector('#sel-tools').getBoundingClientRect();
          const r = document.querySelector('#run-btn').getBoundingClientRect();
          return {s: s.toJSON(), r: r.toJSON()};
        }""")
        sel_visible = visible and sel_pos['s']['left'] >= 0 and sel_pos['s']['right'] <= sel_pos['r']['left'] + 1
        page.click('#sel-indent-btn')
        indented = cm_value(page)
        page.click('#sel-outdent-btn')
        outdented = cm_value(page)
        step('选择代码时出现批量缩进工具栏且在可视区', sel_visible, repr(sel_pos['s']))
        step('选中多行可批量缩进', indented == '    if x:\n    print(1)\n    print(2)\n', repr(indented))
        step('选中多行可撤回缩进', outdented == 'if x:\nprint(1)\nprint(2)\n', repr(outdented))

        # 6. 键盘复制再粘贴：行间不能多空行
        original = 'a = 1\nb = 2\nc = 3\n'
        set_code(page, original)
        set_selection(page, {'line': 0, 'ch': 0}, {'line': 2, 'ch': 5})
        page.keyboard.press('Control+C')
        page.wait_for_timeout(150)
        clip = page.evaluate('navigator.clipboard.readText()')
        set_cursor(page, 3, 0)
        page.keyboard.press('Control+V')
        page.wait_for_timeout(200)
        pasted = cm_value(page)
        expected = original + 'a = 1\nb = 2\nc = 3'
        step('复制内容本身正确', clip == 'a = 1\nb = 2\nc = 3', repr(clip))
        step('粘贴后行间没有多余空行', pasted == expected, repr(pasted))

        # 7. 合成粘贴：CRLF 统一成 LF、外部空行保留、来源于编辑器的双换行还原
        set_code(page, 'p = 1\n')
        set_selection(page, {'line': 0, 'ch': 0}, {'line': 1, 'ch': 0})
        page.keyboard.press('Control+C')
        page.wait_for_timeout(100)
        paste_results = page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          function fire(text) {
            cm.setValue('');
            cm.focus();
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const ev = new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true});
            cm.getInputField().dispatchEvent(ev);
            return cm.getValue();
          }
          return {
            crlf: fire('m = 1\\r\\nn = 2\\r\\no = 3'),
            externalBlank: fire('x = 1\\n\\ny = 2'),
            doubled: fire('p = 1\\n\\n'),
          };
        }""")
        step('CRLF 粘贴被规范为 LF', paste_results['crlf'] == 'm = 1\nn = 2\no = 3', repr(paste_results['crlf']))
        step('外部文本的正常空行保留', paste_results['externalBlank'] == 'x = 1\n\ny = 2', repr(paste_results['externalBlank']))
        step('编辑器复制被双换行化时可还原', paste_results['doubled'] == 'p = 1\n', repr(paste_results['doubled']))

        # 7b. 设备原生复制/粘贴的兜底路径
        page.wait_for_timeout(300)
        device_paste = page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          // 原生复制若把行间换行翻倍，复制处理器应把剪贴板纠正为选区真实文本
          cm.setValue('a = 1\\nb = 2\\nc = 3');
          cm.focus();
          cm.setSelection({line: 0, ch: 0}, {line: 2, ch: 5});
          const dt1 = new DataTransfer();
          dt1.setData('text/plain', 'a = 1\\n\\nb = 2\\n\\nc = 3');
          const copyEv = new ClipboardEvent('copy', {clipboardData: dt1, bubbles: true, cancelable: true});
          cm.getInputField().dispatchEvent(copyEv);
          const corrected = dt1.getData('text/plain');

          // 键盘粘贴走 beforeinput(insertFromPaste) 且带 CRLF 时也要规范换行
          cm.setValue('');
          const dt2 = new DataTransfer();
          dt2.setData('text/plain', 'x = 1\\r\\ny = 2\\r\\nz = 3');
          const biEv = new InputEvent('beforeinput', {
            inputType: 'insertFromPaste', data: 'x = 1\\r\\ny = 2\\r\\nz = 3',
            bubbles: true, cancelable: true
          });
          cm.getInputField().dispatchEvent(biEv);
          return {corrected, beforeinputValue: cm.getValue(), beforeinputPrevented: biEv.defaultPrevented};
        }""")
        step('原生复制双换行会被纠正', device_paste['corrected'] == 'a = 1\nb = 2\nc = 3', repr(device_paste))
        step('beforeinput 粘贴路径规范换行且不重复插入',
             device_paste['beforeinputValue'] == 'x = 1\ny = 2\nz = 3'
             and device_paste['beforeinputPrevented'], repr(device_paste))

        # 8. 字符串前缀高亮
        code = (
            'f"123{num}"\n'
            'r"1\\\\1"\n'
            'b"bytes"\n'
            'u"uni"\n'
            'rf"raw{num}"\n'
            'x = "f\\\\"q\\\\""\n'
            '# f"comment"\n'
            't = """abc\n'
            'f"notprefix"\n'
            '"""\n'
        )
        set_code(page, code)
        page.wait_for_timeout(250)
        marks = page.evaluate("""() => {
          const cm = document.querySelector('.CodeMirror').CodeMirror;
          return cm.getAllMarks().filter(m => m.className === 'str-prefix').map(m => {
            const r = m.find();
            return [r.from.line, r.from.ch, r.to.line, r.to.ch];
          }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        }""")
        expect_marks = [[0, 0, 0, 1], [1, 0, 1, 1], [2, 0, 2, 1], [3, 0, 3, 1], [4, 0, 4, 2]]
        step('f/r/b/u/rf 前缀被单独标记', marks == expect_marks, repr(marks))
        colors = page.evaluate("""() => {
          const root = document.querySelector('.CodeMirror');
          const pref = root.querySelector('.str-prefix');
          const str = root.querySelector('.cm-string:not(.str-prefix)');
          return {pref: pref ? getComputedStyle(pref).color : null,
                  str: str ? getComputedStyle(str).color : null};
        }""")
        step('前缀颜色与字符串正文不同（关键字色）', colors['pref'] and colors['str'] and colors['pref'] != colors['str'], repr(colors))

        # 9. 超时设置：默认 30s，自定义 1s，不限制
        page.click('#more-btn')
        page.wait_for_timeout(100)
        defaults = page.evaluate("""() => ({
          sel: document.querySelector('#exec-limit').value,
          limit: window.PyRuntime.execLimitMs,
          stored: localStorage.getItem('pyedit.execLimit'),
        })""")
        step('默认疑似死循环检查 30 秒', defaults['sel'] == '30000' and defaults['limit'] == 30000, repr(defaults))

        page.select_option('#exec-limit', 'custom')
        page.wait_for_timeout(200)
        page.fill('#ib-input', '1')
        page.click('#ib-ok')
        page.wait_for_timeout(200)
        custom = page.evaluate("""() => ({
          value: document.querySelector('#exec-limit').value,
          label: document.querySelector('#exec-limit option:checked').textContent,
          limit: window.PyRuntime.execLimitMs,
          sk: window.Sk ? window.Sk.execLimit : 'not-loaded',
          stored: localStorage.getItem('pyedit.execLimit'),
        })""")
        step('可自定义检查时长（1 秒）', custom['value'] == '1000' and custom['limit'] == 1000 and custom['stored'] == '1000', repr(custom))

        # 1.2 秒的有限循环：1 秒限制时应报超时
        finite = 'import time\nt = time.time()\nwhile time.time() - t < 1.2:\n    pass\nprint("finite done")\n'
        page.evaluate("""(code) => {
          window.__done = false; window.__res = null;
          window.PyRuntime.runFile([{path: 'main.py', type: 'file', text: code}], 'main.py').then(
            r => window.__res = {ok: true, ms: r.ms},
            e => window.__res = {ok: false, msg: String(e && e.message || e).slice(0, 120)}
          ).finally(() => window.__done = true);
        }""", finite)
        page.wait_for_function('window.__done === true', timeout=8000)
        res_limited = page.evaluate('window.__res')
        step('1 秒限制会中断 1.2 秒的循环', res_limited and res_limited['ok'] is False and '执行超时' in res_limited['msg'], repr(res_limited))

        page.click('#more-btn')
        page.wait_for_timeout(100)
        page.select_option('#exec-limit', 'unlimited')
        page.wait_for_timeout(200)
        unlimited = page.evaluate("""() => ({
          value: document.querySelector('#exec-limit').value,
          limit: window.PyRuntime.execLimitMs,
          sk: window.Sk ? window.Sk.execLimit : 'not-loaded',
          stored: localStorage.getItem('pyedit.execLimit'),
        })""")
        step('可设置为不限制', unlimited['value'] == 'unlimited' and unlimited['limit'] is None and unlimited['stored'] == 'unlimited', repr(unlimited))

        page.evaluate("""(code) => {
          window.__done = false; window.__res = null;
          window.PyRuntime.runFile([{path: 'main.py', type: 'file', text: code}], 'main.py').then(
            r => window.__res = {ok: true, ms: r.ms},
            e => window.__res = {ok: false, msg: String(e && e.message || e).slice(0, 120)}
          ).finally(() => window.__done = true);
        }""", finite)
        page.wait_for_function('window.__done === true', timeout=8000)
        res_unlimited = page.evaluate('window.__res')
        step('不限制时 1.2 秒循环能跑完', res_unlimited and res_unlimited['ok'] is True, repr(res_unlimited))

        # 10. 设置持久化
        page.reload()
        page.wait_for_timeout(1700)
        restored = page.evaluate("""() => ({
          value: document.querySelector('#exec-limit').value,
          limit: window.PyRuntime.execLimitMs,
          stored: localStorage.getItem('pyedit.execLimit'),
        })""")
        step('超时设置刷新后仍保留', restored['value'] == 'unlimited' and restored['limit'] is None, repr(restored))

        page.click('#more-btn')
        page.wait_for_timeout(150)
        page.screenshot(path=str(ROOT / 'test' / 'shot-features.png'))

        ctx.close()
        browser.close()

    bad = [s for s in steps if not s['ok']]
    if errors:
        print('PAGE ERRORS: ' + ' || '.join(errors[:5]))
    print('\n%d/%d steps passed' % (len(steps) - len(bad), len(steps)))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
