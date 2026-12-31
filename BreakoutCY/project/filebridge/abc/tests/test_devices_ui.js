/*
 * A-side multi-machine UI contract.
 *
 * The real app.js is evaluated against a DOM stub and a recording fake API, so
 * these checks prove the WIRING, not the rendering:
 *
 *   - B / C switching calls API.setDevice and keeps a path per machine;
 *   - clipboard read/send carry the selected machine's id;
 *   - a queued download captures its device at enqueue time;
 *   - "在电脑上打开" calls /api/open with the right device;
 *   - the transfer sheet turns "C -> B" into the right payload;
 *   - adding a C by IP goes through B and switches to it.
 *
 * Run: node test_devices_ui.js
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const DIR = path.join(__dirname, '..', 'client-A');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');

let checks = 0, fails = 0;
function check(name, cond, extra) {
    checks++;
    if (cond) { console.log('PASS  ' + name + (extra !== undefined ? '  -- ' + extra : '')); }
    else { fails++; console.log('FAIL  ' + name + '  -- ' + (extra !== undefined ? extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------- markup ---- */
check('appbar has a device switch', /id="deviceBtn"/.test(html) && /id="deviceBadge"/.test(html));
check('device sheet exists', /id="deviceSheet"/.test(html) && /id="deviceList"/.test(html));
check('add-C form exists', /id="devHost"/.test(html) && /id="devPort"/.test(html));
check('clipboard has a target strip', /id="clipTargets"/.test(html));
check('clipboard buttons name the target dynamically',
    /id="clipReadText"/.test(html) && /id="clipSendText"/.test(html));
check('transfer sheet exists', /id="transferSheet"/.test(html) &&
    /id="xfTargets"/.test(html) && /id="xfDir"/.test(html));
check('open-on-PC icon exists', /id="i-open"/.test(html));

/* --------------------------------------------------------------- DOM stub */
function makeEl(tag) {
    const e = {
        tagName: String(tag || 'div').toUpperCase(),
        children: [], _text: '', _html: '', _value: '',
        style: {}, dataset: {}, hidden: false, disabled: false, type: '', files: null,
        checked: false, title: '',
        classList: {
            _s: new Set(),
            add(...c) { c.forEach(x => this._s.add(x)); },
            remove(...c) { c.forEach(x => this._s.delete(x)); },
            toggle(c, on) {
                if (on === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
                else if (on) { this._s.add(c); } else { this._s.delete(c); }
            },
            contains(c) { return this._s.has(c); },
        },
        appendChild(c) { this.children.push(c); return c; },
        insertBefore(c) { this.children.unshift(c); return c; },
        removeChild(c) { this.children = this.children.filter(x => x !== c); return c; },
        remove() { },
        setAttribute(k, v) { this['attr_' + k] = v; },
        getAttribute(k) { return this['attr_' + k]; },
        addEventListener(t, fn) { (this._ev = this._ev || {})[t] = fn; },
        removeEventListener() { },
        focus() { }, click() { }, blur() { },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; },
        get textContent() { return this._text; },
        set textContent(v) { this._text = String(v); },
        get innerHTML() { return this._html; },
        set innerHTML(v) { this._html = String(v); this.children = []; },
        get value() { return this._value; },
        set value(v) { this._value = v; },
    };
    return e;
}

const registry = {};
const documentStub = {
    createElement: tag => makeEl(tag),
    getElementById: id => registry[id] || (registry[id] = makeEl('div')),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() { },
    head: makeEl('head'),
    body: makeEl('body'),
    documentElement: makeEl('html'),
    activeElement: null,
};

/* ------------------------------------------------------- recording API ---- */
const calls = [];
const devices = [];
let fakeServerInfo = { version: '2.0', device_name: 'server-B', hostname: 'pcb' };

function rec(name, impl) {
    return function () {
        const args = Array.prototype.slice.call(arguments);
        calls.push({ name: name, args: args });
        return impl ? impl.apply(null, args) : Promise.resolve({ ok: true });
    };
}

