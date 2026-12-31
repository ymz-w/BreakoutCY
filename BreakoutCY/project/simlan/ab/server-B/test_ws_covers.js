/*
 * Cover regression test.
 *
 * The first version of imageBlobUrl received a URL that imageUrl() had already
 * wrapped (/api/img?url=...) and wrapped it a SECOND time, producing
 *   /api/img?url=http%3A%2F%2F192.168.x.x%3A8765%2Fapi%2Fimg%3Furl%3D...
 * which the B end rejects (upstream host not allowed) - so every cover was
 * blank while the rest of the app worked. This test drives the real
 * phira.js imageBlobUrl with exactly the arguments the UI passes, and asserts
 * real image bytes come back for both call shapes.
 *
 * Usage: node test_ws_covers.js [host] [port]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 8765);
const APP_DIR = path.join(__dirname, '..', 'a', 'js', 'app');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  -- ' + detail : '')); }
}

const created = [];
function makeBlobUrl(bytes) {
  const url = 'blob:test/' + created.length;
  created.push(bytes);
  return url;
}

// --- sandbox: enough of the browser for wstransport.js + phira.js ---------
const sandbox = {
  console, Promise, JSON, Date, Object, Array, String, Number, Math, Error,
  RegExp, decodeURIComponent, encodeURIComponent, parseInt, parseFloat, isNaN,
  setTimeout, clearTimeout, TextEncoder, TextDecoder,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  Uint8Array, ArrayBuffer, Buffer, Blob,
  URL: { createObjectURL: (b) => makeBlobUrl(b) },
  WebSocket,
  navigator: { onLine: true },
  AbortController: class { constructor() { this.signal = {}; } abort() {} },
  fetch: () => Promise.reject(new Error('fetch must not be used in LAN mode')),
  localStorage: (() => {
    const m = {};
    return {
      getItem: (k) => (k in m ? m[k] : null),
      setItem: (k, v) => { m[k] = String(v); },
      removeItem: (k) => { delete m[k]; },
    };
  })(),
  Image: class {},
  Blob: class {
    constructor(parts, opts) {
      this.parts = parts || [];
      this.type = (opts && opts.type) || '';
      this.size = this.parts.reduce((a, p) => a + (p && p.byteLength ? p.byteLength : 0), 0);
    }
    arrayBuffer() { return Promise.resolve(this.parts[0] || new ArrayBuffer(0)); }
  },
};
sandbox.window = sandbox;

const APP = {
  config: { mode: 'lan', lan: { defaultPort: PORT }, pageSize: 20 },
  util: {
    setNet: () => {},
    storage: {
      _m: {},
      get(k, d) { return k in this._m ? this._m[k] : d; },
      set(k, v) { this._m[k] = String(v); },
      remove(k) { delete this._m[k]; },
      json(k, d) { try { return JSON.parse(this._m[k]); } catch (e) { return d; } },
    },
  },
};
sandbox.APP = APP;

vm.createContext(sandbox);
for (const f of ['wstransport.js', 'phira.js']) {
  vm.runInContext(fs.readFileSync(path.join(APP_DIR, f), 'utf8'), sandbox,
    { filename: f });
}

const phira = APP.phira;
if (!phira || !phira.imageBlobUrl) {
  console.log('FAIL: phira.js 未注册 imageBlobUrl');
  process.exit(1);
}

function isImage(buf) {
  if (!buf || buf.length < 4) return false;
  const b = new Uint8Array(buf);
  return (b[0] === 0xFF && b[1] === 0xD8) || (b[0] === 0x89 && b[1] === 0x50) ||
         (b[0] === 0x47 && b[1] === 0x49) || (b[0] === 0x52 && b[1] === 0x49);
}

(async () => {
  console.log('='.repeat(62));
  console.log(`sim-lan 封面回归测试  ws://${HOST}:${PORT}`);
  console.log('='.repeat(62));

  try {
    phira.connect && phira.init && phira.init();
    APP.phira.state.host = HOST;
    APP.phira.state.port = PORT;
    APP.phira.state.connected = true;

    await APP.wsTransport.ensureOpen(HOST, PORT);

    // Grab a real cover URL from the list endpoint.
    const res = await APP.wsTransport.request(HOST, PORT, 'GET',
      '/api/chart?page=1&pageNum=2', { timeout: 30000 });
    const list = await res.json();
    const item = list.results && list.results[0];
    check('列表返回可用的曲谱', !!item && !!item.illustration,
      item ? String(item.illustration) : 'no item');

    if (!item || !item.illustration) { throw new Error('无封面可测'); }

    // --- shape 1: the UI passes the ALREADY-BUILT proxy URL -------------
    const builtThumb = phira.imageUrl(item.illustration, true);
    check('imageUrl 生成缩略图代理地址',
      /\/api\/img\?url=/.test(builtThumb), builtThumb.slice(0, 90));

    let blobUrl = await phira.imageBlobUrl(builtThumb, false);
    check('传入已包装地址时返回 blob URL',
      typeof blobUrl === 'string' && blobUrl.indexOf('blob:') === 0, blobUrl);
    let bytes = created[created.length - 1];
    check('已包装地址：拿到真实图片字节', isImage(bytes && bytes.parts && bytes.parts[0]),
      bytes && bytes.parts && bytes.parts[0] ? bytes.parts[0].byteLength : 'none');
    check('已包装地址：字节数合理',
      bytes && bytes.parts && bytes.parts[0] && bytes.parts[0].byteLength > 500,
      bytes && bytes.parts && bytes.parts[0] ? bytes.parts[0].byteLength : 'none');

    // --- shape 2: a RAW phira URL (the other call path) ------------------
    const before = created.length;
    blobUrl = await phira.imageBlobUrl(item.illustration, true);
    check('传入原始 Phira 地址时返回 blob URL',
      typeof blobUrl === 'string' && blobUrl.indexOf('blob:') === 0, blobUrl);
    bytes = created[created.length - 1];
    check('原始地址：拿到真实图片字节',
      created.length > before && isImage(bytes && bytes.parts && bytes.parts[0]),
      bytes && bytes.parts && bytes.parts[0] ? bytes.parts[0].byteLength : 'none');

    // --- the exact bug: no double wrapping ------------------------------
    // Record the target the transport is actually asked to fetch and assert it
    // is the raw Phira URL, not a nested proxy address.
    const seen = [];
    const origRequest = APP.wsTransport.request;
    APP.wsTransport.request = function (h, p, m, reqPath, o) {
      seen.push(reqPath);
      return origRequest.call(APP.wsTransport, h, p, m, reqPath, o);
    };
    try {
      await phira.imageBlobUrl(phira.imageUrl(item.illustration, true), false);
    } finally {
      APP.wsTransport.request = origRequest;
    }
    const coverPath = seen.filter((p) => p.indexOf('/api/img') === 0).pop() || '';
    const decodedTarget = decodeURIComponent((/[?&]url=([^&]*)/.exec(coverPath) || [])[1] || '');
    check('传给 B 端的是原始 Phira 地址（未二次包装）',
      decodedTarget.indexOf('phira') !== -1 && decodedTarget.indexOf('/api/img') === -1,
      decodedTarget.slice(0, 120));
    check('代理地址只出现一次', coverPath.indexOf('api%2Fimg') === -1,
      coverPath.slice(0, 120));

    // --- detail cover uses the non-thumb shape too ----------------------
    const before2 = created.length;
    await phira.imageBlobUrl(phira.imageUrl(item.illustration, false), false);
    bytes = created[created.length - 1];
    check('详情页封面也能取到图片',
      created.length > before2 && isImage(bytes && bytes.parts && bytes.parts[0]),
      bytes && bytes.parts && bytes.parts[0] ? bytes.parts[0].byteLength : 'none');

  } catch (err) {
    check('测试无异常', false, (err && err.stack) || err);
  }

  console.log('-'.repeat(62));
  console.log(`通过 ${pass} / ${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
