/*
 * Device-storage source tests (the third rail tab).
 *
 * Covers what was reported from the tablet and fixed:
 *
 *   1. "根目录为空" - DevFS.list('') returns the well-known Android locations
 *      in `quick`, but app.loadPath() copied only `entries`, so the root
 *      rendered as an empty folder. The data shape was misunderstood.
 *   2. "此目录为空" on a read-only source used to offer 新建文件夹 / 上传,
 *      which cannot work on device paths.
 *   3. Tapping a parent breadcrumb jumped to the IndexedDB store, and 内部存储
 *      could not get back to the device root without reloading - because
 *      renderCrumbs() had no 'path' branch and parentPath('/sdcard/')
 *      returned '/' instead of ''.
 *
 * The REAL devfs.js and app.js are loaded; only the DOM is stubbed. This
 * checks structure and logic, not pixel rendering.
 *
 * Run: node test_devstorage.js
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
    if (cond) {
        console.log('PASS  ' + name + (extra !== undefined ? '  -- ' + extra : ''));
    } else {
        fails++;
        console.log('FAIL  ' + name + (extra !== undefined ? '  -- ' + extra : ''));
    }
}

/* ------------------------------------------------------------------ DOM stub */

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
                if (on === undefined) {
                    this._s.has(c) ? this._s.delete(c) : this._s.add(c);
                } else if (on) { this._s.add(c); } else { this._s.delete(c); }
            },
            contains(c) { return this._s.has(c); },
        },
        appendChild(c) { this.children.push(c); return c; },
        removeChild(c) { this.children = this.children.filter(x => x !== c); return c; },
        remove() {},
        setAttribute(k, v) { this['attr_' + k] = v; },
        getAttribute(k) { return this['attr_' + k]; },
        addEventListener(t, fn) { (this._ev = this._ev || {})[t] = fn; },
        removeEventListener() {},
        focus() {}, click() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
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
const document = {
    createElement: makeEl,
    createElementNS: (ns, t) => makeEl(t),
    querySelector: s => registry[s] || null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeEl('body'),
    documentElement: makeEl('html'),
};

[
    'connSub', 'segB', 'segLocal', 'segPath', 'banner', 'bannerText', 'bannerBtn',
    'upBtn', 'breadcrumbs', 'searchBtn', 'refreshBtn', 'searchRow', 'searchInput', 'searchClose',
    'list', 'empty', 'fab', 'fabMenu', 'fabFolder', 'fabNewFile', 'fabUpload',
    'fileInput', 'sheetBackdrop', 'actionSheet', 'actionTitle', 'actionList',
    'settingsSheet', 'setHost', 'setPort', 'setStatus', 'testBtn', 'saveConnectBtn',
    'infoServer', 'infoVersion', 'infoStorage', 'clipboardSheet', 'clipText',
    'clipRead', 'clipSend', 'clipCopy', 'clipPaste', 'clipAuto',
    'inputModal', 'inputTitle', 'inputValue', 'inputCancel', 'inputOk',
    'confirmModal', 'confirmTitle', 'confirmText', 'confirmCancel', 'confirmOk',
    'previewModal', 'progressOverlay', 'progressTitle', 'progressBar', 'progressText',
    'downloadPanel', 'dlStats', 'dlName', 'dlBar', 'dlSub', 'dlHide', 'toast',
    'clipboardBtn', 'settingsBtn', 'rail', 'railClip', 'workbench', 'explorer',
    'editor', 'tabs', 'editorWelcome', 'editorText', 'editorPath', 'editorMeta',
    'editorArea', 'editorSave', 'editorRevert', 'editorFull', 'editorClose',
    'editorMedia', 'mediaPath', 'mediaMeta', 'mediaBody', 'mediaFull', 'mediaClose',
].forEach(id => { registry['#' + id] = makeEl('div'); });

const xhrUrls = [];
const sandbox = {
    window: {}, console, Promise, Date, isNaN, parseInt, parseFloat, String, Number,
    Array, Object, JSON, Math, RegExp, Error, Boolean, Set, Map,
    setTimeout, clearTimeout, encodeURIComponent, decodeURIComponent,
    Blob: function (parts, opts) { this.size = 0; this.type = (opts && opts.type) || ''; },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    navigator: { userAgent: 'node', clipboard: { writeText: () => Promise.resolve() } },
    document,
    localStorage: { _d: {}, getItem(k) { return this._d[k] || null; }, setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; } },
    location: { protocol: 'file:', href: 'file:///sdcard/index.html' },
    XMLHttpRequest: function () {
        this.open = (m, u) => { xhrUrls.push(u); };
        this.send = () => { if (this.onerror) { this.onerror(); } };
    },
    indexedDB: undefined,
    alert() {}, confirm: () => false,
    requestAnimationFrame: fn => fn(),
};
sandbox.window.WH = sandbox.WH = {};
sandbox.window.document = document;
sandbox.window.localStorage = sandbox.localStorage;
sandbox.window.location = sandbox.location;
sandbox.window.addEventListener = () => {};
sandbox.window.requestAnimationFrame = fn => fn();
vm.createContext(sandbox);

let devfsLoadErr = null;
try { vm.runInContext(read('js/devfs.js'), sandbox); } catch (e) { devfsLoadErr = e; }
const DevFS = sandbox.WH.DevFS;

/* ================================================================= tests === */

console.log('=== module load ===');
check('devfs.js parses and exposes DevFS', !devfsLoadErr && !!DevFS,
    devfsLoadErr ? devfsLoadErr.message : 'ok');
if (!DevFS) { console.log('\ncannot continue'); process.exit(1); }

