/*
 * End-to-end check of the WebSocket tunnel against a REAL PhiraHub.
 *
 * Speaks exactly the protocol ../client-A/js/app/wstransport.js speaks, so it proves the
 * two ends agree - not just that each side is self-consistent.
 *
 * Usage:  node test_ws_e2e.js [host] [port]
 */
'use strict';

const HOST = process.argv[2] || '127.0.0.1';
const PORT = Number(process.argv[3] || 8765);

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -- ' + detail : '')); }
}

const ws = new WebSocket(`ws://${HOST}:${PORT}/ws`);
ws.binaryType = 'arraybuffer';

const pending = new Map();
let seq = 0;
let streaming = null;

ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') {
    const entry = pending.get(streaming);
    if (entry) { entry.chunks.push(Buffer.from(ev.data)); }
    return;
  }
  const msg = JSON.parse(ev.data);
  const entry = pending.get(msg.id);
  if (!entry) { return; }
  if (msg.error) { pending.delete(msg.id); entry.reject(new Error(msg.error)); return; }
  if (msg.binary) { entry.head = msg; entry.chunks = []; streaming = msg.id; return; }
  if (msg.end && entry.chunks) {
    streaming = null;
    pending.delete(msg.id);
    entry.resolve({ status: entry.head.status, headers: entry.head.headers, body: Buffer.concat(entry.chunks) });
    return;
  }
  pending.delete(msg.id);
  entry.resolve({ status: msg.status, headers: msg.headers || {}, body: Buffer.from(msg.body || '', 'base64') });
};

function request(method, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, timeoutMs || 30000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
      chunks: null, head: null,
    });
    ws.send(JSON.stringify({ id, method, path }));
  });
}

ws.onopen = async () => {
  console.log('='.repeat(60));
  console.log(`WebSocket 隧道端到端测试  ws://${HOST}:${PORT}/ws`);
  console.log('='.repeat(60));

  try {
    // 1. health
    let r = await request('GET', '/api/health');
    check('握手并连通', ws.readyState === 1, 'readyState=' + ws.readyState);
    check('/api/health 返回 200', r.status === 200, r.status);
    let info = null;
    try { info = JSON.parse(r.body.toString('utf8')); } catch (e) { /* ignore */ }
    check('健康检查是 PhiraHub', info && info.ok === true && info.name === 'PhiraHub', JSON.stringify(info));

    // 2. chart list (JSON, from upstream or cache)
    r = await request('GET', '/api/chart?page=1&pageNum=2');
    check('曲谱列表状态 2xx', r.status >= 200 && r.status < 300, r.status);
    let list = null;
    try { list = JSON.parse(r.body.toString('utf8')); } catch (e) { /* ignore */ }
    check('曲谱列表含 results 数组', list && Array.isArray(list.results), JSON.stringify(list).slice(0, 160));

    // 3. binary image through the tunnel (the cover path)
    let imgUrl = null;
    if (list && list.results && list.results[0] && list.results[0].illustration) {
      imgUrl = list.results[0].illustration;
    }
    if (imgUrl) {
      r = await request('GET', '/api/img?url=' + encodeURIComponent(imgUrl + '.thumbnail'), 60000);
      check('/api/img 返回 2xx', r.status >= 200 && r.status < 300, r.status);
      check('/api/img 有实际字节', r.body.length > 200, r.body.length);
      const sig = r.body.slice(0, 2);
      const isImg = (sig[0] === 0xFF && sig[1] === 0xD8) || (sig[0] === 0x89 && sig[1] === 0x50) ||
                    (sig[0] === 0x47 && sig[1] === 0x49) || (sig[0] === 0x52 && sig[1] === 0x49);
      check('/api/img 是图片数据', isImg, sig.toString('hex'));
    } else {
      check('/api/img 跳过（列表无封面）', true);
    }

    // 4. chart detail
    if (list && list.results && list.results[0]) {
      const cid = list.results[0].id;
      r = await request('GET', '/api/chart/' + cid);
      check('曲谱详情状态 2xx', r.status >= 200 && r.status < 300, r.status);
    } else {
      check('曲谱详情跳过', true);
    }

    // 5. 404 handling
    r = await request('GET', '/api/definitely-not-here');
    check('未知路径返回 404', r.status === 404, r.status);

    // 6. large body over binary frames
    if (imgUrl) {
      r = await request('GET', '/api/file?url=' + encodeURIComponent(imgUrl), 90000);
      check('曲谱包/文件请求已响应', r.status > 0, r.status);
    } else {
      check('大文件跳过', true);
    }

    // 7. connection still healthy afterwards
    r = await request('GET', '/api/health');
    check('多次请求后连接仍可用', r.status === 200, r.status);

  } catch (err) {
    check('测试过程无异常', false, err && err.message);
  }

  console.log('-'.repeat(60));
  console.log(`通过 ${pass} / ${pass + fail}`);
  try { ws.close(); } catch (e) { /* ignore */ }
  process.exit(fail ? 1 : 0);
};

ws.onerror = (e) => {
  console.log('WebSocket 连接失败: ' + (e && e.message ? e.message : 'error'));
  console.log('请确认 PhiraHub 已在 ' + HOST + ':' + PORT + ' 运行。');
  process.exit(1);
};

setTimeout(() => {
  console.log('总超时，退出');
  process.exit(1);
}, 180000);
