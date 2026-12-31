#!/usr/bin/env python3
"""Real-browser checks for AnoVNC-limited.

Covers:
  * initial page / IP input / scan button layout;
  * the 1..100 sweep with a fake WebSocket: stops at the first IP and tests
    all three ports of that IP, saves host + ports, no credential dialog;
  * startup probe of the saved host on reload;
  * real connection to the local B-side websockify (127.0.0.1:6080):
    view-only / shared / local scaling / quality / compression and the
    password layer;
  * auto-reconnect and "stop reconnecting" with a fake RFB instance.

Run:  python AnoVNC-limited/test_limited_ui.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "ab" / "client-A-limited" / "index.html").resolve().as_uri()
SHOTS = ROOT / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

checks = 0
fails: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global checks
    checks += 1
    if not cond:
        fails.append(f"{name}" + (f" :: {detail}" if detail else ""))
        print(f"FAIL {name}" + (f" :: {detail}" if detail else ""))
    else:
        print(f"ok   {name}")


FAKE_WS = r"""
(() => {
    const params = new URLSearchParams(location.search);
    const raw = params.get('fake') || '';
    const openMap = {};
    raw.split(',').forEach((item) => {
        const m = /^([^:]+):(\d+)$/.exec(item.trim());
        if (!m) { return; }
        if (!openMap[m[1]]) { openMap[m[1]] = []; }
        openMap[m[1]].push(parseInt(m[2], 10));
    });
    window.__wslog = [];
    function FakeWebSocket(url) {
        const self = this;
        this.url = url;
        this.readyState = 0;
        window.__wslog.push(url);
        const m = /^wss?:\/\/([^:\/]+):(\d+)/.exec(url);
        const host = m ? m[1] : '';
        const port = m ? parseInt(m[2], 10) : 0;
        const isOpen = Array.isArray(openMap[host]) && openMap[host].indexOf(port) !== -1;
        setTimeout(() => {
            if (isOpen) {
                self.readyState = 1;
                if (self.onopen) { self.onopen({}); }
            } else {
                self.readyState = 3;
                if (self.onerror) { self.onerror({}); }
                if (self.onclose) { self.onclose({ code: 1006 }); }
            }
        }, 5);
    }
    FakeWebSocket.prototype.close = function () {
        const self = this;
        this.readyState = 3;
        setTimeout(() => { if (self.onclose) { self.onclose({ code: 1005 }); } }, 0);
    };
    FakeWebSocket.CONNECTING = 0;
    FakeWebSocket.OPEN = 1;
    FakeWebSocket.CLOSING = 2;
    FakeWebSocket.CLOSED = 3;
    window.WebSocket = FakeWebSocket;
})();
"""

FAKE_RFB = r"""
(() => {
    window.__rfbCount = 0;
    window.__rfbList = [];
    class FakeRFB extends EventTarget {
        constructor(target, url, options) {
            super();
            window.__rfbCount++;
            this.target = target;
            this.url = url;
            this.options = options || {};
            this.viewOnly = false;
            this.scaleViewport = false;
            this.resizeSession = true;
            this.qualityLevel = 0;
            this.compressionLevel = 0;
            this.background = '';
            this.showDotCursor = true;
            this._shared = !!this.options.shared;
            this._rfbConnectionState = 'connecting';
            window.__rfbList.push(this);
            const self = this;
            setTimeout(() => {
                self._rfbConnectionState = 'connected';
                self.dispatchEvent(new Event('connect'));
            }, 30);
        }
        disconnect() {
            this._rfbConnectionState = 'disconnected';
            this.dispatchEvent(new CustomEvent('disconnect', { detail: { clean: true } }));
        }
        sendCredentials() {
            this.credentialsSent = true;
        }
        sendKey() {}
    }
    window.AnoRFB = FakeRFB;
})();
"""


def buttons_text(page) -> list[str]:
    return page.locator("#access .access-btn").all_inner_texts()


def test_scan_and_saved(p, browser) -> None:
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    ctx.add_init_script(FAKE_WS)
    page = ctx.new_page()
    errs: list[str] = []
    page.on("pageerror", lambda e: errs.append(str(e)))

    url = PAGE + "?fake=192.168.40.2:6081,192.168.40.2:6082"
    page.goto(url, wait_until="load")
    page.wait_for_timeout(400)

    check("[scan] setup visible", page.locator("#setup").is_visible())
    check("[scan] IP input exists", page.locator("#hostInput").count() == 1)
    check("[scan] scan button exists", page.locator("#scan").count() == 1)
    check("[scan] no access buttons initially", len(buttons_text(page)) == 0)
    check("[scan] no noVNC sidebar", page.locator("#noVNC_control_bar").count() == 0)
    check("[scan] no keyboard pad", page.locator("#anosk").count() == 0)
    check("[scan] no scroll pad", page.locator("#anosp").count() == 0)

    page.fill("#hostInput", "192.168.40.5")
    page.click("#scan")
    page.wait_for_function(
        "document.querySelectorAll('#access .access-btn').length > 0",
        timeout=8000,
    )
    page.wait_for_timeout(300)

    texts = buttons_text(page)
    check("[scan] found the first usable IP", any("192.168.40.2:6081" in t for t in texts), str(texts))
    check("[scan] lists the second port too", any("192.168.40.2:6082" in t for t in texts), str(texts))
    check("[scan] does not claim a closed port", not any(":6080" in t for t in texts), str(texts))
    check("[scan] progress hidden", not page.locator("#progress").is_visible())
    check("[scan] no credential layer during scan", not page.locator("#cred").is_visible())
    check("[scan] no RFB created during scan", page.evaluate("window.__rfbCount || 0") == 0)

    log = page.evaluate("window.__wslog || []")
    hosts = []
    for item in log:
        m = item.split("/")[2].split(":")[0]
        if m not in hosts:
            hosts.append(m)
    hosts.sort(key=lambda h: int(h.rsplit(".", 1)[1]))
    check("[scan] found address is the first usable one", "192.168.40.2" in hosts, str(hosts))
    check("[scan] did not run past the first probe window",
          all(int(h.rsplit(".", 1)[1]) <= 5 for h in hosts), str(hosts))
    check("[scan] tried all three ports of the found IP",
          all(any(item.endswith(f"192.168.40.2:{port}/websockify") for item in log)
              for port in (6080, 6081, 6082)), str(log))
    check("[scan] did not probe .6", not any("192.168.40.6:" in item for item in log), str(log))

    stored = page.evaluate("localStorage.getItem('host')")
    ports = page.evaluate("localStorage.getItem('anvnc-limited.ports')")
    check("[scan] saved host", stored == "192.168.40.2", str(stored))
    check("[scan] saved all open ports", json.loads(ports or "[]") == [6081, 6082], str(ports))
    page.screenshot(path=str(SHOTS / "limited-scan.png"))

    # Reload: startup must probe the saved host once and show its ports.
    page.reload(wait_until="load")
    page.wait_for_function(
        "document.querySelectorAll('#access .access-btn').length > 0",
        timeout=8000,
    )
    page.wait_for_timeout(200)
    texts = buttons_text(page)
    check("[saved] input restored", page.input_value("#hostInput") == "192.168.40.2")
    check("[saved] access buttons restored", len(texts) == 2, str(texts))
    check("[saved] startup probe tried 6080", any("192.168.40.2:6080" in u
          for u in page.evaluate("window.__wslog || []")), str(page.evaluate("window.__wslog || []")))

    # If the saved host is gone, the page says so instead of showing buttons.
    page.evaluate("localStorage.clear()")
    page.goto(PAGE + "?fake=", wait_until="load")
    page.evaluate("localStorage.setItem('host','192.168.40.99')")
    page.reload(wait_until="load")
    page.wait_for_timeout(1200)
    check("[saved] offline notice shown",
          page.locator("#notice").is_visible() and "没有响应" in page.locator("#notice").inner_text(),
          page.locator("#notice").inner_text() if page.locator("#notice").is_visible() else "(hidden)")
    check("[saved] no buttons for an offline host", len(buttons_text(page)) == 0)

    if errs:
        print("[scan] page errors:", errs)
    ctx.close()


def test_real_connection(p, browser) -> None:
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    page = ctx.new_page()
    errs: list[str] = []
    page.on("pageerror", lambda e: errs.append(str(e)))

    url = PAGE + "?probe_timeout=9000"
    page.goto(url, wait_until="load")
    page.wait_for_timeout(400)
    page.fill("#hostInput", "127.0.0.1")
    page.click("#useIp")
    page.wait_for_function(
        "document.querySelectorAll('#access .access-btn').length > 0",
        timeout=15000,
    )
    page.wait_for_timeout(200)
    texts = buttons_text(page)
    check("[real] local 6080 detected", any("127.0.0.1:6080" in t for t in texts), str(texts))

    page.evaluate(
        """() => {
            const Orig = window.AnoRFB;
            window.AnoRFB = class extends Orig {
                constructor(...args) {
                    super(...args);
                    window.__rfb = this;
                }
            };
        }"""
    )
    page.locator("#access .access-btn").first.click()

    # The local TightVNC may be in a temporary "connection rejected" state
    # after repeated wrong-password tests.  Both a credential prompt and a
    # clean securityfailure are valid outcomes for this test.
    page.wait_for_function(
        """() => {
            const cred = document.getElementById('cred');
            const setup = document.getElementById('setup');
            const notice = document.getElementById('notice');
            return !cred.hidden ||
                (!setup.hidden && notice && notice.textContent.indexOf('安全验证失败') !== -1);
        }""",
        timeout=30000,
    )
    page.wait_for_timeout(200)

    props = page.evaluate(
        """() => window.__rfb ? {
            viewOnly: window.__rfb.viewOnly,
            scale: window.__rfb.scaleViewport,
            resize: window.__rfb.resizeSession,
            quality: window.__rfb.qualityLevel,
            compression: window.__rfb.compressionLevel,
            shared: window.__rfb._shared,
            state: window.__rfb._rfbConnectionState
        } : null"""
    )
    check("[real] view-only is locked", bool(props) and props["viewOnly"] is True, str(props))
    check("[real] shared mode", bool(props) and props["shared"] is True, str(props))
    check("[real] local scaling", bool(props) and props["scale"] is True and props["resize"] is False, str(props))
    check("[real] quality/compression defaults", bool(props) and props["quality"] == 6 and props["compression"] == 2, str(props))
    check("[real] no noVNC sidebar", page.locator("#noVNC_control_bar").count() == 0)
    check("[real] no keyboard pad", page.locator("#anosk").count() == 0)
    check("[real] no scroll pad", page.locator("#anosp").count() == 0)

    if page.locator("#cred").is_visible():
        check("[real] viewer visible", page.locator("#viewer").is_visible())
        check("[real] credential layer visible", page.locator("#cred").is_visible())
        check("[real] password input visible", page.locator("#password").is_visible())
        page.screenshot(path=str(SHOTS / "limited-cred.png"))

        # Wrong manual password keeps the credential prompt open with an
        # error instead of bouncing back to the setup page.
        page.fill("#password", "definitely-wrong")
        page.click("#credOk")
        page.wait_for_function(
            "!document.getElementById('cred').hidden && "
            "document.getElementById('credErr').textContent.indexOf('密码不正确') !== -1",
            timeout=20000,
        )
        page.wait_for_timeout(200)
        check("[real] wrong password keeps the prompt open", page.locator("#cred").is_visible())
        check("[real] wrong password error shown",
              "密码不正确" in page.locator("#credErr").inner_text(),
              page.locator("#credErr").inner_text())
        check("[real] wrong password stays off setup", not page.locator("#setup").is_visible())
    else:
        # The RFB settings checks above are still meaningful; only the
        # credential UI itself cannot be exercised while the local VNC
        # server rejects the connection.
        print("[real] local VNC server rejected the connection; credential-layer checks skipped")
        check("[real] rejection handled on setup", page.locator("#setup").is_visible())
        notice = page.locator("#notice").inner_text() if page.locator("#notice").is_visible() else ""
        check("[real] rejection notice", "安全验证失败" in notice, notice)
        page.screenshot(path=str(SHOTS / "limited-rejected.png"))

    if errs:
        print("[real] page errors:", errs)
    ctx.close()


def test_credentials_fake(p, browser) -> None:
    """Retry must not silently reuse a rejected password."""
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    ctx.add_init_script(FAKE_WS)
    page = ctx.new_page()
    page.goto(PAGE + "?fake=127.0.0.1:6080", wait_until="load")
    page.wait_for_timeout(300)
    page.evaluate(
        """() => {
            window.__sentCreds = [];
            class FakeRFB extends EventTarget {
                constructor(target, url, options) {
                    super();
                    window.__lastRfb = this;
                    const self = this;
                    setTimeout(() => {
                        self.dispatchEvent(new CustomEvent('credentialsrequired',
                                                          { detail: { types: ['password'] } }));
                    }, 30);
                }
                disconnect() {
                    this.dispatchEvent(new CustomEvent('disconnect', { detail: { clean: true } }));
                }
                sendCredentials(creds) {
                    window.__sentCreds.push(creds);
                    const self = this;
                    setTimeout(() => {
                        self.dispatchEvent(new CustomEvent('securityfailure',
                                                          { detail: { reason: 'bad password' } }));
                        self.dispatchEvent(new CustomEvent('disconnect',
                                                          { detail: { clean: false } }));
                    }, 20);
                }
                sendKey() {}
            }
            window.AnoRFB = FakeRFB;
        }"""
    )
    page.fill("#hostInput", "127.0.0.1")
    page.click("#useIp")
    page.wait_for_selector("#access .access-btn", timeout=5000)
    page.locator("#access .access-btn").first.click()
    page.wait_for_selector("#cred:not([hidden])", timeout=5000)
    page.wait_for_timeout(100)
    check("[cred] password prompt appears", page.locator("#password").is_visible())
    check("[cred] first prompt is empty", page.input_value("#password") == "")
    sent = page.evaluate("window.__sentCreds")
    check("[cred] default password was tried automatically before prompting",
          len(sent) == 1 and sent[0].get("password") == "177404", str(sent))
    check("[cred] prompt does not mention the default password",
          "177404" not in page.locator("#cred").inner_text())

    page.fill("#password", "wrong")
    page.click("#credOk")
    page.wait_for_function(
        "document.getElementById('credErr').textContent.indexOf('密码不正确') !== -1"
        " && !document.getElementById('cred').hidden", timeout=5000)
    page.wait_for_timeout(150)
    check("[cred] rejected manual password re-opens the prompt", page.locator("#cred").is_visible())
    check("[cred] rejected manual password does not return to setup",
          not page.locator("#setup").is_visible())
    check("[cred] retry does not reuse the bad password",
          page.input_value("#password") == "", page.input_value("#password"))
    pws = [c.get("password") for c in page.evaluate("window.__sentCreds")]
    check("[cred] only default + typed password were sent, nothing repeated",
          pws == ["177404", "wrong"], str(pws))
    ctx.close()


def test_reconnect(p, browser) -> None:
    ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    ctx.add_init_script(FAKE_WS)
    page = ctx.new_page()
    page.goto(PAGE + "?fake=127.0.0.1:6080", wait_until="load")
    page.wait_for_timeout(300)
    page.evaluate(FAKE_RFB)

    page.fill("#hostInput", "127.0.0.1")
    page.click("#useIp")
    page.wait_for_function(
        "document.querySelectorAll('#access .access-btn').length > 0",
        timeout=5000,
    )
    page.locator("#access .access-btn").first.click()
    page.wait_for_timeout(400)
    check("[reconnect] first RFB created", page.evaluate("window.__rfbCount") == 1,
          str(page.evaluate("window.__rfbCount")))
    check("[reconnect] connected state",
          page.evaluate("window.__rfbList[0]._rfbConnectionState") == "connected")
    check("[viewer] no top overlay bar", page.locator("#hud").count() == 0)
    check("[viewer] no fullscreen button", page.locator("#fsBtn").count() == 0)
    check("[viewer] no disconnect button", page.locator("#exitBtn").count() == 0)

    page.evaluate("window.__rfbList[0].disconnect()")
    page.wait_for_timeout(200)
    check("[reconnect] banner appears", page.locator("#reconnect").is_visible())
    check("[reconnect] banner mentions retry",
          "重连" in page.locator("#reconnectText").inner_text(),
          page.locator("#reconnectText").inner_text())

    page.wait_for_timeout(3600)
    check("[reconnect] second RFB created", page.evaluate("window.__rfbCount") == 2,
          str(page.evaluate("window.__rfbCount")))
    check("[reconnect] banner hidden after reconnect",
          not page.locator("#reconnect").is_visible())
    check("[reconnect] connected again",
          page.evaluate("window.__rfbList[1]._rfbConnectionState") == "connected")

    page.evaluate("window.__rfbList[1].disconnect()")
    page.wait_for_timeout(200)
    check("[reconnect] banner appears again", page.locator("#reconnect").is_visible())
    page.click("#reconnectStop")
    page.wait_for_timeout(200)
    check("[reconnect] stop returns to setup", page.locator("#setup").is_visible())
    count = page.evaluate("window.__rfbCount")
    page.wait_for_timeout(3600)
    check("[reconnect] stop prevents another RFB", page.evaluate("window.__rfbCount") == count,
          str(page.evaluate("window.__rfbCount")))
    page.screenshot(path=str(SHOTS / "limited-setup.png"))
    ctx.close()


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        test_scan_and_saved(p, browser)
        test_real_connection(p, browser)
        test_credentials_fake(p, browser)
        test_reconnect(p, browser)
        browser.close()

    print()
    if fails:
        print(f"{len(fails)}/{checks} checks failed")
        for f in fails:
            print("  -", f)
        return 1
    print(f"{checks}/{checks} checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
