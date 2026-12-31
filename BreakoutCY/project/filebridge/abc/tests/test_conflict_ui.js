/*
 * Verify the name-clash UI: rename refusal + import conflict prompt.
 *
 * Requirements from the user:
 *   - renaming onto a sibling name must FAIL and SAY SO
 *   - importing a duplicate must offer 覆盖 / 自动重命名 (like the delete
 *     confirmation), and must NOT use a popup dialog
 *
 * Runs the REAL app.js against a DOM stub.
 *
 * Run:  node test_conflict_ui.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'client-A');

let pass = 0, fail = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; failed.push(name); console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}

// ------------------------------------------------------------- DOM stub
function makeEl(tag) {
    const node = {
        tagName: tag, className: '', textContent: '', innerHTML: '', hidden: false,
        type: '', title: '', value: '', disabled: false, style: {}, children: [],
        firstChild: null, scrollTop: 0, parent: null,
        // `parent` must be recorded, otherwise remove() cannot unlink the node
        // and "the bar disappeared" would look like a product failure.
        appendChild(c) { c.parent = node; this.children.push(c); this.firstChild = this.children[0]; return c; },
        insertBefore(c) { c.parent = node; this.children.unshift(c); this.firstChild = this.children[0]; return c; },
        remove() {
            const p = node.parent;
            if (p && p.children) {
                const i = p.children.indexOf(node);
                if (i >= 0) { p.children.splice(i, 1); }
                p.firstChild = p.children[0] || null;
            }
            node.parent = null;
            node.removed = true;
        },
        querySelector(sel) {
            return findAll(node, sel)[0] || null;
        },
        setAttribute() {}, getAttribute() { return null; },
        addEventListener(k, f) { (node._l = node._l || {})[k] = (node._l[k] || []).concat(f); },
        closest() { return null; }, focus() {}, select() {}, setSelectionRange() {},
        classList: {
            _s: {},
            add(c) { this._s[c] = true; }, remove(c) { delete this._s[c]; },
            toggle(c, on) { if (on === undefined) { this._s[c] = !this._s[c]; } else if (on) { this._s[c] = true; } else { delete this._s[c]; } },
            contains(c) { return !!this._s[c]; },
        },
    };
    return node;
}

// Very small selector matcher: enough for ".row-ops.conflict", "button", ".ops-msg".
function matches(node, sel) {
    const parts = sel.trim().split(/(?=[.#])/).filter(Boolean);
    return parts.every((p) => {
        if (p[0] === '.') { return String(node.className || '').split(/\s+/).includes(p.slice(1)); }
        if (p[0] === '#') { return node.id === p.slice(1); }
        return node.tagName === p;
    });
}
function findAll(root, sel) {
    const out = [];
    (function walk(n) {
        (n.children || []).forEach((c) => { if (matches(c, sel)) { out.push(c); } walk(c); });
    })(root);
    return out;
}

const listEl = makeEl('div');
global.document = {
    createElement: makeEl,
    getElementById: (id) => (id === 'list' ? listEl : makeEl('div')),
    querySelector: () => null,
    addEventListener() {},
    head: { appendChild() {} },
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
};
global.window = {
    addEventListener() {}, AbortController: null, innerWidth: 412,
    WH: { Api: {}, DB: { ROOT: 'root' }, Preview: {}, fmtSize: () => '', extOf: () => '' },
    localStorage: { getItem: () => null, setItem() {} },
};
global.requestAnimationFrame = (f) => setTimeout(f, 0);

// ------------------------------------------------------------ DB / API stubs
const DB = global.window.WH.DB;
let localItems = [
    { id: 'root', parent: null, name: '本机文件', type: 'folder' },
    { id: 'f1', parent: 'root', name: 'dup.txt', type: 'file' },
];
DB.list = async (parent) => localItems.filter((n) => n.parent === parent);
DB.get = async (id) => localItems.find((n) => n.id === id) || null;
DB.uniqueName = async (parent, name) => {
    const items = await DB.list(parent);
    const taken = new Set(items.map((i) => i.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) { return name; }
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 1; i < 999; i++) {
        const c = `${stem} (${i})${ext}`;
        if (!taken.has(c.toLowerCase())) { return c; }
    }
    return name;
};
DB.addFile = async (parent, name, blob, mime) => {
    const node = { id: 'n' + Math.random().toString(36).slice(2, 8), parent, name, type: 'file', blob, mime };
    localItems.push(node);
    return node;
};
DB.updateBlob = async (id, blob, mime) => {
    const n = localItems.find((x) => x.id === id);
    if (n) { n.blob = blob; n.mime = mime; }
    return n;
};

const API = global.window.WH.Api;
API.list = async () => ({
    path: 'D:\\work',
    entries: [
        { name: 'dup.txt', path: 'D:\\work\\dup.txt', type: 'file' },
        { name: 'other.txt', path: 'D:\\work\\other.txt', type: 'file' },
    ],
});
const uploadCalls = [];
API.upload = async (dir, blob, name, onProgress, overwrite) => {
    uploadCalls.push({ dir, name, overwrite });
    return { ok: true, name };
};

// Load the real app.js.
const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
let bootError = null;
try {
    new Function('window', 'document', 'requestAnimationFrame', appSrc)
        .call(global, global.window, global.document, global.requestAnimationFrame);
} catch (e) { bootError = e; }
check('app.js evaluates', !bootError, bootError && bootError.message);

const App = global.window.WH.UI;
App.seg = 'b';
App.bPath = 'D:\\work';
App.el = App.el || {};
App.el.list = listEl;
App.el.empty = makeEl('div');
// These are touched by toast() / showProgress() / hideProgress(); without them
// the stub throws before the code under test ever reaches API.upload.
App.el.toast = makeEl('div');
App.el.progressOverlay = makeEl('div');
App.el.progressTitle = makeEl('div');
App.el.progressBar = makeEl('div');
App.el.progressText = makeEl('div');
// Keep the real toast() but make it observable.
const toasts = [];
const realToast = App.toast.bind(App);
App.toast = function (msg, isErr) { toasts.push(String(msg)); return realToast(msg, isErr); };

function clickButton(bar, label) {
    const btn = (bar.children || []).find(
        (c) => c.tagName === 'button' &&
            String(c.textContent).indexOf(label) !== -1);
    if (!btn) {
        throw new Error('no button matching "' + label + '" in ['
            + (bar.children || []).map((c) => c.tagName + ':' + c.textContent).join(' | ') + ']');
    }
    const handlers = (btn._l && btn._l.click) || [];
    if (!handlers.length) {
        throw new Error('button "' + btn.textContent + '" has no click handler');
    }
    handlers.forEach((h) => h({ stopPropagation() {} }));
    return btn;
}

(async function main() {
    // ------------------------------------------------ rename clash (B side)
    const bEntry = { name: 'other.txt', path: 'D:\\work\\other.txt', type: 'file' };
    const clash = await App.siblingNameClash(bEntry, 'dup.txt');
    check('B side: sibling clash detected', clash === 'dup.txt', String(clash));
    const noClash = await App.siblingNameClash(bEntry, 'brand-new.txt');
    check('B side: free name reports no clash', noClash === null, String(noClash));
    check('B side: clash check is case-insensitive',
        (await App.siblingNameClash(bEntry, 'DUP.TXT')) === 'dup.txt');
    check('B side: renaming to its own name is not a clash',
        (await App.siblingNameClash(bEntry, 'other.txt')) === null);

    // --------------------------------------------- rename clash (local)
    App.seg = 'local';
    App.localParent = 'root';
    const lEntry = { id: 'f1', parent: 'root', name: 'dup.txt', type: 'file' };
    const localClash = await App.siblingNameClash(lEntry, 'dup.txt');
    check('local: renaming onto itself is not a clash', localClash === null,
        String(localClash));
    localItems.push({ id: 'f2', parent: 'root', name: 'taken.txt', type: 'file' });
    check('local: sibling clash detected',
        (await App.siblingNameClash(lEntry, 'taken.txt')) === 'taken.txt');

    // ------------------------------------------- the rename failure message
    App.seg = 'b';
    const opsBar = makeEl('div');
    await App.doRename(bEntry, 'dup.txt', opsBar);
    const msg = findAll(opsBar, '.ops-msg')[0];
    check('rename clash DOES report in place', !!msg,
        opsBar.children.map((c) => c.textContent).join(' | '));
    if (msg) {
        check('rename message names the conflicting file',
            String(msg.textContent).includes('dup.txt'), msg.textContent);
        check('rename message says it failed',
            String(msg.textContent).includes('重命名失败'), msg.textContent);
    }

    // ------------------------------------------------ conflict prompt (B)
    App.el.list = makeEl('div');
    listEl.children.length = 0;
    const p = App.resolveUploadConflict('D:\\work', { size: 1 }, 'dup.txt');
    await new Promise((r) => setTimeout(r, 10));

    const conflictBar = App.el.list.querySelector('.row-ops.conflict');
    check('conflict prompt is INLINE (no modal)', !!conflictBar);
    check('conflict bar is not a popup element',
        !/modal/i.test(String(conflictBar && conflictBar.className)),
        conflictBar && conflictBar.className);

    if (conflictBar) {
        const labels = conflictBar.children
            .filter((c) => c.tagName === 'button').map((c) => c.textContent);
        check('offers 覆盖', labels.some((l) => l.includes('覆盖')), labels.join(' | '));
        check('offers 自动重命名', labels.some((l) => l.includes('自动重命名')), labels.join(' | '));
        check('offers 取消', labels.some((l) => l.includes('取消')), labels.join(' | '));
        check('message names the file',
            String((conflictBar.children[0] || {}).textContent).includes('dup.txt'));

        // ---- "自动重命名" uploads under a free name, without overwrite
        uploadCalls.length = 0;
        clickButton(conflictBar, '自动重命名');
        await new Promise((r) => setTimeout(r, 30));
        check('auto-rename uploaded once', uploadCalls.length === 1, JSON.stringify(uploadCalls));
        if (uploadCalls[0]) {
            check('auto-rename picked a free name',
                uploadCalls[0].name === 'dup (1).txt', uploadCalls[0].name);
            check('auto-rename did NOT overwrite', uploadCalls[0].overwrite === false);
        }
        check('auto-rename resolved the promise',
            await Promise.race([p, Promise.resolve('pending')]) !== 'pending');
    }

    // ------------------------------------------------- overwrite path (B)
    App.el.list = makeEl('div');
    const p2 = App.resolveUploadConflict('D:\\work', { size: 2 }, 'dup.txt');
    await new Promise((r) => setTimeout(r, 10));
    const bar2 = App.el.list.querySelector('.row-ops.conflict');
    uploadCalls.length = 0;
    if (bar2) {
        clickButton(bar2, '覆盖');
        await new Promise((r) => setTimeout(r, 30));
        check('overwrite uploaded once', uploadCalls.length === 1, JSON.stringify(uploadCalls));
        check('overwrite passed overwrite=true',
            uploadCalls[0] && uploadCalls[0].overwrite === true);
        check('overwrite kept the original name',
            uploadCalls[0] && uploadCalls[0].name === 'dup.txt');
    }
    await p2;

    // ------------------------------------------------ cancel path (B)
    App.el.list = makeEl('div');
    const p3 = App.resolveUploadConflict('D:\\work', { size: 3 }, 'dup.txt');
    await new Promise((r) => setTimeout(r, 10));
    const bar3 = App.el.list.querySelector('.row-ops.conflict');
    uploadCalls.length = 0;
    if (bar3) {
        clickButton(bar3, '取消');
        await new Promise((r) => setTimeout(r, 20));
        check('cancel uploaded nothing', uploadCalls.length === 0, JSON.stringify(uploadCalls));
        check('cancel bar removed itself', !App.el.list.querySelector('.row-ops.conflict'));
    }
    check('cancel resolved false', (await p3) === false);

    // ------------------------------------------- conflict prompt (local)
    App.seg = 'local';
    App.localParent = 'root';
    App.el.list = makeEl('div');
    const p4 = App.resolveLocalImportConflict({ name: 'dup.txt', size: 9, type: 'text/plain' });
    await new Promise((r) => setTimeout(r, 10));
    const bar4 = App.el.list.querySelector('.row-ops.conflict');
    check('local conflict prompt is inline too', !!bar4);
    if (bar4) {
        const before = localItems.length;
        clickButton(bar4, '自动重命名');
        await new Promise((r) => setTimeout(r, 30));
        const added = localItems.slice(before);
        check('local auto-rename added exactly one node', added.length === 1,
            JSON.stringify(added.map((n) => n.name)));
        check('local auto-rename used a free name',
            added[0] && added[0].name !== 'dup.txt' && /dup \(1\)/.test(added[0].name),
            added[0] && added[0].name);
        check('local auto-rename did not clobber the original',
            localItems.some((n) => n.name === 'dup.txt'));
    }
    await p4;

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    if (failed.length) { console.log('failed: ' + failed.join(' | ')); }
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.log('FATAL: ' + (e && e.stack || e));
    process.exit(1);
});
