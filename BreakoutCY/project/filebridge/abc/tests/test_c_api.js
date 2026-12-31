/*
 * A-stack end-to-end: real wstransport.js + api.js against live B and C.
 *
 * Spawns a B and a C server on ephemeral-ish local ports, registers C at B
 * (the same call the device sheet makes), then drives the real A API:
 *
 *   API.setDevice(cid) -> info/list/read/download/open/clipboard all land on C
 *
 * Run: node test_c_api.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const PC_B = path.join(__dirname, '..', 'server-B');
const A_JS = path.join(__dirname, '..', 'client-A', 'js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
    if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitInfo(port) {
    for (let i = 0; i < 80; i++) {
        try {
            const res = await fetch('http://127.0.0.1:' + port + '/api/info');
            if (res.ok) { return await res.json(); }
        } catch (e) { /* not up yet */ }
        await sleep(100);
    }
    throw new Error('server on ' + port + ' did not start');
}

function startNode(role, port, name, tmp) {
    const cfg = path.join(tmp, role + '.json');
    fs.writeFileSync(cfg, JSON.stringify({
        listen_host: '127.0.0.1', listen_port: port, allow_delete: true,
        allow_open: true, device_name: name, role: role, open_dry_run: true,
    }));
    return spawn('python', ['FileBridge-Server.pyw'], {
        cwd: PC_B,
        stdio: 'ignore',
        env: Object.assign({}, process.env, {
            FB_CONFIG: cfg,
            FB_PORT: String(port),
            FB_LOG: path.join(tmp, role + '.log'),
            FB_STATUS: path.join(tmp, role + '.status.json'),
            FB_DEVICES: path.join(tmp, role + '-devices.json'),
        }),
    });
}

(async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-capi-'));
    const bport = 18080, cport = 18081;
    const bdir = path.join(tmp, 'b-dir');
    const cdir = path.join(tmp, 'c-dir');
    fs.mkdirSync(bdir); fs.mkdirSync(cdir);
    fs.writeFileSync(path.join(cdir, 'c.txt'), 'C says hi');
    fs.writeFileSync(path.join(cdir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
    fs.writeFileSync(path.join(bdir, 'to-c.txt'), 'transfer me');

    let bp = null, cp = null;
    try {
        cp = startNode('c', cport, 'CAPIC', tmp);
        bp = startNode('b', bport, 'CAPIB', tmp);
        const binfo = await waitInfo(bport);
        const cinfo = await waitInfo(cport);
        check('B and C both report version 2.0',
            binfo.version === '2.0' && cinfo.version === '2.0',
            binfo.version + '/' + cinfo.version);
        check('C identifies itself by name', cinfo.device_name === 'CAPIC', cinfo.device_name);

        const add = await (await fetch('http://127.0.0.1:' + bport + '/api/c/add', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ host: '127.0.0.1', port: cport, name: 'CAPIC' }),
        })).json();
        const cid = (add.device || {}).id;
        check('B registers C', add.ok === true && cid === '127.0.0.1:' + cport, cid);

        // ---- load the REAL A modules
        const sandbox = {
            console, Promise, Date, JSON, Math, Object, Array, String, Number,
            Error, RegExp, Boolean, Set, Map, Symbol, isNaN, parseInt, parseFloat,
            setTimeout, clearTimeout, setInterval, clearInterval,
            encodeURIComponent, decodeURIComponent,
            TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Blob,
            atob: s => Buffer.from(s, 'base64').toString('binary'),
            btoa: s => Buffer.from(s, 'binary').toString('base64'),
            WebSocket, fetch, AbortController,
            XMLHttpRequest: undefined,
            URL: { createObjectURL: () => 'blob:x', revokeObjectURL() { } },
        };
        sandbox.window = sandbox;
        sandbox.WH = {};
        vm.createContext(sandbox);
        vm.runInContext(fs.readFileSync(path.join(A_JS, 'wstransport.js'), 'utf8'), sandbox);
        vm.runInContext(fs.readFileSync(path.join(A_JS, 'api.js'), 'utf8'), sandbox);
        const API = sandbox.WH.Api;
        check('A api.js loaded', !!(API && API.setDevice && API.openPath));

        API.setBase('127.0.0.1', bport);

        // ---- B itself
        const bList = await API.list(bdir);
        check('A can list B', bList.ok === true, bList.path);

        // ---- switch to C
        API.setDevice(cid);
        const info = await API.info();
        check('A info() follows the C device', info.device_name === 'CAPIC', info.device_name);

        const listing = await API.list(cdir);
        const names = (listing.entries || []).map(e => e.name);
        check('A lists C through B', names.indexOf('c.txt') !== -1 && names.indexOf('big.bin') !== -1,
            names.join(','));
        check('A sees C path strings', String(listing.path) === cdir, listing.path);

        const stat = await API.stat(path.join(cdir, 'c.txt'));
        check('A stat() on C', stat.type === 'file' && stat.size === 9, stat.size);

        // ---- download 2MB through the proxy with the streaming API
        const parts = [];
        let bytes = 0;
        const meta = await API.downloadStream(path.join(cdir, 'big.bin'), null, function (buf) {
            bytes += buf.byteLength;
            parts.push(new Blob([buf]));
        });
        check('A downloads a big C file through B',
            meta && bytes === 2 * 1024 * 1024, bytes + ' bytes');

        // ---- read text
        const read = await API.readText(path.join(cdir, 'c.txt'));
        check('A reads C text', read.text === 'C says hi', read.text);

        // ---- native open on C (dry-run)
        const opened = await API.openPath(path.join(cdir, 'c.txt'));
        check('A asks C to open a file', opened.ok === true && opened.dry_run === true,
            JSON.stringify(opened));

        // ---- clipboard targets C
        const clip = await API.clipboardGet();
        check('A clipboard call reaches C', clip.ok === true && typeof clip.text === 'string');

        // ---- upload to C
        const up = await API.upload(cdir, new Blob(['from A']), 'a-up.txt', null, false);
        check('A uploads to C through B', up.ok === true);
        const upStat = await API.stat(path.join(cdir, 'a-up.txt'));
        check('uploaded file exists on C', upStat.size === 6, upStat.size);

        // ---- transfer through B
        const job = await API.transfer({
            from: 'b', to: 'c', toId: cid,
            paths: [path.join(bdir, 'to-c.txt')], toDir: cdir,
        });
        check('A submits a B->C transfer', job.ok === true && job.job && job.job.id);
        let state = job.job;
        for (let i = 0; i < 40; i++) {
            const st = await API.transferStatus(state.id);
            state = st.job;
            if (state.state !== 'queued' && state.state !== 'running') { break; }
            await sleep(100);
        }
        check('B->C transfer finished', state.state === 'done' && state.failed === 0,
            state.state + ' ' + (state.error || ''));
        check('B->C file exists on C',
            fs.readFileSync(path.join(cdir, 'to-c.txt'), 'utf8') === 'transfer me');
    } catch (e) {
        check('test run completed without exception', false, e && e.stack);
    } finally {
        for (const p of [bp, cp]) {
            if (p) { try { p.kill(); } catch (e) { /* ignore */ } }
        }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    process.exit(fail ? 1 : 0);
})();
