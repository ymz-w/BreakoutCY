#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build tooling for sim-phi-phira.

It produces two things from the upstream sim-phi sources:

1. ``css/sim-phi.css``           -- the untouched simulator stylesheet with the
                                    remote Material Icons font stripped out
2. ``js/vendor/sim-phi.bundle.js``-- the simulator engine bundle + inlined
                                    zip worker + embedded Phira note skin +
                                    the result-screen audio fix

and finally the distributable single-file build ``dist/index.html``.

The upstream simulator core (``../../../sim-phi/origin``) is never modified; the
bundle we start from is the already file://-patched build that ships in
``../../../sim-phi/phi-h5/bundle.js``.
"""
import base64
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# this build lives in <workspace>/simlan/ab/client-A
UPSTREAM = (ROOT.parents[2] / "sim-phi").resolve()
PHI_H5 = UPSTREAM / "phi-h5"

CSS_FILES = ["css/sim-phi.css", "css/app.css"]
JS_FILES = [
    "js/app/config.js",
    "js/app/util.js",
    "js/app/idb.js",
    "js/app/zip.js",
    "js/app/wstransport.js",
    "js/app/phira.js",
    "js/app/lan.js",
    "js/app/loader.js",
    "js/app/perf.js",
    "js/app/player-ui.js",
    "js/app/phira-ui.js",
    "js/app/library-ui.js",
    "js/app/app.js",
]

# Material Icons is a remote webfont; file:// cannot load it and the missing
# glyphs are exactly the "broken corner icons" bug of the old build.
def clean_css(css: str) -> str:
    css = re.sub(r"@font-face\s*\{[^}]*Material\s*Icons[^}]*\}", "", css, flags=re.I)
    css = re.sub(r"font-family\s*:\s*'Material Icons'\s*;", "", css, flags=re.I)
    css = re.sub(r"font\s*:\s*[^;]*Material\s+Icons[^;]*;", "", css, flags=re.I)
    # PUA glyphs would render as tofu boxes when the icon font is gone.
    css = re.sub(r"content\s*:\s*'\\[a-fA-F0-9]+'\s*;", 'content: "";', css)
    return css


def build_sim_css() -> str:
    css = ""
    for name in ("style0.css", "style1.css"):
        p = PHI_H5 / name
        if p.exists():
            css += p.read_text(encoding="utf-8") + "\n"
    return clean_css(css)


SKIN_JS = r"""
/* ===== Embedded Phira note skin (Phigros Origin look) ===================== */
const EMBEDDED_SKIN = __SKIN_DATA__;
(function () {
  if (!EMBEDDED_SKIN || !EMBEDDED_SKIN.files) return;

  const NOTE_TYPES = ['Tap', 'TapHL', 'Drag', 'DragHL', 'Flick', 'FlickHL',
    'HoldHead', 'Hold', 'HoldEnd', 'HoldHeadHL', 'HoldHL', 'HoldEndHL'];
  const cfg = EMBEDDED_SKIN.config || {};
  let images = null;
  let imageLoad = null;
  let applying = false;
  let retryAfter = 0;
  let warned = false;
  let customNotes = null;
  let customFx = null;
  let soundsDone = false;
  let soundsBusy = false;
  let lastSoundTry = 0;

  function dataURItoArrayBuffer(dataURI) {
    const base64 = dataURI.split(',')[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  function loadImage(name) {
    return new Promise(function (resolve, reject) {
      const uri = EMBEDDED_SKIN.files[name];
      if (!uri) return reject(new Error('Missing skin file: ' + name));
      const img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        if (typeof createImageBitmap !== 'function') {
          reject(new Error('createImageBitmap unavailable'));
          return;
        }
        createImageBitmap(img).then(resolve, reject);
      };
      img.onerror = function () { reject(new Error('Cannot decode skin image: ' + name)); };
      img.src = uri;
    });
  }

  function loadImages() {
    if (images) return Promise.resolve(images);
    if (imageLoad) return imageLoad;
    imageLoad = Promise.all([
      loadImage('click.png'), loadImage('click_mh.png'),
      loadImage('drag.png'), loadImage('drag_mh.png'),
      loadImage('flick.png'), loadImage('flick_mh.png'),
      loadImage('hold.png'), loadImage('hold_mh.png')
    ]).then(function (list) {
      images = {
        Tap: list[0], TapHL: list[1], Drag: list[2], DragHL: list[3],
        Flick: list[4], FlickHL: list[5], hold: list[6], holdHL: list[7]
      };
      return images;
    }).catch(function (e) {
      imageLoad = null;
      throw e;
    });
    return imageLoad;
  }

  function notesMatch(nr) {
    if (!customNotes || !nr || !nr.note) return false;
    for (let i = 0; i < NOTE_TYPES.length; i++) {
      if (nr.note[NOTE_TYPES[i]] !== customNotes[NOTE_TYPES[i]]) return false;
    }
    return true;
  }

  function fxMatch(nr) {
    return !!(customFx && nr && nr.hitFX &&
      nr.hitFX.Perfect === customFx.Perfect && nr.hitFX.Good === customFx.Good);
  }

  async function applyNotes(nr, imgs) {
    const tapScale = 1089 / imgs.Tap.width;
    const dragScale = 1089 / imgs.Drag.width;
    const flickScale = 1089 / imgs.Flick.width;
    const holdScale = 1089 / imgs.hold.width;
    const holdTop = (cfg.holdAtlas || [0, 0])[0];
    const holdBottom = (cfg.holdAtlas || [0, 0])[1];
    const holdHead = await createImageBitmap(imgs.hold, 0, 0, imgs.hold.width, holdTop);
    const holdBody = await createImageBitmap(imgs.hold, 0, holdTop, imgs.hold.width,
      imgs.hold.height - holdTop - holdBottom);
    const holdEnd = await createImageBitmap(imgs.hold, 0, imgs.hold.height - holdBottom,
      imgs.hold.width, holdBottom);
    const mh = cfg.holdAtlasMH || cfg.holdAtlas || [0, 0];
    const holdHeadHL = await createImageBitmap(imgs.holdHL, 0, 0, imgs.holdHL.width, mh[0]);
    const holdBodyHL = await createImageBitmap(imgs.holdHL, 0, mh[0], imgs.holdHL.width,
      imgs.holdHL.height - mh[0] - mh[1]);
    const holdEndHL = await createImageBitmap(imgs.holdHL, 0, imgs.holdHL.height - mh[1],
      imgs.holdHL.width, mh[1]);

    const values = {
      Tap: [imgs.Tap, tapScale], TapHL: [imgs.TapHL, tapScale],
      Drag: [imgs.Drag, dragScale], DragHL: [imgs.DragHL, dragScale],
      Flick: [imgs.Flick, flickScale], FlickHL: [imgs.FlickHL, flickScale],
      HoldHead: [holdHead, holdScale, !!cfg.holdCompact],
      Hold: [holdBody, holdScale, !!cfg.holdCompact],
      HoldEnd: [holdEnd, holdScale, !!cfg.holdCompact],
      HoldHeadHL: [holdHeadHL, holdScale, !!cfg.holdCompact],
      HoldHL: [holdBodyHL, holdScale, !!cfg.holdCompact],
      HoldEndHL: [holdEndHL, holdScale, !!cfg.holdCompact]
    };
    const pending = [];
    const applied = {};
    NOTE_TYPES.forEach(function (type) {
      const args = values[type];
      pending.push(nr.update(type, args[0], args[1], args[2]));
      // Fs.update assigns note[type] synchronously (even for Tap, before it
      // awaits TapBad), so capture the exact object we just installed. If the
      // engine's own async default-skin loop overwrites it later, a reference
      // check sees the difference and re-applies ours.
      applied[type] = nr.note[type];
    });
    await Promise.all(pending);
    customNotes = applied;
  }

  async function applyFX(nr) {
    // loadImage is intentionally fresh here: Fs.updateFX closes its source
    // bitmap, so a cached one could not be re-applied after an overwrite.
    const hitFX = await loadImage('hit_fx.png');
    const hitFx = cfg.hitFx || [8, 4];
    const hitFxScale = cfg.hitFxScale || 1;
    const hideParticles = !!cfg.hideParticles;
    const hitFxDuration = cfg.hitFxDuration ? 1000 * cfg.hitFxDuration : 500;
    const n = hitFxScale / (hitFX.width / hitFx[0] / 256);
    await nr.updateFX(hitFX, n, hitFX.width / hitFx[0], hitFX.height / hitFx[1],
      hideParticles, hitFxDuration);
    customFx = { Perfect: nr.hitFX.Perfect, Good: nr.hitFX.Good };
  }

  async function applySkin() {
    if (applying || !window.hook || !hook.noteRender) return;
    applying = true;
    try {
      const imgs = await loadImages();
      if (!window.hook || !hook.noteRender) return;
      const nr = hook.noteRender;
      if (!notesMatch(nr)) {
        await applyNotes(nr, imgs);
        console.log('[sim-phi-phira] Phira note skin applied');
      }
      if (!fxMatch(nr)) await applyFX(nr);
      window.__phiraSkinApplied = notesMatch(nr) && fxMatch(nr);
      if (window.__phiraSkinApplied) warned = false;
    } catch (e) {
      retryAfter = Date.now() + 3000;
      if (!warned) {
        warned = true;
        console.error('[sim-phi-phira] skin failed', e);
      }
    } finally {
      applying = false;
    }
  }

  function maybeLoadSounds() {
    if (soundsDone || soundsBusy || !window.hook || !hook.audio || !hook.audio.actx || !hook.res) return;
    const now = Date.now();
    if (now - lastSoundTry < 1200) return;
    lastSoundTry = now;
    soundsBusy = true;
    const jobs = [
      ['click.ogg', 'HitSong0'], ['drag.ogg', 'HitSong1'], ['flick.ogg', 'HitSong2']
    ].map(function (pair) {
      const name = pair[0], key = pair[1];
      const uri = EMBEDDED_SKIN.files[name];
      if (!uri) return Promise.resolve(false);
      return hook.audio.decode(dataURItoArrayBuffer(uri)).then(function (buf) {
        hook.res[key] = buf;
        return true;
      }).catch(function (e) {
        console.warn('[skin] sound skipped: ' + name, e);
        return false;
      });
    });
    Promise.all(jobs).then(function (results) {
      soundsDone = results.some(Boolean);
    }).then(function () { soundsBusy = false; }, function () { soundsBusy = false; });
  }

  function tick() {
    if (!window.hook || !hook.noteRender) return;
    if (!applying && Date.now() >= retryAfter) {
      if (!notesMatch(hook.noteRender) || !fxMatch(hook.noteRender)) applySkin();
    }
    // The note images must never wait for AudioContext: on a cold tablet load
    // the AudioContext can appear after 30s, or a WebView may never expose it.
    maybeLoadSounds();
  }
  setInterval(tick, 350);
  tick();
})();
"""

FIX_JS = r"""
/* ===== Fix: electronic noise on the result screen =========================
 * The upstream build cannot download pack.json, so the engine falls back to
 * `V.noise(27.83)` (27.8 s of white noise!) for the four result-screen music
 * tracks and then loops them with `loop: true`.  We replace those buffers
 * with silence so the result screen stays quiet instead of screaming.
 * (The vendor bundle is additionally patched to never allocate the noise.)
 */
(function () {
  var KEYS = ['LevelOver0_v1', 'LevelOver1_v1', 'LevelOver2_v1', 'LevelOver3_v1'];
  var tries = 0;
  var timer = setInterval(function () {
    tries++;
    if (!window.hook || !hook.res || !hook.audio || !hook.audio.actx) {
      if (tries > 600) clearInterval(timer);
      return;
    }
    var ready = KEYS.every(function (k) { return hook.res[k]; });
    if (!ready) {
      if (tries > 600) clearInterval(timer);
      return;
    }
    try {
      var silent = hook.audio.mute(0.5);
      KEYS.forEach(function (k) { hook.res[k] = silent; });
      window.__resultNoiseFixed = true;
      console.log('[sim-phi-phira] result-screen noise silenced');
    } catch (e) {
      console.warn('[sim-phi-phira] result audio fix failed', e);
    }
    clearInterval(timer);
  }, 100);
})();
"""


def embed_skin() -> str:
    skin_dir = PHI_H5 / "skin"
    info = skin_dir / "info.yml"
    files = {}
    for f in sorted(skin_dir.iterdir()):
        if not f.is_file() or f.suffix.lower() == ".yml":
            continue
        mime = {
            ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav",
        }.get(f.suffix.lower(), "application/octet-stream")
        files[f.name] = "data:%s;base64,%s" % (
            mime, base64.b64encode(f.read_bytes()).decode("ascii"))
    # tiny YAML reader for the flat skin config
    config = {}
    if info.exists():
        for line in info.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if ":" not in line:
                continue
            key, val = line.split(":", 1)
            key, val = key.strip(), val.strip()
            if val.startswith("[") and val.endswith("]"):
                config[key] = [float(x) for x in val[1:-1].split(",") if x.strip()]
            elif val.lower() in ("true", "false"):
                config[key] = val.lower() == "true"
            else:
                try:
                    config[key] = float(val)
                except ValueError:
                    config[key] = val
    return {"files": files, "config": config}


def build_vendor() -> str:
    bundle = (PHI_H5 / "bundle.js").read_text(encoding="utf-8")
    # Never allocate ~20 MB of white noise just to throw it away.
    for i in range(4):
        old = "t9.LevelOver%d_v1 = V.noise(27.83)" % i
        if old in bundle:
            bundle = bundle.replace(old, "t9.LevelOver%d_v1 = V.mute(0.5)" % i)
    if "V.noise(27.83)" in bundle:
        print("WARN: unexpected noise fallback in bundle, runtime fix will handle it")
    worker = (PHI_H5 / "zip.worker-BTL4mpe_.js").read_text(encoding="utf-8")
    out = []
    out.append("/* sim-phi engine bundle -- generated, do not edit */")
    # Offline resource manifest: the upstream pack.json is gone, so answer it
    # locally before the engine boots instead of waiting for a network timeout.
    out.append(
        "window.__simPhiPackFallback = {image:{},audio:{}};\n"
        "(function(){\n"
        "  var _fetch = window.fetch;\n"
        "  window.fetch = function(url, options){\n"
        "    if (typeof url === 'string' && url.indexOf('pack.json') !== -1) {\n"
        "      return Promise.resolve(new Response(JSON.stringify(window.__simPhiPackFallback), "
        "{status:200, headers:{'Content-Type':'application/json'}}));\n"
        "    }\n"
        "    return _fetch.apply(this, arguments);\n"
        "  };\n"
        "})();"
    )
    out.append("window.ZIP_WORKER_CODE = " + json.dumps(worker) + ";")
    out.append(bundle)
    out.append(SKIN_JS.replace("__SKIN_DATA__", json.dumps(embed_skin(), ensure_ascii=False)))
    out.append(FIX_JS)
    return "\n".join(out)


def inline_html(name: str = "index.html") -> str:
    html = (ROOT / name).read_text(encoding="utf-8")
    js_bodies = {}

    def css_sub(m):
        path = ROOT / m.group(1)
        return "<style>\n" + path.read_text(encoding="utf-8") + "\n</style>"

    def js_sub(m):
        rel = m.group(1)
        path = ROOT / rel
        body = path.read_text(encoding="utf-8")
        if "</script" in body.lower():
            raise SystemExit("refusing to inline %s: contains </script>" % rel)
        return "<script>\n" + body + "\n</script>"

    html = re.sub(r'<link rel="stylesheet" href="([^"]+)"\s*/?>', css_sub, html)
    html = re.sub(r'<script src="([^"]+)"></script>', js_sub, html)
    return html


def build_dist() -> None:
    """Inline local CSS/JS only; no upstream file is read by this step."""
    dist_dir = ROOT / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    for name in ("index.html", "migrate-filebridge.html"):
        source = ROOT / name
        if not source.exists():
            continue
        out = dist_dir / name
        out.write_text(inline_html(name), encoding="utf-8")
        print("- single-file build: %s (%.2f MB)" % (name, out.stat().st_size / 1024 / 1024))


def main():
    print("== sim-phi-phira build ==")
    if "--dist-only" in sys.argv[1:]:
        build_dist()
        return
    css_dir = ROOT / "css"
    vendor_dir = ROOT / "js" / "vendor"
    dist_dir = ROOT / "dist"
    for d in (css_dir, vendor_dir, dist_dir):
        d.mkdir(parents=True, exist_ok=True)

    print("- simulator stylesheet")
    (css_dir / "sim-phi.css").write_text(build_sim_css(), encoding="utf-8")

    print("- engine bundle (worker + skin + audio fix)")
    (vendor_dir / "sim-phi.bundle.js").write_text(build_vendor(), encoding="utf-8")

    build_dist()


if __name__ == "__main__":
    main()
