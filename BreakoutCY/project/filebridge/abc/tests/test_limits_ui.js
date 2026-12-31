/*
 * Preview / open limits contract (A-side UI).
 *
 *   - the maximum-open setting is the user-editable `fb.previewMaxMB`;
 *     default is 10 MB, 0 means unlimited;
 *   - text documents are a separate fixed rule: only the first 1 MB is
 *     shown, regardless of that setting (editor, local preview, viewer);
 *   - other formats over the limit are refused with a hint to the setting.
 *
 * Run: node test_limits_ui.js
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const DIR = path.join(__dirname, '..', 'client-A');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const previewSrc = fs.readFileSync(path.join(DIR, 'js', 'preview.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(DIR, 'js', 'app.js'), 'utf8');
const MB = 1024 * 1024;

let checks = 0, fails = 0;
function check(name, cond, extra) {
    checks++;
    if (cond) { console.log('PASS  ' + name + (extra !== undefined ? '  -- ' + extra : '')); }
    else { fails++; console.log('FAIL  ' + name + '  -- ' + (extra !== undefined ? extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------- markup ---- */
const inputTag = (html.match(/<input id="setPreviewMax"[^>]*>/) || [''])[0];
check('settings UI offers the max-open limit input', /id="setPreviewMax"/.test(inputTag));
check('settings input defaults to 10 MB', /value="10"/.test(inputTag), inputTag);
check('settings hint names the default and the fixed 1 MB document rule',
    /默认 10 MB/.test(html) && /文本文档固定只显示前 1 MB/.test(html));
check('old 50 MB / 2 MB hints are gone', !/默认 50 MB/.test(html));
check('HTML viewer no longer silently truncates at 2 MB',
    !/页面超过 2 MB/.test(previewSrc) &&
    !/slice\(0,\s*2 \* 1024 \* 1024\)/.test(previewSrc));
check('settings limit is saved while typing as well as on change',
    /setPreviewMax\.addEventListener\('input'/.test(appSrc));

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

function kindOf(name, mime) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (ext === 'html' || ext === 'htm') { return 'html'; }
    if (['png', 'jpg', 'jpeg', 'gif', 'webp'].indexOf(ext) !== -1) { return 'image'; }
    if (['txt', 'md', 'log', 'json', 'js', 'ts', 'css', 'py'].indexOf(ext) !== -1) { return 'text'; }
    return 'other';
}

const paneOpened = [];
const fakePane = {
    close() { },
    kindOf: kindOf,
    open(body, opts) { paneOpened.push(opts); },
};

let dbNode = null;
const fakeDB = {
    ROOT: 'root',
    list: async () => [],
    get: async () => dbNode,
    blobOf: node => node && node.blob,
    pathOf: async () => [{ name: '本机文件' }],
    usage: async () => ({ bytes: 0, files: 0 }),
};

/* Minimal local IndexedDB node read support for openInEditor. */
class FakeFileReader {
    readAsArrayBuffer(blob) {
        blob.arrayBuffer().then(buf => {
            this.result = buf;
            if (this.onload) { this.onload(); }
        }).catch(err => { if (this.onerror) { this.onerror(err); } });
    }
}