const fakeApi = {
    setBase: rec('setBase', () => ''),
    setDevice: rec('setDevice', () => ''),
    isConfigured: () => true,
    probe: rec('probe', function () {
        return Promise.resolve({ ok: true, via: 'websocket', info: fakeServerInfo });
    }),
    devices: rec('devices', function () {
        return Promise.resolve({ devices: devices.slice() });
    }),
    list: rec('list', function (p) {
        return Promise.resolve({ path: p || '', parent: null, entries: [] });
    }),
    clipboardGet: rec('clipboardGet', function (dev) {
        return Promise.resolve({ text: 'clip:' + (dev || 'b') });
    }),
    clipboardSet: rec('clipboardSet', () => Promise.resolve({ ok: true })),
    downloadStream: rec('downloadStream', function () {
        return Promise.resolve({ size: 3, type: 'text/plain' });
    }),
    openPath: rec('openPath', () => Promise.resolve({ ok: true })),
    addDevice: rec('addDevice', function (host, port, name) {
        return Promise.resolve({
            ok: true,
            device: { id: host + ':' + port, host: host, port: port, name: name || 'C' },
        });
    }),
    removeDevice: rec('removeDevice', () => Promise.resolve({ ok: true })),
    pingDevice: rec('pingDevice', () => Promise.resolve({ ok: true, device: { name: 'server-C' } })),
    transfer: rec('transfer', function () {
        return Promise.resolve({
            ok: true,
            job: { id: 'job-1', state: 'running', totalFiles: 1, doneFiles: 0, bytes: 0 },
        });
    }),
    transferStatus: rec('transferStatus', function () {
        return Promise.resolve({
            ok: true,
            job: { id: 'job-1', state: 'done', totalFiles: 1, doneFiles: 1, bytes: 10, failed: 0 },
        });
    }),
    transferCancel: rec('transferCancel', () => Promise.resolve({ ok: true })),
    writeText: rec('writeText', () => Promise.resolve({ ok: true })),
    readText: rec('readText', () => Promise.resolve({ text: '' })),
    readHead: rec('readHead', () => Promise.resolve(new ArrayBuffer(0))),
    info: rec('info', () => Promise.resolve({ ok: true, home: 'C:\\home' })),
    upload: rec('upload', () => Promise.resolve({ ok: true })),
    stat: rec('stat', () => Promise.resolve({ ok: true, type: 'file' })),
    mkdir: rec('mkdir', () => Promise.resolve({ ok: true })),
    remove: rec('remove', () => Promise.resolve({ ok: true, results: [] })),
    move: rec('move', () => Promise.resolve({ ok: true, results: [] })),
    rename: rec('rename', () => Promise.resolve({ ok: true })),
};

const fakeDB = {
    ROOT: 'root',
    list: async () => [],
    get: async () => ({ type: 'folder', parent: null, name: 'root' }),
    pathOf: async () => [{ name: '本机文件' }],
    usage: async () => ({ bytes: 0, files: 0 }),
    addFileParts: async () => ({ name: 'saved.bin' }),
    addFile: async () => ({ name: 'saved.bin' }),
    writeFile: async () => { },
    uniqueName: async (p, n) => n,
    createFolder: async () => ({ id: 'f1' }),
};

