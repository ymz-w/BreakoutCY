#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Delete must confirm INLINE, not through a centred modal."""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()
results = []


def _safe(s):
    return str(s).encode("gbk", "replace").decode("gbk", "replace")


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + _safe(detail)) if detail else ""))


def launch(pw):
    for opts in ({"channel": "msedge"},
                 {"executable_path": r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"},
                 {}):
        try:
            return pw.chromium.launch(**opts)
        except Exception:
            continue
    raise RuntimeError("no browser")


with sync_playwright() as pw:
    browser = launch(pw)
    ctx = browser.new_context(viewport={"width": 412, "height": 915},
                              device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(PAGE)
    page.wait_for_timeout(1600)

    insets = page.evaluate("""() => {
        const found = [];
        for (const sheet of document.styleSheets) {
            let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
            const walk = (list) => {
                for (const r of list) {
                    if (r.cssRules) { walk(r.cssRules); continue; }
                    if (r.style && r.style.getPropertyValue('inset')) {
                        found.push((r.selectorText || '?'));
                    }
                }
            };
            walk(rules);
        }
        return found;
    }""")
    check("no `inset` shorthand in stylesheet", not insets, "; ".join(insets[:3]))

    page.evaluate("""async () => {
        await APP.idb.put({id:'test:keep', name:'取消测试曲', charter:'t', source:'local',
                           bytes:1234, createdAt:Date.now(), data:{name:'取消测试曲', chart:{}}});
        await APP.idb.put({id:'test:drop', name:'删除测试曲', charter:'t', source:'local',
                           bytes:1234, createdAt:Date.now(), data:{name:'删除测试曲', chart:{}}});
        APP.switchTab('library');
        if (APP.libraryUI) { await APP.libraryUI.refresh(); }
    }""")
    page.wait_for_timeout(1200)
    check("library rendered cards", page.locator(".chart-card").count() >= 2,
          page.locator(".chart-card").count())

    opened = page.evaluate("""() => {
        const c = [...document.querySelectorAll('.chart-card')].find(x => x.textContent.includes('取消测试曲'));
        if (!c) return false;
        const del = [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '删除');
        if (!del) return false;
        del.click(); return true;
    }""")
    page.wait_for_timeout(600)
    st = page.evaluate("""() => {
        const bar = document.querySelector('.lib-confirm');
        const modal = document.getElementById('app-modal');
        const r = bar ? bar.getBoundingClientRect() : null;
        return {
            hasBar: !!bar, modalHidden: !modal || modal.hidden,
            w: r ? r.width : 0, h: r ? r.height : 0,
            inView: r ? (r.top >= -1 && r.top < window.innerHeight &&
                         r.left >= -1 && r.left + r.width <= window.innerWidth + 1) : false,
            buttons: bar ? [...bar.querySelectorAll('button')].map(b => b.textContent.trim()) : [],
        };
    }""")
    check("tapping opens an inline bar", opened and st["hasBar"], st)
    check("NO modal dialog opened", st["modalHidden"] is True, st)
    check("inline bar has real dimensions", st["w"] > 80 and st["h"] > 20,
          f"{st['w']:.0f}x{st['h']:.0f}")
    check("inline bar inside viewport", st["inView"], st)
    check("bar offers confirm + cancel",
          "确认删除" in st["buttons"] and "取消" in st["buttons"], st["buttons"])

    page.evaluate("""() => {
        const bar = document.querySelector('.lib-confirm');
        [...bar.querySelectorAll('button')].find(b => b.textContent.trim() === '取消').click();
    }""")
    page.wait_for_timeout(600)
    ac = page.evaluate("""async () => ({bar: !!document.querySelector('.lib-confirm'),
                                        keep: !!(await APP.idb.get('test:keep'))})""")
    check("cancel closes the bar", ac["bar"] is False, ac)
    check("cancel keeps the record", ac["keep"] is True, ac)

    page.evaluate("""() => {
        const c = [...document.querySelectorAll('.chart-card')].find(x => x.textContent.includes('删除测试曲'));
        [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '删除').click();
    }""")
    page.wait_for_timeout(500)
    page.evaluate("""() => {
        const bar = document.querySelector('.lib-confirm');
        [...bar.querySelectorAll('button')].find(b => b.textContent.trim() === '确认删除').click();
    }""")
    page.wait_for_timeout(1500)
    afo = page.evaluate("""async () => ({gone: !(await APP.idb.get('test:drop')),
                                          bar: !!document.querySelector('.lib-confirm'),
                                          keep: !!(await APP.idb.get('test:keep'))})""")
    check("confirm removes the record", afo["gone"] is True, afo)
    check("bar closes after deleting", afo["bar"] is False, afo)
    check("other records untouched", afo["keep"] is True, afo)

    page.evaluate("""() => {
        const c = [...document.querySelectorAll('.chart-card')].find(x => x.textContent.includes('取消测试曲'));
        [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '删除').click();
    }""")
    page.wait_for_timeout(500)
    before = page.evaluate("() => (APP.state && APP.state.tab) || ''")
    page.evaluate("() => { const m = document.querySelector('.lib-confirm-msg'); if (m) m.click(); }")
    page.wait_for_timeout(900)
    after = page.evaluate("() => (APP.state && APP.state.tab) || ''")
    check("tapping the bar does not load/play the chart", before == after, f"{before} -> {after}")

    page.evaluate("""async () => {
        try { await APP.idb.del('test:keep'); } catch (e) {}
        try { await APP.idb.del('test:drop'); } catch (e) {}
    }""")
    check("no page errors", not errors, "; ".join(errors[:3]))
    for e in errors[:4]:
        print("       err:", _safe(e[:170]))
    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)