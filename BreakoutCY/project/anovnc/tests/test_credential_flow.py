#!/usr/bin/env python3
"""Headless checks for the AnoVNC-limited automatic credential flow.

A fake RFB implementation accepts / rejects passwords exactly like a VNC
server: 'credentialsrequired' -> sendCredentials -> 'connect' or
'securityfailure' + 'disconnect'.  No network or real VNC server is needed.

Run:  python AnoVNC-limited/test_credential_flow.py
"""
from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "ab" / "client-A-limited" / "index.html").resolve().as_uri()
PASSWORD_KEY = "anvnc-limited.password.v1"
USERNAME_KEY = "anvnc-limited.username.v1"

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


FAKE_RFB = r"""
(() => {
    window.__rfbSeq = 0;
    window.__connected = 0;
    window.__sent = [];
    window.__instances = [];
    window.__accepted = window.__accepted || [];
    window.__types = window.__types || ['password'];
    window.__acceptedUser = window.__acceptedUser || '';

    class FakeRFB extends EventTarget {
        constructor(target, url, options) {
            super();
            this.id = ++window.__rfbSeq;
            this.url = url;
            this.options = options || {};
            this.viewOnly = false;
            this.scaleViewport = false;
            this.resizeSession = true;
            this.qualityLevel = 0;
            this.compressionLevel = 0;
            this.background = '';
            this.showDotCursor = true;
            this._rfbConnectionState = 'connecting';
            this._dead = false;
            window.__instances.push(this);
            setTimeout(() => {
                if (this._dead) { return; }
                this.dispatchEvent(new CustomEvent('credentialsrequired', {
                    detail: { types: window.__types.slice() }
                }));
            }, 15);
        }
        sendCredentials(creds) {
            window.__sent.push({ id: this.id, creds: Object.assign({}, creds) });
            const accepted = window.__accepted;
            const types = window.__types;
            const user = window.__acceptedUser;
            setTimeout(() => {
                if (this._dead) { return; }
                const ok = types.indexOf('username') !== -1
                    ? (creds.username === user && accepted.indexOf(creds.password) !== -1)
                    : (accepted.indexOf(creds.password) !== -1);
                if (ok) {
                    this._rfbConnectionState = 'connected';
                    window.__connected++;
                    this.dispatchEvent(new Event('connect'));
                } else {
                    this._rfbConnectionState = 'disconnected';
                    this._dead = true;
                    this.dispatchEvent(new CustomEvent('securityfailure', {
                        detail: { reason: 'bad password' }
                    }));
                    this.dispatchEvent(new CustomEvent('disconnect', {
                        detail: { clean: false }
                    }));
                }
            }, 15);
        }
        disconnect() {
            if (this._dead) { return; }
            this._dead = true;
            this._rfbConnectionState = 'disconnected';
            this.dispatchEvent(new CustomEvent('disconnect', {
                detail: { clean: true }
            }));
        }
        sendKey() {}
    }
    window.AnoRFB = FakeRFB;

    // Count how often the password dialog becomes visible (hidden flips).
    const cred = document.getElementById('cred');
    window.__promptShown = 0;
    if (cred && !window.__promptObserver) {
        window.__promptObserver = new MutationObserver(() => {
            if (!cred.hidden) { window.__promptShown++; }
        });
        window.__promptObserver.observe(cred, {
            attributes: true, attributeFilter: ['hidden']
        });
    }
})();
"""


def install(page, accepted: list[str], types: list[str] | None = None,
            accepted_user: str = "") -> None:
    page.evaluate(
        """([accepted, types, user]) => {
            window.__accepted = accepted;
            window.__types = types;
            window.__acceptedUser = user;
        }""",
        [accepted, types or ["password"], accepted_user],
    )
    page.evaluate(FAKE_RFB)


def sent_passwords(page) -> list[str]:
    return [item["creds"].get("password") for item in page.evaluate("window.__sent")]


def connect(page, host: str = "10.0.0.5", port: int = 6080) -> None:
    page.evaluate("([h, p]) => AnoVNC.connect(h, p)", [host, port])


def prompt_visible(page) -> bool:
    return page.locator("#cred").is_visible()


def reload_page(page) -> None:
    """Reload without triggering the real-network saved-host startup probe."""
    page.evaluate(
        """() => {
            localStorage.removeItem('host');
            localStorage.removeItem('port');
            localStorage.removeItem('anvnc-limited.ports');
        }"""
    )
    page.reload(wait_until="domcontentloaded")
    page.wait_for_timeout(1900)


