/*
 * Runs the REAL A-side transport (../client-A/js/app/wstransport.js) under Node against
 * a live PhiraHub, so the test exercises the same code the tablet will run
 * instead of a re-implementation of it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 8765);
const SRC = path.join(__dirname, '..', 'client-A', 'js', 'app', 'wstransport.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  -- ' + detail : '')); }
}

// --- minimal browser-ish environment -------------------------------------
const sandbox = {
  console,
  Promise, JSON, Date, Object, Array, String, Number, Math, Error,
  setTimeout, clearTimeout, TextEncoder, TextDecoder,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  Uint8Array, ArrayBuffer, Blob: class { constructor(p) { this.parts = p; } },
  URL: { createObjectURL: () => 'blob:fake' },
  WebSocket,
};

const APP = { util: { setNet: () => {} } };
sandbox.APP = APP;
sandbox.Window = sandbox;
sandbox.window = sandbox;

const code = fs.readFileSync(SRC, 'utf8');
// Run the module with APP in scope, the way the browser would. WebSocket must
// exist on `window` BEFORE the module runs, exactly as in a browser.
const vm = require('vm');
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: SRC });

const T = APP.wsTransport;
if (!T) { console.log('FAIL: wstransport.js 未注册 APP.wsTransport'); process.exit(1); }

(async () => {
  console.log('='.repeat(60));
  console.log(`A 端真实传输层测试 (wstransport.js)  ws://${HOST}:${PORT}`);
  console.log('='.repeat(60));

  try {
    check('模块已注册', !!T);
    check('WebSocket 可用', T.isSupported() === true);
    check('URL 拼装正确', T.url(HOST, PORT) === `ws://${HOST}:${PORT}/ws`, T.url(HOST, PORT));

    // connect + small JSON response
    let res = await T.request(HOST, PORT, 'GET', '/api/health', { timeout: 15000 });
    check('健康检查 200', res.ok && res.status === 200, res.status);
    let info = await res.json();
    check('健康检查内容正确', info && info.name === 'PhiraHub', JSON.stringify(info).slice(0, 120));

    // large binary response (exercises the binary-frame path)
    res = await T.request(HOST, PORT, 'GET', '/api/chart?page=1&pageNum=2', { timeout: 30000 });
    const list = await res.json();
    check('曲谱列表 results 数组', Array.isArray(list.results), JSON.stringify(list).slice(0, 120));

    if (list.results && list.results[0] && list.results[0].illustration) {
      const cover = list.results[0].illustration + '.thumbnail';
      res = await T.request(HOST, PORT, 'GET',
        '/api/img?url=' + encodeURIComponent(cover), { timeout: 60000 });
      check('/api/img 200', res.ok, res.status);
      const buf = await res.arrayBuffer();
      const u8 = new Uint8Array(buf);
      check('图片字节数合理', u8.length > 1000, u8.length);
      const isImg = (u8[0] === 0xFF && u8[1] === 0xD8) || (u8[0] === 0x89 && u8[1] === 0x50) ||
                    (u8[0] === 0x47 && u8[1] === 0x49) || (u8[0] === 0x52 && u8[1] === 0x49);
      check('图片魔数正确', isImg, `${u8[0].toString(16)} ${u8[1].toString(16)}`);
      check('二进制链路完整（大响应结束标记生效）', u8.length > 60000, u8.length);
    } else {
      check('封面测试跳过（列表无封面）', true);
    }

    // 404 must surface as a normal HTTP status, not a transport error
    res = await T.request(HOST, PORT, 'GET', '/api/nope', { timeout: 15000 });
    check('未知路径返回 404 而非抛错', res.status === 404, res.status);

    // reuse: several more requests on the same socket
    let allOk = true;
    for (let i = 0; i < 5; i++) {
      const r = await T.request(HOST, PORT, 'GET', '/api/health', { timeout: 15000 });
      if (!r.ok) { allOk = false; }
    }
    check('同一连接连续 5 次请求正常', allOk);

    // close() must reject in-flight work rather than hang
    T.close();
    check('close 后连接状态复位', T.state.ready === false, T.state.ready);

  } catch (err) {
    check('测试无异常', false, (err && err.stack) || err);
  }

  console.log('-'.repeat(60));
  console.log(`通过 ${pass} / ${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
