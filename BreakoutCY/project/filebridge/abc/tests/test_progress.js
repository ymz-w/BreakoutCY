/*
 * Verify that downloads report REAL incremental progress.
 *
 * The bug: the WebSocket tunnel reported progress once, at the very end, so
 * the bar sat at 0% and then snapped to 100% ("进度条没有用, 只有0和100%").
 *
 * This loads the REAL js/wstransport.js with a fake WebSocket, feeds it the
 * exact frame sequence the B-side server produces (a JSON header frame with
 * `binary:true, length:N`, then binary chunks, then {end:true}), and asserts
 * that the progress callback fired MANY times with rising intermediate values.
 *
 * Run:  node test_progress.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'client-A', 'js', 'wstransport.js');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}

// ------------------------------------------------------------- fake socket
let sock = null;

class FakeWebSocket {
    constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.binaryType = 'blob';
        // The transport assigns onopen/onmessage/onclose as PROPERTIES, so the
        // fake must expose the same shape rather than addEventListener.
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        sock = this;
        // Open on the next tick, after the transport has attached handlers.
        setTimeout(() => {
            this.readyState = 1;
            if (this.onopen) { this.onopen({}); }
        }, 0);
    }
    _emit(type, ev) {
        const fn = this['on' + type];
        if (fn) { fn(ev); }
    }
    send() { /* requests are answered by the test driver */ }
    close() { this.readyState = 3; this._emit('close', {}); }
}

global.window = {
    WebSocket: FakeWebSocket,
    TextEncoder: TextEncoder,
    TextDecoder: TextDecoder,
    WH: {},
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
};
global.WebSocket = FakeWebSocket;
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

// Load the real transport.
eval(fs.readFileSync(SRC, 'utf8'));
const T = global.window.WH.wsTransport;

// ------------------------------------------------------------------ tests
(async function main() {
    check('transport exposes request()', typeof T.request === 'function');
    check('transport reports itself supported', T.isSupported() === true);

    const TOTAL = 5 * 1024 * 1024;      // 5 MB
    const CHUNK = 512 * 1024;           // matches ws_tunnel.py `step`

    const seen = [];
    const buf = new Uint8Array(TOTAL);
    for (let i = 0; i < TOTAL; i++) { buf[i] = i & 0xFF; }

    const promise = T.request('127.0.0.1', 8070, 'GET', '/api/download', {
        params: { path: 'D:\\big.mp4' },
        timeout: 0,
        onProgress: function (loaded, total) { seen.push([loaded, total]); },
    });

    // The client sends its request only after ensureOpen resolves.
    await new Promise((r) => setTimeout(r, 20));
    check('a socket was opened', !!sock, sock && sock.url);

    const id = 1;   // first request id from a fresh transport

    // 1) header frame, exactly like ws_tunnel.py writes for >64KB bodies
    sock._emit('message', { data: JSON.stringify({
        id: id, status: 200,
        headers: { 'content-type': 'video/mp4' },
        binary: true, length: TOTAL,
    }) });

    // 2) binary chunks
    let off = 0;
    while (off < TOTAL) {
        const end = Math.min(off + CHUNK, TOTAL);
        const slice = buf.slice(off, end);
        sock._emit('message', { data: slice.buffer });
        off = end;
    }

    // 3) end marker
    sock._emit('message', { data: JSON.stringify({ id: id, end: true }) });

    const res = await promise;
    check('response resolved', !!res && res.status === 200);
    check('content-type preserved',
        res.headers.get('content-type') === 'video/mp4',
        res.headers.get('content-type'));
    const ab = await res.arrayBuffer();
    check('byte length is exact', ab.byteLength === TOTAL,
        ab.byteLength + ' vs ' + TOTAL);

    // ------------------------------------------------ progress assertions
    console.log('       progress callbacks: ' + seen.length);
    console.log('       samples: ' + seen.slice(0, 4).map((s) => s[0]).join(', ')
        + ' ... ' + seen.slice(-3).map((s) => s[0]).join(', '));

    check('progress fired more than twice (NOT a 0 -> 100 jump)',
        seen.length > 2, 'count=' + seen.length);
    check('first report announces the total (0 / N)',
        seen.length > 0 && seen[0][0] === 0 && seen[0][1] === TOTAL,
        seen.length ? seen[0].join('/') : 'none');

    const loads = seen.map((s) => s[0]);
    const rising = loads.every((v, i) => i === 0 || v >= loads[i - 1]);
    check('progress is monotonically non-decreasing', rising, loads.join(','));

    const intermediate = loads.filter((v) => v > 0 && v < TOTAL);
    check('intermediate values exist (this is what was missing)',
        intermediate.length >= 5, 'intermediate=' + intermediate.length);

    check('final report reaches the total',
        loads[loads.length - 1] === TOTAL, String(loads[loads.length - 1]));

    // The old buggy code produced exactly one callback: (total, total).
    const distinct = new Set(loads).size;
    check('many distinct progress values', distinct >= 5,
        'distinct=' + distinct);

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    process.exit(fail ? 1 : 0);
})().catch(function (e) {
    console.log('FATAL: ' + (e && e.stack || e));
    process.exit(1);
});
