#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Limited current-tab audio test (Web Audio / same-origin media).

Requires a real B server on WH_PORT.  The test page starts an oscillator with
the Web Audio API.  Turning on "当前页音频" in the A settings must make B inject
the page-level capture hook, stream WebM/Opus chunks over WebSocket, and make
the A-side MediaSource player advance.  Switching to a native A page must pause
it without cancelling the remote page.
"""
from __future__ import annotations

import os
import io
import math
import struct
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
PORT = os.environ.get("WH_PORT", "8090")

AUDIO_PAGE = b"""<!doctype html><html><head><meta charset="utf-8">
<title>Audio Page</title></head><body style="margin:0;background:#123">
<button id="play" style="margin:40px;font-size:24px">PLAY</button>
<script>
window.__ctx = null;
function start() {
  if (window.__ctx) return;
  var C = window.AudioContext || window.webkitAudioContext;
  var ctx = new C();
  var osc = ctx.createOscillator();
  var gain = ctx.createGain();
  gain.gain.value = 0.08;
  osc.frequency.value = 440;
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  ctx.resume();
  window.__ctx = ctx;
}
start();
document.getElementById('play').onclick = start;
</script></body></html>"""

MEDIA_PAGE = b"""<!doctype html><html><head><meta charset="utf-8">
<title>Media Page</title></head><body style="margin:0;background:#123">
<audio id="a" autoplay loop src="/tone.wav"></audio>
<p style="color:#fff;font:24px sans-serif;padding:40px">Same-origin media</p>
</body></html>"""


def make_wav(seconds=4.0, rate=48000, freq=440.0):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        data = b"".join(
            struct.pack("<h", int(10000 * math.sin(2 * math.pi * freq * i / rate)))
            for i in range(int(rate * seconds))
        )
        wav.writeframes(data)
    return buf.getvalue()


WAV = make_wav()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/tone.wav"):
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(WAV)))
            self.end_headers()
            self.wfile.write(WAV)
            return
        if self.path.startswith("/media"):
            body = MEDIA_PAGE
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/audio"):
            body = AUDIO_PAGE
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


def connect(page):
    page.goto(INDEX.as_uri(), wait_until="load")
    page.wait_for_timeout(500)
    if page.locator("#connect:not(.hidden)").count():
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
    page.wait_for_function(
        "() => !document.getElementById('localPage').hidden"
        " && document.getElementById('addr').value.length > 0",
        timeout=60000,
    )
    page.wait_for_timeout(400)


def main() -> int:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_address[1]
    results = []
    errors = []

    def check(name, ok, detail=""):
        results.append((name, bool(ok), detail))
        print(("PASS  " if ok else "FAIL  ") + name +
              (("  -- " + str(detail)[:280]) if detail else ""))

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="msedge", headless=True,
                args=["--allow-file-access-from-files", "--disable-gpu"],
            )
            ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            connect(page)
            page.fill("#addr", base + "/audio")
            page.press("#addr", "Enter")
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent === 'Audio Page'",
                timeout=30000,
            )
            page.wait_for_timeout(500)
            page.evaluate(
                """() => {
                    window.__audioProbe = [];
                    WH.app.net.on('audiochunk', function (c) {
                        window.__audioProbe.push(c.data);
                    });
                }"""
            )

            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='settings']")
            page.wait_for_selector("#settingsSheet.open", timeout=5000)
            page.click("#settingsSheet [data-audio-mode='on']")
            page.wait_for_function(
                "() => WH.app.audio.wantEnabled && WH.app.audio.contextActive",
                timeout=5000,
            )
            page.wait_for_function(
                "() => !!(WH.app.audio.mediaSource && WH.app.audio.sb)",
                timeout=15000,
            )
            check("A requests and receives the audio stream", True)
            page.wait_for_function(
                "() => { const a = document.getElementById('remoteAudio');"
                " return a && !a.paused && a.currentTime > 0.4; }",
                timeout=15000,
            )
            state = page.evaluate(
                """() => {
                    const a = document.getElementById('remoteAudio');
                    const sb = WH.app.audio.sb;
                    return {
                        time: a.currentTime,
                        paused: a.paused,
                        ready: a.readyState,
                        buffered: sb && sb.buffered.length ?
                            sb.buffered.end(sb.buffered.length - 1) : 0,
                        tid: WH.app.audio.tid,
                        setting: localStorage.getItem('wh.audio.v1')
                    };
                }"""
            )
            check("A player advances and buffers live audio",
                  state["time"] > 0.4 and not state["paused"] and
                  state["buffered"] > 0.3 and state["setting"] == "on", state)
            page.wait_for_timeout(1200)
            rms = page.evaluate(
                """async () => {
                    const parts = (window.__audioProbe || []).map(
                        b => new Uint8Array(b)
                    );
                    if (!parts.length) return { error: 'no chunks' };
                    let total = 0;
                    parts.forEach(p => { total += p.length; });
                    const bytes = new Uint8Array(total);
                    let off = 0;
                    parts.forEach(p => { bytes.set(p, off); off += p.length; });
                    const ac = new (window.AudioContext || window.webkitAudioContext)();
                    try {
                        const buf = await ac.decodeAudioData(bytes.buffer);
                        const data = buf.getChannelData(0);
                        let sum = 0;
                        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
                        return {
                            rms: Math.sqrt(sum / data.length),
                            duration: buf.duration,
                            chunks: parts.length,
                            bytes: total
                        };
                    } catch (e) {
                        return { error: String(e), chunks: parts.length, bytes: total };
                    }
                }"""
            )
            check("the received stream contains non-silent audio",
                  "rms" in rms and rms["rms"] > 0.005, rms)

            # A local/native page pauses audio; returning to remote restarts it.
            page.locator(".tool-sheet.open .tool-close").first.click()
            page.wait_for_timeout(250)
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='downloads']")
            page.wait_for_function(
                "() => !WH.app.audio.contextActive && !WH.app.audio.mediaSource",
                timeout=5000,
            )
            check("native A page pauses remote audio", True)
            page.locator("#tabstrip .tab", has_text="Audio Page").first.click()
            page.wait_for_function(
                "() => WH.app.audio.contextActive && !!WH.app.audio.mediaSource",
                timeout=10000,
            )
            page.wait_for_timeout(1000)
            check("returning to the remote page restarts audio", True)

            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='settings']")
            page.wait_for_selector("#settingsSheet.open", timeout=5000)
            page.click("#settingsSheet [data-audio-mode='off']")
            page.wait_for_function(
                "() => !WH.app.audio.wantEnabled && !WH.app.audio.mediaSource",
                timeout=5000,
            )
            check("turning the A setting off stops playback", True)

            # Same-origin <audio> is captured too (cross-origin media is not).
            page.locator(".tool-sheet.open .tool-close").first.click()
            page.wait_for_timeout(200)
            page.fill("#addr", base + "/media")
            page.press("#addr", "Enter")
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent === 'Media Page'",
                timeout=30000,
            )
            page.wait_for_timeout(500)
            page.evaluate("() => { window.__audioProbe = []; }")
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='settings']")
            page.wait_for_selector("#settingsSheet.open", timeout=5000)
            page.click("#settingsSheet [data-audio-mode='on']")
            page.wait_for_function(
                "() => !!(WH.app.audio.mediaSource && WH.app.audio.sb)",
                timeout=15000,
            )
            page.wait_for_timeout(1500)
            media_rms = page.evaluate(
                """async () => {
                    const parts = (window.__audioProbe || []).map(
                        b => new Uint8Array(b)
                    );
                    if (!parts.length) return { error: 'no chunks' };
                    let total = 0;
                    parts.forEach(p => { total += p.length; });
                    const bytes = new Uint8Array(total);
                    let off = 0;
                    parts.forEach(p => { bytes.set(p, off); off += p.length; });
                    const ac = new (window.AudioContext || window.webkitAudioContext)();
                    try {
                        const buf = await ac.decodeAudioData(bytes.buffer);
                        const data = buf.getChannelData(0);
                        let sum = 0;
                        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
                        return { rms: Math.sqrt(sum / data.length), duration: buf.duration };
                    } catch (e) {
                        return { error: String(e) };
                    }
                }"""
            )
            check("same-origin <audio> element audio is streamed",
                  "rms" in media_rms and media_rms["rms"] > 0.005, media_rms)
            page.click("#settingsSheet [data-audio-mode='off']")
            page.wait_for_timeout(300)

            check("no A-side page errors", not errors, " | ".join(errors[:3]))
            browser.close()
    finally:
        httpd.shutdown()
        httpd.server_close()

    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    for name, ok, detail in results:
        if not ok:
            print("  FAILED:", name, "--", detail)
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
