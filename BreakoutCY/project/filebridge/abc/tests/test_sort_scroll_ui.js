/*
 * Sorting, local load-time display, scroll-position retention and archive UI
 * wiring. Runs the real app.js against a DOM stub.
 *
 * Run: node test_sort_scroll_ui.js
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, '..', 'client-A');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const previewSrc = fs.readFileSync(path.join(DIR, 'js', 'preview.js'), 'utf8');

let checks = 0, fails = 0;
function check(name, cond, extra) {
    checks++;
    if (cond) { console.log('PASS  ' + name + (extra !== undefined ? '  -- ' + extra : '')); }
    else { fails++; console.log('FAIL  ' + name + '  -- ' + (extra !== undefined ? extra : '')); }
}

function makeEl(tag) {
    const e = {
        tagName: String(tag || 'div').toUpperCase(),
        children: [], _text: '', _html: '', _value: '',
        style: {}, dataset: {}, hidden: false, disabled: false, type: '', files: null,
        checked: false, title: '', scrollTop: 0, scrollHeight: 0, clientHeight: 300,
        offsetHeight: 46, parent: null,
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

const fakeApi = {};
const fakeDB = {
    ROOT: 'root',
    list: async () => [],
    get: async () => ({ id: 'root', type: 'folder', parent: null, name: '本机文件' }),
    pathOf: async () => [{ id: 'root', name: '本机文件' }],
    usage: async () => ({ bytes: 0, files: 0 }),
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
    Pane: { close() { }, kindOf: () => 'other', open() { } },
    fmtSize: n => {
        n = Number(n) || 0;
        if (n < 1024) { return n + ' B'; }
        if (n < 1024 * 1024) { return (n / 1024).toFixed(1) + ' KB'; }
        return (n / 1048576).toFixed(1) + ' MB';
    },
    extOf: n => String(n || '').split('.').pop().toLowerCase(),
    Archive: {
        isArchive: n => /\.(zip|7z)$/i.test(String(n || '')),
        formatOf: n => (/\.(zip|7z)$/i.test(String(n || '')) ? String(n).split('.').pop().toLowerCase() : ''),
    },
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
check('app.js evaluates', !loadErr, loadErr && loadErr.stack);
const App = sandbox.WH.UI;

function rowText(node) {
    let out = node._text || '';
    (node.children || []).forEach(c => { out += ' ' + rowText(c); });
    return out;
}

(async function main() {
    App.cache();
    App.seg = 'local';
    App.devices = [{ id: 'dev:8071', name: 'server-C' }];
    App.device = { id: '', name: 'B 端' };

    /* ------------------------------------------------------------ markup */
    check('sort bar offers type/time/name and asc/desc',
        /id="sortBtn"/.test(html) && /id="sortBar"/.test(html) &&
        /data-sort-key="type"/.test(html) && /data-sort-key="time"/.test(html) &&
        /data-sort-key="name"/.test(html) && /data-sort-dir="asc"/.test(html) &&
        /data-sort-dir="desc"/.test(html));
    check('editor has the paper layer used for line backgrounds',
        /id="editorBody"/.test(html) && /id="editorPaper"/.test(html));
    check('text reader builds the wrapper/tail used for scroll-past-end',
        /text-view-wrap/.test(previewSrc) && /text-view-tail/.test(previewSrc));

    /* ----------------------------------------------------------- sorting */
    const entries = [
        { name: 'b.txt', type: 'file', size: 1, createdAt: 300 },
        { name: 'a.txt', type: 'file', size: 2, createdAt: 100 },
        { name: 'z.zip', type: 'file', size: 3, createdAt: 200 },
        { name: 'folder', type: 'folder', createdAt: 50 },
    ];
    function names(list) { return list.map(e => e.name).join(','); }

    App.sortKey = 'name'; App.sortDir = 'asc';
    check('name ascending keeps folders first',
        names(App.sortEntries(entries)) === 'folder,a.txt,b.txt,z.zip',
        names(App.sortEntries(entries)));
    App.sortDir = 'desc';
    check('name descending reverses files but keeps folders first',
        names(App.sortEntries(entries)) === 'folder,z.zip,b.txt,a.txt',
        names(App.sortEntries(entries)));

    App.sortKey = 'time'; App.sortDir = 'asc';
    check('time ascending uses local createdAt',
        names(App.sortEntries(entries)) === 'folder,a.txt,z.zip,b.txt',
        names(App.sortEntries(entries)));
    App.sortDir = 'desc';
    check('time descending',
        names(App.sortEntries(entries)) === 'folder,b.txt,z.zip,a.txt',
        names(App.sortEntries(entries)));

    App.sortKey = 'type'; App.sortDir = 'asc';
    const typeOrder = names(App.sortEntries(entries));
    check('type ascending groups zip before text and keeps folders first',
        typeOrder === 'folder,z.zip,a.txt,b.txt', typeOrder);

    /* --------------------------------------------- local time display */
    const ts = new Date(2026, 0, 2, 3, 4, 0).getTime();
    const meta = App.metaText({ name: 'a.txt', type: 'file', size: 2048, createdAt: ts });
    check('local file row shows its load (createdAt) time instead of mtime',
        /2026-01-02 03:04/.test(meta) && /2\.0 KB/.test(meta), meta);

    /* ------------------------------------------------- scroll retention */
    App.devices = [{ id: 'dev:8071', name: 'C' }];
    App.device = { id: 'dev:8071', name: 'C' };
    App.scrollPos = {
        'b|dev:8071|C:\\': 120,
        'b|dev:8071|C:\\child': 300,
        'b|dev:8071|C:\\sibling': 50,
        'l|root': 44,
    };
    App.pruneScroll('b|dev:8071|C:\\', ['b|dev:8071|']);
    check('pruneScroll keeps the target/ancestors and drops exited children',
        App.scrollPos['b|dev:8071|C:\\'] === 120 &&
        App.scrollPos['b|dev:8071|C:\\child'] === undefined &&
        App.scrollPos['b|dev:8071|C:\\sibling'] === undefined &&
        App.scrollPos['l|root'] === 44,
        JSON.stringify(App.scrollPos));

    App.scrollPos['b|dev:8071|C:\\child'] = 300;
    App._listKey = 'b|dev:8071|C:\\child';
    App.el.list.scrollTop = 277;
    const detached = App.detachListScroll();
    check('detachListScroll saves the current position before navigation',
        detached.key === 'b|dev:8071|C:\\child' && detached.scroll === 277 &&
        App.scrollPos['b|dev:8071|C:\\child'] === 277 && App._listKey === null);
    App.restoreListScroll('b|dev:8071|C:\\',
        ['b|dev:8071|C:\\']);
    check('restoreListScroll restores the parent position and drops the child',
        App._pendingScroll === 120 &&
        App.scrollPos['b|dev:8071|C:\\child'] === undefined &&
        App._listKey === 'b|dev:8071|C:\\');

    /* ----------------------------------------------- archive UI wiring */
    App.ops = null;
    App.seg = 'local';
    App.showActions({ id: 'n1', name: 'pack.zip', type: 'file', parent: 'root', size: 10 });
    let labels = App.el.actionList.children.map(c => c._html || c._text || '');
    check('local zip row menu offers 解压 and 压缩',
        labels.some(t => /解压…/.test(t)) && labels.some(t => /压缩为 ZIP \/ 7z…/.test(t)),
        labels.join(' | ').slice(0, 200));
    App.showActions({ id: 'n2', name: 'docs', type: 'folder', parent: 'root' });
    labels = App.el.actionList.children.map(c => c._html || c._text || '');
    check('local folder row menu offers 压缩',
        labels.some(t => /压缩为 ZIP \/ 7z…/.test(t)), labels.join(' | ').slice(0, 200));
    check('archive.js is loaded before app.js and exposes extract/compress',
        /js\/archive\.js/.test(html) &&
        /extractLocal/.test(fs.readFileSync(path.join(DIR, 'js', 'archive.js'), 'utf8')) &&
        /compressLocal/.test(fs.readFileSync(path.join(DIR, 'js', 'archive.js'), 'utf8')));
    check('7z wasm is vendored for file:// use',
        fs.existsSync(path.join(DIR, 'vendor', '7zz.umd.js')) &&
        fs.existsSync(path.join(DIR, 'vendor', '7zz.wasm.b64.js')));
    const sevenSrc = fs.readFileSync(path.join(DIR, 'vendor', '7zz.umd.js'), 'utf8');
    check('7z loader is the 7z-wasm 1.1.0 build compatible with older tablet Chrome',
        !/BigInt/.test(sevenSrc) && !/\?\./.test(sevenSrc) && !/\?\?/.test(sevenSrc) &&
        /var SevenZip/.test(sevenSrc) && /7z-wasm 1\.1\.0/.test(sevenSrc));
    const b64Src = fs.readFileSync(path.join(DIR, 'vendor', '7zz.wasm.b64.js'), 'utf8');
    const m = /FB7Z_WASM_BASE64 = "([^"]+)"/.exec(b64Src);
    const wasmHash = m ? crypto.createHash('sha256')
        .update(Buffer.from(m[1], 'base64')).digest('hex') : '';
    check('7z wasm is the 7z-wasm 1.1.0 binary (no WASM i64/BigInt interface)',
        wasmHash === '7dac04d5473387d3d3f738811603f195cbd5081703579007f9d659db95e38f45',
        wasmHash);

    console.log('\n' + checks + ' checks, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
})();
