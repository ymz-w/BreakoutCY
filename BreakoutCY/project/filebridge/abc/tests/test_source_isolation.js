/*
 * Source-isolation + new-feature contract tests.
 *
 * Repro of what the tablet reported:
 *   - the row "..." menu offered 重命名 / 删除 / 移动到 on the read-only
 *     设备存储 tab, where they cannot work;
 *   - the + menu offered 新建/上传 there too;
 *   - importing from that tab repainted the IndexedDB list while the tab
 *     still said 设备存储, so actions failed with "没有这个 indexeddb 键";
 *   - cancelling a download only hid the panel, the file still landed.
 *
 * Also covers the new path-string mode, device favourites and the legacy
 * .doc/.ppt text extraction (real OLE2 fixtures from make_legacy_fixtures.py).
 *
 * Run: node test_source_isolation.js
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const DIR = path.join(__dirname, '..', 'client-A');
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

let checks = 0, fails = 0;
function check(name, cond, extra) {
    checks++;
    if (cond) { console.log('PASS  ' + name + (extra !== undefined ? '  -- ' + extra : '')); }
    else { fails++; console.log('FAIL  ' + name + '  -- ' + (extra !== undefined ? extra : '')); }
}

/* --------------------------------------------------------------- DOM stub */
function makeEl(tag) {
    const e = {
        tagName: String(tag || 'div').toUpperCase(),
        children: [], _text: '', _html: '', _value: '',
        style: {}, dataset: {}, hidden: false, disabled: false, type: '', files: null,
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
        remove() {},
        setAttribute(k, v) { this['attr_' + k] = v; },
        getAttribute(k) { return this['attr_' + k]; },
        addEventListener(t, fn) { (this._ev = this._ev || {})[t] = fn; },
        removeEventListener() {},
        focus() {}, click() {}, blur() {},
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
    addEventListener() {},
    head: makeEl('head'),
    body: makeEl('body'),
    documentElement: makeEl('html'),
};

[
    'connSub', 'segB', 'segLocal', 'segPath', 'banner', 'bannerText', 'bannerBtn',
    'upBtn', 'breadcrumbs', 'searchBtn', 'refreshBtn', 'searchRow', 'searchInput', 'searchClose',
    'list', 'empty', 'favs', 'fab', 'fabMenu', 'fabFolder', 'fabNewFile', 'fabUpload',
    'fabFav', 'fabUnfav', 'pathToggle', 'pathInput',
    'fileInput', 'sheetBackdrop', 'actionSheet', 'actionTitle', 'actionList',
    'settingsSheet', 'setHost', 'setPort', 'setStatus', 'testBtn', 'saveConnectBtn',
    'infoServer', 'infoVersion', 'infoStorage', 'dbRepair', 'clipboardSheet', 'clipText',
    'clipRead', 'clipSend', 'clipCopy', 'clipPaste', 'clipAuto',
    'inputModal', 'inputTitle', 'inputValue', 'inputCancel', 'inputOk',
    'confirmModal', 'confirmTitle', 'confirmText', 'confirmCancel', 'confirmOk',
    'previewModal', 'progressOverlay', 'progressTitle', 'progressBar', 'progressText',
    'downloadPanel', 'dlStats', 'dlName', 'dlBar', 'dlSub', 'dlHide', 'dlCancel', 'toast',
    'clipboardBtn', 'settingsBtn', 'rail', 'railClip', 'workbench', 'explorer',
    'editor', 'tabs', 'editorWelcome', 'editorText', 'editorPath', 'editorMeta',
    'editorArea', 'editorSave', 'editorRevert', 'editorFull', 'editorClose',
    'editorMedia', 'mediaPath', 'mediaMeta', 'mediaBody', 'mediaFull', 'mediaClose',
    'mediaRotate',
].forEach(id => { registry[id] = makeEl('div'); });

// previewModal needs querySelector for the header.
registry.previewModal.querySelector = () => makeEl('div');

const sandbox = {
    window: {}, console, Promise, Date, isNaN, parseInt, parseFloat, String, Number,
    Array, Object, JSON, Math, RegExp, Error, Boolean, Set, Map, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    encodeURIComponent, decodeURIComponent, TextEncoder, TextDecoder,
    Blob, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    File: class File {
        constructor(parts, name, opts) {
            this.name = name;
            this.type = (opts && opts.type) || '';
            this.size = (parts && parts[0] && parts[0].size) || 0;
        }
    },
    navigator: { userAgent: 'node', clipboard: { writeText: () => Promise.resolve() } },
    document: documentStub,
    localStorage: {
        _d: {},
        getItem(k) { return this._d[k] || null; },
        setItem(k, v) { this._d[k] = String(v); },
        removeItem(k) { delete this._d[k]; },
    },
    location: { protocol: 'file:', href: 'file:///sdcard/index.html' },
    XMLHttpRequest: function () {
        this.open = () => {};
        this.send = () => {};
    },
    AbortController: class {
        constructor() { this.signal = { aborted: false, addEventListener() {} }; }
        abort() { this.signal.aborted = true; }
    },
    indexedDB: undefined,
    alert() {}, confirm: () => false,
    requestAnimationFrame: fn => fn(),
};
sandbox.window.WH = sandbox.WH = {};
sandbox.window.document = documentStub;
sandbox.window.localStorage = sandbox.localStorage;
sandbox.window.location = sandbox.location;
sandbox.window.addEventListener = () => {};
sandbox.window.requestAnimationFrame = fn => fn();
sandbox.window.AbortController = sandbox.AbortController;
vm.createContext(sandbox);

let loadErr = null;
try {
    vm.runInContext(read('js/db.js'), sandbox);
    vm.runInContext(read('js/api.js'), sandbox);
    vm.runInContext(read('js/devfs.js'), sandbox);
    vm.runInContext(read('js/preview.js'), sandbox);
    vm.runInContext(read('js/app.js'), sandbox);
} catch (e) { loadErr = e; }

check('all A-side scripts evaluate', !loadErr, loadErr && loadErr.stack);
const WH = sandbox.WH;
const App = WH.UI;
const DB = WH.DB;

/* ------------------------------------------------------------- legacy OLE */
const docBuf = fs.readFileSync(path.join(__dirname, 'test-office', 'sample.doc'));
const pptBuf = fs.readFileSync(path.join(__dirname, 'test-office', 'sample.ppt'));
const LO = WH.LegacyOffice;
check('LegacyOffice parser is exported', !!(LO && LO.readCfb));

const docCfb = LO.readCfb(new Uint8Array(docBuf));
const docText = docCfb ? LO.extractDocText(docCfb) : '';
check('legacy .doc opens as an OLE container', !!docCfb);
check('legacy .doc text is extracted (piece table)',
    /Hello DOC/.test(docText) && /旧版文档/.test(docText),
    JSON.stringify(docText.slice(0, 80)));

const pptCfb = LO.readCfb(new Uint8Array(pptBuf));
const pptText = pptCfb ? LO.extractPptText(pptCfb) : '';
check('legacy .ppt opens as an OLE container', !!pptCfb);
check('legacy .ppt text is extracted (TextCharsAtom)',
    /Slide One Title/.test(pptText) && /第一页/.test(pptText),
    JSON.stringify(pptText.slice(0, 80)));

/* --------------------------------------------------------- viewer mapping */
check('html opens as a page, not as source', WH.Pane.kindOf('a.html', '') === 'html');
check('html no longer counts as a text/editor file',
    App.isTextEntry({ name: 'a.html', type: 'file' }) === false);
check('docx maps to the Word renderer', WH.Pane.kindOf('a.docx', '') === 'docx');
check('pptx maps to the presentation renderer', WH.Pane.kindOf('a.pptx', '') === 'pptx');
check('doc maps to the legacy renderer', WH.Pane.kindOf('a.doc', '') === 'legacy');

/* ---------------------------------------------------------- action menus */
App.seg = 'path';
App.devPath = '/sdcard/DCIM';
App.cache();
App.openSheet = function (name) { this._sheet = name; };
App.closeSheets = function () {};
App.toast = function (text, bad) { this._toast = { text: text, bad: !!bad }; };

const pathFile = { name: 'a.txt', type: 'file', path: '/sdcard/DCIM/a.txt' };
App.showActions(pathFile);
let labels = App.el.actionList.children.map(c => c.innerHTML).join('\n');
check('device file menu offers 预览 + 导入本机',
    /预览/.test(labels) && /导入本机/.test(labels), labels.replace(/<[^>]+>/g, ' '));
check('device file menu has NO 重命名 / 删除 / 移动到',
    !/重命名/.test(labels) && !/删除/.test(labels) && !/移动到/.test(labels));
check('device file menu has NO 上传到 B 端 (wrong backend)',
    !/上传到 B 端/.test(labels));

App.showActions({ name: 'DCIM', type: 'folder', path: '/sdcard/DCIM' });
labels = App.el.actionList.children.map(c => c.innerHTML).join('\n');
check('device folder menu offers 导入本机 / 导入到 B 端',
    /导入本机/.test(labels) && /导入到 B 端/.test(labels));
check('device folder menu has NO rename/delete',
    !/重命名/.test(labels) && !/删除/.test(labels));

App.seg = 'local';
App.el.actionList.children = [];
App.showActions({ name: 'b.txt', type: 'file', id: 'n1', parent: 'root' });
labels = App.el.actionList.children.map(c => c.innerHTML).join('\n');
check('IndexedDB file menu keeps 上传到 B 端 / 重命名 / 删除',
    /上传到 B 端/.test(labels) && /重命名/.test(labels) && /删除/.test(labels));

App.seg = 'b';
App.el.actionList.children = [];
App.showActions({ name: 'c.txt', type: 'file', path: 'C:\\x\\c.txt' });
labels = App.el.actionList.children.map(c => c.innerHTML).join('\n');
check('B-side file menu keeps 下载到本机 / 复制路径',
    /下载到本机/.test(labels) && /复制 B 端路径/.test(labels));
check('B-side file menu has NO upload-to-B action', !/上传到 B 端/.test(labels));

/* ------------------------------------------------------------- + menu */
App.seg = 'path';
App.devPath = '/sdcard/DCIM';
App.updateFabForSeg('path');
check('device + hides 新建文件夹 / 新建文件 / 上传',
    App.el.fabFolder.hidden && App.el.fabNewFile.hidden && App.el.fabUpload.hidden);
check('device + shows 收藏当前目录',
    App.el.fabFav.hidden === false && /收藏当前目录/.test(App.el.fabFav.innerHTML));

App.seg = 'local';
App.updateFabForSeg('local');
check('IndexedDB + keeps create/upload and hides favourites',
    App.el.fabFolder.hidden === false && App.el.fabUpload.hidden === false &&
    App.el.fabFav.hidden === true && App.el.fabUnfav.hidden === true);

App.seg = 'path';
App.devPath = '';
App.updateFabForSeg('path');
check('device root + offers 添加快捷访问 instead of a folder bookmark',
    /添加快捷访问/.test(App.el.fabFav.innerHTML));

/* -------------------------------------- importing must not switch the list */
App.seg = 'path';
App.localParent = 'root';
App.toast = function (text) { this._toast = text; };
let addCalled = false;
const realAdd = DB.addFile;
DB.addFile = async () => { addCalled = true; return {}; };
let loadLocalCalled = false;
const realLoadLocal = App.loadLocal;
App.loadLocal = function () { loadLocalCalled = true; };
App.uploadDeviceFiles([{ name: 'a.bin', size: 2, type: '' }]);check('uploadDeviceFiles refuses on the read-only device tab', !addCalled);
check('...and never repaints the IndexedDB list while on that tab', !loadLocalCalled);
check('...and says why', /只读/.test(String(App._toast || '')), App._toast);
DB.addFile = realAdd;
App.loadLocal = realLoadLocal;

/* ------------------------------------------------------ path string mode */
App.seg = 'path';
App.devPath = '/sdcard/DCIM';
App.el.pathInput.value = '/sdcard/Download/';
let gotPath = null;
App.loadPath = function (p) { gotPath = p; };
App.applyPathInput();
check('typed device path is applied to loadPath()', gotPath === '/sdcard/Download/', gotPath);

App.seg = 'local';
App.localPathText = '/本机文件/照片';
App.togglePathInput(true);
check('path mode shows the IndexedDB path', App.el.pathInput.value === '/本机文件/照片',
    App.el.pathInput.value);
App.togglePathInput(false);
check('path mode restores breadcrumbs', App.el.pathInput.hidden === true &&
    App.el.breadcrumbs.hidden === false);

/* --------------------------------------------------------- favourites */
App.seg = 'path';
App.devPath = '';
sandbox.localStorage.setItem('fb.devFavs', '[]');
App._commitFav('/sdcard/DCIM/');
let favs = App.favsList();
check('favourite is stored', favs.length === 1 && favs[0].path === '/sdcard/DCIM', JSON.stringify(favs));
check('favourite path comparison ignores trailing slash',
    App.isFavPath('/sdcard/DCIM///') === true);
App.renderFavs();
check('favourites render on the device root', App.el.favs.hidden === false &&
    App.el.favs.children.length === 1);
App.devPath = '/sdcard/DCIM';
App.removeCurrentFavorite();
check('removeCurrentFavorite drops it', App.favsList().length === 0);

/* ------------------------------------------------------ download cancel */
App.dlSession = 4;
App.downloadQueue = [{ entry: { name: 'x' }, session: 4 }];
App.downloadTotal = 3;
let aborted = false;
App.dlAbort = { abort() { aborted = true; } };
App.toast = function () {};
App.cancelDownloads();
check('cancel drops queued downloads', App.downloadQueue.length === 0);
check('cancel aborts the in-flight transfer', aborted === true);
check('cancel invalidates the current session', App.dlSession === 5);

/* ------------------------------------------------------ part-based blob */
const joined = DB.blobOf({ parts: [new Blob(['ab']), new Blob(['cd'])], mime: 'text/plain' });
check('DB.blobOf joins chunked parts lazily', joined && joined.size === 4, joined && joined.size);

console.log('\n' + checks + ' checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