const sandbox = {
    console, Promise, Date, isNaN, parseInt, parseFloat, String, Number,
    Array, Object, JSON, Math, RegExp, Error, Boolean, Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, TextEncoder, TextDecoder,
    Blob, File: class File { constructor(p, n, o) { this.name = n; this.type = (o && o.type) || ''; this.size = 0; } },
    FileReader: FakeFileReader,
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
    Api: {},
    DB: fakeDB,
    Preview: {},
    Pane: fakePane,
    fmtSize: n => {
        n = Number(n) || 0;
        if (n < 1024) { return n + ' B'; }
        if (n < 1024 * 1024) { return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
        return (n / 1048576).toFixed(1) + ' MB';
    },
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
check('app.js evaluates', !loadErr, loadErr && loadErr.stack);

const App = sandbox.WH.UI;
check('WH.UI is exported', !!App);

function rowText(node) {
    let out = node._text || node._html || '';
    (node.children || []).forEach(c => { out += ' ' + rowText(c); });
    return out;
}

(async function main() {
    App.cache();
    App.seg = 'local';

    /* ------------------------------------------------------- default 10 MB */
    check('default max-open limit is 10 MB', App.previewLimitMB() === 10, App.previewLimitMB());
    check('default byte limit is 10 * 1024 * 1024',
        App.previewLimitBytes() === 10 * MB, App.previewLimitBytes());
    check('10 MB exactly is allowed', App.previewSizeOk(10 * MB) === true);
    check('10 MB + 1 is refused', App.previewSizeOk(10 * MB + 1) === false);

    /* --------------------------------------------------- user custom value */
    sandbox.localStorage.setItem('fb.previewMaxMB', '25');
    check('stored custom limit is honoured', App.previewLimitMB() === 25, App.previewLimitMB());
    sandbox.localStorage.setItem('fb.previewMaxMB', '0');
    check('0 means unlimited', App.previewLimitMB() === 0 &&
        App.previewSizeOk(999 * MB) === true, App.previewLimitMB());
    sandbox.localStorage.removeItem('fb.previewMaxMB');

    App.el.setPreviewMax.value = '3';
    App.savePreviewMax();
    check('saving the settings input persists 3 MB',
        sandbox.localStorage.getItem('fb.previewMaxMB') === '3' &&
        App.previewLimitBytes() === 3 * MB,
        sandbox.localStorage.getItem('fb.previewMaxMB'));
    App.el.setPreviewMax.value = '0';
    App.savePreviewMax();
    check('saving 0 in settings persists unlimited',
        sandbox.localStorage.getItem('fb.previewMaxMB') === '0');
    App.el.setPreviewMax.value = 'abc';
    App.savePreviewMax();
    check('invalid input falls back to the saved limit',
        sandbox.localStorage.getItem('fb.previewMaxMB') === '0' &&
        String(App.el.setPreviewMax.value) === '0',
        sandbox.localStorage.getItem('fb.previewMaxMB'));
    sandbox.localStorage.removeItem('fb.previewMaxMB');

    /* ------------------------------------------------- documents are 1 MB */
    check('txt/log are text documents', App.isTextDoc('a.txt') === true &&
        App.isTextDoc('big.log') === true);
    check('docx/html are not text documents',
        App.isTextDoc('a.docx') === false && App.isTextDoc('page.html') === false);

    const big = new Blob([new Uint8Array(2.5 * MB)]);
    const sliced = App._docPreview(big);
    check('a 2.5 MB document is cut to 1 MB',
        sliced.partial === true && sliced.blob.size === MB && sliced.originalSize === 2.5 * MB,
        JSON.stringify({ partial: sliced.partial, size: sliced.blob.size, original: sliced.originalSize }));
    const small = new Blob([new Uint8Array(1000)]);
    const whole = App._docPreview(small);
    check('a small document is not marked partial',
        whole.partial === false && whole.blob.size === 1000);

    /* ------------------------------- text document in the editor: 1 MB cap */
    const text = 'A'.repeat(Math.round(2.5 * MB));
    dbNode = {
        id: 'n1', name: 'big.log', type: 'file', mime: 'text/plain',
        blob: new Blob([text], { type: 'text/plain' }),
        size: text.length, parent: 'root',
    };
    App.openInEditor({ id: 'n1', name: 'big.log', type: 'file', mime: 'text/plain' });
    await sleep(150);
    const editorMeta = String(App.el.editorMeta.textContent);
    const editorLen = String(App.el.editorArea.value).length;
    check('editor shows only the first 1 MB even though the setting is 10 MB',
        editorLen === MB, editorLen);
    check('editor meta says only the first 1.0 MB is shown',
        editorMeta.indexOf('仅显示前 1.0 MB') !== -1, editorMeta);

    /* ------------------------------- text document preview via the viewer */
    paneOpened.length = 0;
    await App.previewLocal({ id: 'n1', name: 'big.log', type: 'file', mime: 'text/plain' });
    check('document preview opens a 1 MB blob, not the whole file',
        paneOpened.length === 1 && paneOpened[0].blob.size === MB &&
        paneOpened[0].partial === true && paneOpened[0].originalSize === text.length,
        paneOpened.length && JSON.stringify({ size: paneOpened[0].blob.size, partial: paneOpened[0].partial }));
    check('viewer header notes the original size and the 1 MB cap',
        /2\.5 MB/.test(App.el.mediaMeta.textContent) &&
        /仅显示前 1\.0 MB/.test(App.el.mediaMeta.textContent), App.el.mediaMeta.textContent);

    /* --------------------------------- document rule ignores the setting */
    sandbox.localStorage.setItem('fb.previewMaxMB', '0');
    paneOpened.length = 0;
    await App.previewLocal({ id: 'n1', name: 'big.log', type: 'file', mime: 'text/plain' });
    check('unlimited setting still caps documents at 1 MB',
        paneOpened.length === 1 && paneOpened[0].blob.size === MB && paneOpened[0].partial === true);
    sandbox.localStorage.setItem('fb.previewMaxMB', '1');
    paneOpened.length = 0;
    await App.previewLocal({ id: 'n1', name: 'big.log', type: 'file', mime: 'text/plain' });
    check('a stricter setting still shows the first 1 MB of a document',
        paneOpened.length === 1 && paneOpened[0].blob.size === MB);
    sandbox.localStorage.removeItem('fb.previewMaxMB');

    /* --------------------------------- other formats use the 10 MB limit */
    paneOpened.length = 0;
    App.el.mediaMeta.textContent = '';
    App.openInViewer({ name: 'huge.png', mime: 'image/png', blob: { size: 11 * MB, type: 'image/png' } });
    const refusedText = rowText(App.el.mediaBody);
    check('an 11 MB image is refused under the 10 MB default',
        paneOpened.length === 0 && /文件超过打开限制/.test(refusedText) &&
        /最大文件打开限制（10 MB）/.test(refusedText), refusedText.slice(0, 120));

    sandbox.localStorage.setItem('fb.previewMaxMB', '20');
    App.openInViewer({ name: 'huge.png', mime: 'image/png', blob: { size: 11 * MB, type: 'image/png' } });
    check('raising the setting to 20 MB lets the 11 MB image open',
        paneOpened.length === 1 && App.el.mediaMeta.textContent.indexOf('11.0 MB') !== -1,
        App.el.mediaMeta.textContent);
    sandbox.localStorage.removeItem('fb.previewMaxMB');

    /* ------------------- remote text document preview reads only 1 MB */
    let readHeadBytes = 0;
    let readTextCalls = 0;
    sandbox.WH.Api.readHead = async (p, bytes) => {
        readHeadBytes = bytes;
        return new ArrayBuffer(bytes);
    };
    sandbox.WH.Api.readText = async () => { readTextCalls++; return { text: '' }; };
    App.connected = true;
    App.seg = 'b';
    App.device = { id: '', name: 'B 端' };
    paneOpened.length = 0;
    await App.previewB({
        name: 'remote.log', type: 'file', path: 'C:\\logs\\remote.log',
        size: 3 * MB, mime: 'text/plain',
    });
    check('remote document preview requests only the first 1 MB via Range',
        readHeadBytes === MB, readHeadBytes);
    check('remote document preview opens a 1 MB partial blob',
        paneOpened.length === 1 && paneOpened[0].blob.size === MB &&
        paneOpened[0].partial === true && paneOpened[0].originalSize === 3 * MB);

    paneOpened.length = 0;
    await App.previewB({
        name: 'empty.txt', type: 'file', path: 'C:\\logs\\empty.txt',
        size: 0, mime: 'text/plain',
    });
    check('empty remote text file still opens (no Range 416 path)',
        readTextCalls === 1 && paneOpened.length === 1 &&
        paneOpened[0].blob.size === 0 && paneOpened[0].partial === false,
        JSON.stringify({ textCalls: readTextCalls, opened: paneOpened.length }));

    console.log('\n' + checks + ' checks, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
})();
