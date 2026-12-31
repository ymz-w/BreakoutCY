/*
 * Runs the REAL A-side transport (phone/js/wstransport.js) against a live
 * FileBridge server, exercising the same calls the app makes.
 *
 * Usage:  node test_ws_bridge.js [host] [port]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 8070);
const SRC = path.join(__dirname, '..', 'client-A', 'js', 'wstransport.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  -- ' + detail : '')); }
}

const sandbox = {
  console, Promise, JSON, Date, Object, Array, String, Number, Math, Error,
  setTimeout, clearTimeout, TextEncoder, TextDecoder,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  Uint8Array, ArrayBuffer, Buffer,
  Blob: class { constructor(p, o) { this.parts = p; this.opts = o; this.size = (p[0] && p[0].byteLength) || 0; } },
  URL: { createObjectURL: () => 'blob:fake' },
  WebSocket,
};
sandbox.window = sandbox;
sandbox.WH = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC });

const T = sandbox.WH.wsTransport;
if (!T) { console.log('FAIL: wstransport.js 未注册 WH.wsTransport'); process.exit(1); }

(async () => {
  console.log('='.repeat(60));
  console.log(`FileBridge A 端真实传输层测试  ws://${HOST}:${PORT}`);
  console.log('='.repeat(60));
  try {
    check('模块已注册', !!T);
    check('WebSocket 可用', T.isSupported() === true);

    let res = await T.request(HOST, PORT, 'GET', '/api/info', { timeout: 15000 });
    check('/api/info 200', res.ok && res.status === 200, res.status);
    const info = await res.json();
    check('是 FileBridge 服务', info && info.app === 'FileBridge', JSON.stringify(info).slice(0, 130));

    // List a directory
    res = await T.request(HOST, PORT, 'GET', '/api/list',
      { params: { path: 'C:\\' }, timeout: 20000 });
    const listing = await res.json();
    check('/api/list 200', res.ok, res.status);
    check('目录列表有 entries', listing && Array.isArray(listing.entries), JSON.stringify(listing).slice(0, 130));
    const entryCount = listing.entries ? listing.entries.length : 0;
    check('目录列表非空', entryCount > 0, entryCount);

    // Read a text file through the tunnel
    const target = path.resolve(__dirname, '..', 'client-A', 'js', 'api.js');
    console.log('  [debug] read target =', target);
    res = await T.request(HOST, PORT, 'GET', '/api/read',
      { params: { path: target }, timeout: 20000 });
    check('/api/read 200', res.ok, res.status);
    const read = await res.json();
    check('读回文本内容', read && typeof read.text === 'string' && read.text.length > 500,
      read && read.text ? read.text.length : 'no text');

    // Download binary (large response -> binary frames + end marker)
    const pkg = path.resolve(__dirname, '..', 'client-A', 'vendor', 'jszip.min.js');
    res = await T.request(HOST, PORT, 'GET', '/api/download',
      { params: { path: pkg }, timeout: 60000 });
    check('/api/download 200', res.ok, res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    const onDisk = fs.statSync(pkg).size;
    check('下载字节数与磁盘一致', buf.length === onDisk, `${buf.length} vs ${onDisk}`);
    check('下载内容首字节正确', buf[0] === fs.readFileSync(pkg)[0], buf[0]);

    // Clipboard
    res = await T.request(HOST, PORT, 'GET', '/api/clipboard', { timeout: 15000 });
    check('/api/clipboard 200', res.ok, res.status);

    // POST with a JSON body
    res = await T.request(HOST, PORT, 'POST', '/api/mkdir', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\', name: 'zz_should_not_exist_' + Date.now() }),
      timeout: 20000,
    });
    let postData = null;
    try { postData = await res.json(); } catch (e) { /* ignore */ }
    check('POST 到达服务端并得到 JSON 回应',
      postData && (postData.ok === true || typeof postData.error === 'string'),
      JSON.stringify(postData).slice(0, 130));

    // 404
    res = await T.request(HOST, PORT, 'GET', '/api/nope', { timeout: 15000 });
    check('未知路径 404', res.status === 404, res.status);

    // sustained use
    let ok = true;
    for (let i = 0; i < 5; i++) {
      const r = await T.request(HOST, PORT, 'GET', '/api/info', { timeout: 15000 });
      void r;
      if (!r.ok) { ok = false; }
    }
    check('连续 5 次请求正常', ok);

    T.close();
    check('close 后状态复位', T.state.ready === false, T.state.ready);

  } catch (err) {
    check('测试无异常', false, (err && err.stack) || err);
  }
  console.log('-'.repeat(60));
  console.log(`通过 ${pass} / ${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