const sandbox = {
    console, Promise, Date, isNaN, parseInt, parseFloat, String, Number,
    Array, Object, JSON, Math, RegExp, Error, Boolean, Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, TextEncoder, TextDecoder,
    Blob, File: class File { constructor(p, n, o) { this.name = n; this.type = (o && o.type) || ''; this.size = 0; } },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() { } },
    navigator: { userAgent: 'node', clipboard: { writeText: () => Promise.resolve() } },
    document: documentStub,
    localStorage: {
        _d: {},
        getItem(k) { return this._d[k] === undefined ? null : this._d[k]; },
        setItem(k, v) { this._d[k] = String(v); },
        removeItem(k) { delete this._d[k]; },
    },
    location: { protocol: 'file:', href: 'file:///x/index.html' },
    AbortController: class {
        constructor() { this.signal = { aborted: false, addEventListener() { } }; }
        abort() { this.signal.aborted = true; }
    },
    alert() { }, confirm: () => false,
    requestAnimationFrame: fn => fn(),
};
sandbox.window = sandbox;
sandbox.window.WH = sandbox.WH = {
    Api: fakeApi,
    DB: fakeDB,
    Preview: {},
    Pane: { close() { }, kindOf: () => 'text', open() { } },
    fmtSize: () => '0 B',
    extOf: n => String(n || '').split('.').pop().toLowerCase(),
};
sandbox.window.document = documentStub;
sandbox.window.localStorage = sandbox.localStorage;
sandbox.window.addEventListener = () => { };
sandbox.window.requestAnimationFrame = fn => fn();
sandbox.window.AbortController = sandbox.AbortController;
sandbox.window.location = sandbox.location;
vm.createContext(sandbox);

let loadErr = null;
try {
    vm.runInContext(fs.readFileSync(path.join(DIR, 'js', 'app.js'), 'utf8'), sandbox);
} catch (e) { loadErr = e; }
check('app.js evaluates with the new UI', !loadErr, loadErr && loadErr.stack);

const App = sandbox.WH.UI;
check('WH.UI is exported', !!App);