def new_page(context):
    page = context.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(PAGE, wait_until="domcontentloaded")
    page.wait_for_timeout(1900)
    install(page, [])
    return page, errors


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 800, "height": 600})
        page, errors = new_page(context)

        # ============ A. default 177404 works: no prompt, one attempt =====
        install(page, ["177404"])
        connect(page)
        page.wait_for_function("window.__connected === 1", timeout=5000)
        page.wait_for_timeout(200)
        check("[default] connected without prompt", prompt_visible(page) is False)
        check("[default] prompt was never shown",
              page.evaluate("window.__promptShown") == 0,
              str(page.evaluate("window.__promptShown")))
        check("[default] only the default password was sent",
              sent_passwords(page) == ["177404"], str(sent_passwords(page)))
        check("[default] default password is not saved as a user password",
              page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})") is None)

        # reset for next scenario
        page.evaluate(
            f"localStorage.clear(); localStorage.setItem({PASSWORD_KEY!r}, 'old-wrong')"
        )
        reload_page(page)

        # ============ B. default + saved both wrong => prompt ============
        install(page, ["secret"])
        connect(page)
        page.wait_for_function(
            "!document.getElementById('cred').hidden", timeout=5000
        )
        page.wait_for_timeout(150)
        check("[auto] prompt appears after default and saved both fail",
              prompt_visible(page))
        check("[auto] tried default then saved password",
              sent_passwords(page) == ["177404", "old-wrong"],
              str(sent_passwords(page)))
        check("[auto] did not retry the same wrong candidates",
              len(page.evaluate("window.__instances")) == 3,
              str(len(page.evaluate("window.__instances"))))
        cred_text = page.locator("#cred").inner_text()
        check("[prompt] asks only 请输入密码 and does not mention 177404",
              "请输入密码" in cred_text and "177404" not in cred_text
              and "默认" not in cred_text, cred_text)
        check("[prompt] credential hint element removed",
              page.locator("#cred .cred-sub").count() == 0)
        check("[prompt] password input is empty",
              page.input_value("#password") == "")

        # wrong manual password must re-open the prompt, not bounce to setup
        page.fill("#password", "nope")
        page.click("#credOk")
        page.wait_for_function(
            "!document.getElementById('cred').hidden && "
            "document.getElementById('credErr').textContent.indexOf('密码不正确') !== -1",
            timeout=5000,
        )
        check("[manual] wrong password keeps the dialog open", prompt_visible(page))
        check("[manual] setup stays hidden", not page.locator("#setup").is_visible())
        check("[manual] wrong password error shown",
              "密码不正确" in page.locator("#credErr").inner_text(),
              page.locator("#credErr").inner_text())
        check("[manual] password field cleared for retry",
              page.input_value("#password") == "")
        check("[manual] wrong typed password was not saved",
              page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})") == "old-wrong",
              str(page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})")))

        # correct manual password connects and is saved (overwrites old saved)
        page.fill("#password", "secret")
        page.click("#credOk")
        page.wait_for_function("window.__connected === 1", timeout=5000)
        page.wait_for_timeout(200)
        check("[manual] correct password connects", prompt_visible(page) is False)
        check("[manual] user-entered password is saved for next time",
              page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})") == "secret",
              str(page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})")))
        check("[manual] previous auto attempts plus two manual attempts only",
              sent_passwords(page) == ["177404", "old-wrong", "nope", "secret"],
              str(sent_passwords(page)))

        # ============ C. reload: saved password works without prompt ======
        reload_page(page)
        install(page, ["secret"])
        connect(page)
        page.wait_for_function("window.__connected === 1", timeout=5000)
        page.wait_for_timeout(200)
        check("[saved] saved password connects without prompt",
              prompt_visible(page) is False and
              page.evaluate("window.__promptShown") == 0,
              str(page.evaluate("window.__promptShown")))
        check("[saved] tried default once then saved password",
              sent_passwords(page) == ["177404", "secret"],
              str(sent_passwords(page)))

        # ============ D. default wins even when a saved password exists ===
        page.evaluate(f"localStorage.setItem({PASSWORD_KEY!r}, 'saved-other')")
        reload_page(page)
        install(page, ["177404"])
        connect(page)
        page.wait_for_function("window.__connected === 1", timeout=5000)
        page.wait_for_timeout(200)
        check("[order] default is tried first",
              sent_passwords(page) == ["177404"], str(sent_passwords(page)))
        check("[order] saved user password is kept when default works",
              page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})") == "saved-other")

        # ============ E. saved == default => only one attempt ============
        page.evaluate(f"localStorage.setItem({PASSWORD_KEY!r}, '177404')")
        reload_page(page)
        install(page, ["never-matches"])
        connect(page)
        page.wait_for_function(
            "!document.getElementById('cred').hidden", timeout=5000
        )
        page.wait_for_timeout(150)
        check("[dedupe] equal default and saved password tried once",
              sent_passwords(page) == ["177404"], str(sent_passwords(page)))
        page.click("#credCancel")
        page.wait_for_timeout(150)
        check("[cancel] cancel returns to setup", page.locator("#setup").is_visible())

        # ============ F. username required => prompt immediately =========
        page.evaluate("localStorage.clear()")
        reload_page(page)
        install(page, ["pw"], types=["username", "password"], accepted_user="alice")
        connect(page)
        page.wait_for_function(
            "!document.getElementById('cred').hidden", timeout=5000
        )
        page.wait_for_timeout(150)
        check("[username] prompt shown immediately when username is required",
              prompt_visible(page))
        check("[username] no automatic passwords tried without username",
              page.evaluate("window.__sent.length") == 0,
              str(sent_passwords(page)))
        check("[username] username field is visible",
              page.locator("#userWrap").is_visible())
        page.fill("#username", "alice")
        page.fill("#password", "pw")
        page.click("#credOk")
        page.wait_for_function("window.__connected === 1", timeout=5000)
        page.wait_for_timeout(200)
        check("[username] username + password connect",
              prompt_visible(page) is False)
        check("[username] username saved for next time",
              page.evaluate(f"localStorage.getItem({USERNAME_KEY!r})") == "alice",
              str(page.evaluate(f"localStorage.getItem({USERNAME_KEY!r})")))
        check("[username] password saved for next time",
              page.evaluate(f"localStorage.getItem({PASSWORD_KEY!r})") == "pw")

        if errors:
            print("page errors:", errors)
            check("no page errors", False, "; ".join(errors))
        else:
            check("no page errors", True)

        context.close()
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
