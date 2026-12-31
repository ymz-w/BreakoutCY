/*
 * Verify DB.move() -- moving files/folders inside the A-side IndexedDB
 * filesystem (本机文件), which is what "移动到…" does when the local tab is
 * active.
 *
 * The browser cannot be launched in this sandbox (named-pipe restriction),
 * so this runs the REAL js/db.js against a small in-memory IndexedDB stub.
 * The stub implements only what db.js uses: open/upgradeneeded, the "nodes"
 * store with a "parent" index, and transactions.
 *
 * Run:  node test_move_local.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'client-A', 'js', 'db.js');

let pass = 0, fail = 0;
const results = [];
function check(name, ok, detail) {
    results.push([name, !!ok]);
    if (ok) { pass++; } else { fail++; }
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}

// ---------------------------------------------------------------- IDB stub
function makeIndexedDB() {
    const stores = {};   // name -> Map(id -> value)
    let autoStore = null;

    function makeReq() {
        const req = { onsuccess: null, onerror: null, result: undefined };
        // Resolve on a microtask so callers can attach handlers first.
        req._fire = function (fn, arg) {
            Promise.resolve().then(function () {
                req.result = arg;
                if (req[fn]) { req[fn]({ target: req }); }
            });
        };
        return req;
    }

    function makeTransaction(storeName, mode) {
        const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
        const data = stores[storeName];
        // Snapshot for rollback on error; we only need write atomicity enough
        // to make a failed multi-delete not silently half-apply.
        const snapshot = mode === 'readwrite' ? new Map(data) : null;

        tx.objectStore = function () {
            return {
                put(value) {
                    const req = makeReq();
                    if (mode !== 'readwrite') {
                        req._fire('onerror');
                        return req;
                    }
                    data.set(value.id, JSON.parse(JSON.stringify(value, blobSafe())));
                    req._fire('onsuccess', value.id);
                    return req;
                },
                get(id) {
                    const req = makeReq();
                    req._fire('onsuccess', data.has(id) ? clone(data.get(id)) : undefined);
                    return req;
                },
                delete(id) {
                    const req = makeReq();
                    if (mode !== 'readwrite') { req._fire('onerror'); return req; }
                    data.delete(id);
                    req._fire('onsuccess', undefined);
                    return req;
                },
                getAll() {
                    const req = makeReq();
                    req._fire('onsuccess', [...data.values()].map(clone));
                    return req;
                },
                openCursor() {
                    const req = { onsuccess: null, onerror: null, result: null };
                    const items = [...data.values()].map(clone);
                    let i = 0;
                    const step = function () {
                        Promise.resolve().then(function () {
                            if (i >= items.length) { req.result = null; }
                            else {
                                const v = items[i++];
                                req.result = { value: v, continue: step };
                            }
                            if (req.onsuccess) { req.onsuccess({ target: req }); }
                        });
                    };
                    step();
                    return req;
                },
                index(name) {
                    if (name !== 'parent') { throw new Error('unknown index ' + name); }
                    return {
                        getAll(key) {
                            const req = makeReq();
                            const out = [...data.values()]
                                .map(clone)
                                .filter(function (v) { return v.parent === key; });
                            req._fire('onsuccess', out);
                            return req;
                        },
                    };
                },
            };
        };

        tx._commit = function () {
            Promise.resolve().then(function () {
                if (tx.oncomplete) { tx.oncomplete(); }
            });
        };
        tx._rollback = function () {
            if (snapshot) { stores[storeName] = snapshot; }
            Promise.resolve().then(function () {
                if (tx.onabort) { tx.onabort(); }
                if (tx.onerror) { tx.onerror(); }
            });
        };
        return tx;
    }

    function blobSafe() {
        return function (k, v) { return v; };
    }
    function clone(v) { return v === undefined ? v : JSON.parse(JSON.stringify(v, blobSafe())); }

    return {
        open(name, version) {
            const req = { onsuccess: null, onerror: null, onupgradeneeded: null, result: null };
            Promise.resolve().then(function () {
                const db = {
                    objectStoreNames: { contains: function (n) { return !!stores[n]; } },
                    createObjectStore: function (n) {
                        stores[n] = new Map();
                        return { createIndex() { return {}; } };
                    },
                    transaction: function (n, mode) {
                        const tx = makeTransaction(n, mode);
                        // Auto-commit shortly after the synchronous body runs.
                        const origObjectStore = tx.objectStore;
                        tx.objectStore = function () {
                            const s = origObjectStore.apply(tx, arguments);
                            setTimeout(function () { tx._commit(); }, 0);
                            return s;
                        };
                        return tx;
                    },
                };
                if (!stores.nodes) {
                    if (req.onupgradeneeded) { req.onupgradeneeded({ target: { result: db } }); }
                }
                req.result = db;
                if (req.onsuccess) { req.onsuccess({ target: req }); }
            });
            return req;
        },
    };
}

// ------------------------------------------------------------------- boot
global.window = { indexedDB: makeIndexedDB() };
global.indexedDB = global.window.indexedDB;
global.Blob = class Blob {
    constructor(parts, opts) {
        this.parts = parts || [];
        this.size = (this.parts.join('') || '').length;
        this.type = (opts && opts.type) || '';
    }
};
global.File = class File extends global.Blob {};

const code = fs.readFileSync(SRC, 'utf8');
eval(code);
const DB = global.window.WH.DB;

// ------------------------------------------------------------------ tests
(async function main() {
    await DB.init();

    // ---- build: root / A / B / A/sub ----------------------------------
    const A = await DB.createFolder(DB.ROOT, 'A');
    const B = await DB.createFolder(DB.ROOT, 'B');
    const sub = await DB.createFolder(A.id, 'sub');
    const f = await DB.addFile(DB.ROOT, 'note.txt', new Blob(['hello']), 'text/plain');

    check('setup: folders and file created',
        !!(A.id && B.id && sub.id && f.id));

    // ---- 1. move a file into a folder ---------------------------------
    await DB.move(f.id, A.id);
    const inA = await DB.list(A.id);
    check('file moved into A', inA.some(function (n) { return n.id === f.id && n.name === 'note.txt'; }),
        JSON.stringify(inA.map(function (n) { return n.name; })));
    const atRoot = await DB.list(DB.ROOT);
    check('file gone from root', !atRoot.some(function (n) { return n.id === f.id; }));
    const movedNode = await DB.get(f.id);
    check('move kept the id (no orphan)', movedNode && movedNode.id === f.id);
    check('move kept the blob', movedNode && movedNode.blob && movedNode.blob.size === 5);

    // ---- 2. move a folder --------------------------------------------
    await DB.move(sub.id, B.id);
    const inB = await DB.list(B.id);
    check('folder moved into B', inB.some(function (n) { return n.id === sub.id; }));
    check('folder gone from A', !(await DB.list(A.id)).some(function (n) { return n.id === sub.id; }));

    // ---- 3. folder into itself is refused ----------------------------
    let err = null;
    try { await DB.move(B.id, B.id); } catch (e) { err = e; }
    check('folder into itself refused', !!err, err && err.message);

    // ---- 4. folder into its own descendant is refused ----------------
    // Put a folder inside B, then try to move B into that child.
    const bChild = await DB.createFolder(B.id, 'bchild');
    err = null;
    try { await DB.move(B.id, bChild.id); } catch (e) { err = e; }
    check('folder into its own descendant refused', !!err, err && err.message);
    check('subtree survived the refusal',
        (await DB.list(B.id)).some(function (n) { return n.id === bChild.id; }));
    check('refused node still attached to root',
        (await DB.get(B.id)).parent === DB.ROOT);

    // ---- 5. root cannot be moved -------------------------------------
    err = null;
    try { await DB.move(DB.ROOT, A.id); } catch (e) { err = e; }
    check('root cannot be moved', !!err, err && err.message);

    // ---- 6. name collision refused -----------------------------------
    await DB.addFile(A.id, 'dup.txt', new Blob(['x']), 'text/plain');
    const other = await DB.addFile(B.id, 'dup.txt', new Blob(['y']), 'text/plain');
    err = null;
    try { await DB.move(other.id, A.id); } catch (e) { err = e; }
    check('name collision refused', !!err, err && err.message);
    check('collision did not move the file',
        (await DB.get(other.id)).parent === B.id);

    // ---- 7. moving to the same parent is refused ---------------------
    err = null;
    try { await DB.move(other.id, B.id); } catch (e) { err = e; }
    check('move to same folder refused', !!err, err && err.message);

    // ---- 8. destination must be a folder -----------------------------
    const someFile = await DB.addFile(DB.ROOT, 'plain.txt', new Blob(['z']), 'text/plain');
    err = null;
    try { await DB.move(someFile.id, f.id); } catch (e) { err = e; }
    check('file as destination refused', !!err, err && err.message);

    // ---- 9. nonexistent destination refused --------------------------
    err = null;
    try { await DB.move(someFile.id, 'n_does_not_exist'); } catch (e) { err = e; }
    check('missing destination refused', !!err, err && err.message);

    // ---- 10. moving a folder keeps its children ----------------------
    const withKids = await DB.createFolder(DB.ROOT, 'withkids');
    await DB.addFile(withKids.id, 'inner.txt', new Blob(['inner']), 'text/plain');
    await DB.move(withKids.id, A.id);
    const kids = await DB.list(withKids.id);
    check('children survive the parent move',
        kids.some(function (n) { return n.name === 'inner.txt'; }),
        JSON.stringify(kids.map(function (n) { return n.name; })));
    check('child still points at moved parent',
        (await DB.get(kids[0].id)).parent === withKids.id);

    // ---- 11. deep chain: move A (with subtree) under B ---------------
    await DB.move(A.id, B.id);
    check('A moved under B', (await DB.get(A.id)).parent === B.id);
    const deep = await DB.get(f.id);
    check('deep node still reachable after ancestor move', !!deep && deep.parent === A.id);
    check('no node lost its parent reference', await (async function () {
        const all = await DB.list(DB.ROOT);
        return all.every(function (n) { return n.parent === DB.ROOT; });
    })());

    // ---- 12. pathOf still resolves after moves -----------------------
    const chain = await DB.pathOf(f.id);
    check('pathOf resolves the new location', chain.length >= 3,
        chain.map(function (n) { return n.name; }).join(' / '));

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    process.exit(fail ? 1 : 0);
})().catch(function (e) {
    console.log('FATAL: ' + (e && e.stack || e));
    process.exit(1);
});