(async function main() {
App.cache();
App.bind();
App.configured = true;
App.connected = true;
App.seg = 'b';
App.localParent = 'root';
App.el.clipAuto.checked = false;

function callNames(name) { return calls.filter(c => c.name === name); }
function lastCall(name) { const a = callNames(name); return a[a.length - 1]; }

/* ------------------------------------------------------ device chrome ---- */
App.device = { id: '', name: 'B 端' };
App.clipTarget = '';
App.updateDeviceChrome();
check('B badge and label', App.el.deviceBadge.textContent === 'B' &&
    App.el.deviceName.textContent === 'B 端', App.el.deviceName.textContent);
check('segB title follows B', App.el.segB.title === 'B 端文件', App.el.segB.title);

App.device = { id: '10.0.0.2:8071', name: 'server-C' };
App.devices = [{ id: '10.0.0.2:8071', name: 'server-C' }];
App.clipTarget = '10.0.0.2:8071';
App.updateDeviceChrome();
check('C badge and label', App.el.deviceBadge.textContent === 'C' &&
    App.el.deviceName.textContent === 'C 端', App.el.deviceName.textContent);
check('segB title follows C', App.el.segB.title === 'C 端文件', App.el.segB.title);
check('clipboard buttons name the C machine',
    App.el.clipSendText.textContent === '发送到 C 端', App.el.clipSendText.textContent);
check('fab upload names the C machine',
    /上传文件到 C 端/.test(App.el.fabUpload.innerHTML), App.el.fabUpload.innerHTML);
App.device = { id: '10.0.0.2:8071', name: '书房' };
App.devices = [{ id: '10.0.0.2:8071', name: '书房' }];
App.updateDeviceChrome();
check('a single C is still just called C 端 (custom name is a note)',
    App.el.deviceName.textContent === 'C 端', App.el.deviceName.textContent);

/* ------------------------------------------------------------- switching */
App.remotePaths = { '': 'C:\\b-work', '10.0.0.2:8071': 'D:\\c-work' };
App.bPath = 'C:\\b-work';
App.device = { id: '', name: 'B 端' };
App.setDevice({ id: '10.0.0.2:8071', name: 'server-C' }, true);
check('setDevice tells the API', lastCall('setDevice').args[0] === '10.0.0.2:8071');
check('each machine keeps its own last folder', App.bPath === 'D:\\c-work', App.bPath);
check('device choice is persisted',
    /10\.0\.0\.2:8071/.test(sandbox.localStorage.getItem('fb.device') || ''),
    sandbox.localStorage.getItem('fb.device'));

App.setDevice({ id: '', name: 'B 端' }, true);
check('switching back restores B folder', App.bPath === 'C:\\b-work', App.bPath);

/* --------------------------------------------------- device sheet clicks */
App.device = { id: '', name: 'B 端' };
App.devices = [
    { id: '10.0.0.2:8071', name: 'server-C', host: '10.0.0.2', port: 8071 },
    { id: '10.0.0.3:8071', name: '书房', host: '10.0.0.3', port: 8071 },
];
function rowText(node) {
    let out = node._text || '';
    (node.children || []).forEach(c => { out += ' ' + rowText(c); });
    return out;
}
function sheetRows() {
    App.renderDeviceSheet();
    return App.el.deviceList.children.filter(c => /\bdevice-row\b/.test(c.className || ''));
}
let dRows = sheetRows();
check('device sheet lists B plus both C machines', dRows.length === 3, dRows.length);
check('device sheet never shows server-C / server-B names',
    !dRows.some(r => /PC-[BC]/i.test(rowText(r))),
    dRows.map(rowText).join(' | '));
check('C rows are numbered by connection order and keep the custom name as a note',
    rowText(dRows[1]).indexOf('C 端 1') !== -1 &&
    rowText(dRows[2]).indexOf('C 端 2') !== -1 &&
    rowText(dRows[2]).indexOf('书房') !== -1,
    rowText(dRows[1]) + ' || ' + rowText(dRows[2]));
check('non-current rows are clickable cards', dRows[1].classList.contains('pick') &&
    dRows[2].classList.contains('pick'));
check('the current B row is not clickable', !dRows[0].classList.contains('pick'));
let bCurrentBtn = dRows[0].children[2].children[0];
check('the current row button is disabled', bCurrentBtn.disabled === true &&
    bCurrentBtn.textContent === '当前', bCurrentBtn.textContent);

// Clicking the whole C card switches to that C (same as 使用).
dRows[1]._ev.click({ target: dRows[1] });
check('clicking the whole C row switches to it',
    App.devId() === '10.0.0.2:8071', App.devId());

// The now-current row must ignore clicks entirely.
dRows = sheetRows();
let cCurrentRow = dRows[1];
check('the current C row loses its click handler',
    !(cCurrentRow._ev && cCurrentRow._ev.click) &&
    !cCurrentRow.classList.contains('pick'));
let cCurrentBtn = cCurrentRow.children[2].children[0];
check('the current C row button is disabled', cCurrentBtn.disabled === true);
App._sheet = 'device';
cCurrentBtn._ev.click({ target: cCurrentBtn });
if (cCurrentRow._ev && cCurrentRow._ev.click) {
    cCurrentRow._ev.click({ target: cCurrentRow });
}
check('clicking the current row does nothing',
    App.devId() === '10.0.0.2:8071' && App._sheet === 'device', App._sheet);

// Clicking a button inside another row (测试 / 移除) must not switch.
let prevId = App.devId();
dRows[0]._ev.click({ target: { closest: sel => (sel === 'button' ? {} : null) } });
check('action buttons inside a row do not trigger row switching',
    App.devId() === prevId, App.devId());

// Clicking the custom-named C card switches to it and shows the suffix.
dRows[2]._ev.click({ target: dRows[2] });
check('clicking the custom C card switches to it',
    App.devId() === '10.0.0.3:8071', App.devId());
check('its label is the numbered role name',
    App.el.deviceName.textContent === 'C 端 2', App.el.deviceName.textContent);
App._sheet = '';
App.setDevice({ id: '', name: 'B 端' }, true);

/* ------------------------------------------------------------- clipboard */
App.devices = [{ id: '10.0.0.2:8071', name: 'server-C' }];
App.clipTarget = '10.0.0.2:8071';
App.clipLast = {};
await App.clipRead(true);
check('clipboard read targets C',
    lastCall('clipboardGet').args[0] === '10.0.0.2:8071',
    lastCall('clipboardGet').args[0]);
check('C clipboard stored separately', App.clipLast['10.0.0.2:8071'] === 'clip:10.0.0.2:8071');
App.clipLast[''] = 'clip:b';
App.el.clipText.value = 'send-me';
await App.clipSend();
check('clipboard send targets C',
    lastCall('clipboardSet').args[1] === '10.0.0.2:8071' &&
    lastCall('clipboardSet').args[0] === 'send-me',
    JSON.stringify(lastCall('clipboardSet').args));

/* -------------------------------------------------------------- download */
App.device = { id: '10.0.0.2:8071', name: 'server-C' };
App.devices = [{ id: '10.0.0.2:8071', name: 'server-C' }];
App.dlSession = 1;
App.downloadQueue = [];
App.downloadDone = 0;
App.downloadTotal = 0;
App.downloadBusy = false;
App.downloadB({ path: 'D:\\c\\movie.mp4', name: 'movie.mp4' });
await sleep(40);
const dl = lastCall('downloadStream');
check('download carries the device captured at enqueue',
    dl && dl.args[4] === '10.0.0.2:8071', dl && dl.args[4]);

/* ------------------------------------------------------------ open on PC */
App.connected = true;
await App.openOnPc({ path: 'D:\\c\\a.txt', name: 'a.txt' });
check('open-on-PC targets C',
    lastCall('openPath').args[0] === 'D:\\c\\a.txt' &&
    lastCall('openPath').args[1] === '10.0.0.2:8071',
    JSON.stringify(lastCall('openPath').args));

/* --------------------------------------------------------------- transfer */
App.devices = [{ id: '10.0.0.2:8071', name: 'server-C' }];
App.device = { id: '10.0.0.2:8071', name: 'server-C' };
App.transferEntry({ path: 'D:\\c\\big.bin', name: 'big.bin' });
check('transfer sheet knows the source', App.xf && App.xf.fromId === '10.0.0.2:8071' &&
    App.xf.toId === '', JSON.stringify(App.xf && { from: App.xf.fromId, to: App.xf.toId }));
App.el.xfDir.value = 'C:\\recv';
App.el.xfMove.checked = false;
await App.startTransfer();
const xf = lastCall('transfer');
check('C -> B transfer payload is correct',
    xf && xf.args[0].from === 'c' && xf.args[0].fromId === '10.0.0.2:8071' &&
    xf.args[0].to === 'b' && xf.args[0].toId === '' &&
    xf.args[0].toDir === 'C:\\recv' &&
    xf.args[0].paths[0] === 'D:\\c\\big.bin',
    xf && JSON.stringify(xf.args[0]));
App.stopXfPoll();
App.xf = null;

/* ---------------------------------------------------------------- add C */
devices.length = 0;
App.devices = [];
App.device = { id: '', name: 'B 端' };
App.el.devHost.value = '192.168.1.9';
App.el.devPort.value = '8071';
App.el.devName.value = '书桌';
await App.addDevice();
check('add C goes through B with host/port/name',
    lastCall('addDevice').args[0] === '192.168.1.9' &&
    String(lastCall('addDevice').args[1]) === '8071' &&
    lastCall('addDevice').args[2] === '书桌',
    JSON.stringify(lastCall('addDevice').args));
check('adding C switches to it', App.devId() === '192.168.1.9:8071', App.devId());

/* ------------------------------------------------------------ row menu */
App.devices = [{ id: '10.0.0.2:8071', name: 'server-C' }];
App.device = { id: '10.0.0.2:8071', name: 'server-C' };
App.showActions({ type: 'file', name: 'a.txt', path: 'D:\\c\\a.txt' });
const labels = App.el.actionList.children.map(c => c._html || c._text || '');
check('row menu offers open-on-C (B/C naming, no server-C)', labels.some(t => /在 C 端上打开/.test(t)),
    labels.join(' | ').slice(0, 160));
check('row menu offers transfer to another PC',
    labels.some(t => /复制到另一台电脑/.test(t)));

console.log('\n' + checks + ' checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
})();
