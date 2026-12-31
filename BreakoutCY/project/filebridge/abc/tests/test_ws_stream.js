/*
 * WebSocket transport streaming / cancellation contract.
 *
 * The tablet can only use ws://, so the tunnel is the real download path.
 * The old client buffered every binary chunk and then allocated a second
 * full-size buffer at the end (~2x memory), which is the "large file crashes
 * at 100%" report. These tests drive the real wstransport.js against a fake
 * WebSocket and assert that:
 *
 *   - onChunk mode hands chunks over and buffers nothing,
 *   - normal mode still joins the chunks into one ArrayBuffer,
 *   - aborting rejects immediately and later frames are ignored.
 *
 * Run: node test_ws_stream.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}

global.window = global;
global.self = global;

class FakeWS {
    constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        FakeWS.last = this;
        setTimeout(() => {
            this.readyState = 1;
            if (this.onopen) { this.onopen(); }
        }, 0);
    }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; if (this.onclose) { this.onclose({ code: 1000 }); } }
    // Test helpers
    emit(obj) { this.onmessage({ data: JSON.stringify(obj) }); }
    emitBinary(buf) { this.onmessage({ data: buf }); }
}

global.WebSocket = FakeWS;
global.AbortController = class {
    constructor() {
        this.signal = {
            aborted: false,
            _fns: [],
            addEventListener(ev, fn) { this._fns.push(fn); },
        };
    }
    abort() {
        if (this.signal.aborted) { return; }
        this.signal.aborted = true;
        this.signal._fns.forEach(fn => fn());
    }
};

require(path.join(__dirname, '..', 'client-A', 'js', 'wstransport.js'));
const T = global.WH.wsTransport;

function lastId(sock) {
    const payload = JSON.parse(sock.sent[sock.sent.length - 1]);
    return payload.id;
}

function header(id, length, type) {
    return { id, status: 200, binary: true, length, headers: { 'content-type': type || 'application/octet-stream' } };
}

function ab(bytes) {
    return new Uint8Array(bytes).buffer;
}

(async function main() {
    check('transport is exported', !!(T && T.request));

    // ---------------------------------------------------- streaming mode
    const received = [];
    const streamReq = T.request('127.0.0.1', 8070, 'GET', '/api/download', {
        params: { path: 'C:\\big.bin' },
        timeout: 0,
        onProgress: null,
        onChunk: (buf) => { received.push(buf.byteLength); },
    });
    await new Promise(r => setTimeout(r, 5));
    const sock = FakeWS.last;
    let id = lastId(sock);
    sock.emit(header(id, 4, 'application/octet-stream'));
    sock.emitBinary(ab([1, 2]));
    sock.emitBinary(ab([3, 4]));
    sock.emit({ id, end: true });
    const streamRes = await streamReq;
    check('streamed response resolves', !!streamRes && streamRes._streamed === true);
    check('each chunk is handed over exactly once',
        received.length === 2 && received[0] === 2 && received[1] === 2,
        JSON.stringify(received));
    check('streamed mode does not allocate a joined buffer',
        streamRes._buffer === null);
    check('streaming state is cleared after end', T.state.streaming === null &&
        Object.keys(T.state.pending).length === 0);

    // ---------------------------------------------------- buffered mode
    const bufferedReq = T.request('127.0.0.1', 8070, 'GET', '/api/download', {
        params: { path: 'C:\\small.bin' }, timeout: 0,
    });
    await new Promise(r => setTimeout(r, 5));
    id = lastId(FakeWS.last);
    FakeWS.last.emit(header(id, 4));
    FakeWS.last.emitBinary(ab([9, 8]));
    FakeWS.last.emitBinary(ab([7, 6]));
    FakeWS.last.emit({ id, end: true });
    const buf = await bufferedReq;
    const joined = new Uint8Array(await buf.arrayBuffer());
    check('normal mode still joins chunks in order',
        joined.length === 4 && joined[0] === 9 && joined[3] === 6,
        Array.from(joined).join(','));

    // ---------------------------------------------------- cancellation
    const ctrl = new AbortController();
    const cancelled = T.request('127.0.0.1', 8070, 'GET', '/api/download', {
        params: { path: 'C:\\cancel.bin' }, timeout: 0, signal: ctrl.signal,
    });
    await new Promise(r => setTimeout(r, 5));
    id = lastId(FakeWS.last);
    const cSock = FakeWS.last;
    cSock.emit(header(id, 10));
    cSock.emitBinary(ab([1, 2, 3]));
    ctrl.abort();
    let err = null;
    try { await cancelled; } catch (e) { err = e; }
    check('abort rejects the pending request', !!err && err.name === 'AbortError',
        err && err.message);
    check('aborted request is no longer pending', Object.keys(T.state.pending).length === 0);
    // Late frames for the dead id must be ignored, not crash or resolve.
    cSock.emitBinary(ab([4, 5]));
    cSock.emit({ id, end: true });
    check('late frames after abort are ignored', T.state.streaming === null);

    // ------------------------------------------------ per-device sockets
    // A C machine is addressed through B: the device id must ride in the URL,
    // and two devices must not share one socket.
    const devReq = T.request('127.0.0.1', 8070, 'GET', '/api/info', {
        device: '192.168.1.7:8071', timeout: 5000,
    });
    await new Promise(r => setTimeout(r, 5));
    const devSock = FakeWS.last;
    check('device id is sent as a ws query', /[?&]device=192\.168\.1\.7%3A8071/.test(devSock.url),
        devSock.url);
    devSock.emit({ id: lastId(devSock), status: 200, body: btoa('{}'), binary: false });
    await devReq;

    const aReq = T.request('127.0.0.1', 8070, 'GET', '/api/info', {
        device: '10.0.0.2:8071', timeout: 5000,
    });
    await new Promise(r => setTimeout(r, 5));
    const aSock = FakeWS.last;
    check('a second device opens its own socket', aSock !== devSock,
        aSock.url + ' vs ' + devSock.url);
    aSock.emit({ id: lastId(aSock), status: 200, body: btoa('{}'), binary: false });
    await aReq;
    check('B socket and C socket coexist', !!T.connections &&
        Object.keys(T.connections).length >= 3, Object.keys(T.connections || {}).length);

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    process.exit(fail ? 1 : 0);
})();