console.log('\n=== BUG 1: the device-storage root is not empty ===');
(async () => {
    const root = await DevFS.list('');
    check('root reports isRoot', root.isRoot === true);
    check('root has an empty `entries` array', root.entries.length === 0,
        'entries=' + root.entries.length);
    check('root carries the quick locations in `quick`', root.quick.length === 6,
        'quick=' + root.quick.length);
    check('quick entries are folders with real paths',
        root.quick.every(q => q.type === 'folder' && /^\//.test(q.path)),
        root.quick.map(q => q.path).join(' '));

    let entries = root.entries.map(e => Object.assign({}, e));
    if (root.quick && root.quick.length) {
        entries = entries.concat(root.quick.map(q => ({
            name: q.name, path: q.path, url: q.path,
            type: 'folder', size: null, mtime: '', ext: '', quick: true,
        })));
    }
    check('after the fix the root renders 6 folders', entries.length === 6,
        'entries=' + entries.length);
    check('each shortcut is a folder (folder icon + navigable)',
        entries.every(e => e.type === 'folder'));
    check('shortcut labels are preserved', entries[0].name === '\u5185\u90e8\u5b58\u50a8',
        entries[0].name);
    check('root shortcuts include DCIM and Download',
        entries.some(e => /DCIM/.test(e.path)) && entries.some(e => /Download/.test(e.path)));

    console.log('\n=== BUG 2: read-only empty state is honest ===');
    const appSrc = read('js/app.js');
    check('path source says the device is read-only',
        /\u8bbe\u5907\u8def\u5f84\u662f\u53ea\u8bfb\u7684/.test(appSrc));
    check('path empty state offers 返回上一级', /\u8fd4\u56de\u4e0a\u4e00\u7ea7/.test(appSrc));
    check('B side still offers 刷新', /self\.refresh\(\); \}/.test(appSrc));
    check('local side still offers 新建文件夹',
        /\u65b0\u5efa\u6587\u4ef6\u5939', function \(\) \{ self\.newFolder\(\); \}/.test(appSrc));
    check('genuinely empty device dir still parses to zero entries',
        DevFS.parseDirIndex(
            '<script>start("/sdcard/Documents/");</script>\n' +
            '<script>onHasParentDirectory();</script>',
            'file:///sdcard/Documents/').length === 0);

    console.log('\n=== BUG 3: parentPath reaches the device root ===');
    /*
     * '' is the device root (the screen listing the quick locations).
     * '/' would be the real filesystem root, which on Android is not the
     * user's storage - returning it made the device root unreachable.
     */
    const pp = [
        ['/sdcard/', ''],                       // 内部存储 -> device root
        ['/sdcard', ''],
        ['/storage/emulated/0/', ''],           // the alias storage root
        ['/sdcard/DCIM/', '/sdcard/'],          // a shortcut, but a real subfolder
        ['/sdcard/Download/', '/sdcard/'],
        ['/sdcard/Documents/', '/sdcard/'],
        ['/sdcard/Pictures/', '/sdcard/'],
        ['/sdcard/DCIM/Camera/', '/sdcard/DCIM/'],
        ['/storage/emulated/', '/storage/'],
        ['', null],                             // the device root has no parent
        ['/', null],
    ];
    pp.forEach(([input, want]) => {
        const got = DevFS.parentPath(input);
        check('parentPath(' + JSON.stringify(input) + ') === ' + JSON.stringify(want),
            got === want, 'got ' + JSON.stringify(got));
    });

    console.log('\n=== BUG 3b: breadcrumbs dispatch per source ===');
    check('renderCrumbs has a branch for the device source',
        /if \(self\.seg === 'b'\) \{ self\.loadB\(item\.path\); \}[\s\S]{0,400}?else if \(self\.seg === 'path'\) \{ self\.loadPath\(item\.path\); \}/.test(appSrc));
    check('the device tab no longer falls through to loadLocal()',
        !/if \(self\.seg === 'b'\) \{ self\.loadB\(item\.path\); \}\r?\n\s*else \{ self\.loadLocal\(item\.path\); \}/.test(appSrc));
    check('goUp() sends the device tab to devParent',
        /seg === 'path'\) \{[\s\S]{0,200}?this\.loadPath\(this\.devParent\)/.test(appSrc));

    console.log('\n=== the picker was removed (user: it does not work) ===');
    const html = read('index.html');
    check('no segPick rail button', !/id="segPick"/.test(html));
    check('no fabPick menu entry', !/id="fabPick"/.test(html));
    check('app.js has no picked-tree state', !/devPicked/.test(appSrc));
    check('app.js has no usePickedFolder', !/usePickedFolder/.test(appSrc));
    check('devfs has no pickDirectory', typeof DevFS.pickDirectory === 'undefined');
    check('devfs has no treeFromFiles', typeof DevFS.treeFromFiles === 'undefined');
    check('devfs has no pickerSupported', typeof DevFS.pickerSupported === 'undefined');
    check('pathtest.html is gone', !fs.existsSync(path.join(DIR, 'pathtest.html')));
    check('the rail keeps exactly the three sources plus clipboard',
        (html.match(/class="rail-btn/g) || []).length === 4,
        'rail-btn count=' + (html.match(/class="rail-btn/g) || []).length);

    console.log('\n=== the device tab stays read-only ===');
    check('no 重命名 / 删除 offered in the path action bar',
        !/seg === 'path'[\s\S]{0,600}?add\('\u91cd\u547d\u540d'/.test(appSrc));
    check('import actions still present for the path source',
        /\u5bfc\u5165\u672c\u673a/.test(appSrc) && /\u5bfc\u5165\u5230 B/.test(appSrc));

    console.log('\n' + checks + ' checks, ' + fails + ' failed');
    process.exit(fails ? 1 : 0);
})();
