/*
 * FileBridge offline filesystem — IndexedDB.
 *
 * One object store ("nodes") holds both folders and files.  File blobs are
 * stored inline, so a downloaded file is fully available offline.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var DB_NAME = 'filebridge';
    var DB_VERSION = 1;
    var ROOT = 'root';

    var db = null;

    function open() {
        return new Promise(function (resolve, reject) {
            if (!window.indexedDB) {
                reject(new Error('当前浏览器不支持 IndexedDB'));
                return;
            }
            var req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function (ev) {
                var database = ev.target.result;
                if (!database.objectStoreNames.contains('nodes')) {
                    var store = database.createObjectStore('nodes', { keyPath: 'id' });
                    store.createIndex('parent', 'parent', { unique: false });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error || new Error('打开数据库失败')); };
        });
    }

    function pReq(request) {
        return new Promise(function (resolve, reject) {
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error || new Error('IndexedDB 操作失败')); };
        });
    }

    function txStore(mode) {
        var tx = db.transaction('nodes', mode);
        return { tx: tx, store: tx.objectStore('nodes') };
    }

    function done(tx) {
        return new Promise(function (resolve, reject) {
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error || new Error('事务失败')); };
            tx.onabort = function () { reject(tx.error || new Error('事务被中止')); };
        });
    }

    function uid() {
        return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
    }

    /*
     * A single damaged record must never take the whole store with it.
     *
     * IndexedDB is transactional, so a half-written record is rare - but a
     * record can still be unreadable (bad Blob handle, quota damage, a browser
     * bug). `get()` then rejects, and the old code let that rejection bubble
     * up through list()/pathOf()/usage(), which made the UI report "本机文件
     * 读取失败" and look as if EVERY file were gone. Here a bad key is dropped
     * on its own and the caller gets null, so the rest of the store stays
     * usable.
     */
    function forget(id) {
        try {
            var t = txStore('readwrite');
            t.store.delete(id);
            return done(t.tx).catch(function () {});
        } catch (e) { return Promise.resolve(); }
    }

    function isBadRecord(err) {
        var name = String((err && err.name) || '');
        return /DataError|DataCloneError|UnknownError|InvalidStateError|NotFoundError/.test(name);
    }

    function splitExt(name) {
        var i = name.lastIndexOf('.');
        if (i <= 0) { return [name, '']; }
        return [name.slice(0, i), name.slice(i)];
    }

    function sameName(a, b) {
        return String(a).toLowerCase() === String(b).toLowerCase();
    }

    var DB = {
        ROOT: ROOT,

        async init() {
            db = await open();
            var root = await pReq(txStore('readonly').store.get(ROOT));
            if (!root) {
                var t = txStore('readwrite');
                t.store.put({
                    id: ROOT,
                    parent: null,
                    name: '本机文件',
                    type: 'folder',
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                });
                await done(t.tx);
            }
            return true;
        },

        async get(id) {
            try {
                return await pReq(txStore('readonly').store.get(id));
            } catch (err) {
                // One unreadable key should not be fatal. Drop it (it cannot be
                // read anyway) and let the caller show the rest of the folder.
                if (isBadRecord(err) && id !== ROOT) { await forget(id); }
                if (id === ROOT) { throw err; }
                return null;
            }
        },

        async list(parentId) {
            var index = txStore('readonly').store.index('parent');
            var items;
            try {
                items = await pReq(index.getAll(parentId));
            } catch (err) {
                // getAll() fails as a whole if any one record is damaged.
                // Fall back to a cursor, skipping the bad key, so the folder
                // still lists everything else.
                items = await new Promise(function (resolve) {
                    var out = [];
                    var bad = [];
                    var store = txStore('readonly').store;
                    var req = store.openCursor();
                    req.onsuccess = function () {
                        var cur = req.result;
                        if (!cur) {
                            bad.forEach(forget);
                            resolve(out);
                            return;
                        }
                        try {
                            var v = cur.value;
                            if (v && v.parent === parentId) { out.push(v); }
                        } catch (e) { bad.push(cur.primaryKey); }
                        try { cur.continue(); } catch (e) {
                            bad.forEach(forget);
                            resolve(out);
                        }
                    };
                    req.onerror = function () {
                        bad.forEach(forget);
                        resolve(out);
                    };
                });
            }
            items.sort(function (a, b) {
                if (a.type !== b.type) { return a.type === 'folder' ? -1 : 1; }
                return a.name.localeCompare(b.name, 'zh-CN');
            });
            return items;
        },

        async pathOf(id) {
            var out = [];
            var guard = 0;
            var node = await this.get(id);
            while (node && guard++ < 200) {
                out.unshift(node);
                if (!node.parent) { break; }
                node = await this.get(node.parent);
            }
            return out;
        },

        async uniqueName(parentId, name, isFolder) {
            var siblings = await this.list(parentId);
            var names = {};
            siblings.forEach(function (s) { names[s.name.toLowerCase()] = true; });
            if (!names[name.toLowerCase()]) { return name; }
            var parts = isFolder ? [name, ''] : splitExt(name);
            for (var i = 1; i < 9999; i++) {
                var candidate = parts[0] + ' (' + i + ')' + parts[1];
                if (!names[candidate.toLowerCase()]) { return candidate; }
            }
            return name + ' (' + Date.now() + ')';
        },

        async createFolder(parentId, name) {
            name = String(name || '').trim();
            if (!name) { throw new Error('请输入文件夹名称'); }
            if (/[\\/:*?"<>|]/.test(name)) { throw new Error('名称不能包含 \\ / : * ? " < > |'); }
            var parent = await this.get(parentId);
            if (!parent || parent.type !== 'folder') {
                parentId = ROOT;
            }
            var siblings = await this.list(parentId);
            if (siblings.some(function (s) { return sameName(s.name, name); })) {
                throw new Error('同名文件或文件夹已存在');
            }
            var node = {
                id: uid(),
                parent: parentId,
                name: name,
                type: 'folder',
                createdAt: Date.now(),
                updatedAt: Date.now(),
            };
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        async addFile(parentId, name, blob, mime) {
            name = String(name || 'file').trim() || 'file';
            var parent = await this.get(parentId);
            if (!parent || parent.type !== 'folder') {
                parentId = ROOT;
            }
            var unique = await this.uniqueName(parentId, name, false);
            var node = {
                id: uid(),
                parent: parentId,
                name: unique,
                type: 'file',
                mime: mime || blob.type || 'application/octet-stream',
                size: blob.size,
                blob: blob,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            };
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        /*
         * Store a large file that was received in pieces.
         *
         * A 1 GB file must never be materialised as one ArrayBuffer: that is
         * two full copies in the tablet browser (the chunks plus the joined
         * buffer) and is what made large downloads crash at 100%. Each 512 KB
         * websocket chunk becomes its own Blob as it arrives, so the only
         * retained data is a list of Blob handles; IndexedDB writes those
         * handles as blob references, not inline bytes.
         */
        async addFileParts(parentId, name, parts, size, mime, meta) {
            name = String(name || 'file').trim() || 'file';
            var parent = await this.get(parentId);
            if (!parent || parent.type !== 'folder') { parentId = ROOT; }
            var unique = await this.uniqueName(parentId, name, false);
            // An empty download has no chunks at all; store one empty Blob so
            // blobOf() can still return a Blob instead of null.
            var safeParts = (parts && parts.length) ? parts : [new Blob([])];
            var node = {
                id: uid(),
                parent: parentId,
                name: unique,
                type: 'file',
                mime: mime || 'application/octet-stream',
                size: size || 0,
                parts: safeParts,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            };
            // Extra marker used by the background download manager to make
            // retries idempotent after an interrupted save.  It is a normal
            // enumerable field, so FileBridge can still list/read/rename the
            // node; the DB name, version and store layout stay unchanged.
            if (meta && typeof meta.downloadId === 'string' && meta.downloadId) {
                node.whDownloadId = meta.downloadId;
            }
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        /*
         * Find a file previously written by the download manager.  A page
         * death can happen after the IndexedDB transaction commits but before
         * A acknowledges it to B; this marker prevents a second copy on the
         * next reconnect.  Bad records are skipped, never fatal.
         */
        async findByDownloadId(downloadId) {
            if (!downloadId) { return null; }
            return new Promise(function (resolve) {
                var t = txStore('readonly');
                var store = t.store;
                var req = store.openCursor();
                req.onsuccess = function () {
                    var cur = req.result;
                    if (!cur) { resolve(null); return; }
                    try {
                        var v = cur.value;
                        if (v && v.type === 'file' && v.whDownloadId === downloadId) {
                            resolve(v);
                            return;
                        }
                    } catch (e) { /* skip unreadable record */ }
                    try { cur.continue(); }
                    catch (e) { resolve(null); }
                };
                req.onerror = function () { resolve(null); };
            });
        },

        /*
         * The bytes of a node, whether it was stored as one Blob (older
         * records) or as a list of chunk Blobs (large downloads). Building a
         * Blob from Blob parts does not copy the bytes.
         */
        blobOf(node) {
            if (!node) { return null; }
            if (node.blob) { return node.blob; }
            if (node.parts && node.parts.length) {
                node.blob = new Blob(node.parts, { type: node.mime || '' });
                return node.blob;
            }
            return null;
        },

        /*
         * Resolve a typed path like "/本机文件/照片/2024" (or "照片/2024") to
         * a folder id. Name matching is case-insensitive, mirroring Windows.
         * An id is accepted too, so callers can pass either.
         */
        async resolvePath(text) {
            var raw = String(text == null ? '' : text).trim();
            if (!raw || raw === '/') { return ROOT; }
            var direct = await this.get(raw);
            if (direct && direct.type === 'folder') { return direct.id; }
            var parts = raw.split('/').filter(Boolean);
            var cur = ROOT;
            // A leading "本机文件" is the root's display name; drop it.
            var root = await this.get(ROOT);
            if (parts.length && root &&
                parts[0].toLowerCase() === String(root.name).toLowerCase()) {
                parts.shift();
            }
            for (var i = 0; i < parts.length; i++) {
                var kids = await this.list(cur);
                var hit = null;
                for (var j = 0; j < kids.length; j++) {
                    if (kids[j].type === 'folder' &&
                        String(kids[j].name).toLowerCase() === parts[i].toLowerCase()) {
                        hit = kids[j];
                        break;
                    }
                }
                if (!hit) { throw new Error('找不到文件夹：' + parts[i]); }
                cur = hit.id;
            }
            return cur;
        },

        /** Display path for a node id, e.g. "/本机文件/照片". */
        async pathString(id) {
            var chain = await this.pathOf(id);
            var names = chain.map(function (n) { return n.name; });
            return '/' + names.join('/');
        },

        /*
         * Scan every record and remove only the ones that cannot be read.
         * This is the user-facing "修复" action: it never deletes a healthy
         * file, and it reports what it found so the result is not a silent
         * "trust me".
         */
        async repair() {
            var stats = { scanned: 0, removed: 0, folders: 0, files: 0, bytes: 0, orphaned: 0 };
            var good = {};
            var all = [];
            var t = txStore('readwrite');
            var txDone = done(t.tx);
            await new Promise(function (resolve) {
                // readwrite: the scan deletes damaged records as it goes.
                var store = t.store;
                var req = store.openCursor();
                req.onsuccess = function () {
                    var cur = req.result;
                    if (!cur) { resolve(); return; }
                    var bad = false;
                    try {
                        var v = cur.value;
                        stats.scanned += 1;
                        if (!v || !v.id || !v.type ||
                            (v.type !== 'folder' && v.type !== 'file') ||
                            typeof v.parent !== 'string' && v.parent !== null) {
                            bad = true;
                        } else {
                            all.push(v);
                        }
                    } catch (e) { bad = true; }
                    try {
                        if (bad) {
                            stats.removed += 1;
                            cur.delete();
                        }
                        cur.continue();
                    } catch (e) { resolve(); }
                };
                req.onerror = function () { resolve(); };
            });
            try { await txDone; } catch (e) { /* report what we have */ }
            all.forEach(function (v) {
                good[v.id] = true;
                if (v.type === 'folder') { stats.folders += 1; }
                else { stats.files += 1; stats.bytes += v.size || 0; }
            });
            all.forEach(function (v) {
                if (v.id !== ROOT && v.parent && !good[v.parent]) {
                    stats.orphaned += 1;
                }
            });
            return stats;
        },

        /*
         * Overwrite an existing file's bytes, keeping its id, parent and name.
         * Used by the editor's save: creating a new node would change the id
         * and orphan anything holding a reference to the old one.
         */
        async writeFile(id, blob, mime) {
            var node = await this.get(id);
            if (!node || node.type !== 'file') {
                throw new Error('文件不存在');
            }
            node.blob = blob;
            delete node.parts;
            node.size = blob.size;
            if (mime) { node.mime = mime; }
            node.updatedAt = Date.now();
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        async rename(id, name) {
            name = String(name || '').trim();
            if (!name) { throw new Error('请输入名称'); }
            if (/[\\/:*?"<>|]/.test(name)) { throw new Error('名称不能包含 \\ / : * ? " < > |'); }
            var node = await this.get(id);
            if (!node || id === ROOT) { throw new Error('无法重命名该节点'); }
            var siblings = await this.list(node.parent);
            if (siblings.some(function (s) { return s.id !== id && sameName(s.name, name); })) {
                throw new Error('同名文件或文件夹已存在');
            }
            node.name = name;
            node.updatedAt = Date.now();
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        /*
         * Move a node into another folder by repointing its parent.
         * The blob is untouched, so this is cheap even for large files.
         *
         * Guards mirror the B-side /api/move rules:
         *   - the root folder cannot be moved
         *   - a folder cannot be moved into itself or one of its descendants
         *     (that would detach the whole subtree from the root, and the
         *     nodes would become unreachable -- effectively data loss)
         *   - a name clash in the destination is refused
         */
        async move(id, newParentId) {
            if (id === ROOT) { throw new Error('不能移动根目录'); }
            var node = await this.get(id);
            if (!node) { throw new Error('项目不存在'); }
            var dest = await this.get(newParentId);
            if (!dest || dest.type !== 'folder') {
                throw new Error('目标不是文件夹');
            }
            if (id === newParentId) { throw new Error('不能移动到它自己里面'); }
            if (node.parent === newParentId) { throw new Error('已经在这个文件夹里'); }

            // Walk up from the destination: if we meet the node itself, the
            // destination lives inside it.
            var cur = dest;
            var guard = 0;
            while (cur && guard++ < 500) {
                if (cur.id === id) { throw new Error('不能把文件夹移动到它自己里面'); }
                if (!cur.parent) { break; }
                cur = await this.get(cur.parent);
            }

            var siblings = await this.list(newParentId);
            if (siblings.some(function (s) { return s.id !== id && sameName(s.name, node.name); })) {
                throw new Error('目标处已有同名项目');
            }

            node.parent = newParentId;
            node.updatedAt = Date.now();
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        async updateBlob(id, blob, mime) {
            var node = await this.get(id);
            if (!node || node.type !== 'file') { throw new Error('文件不存在'); }
            node.blob = blob;
            delete node.parts;
            node.size = blob.size;
            node.mime = mime || node.mime;
            node.updatedAt = Date.now();
            var t = txStore('readwrite');
            t.store.put(node);
            await done(t.tx);
            return node;
        },

        async remove(id) {
            if (id === ROOT) { throw new Error('不能删除根目录'); }
            var node = await this.get(id);
            if (!node) { return 0; }
            var all = [id];
            if (node.type === 'folder') {
                var queue = [id];
                while (queue.length) {
                    var parent = queue.shift();
                    var kids = await this.list(parent);
                    kids.forEach(function (k) {
                        all.push(k.id);
                        if (k.type === 'folder') { queue.push(k.id); }
                    });
                }
            }
            var t = txStore('readwrite');
            all.forEach(function (nid) { t.store.delete(nid); });
            await done(t.tx);
            return all.length;
        },

        async usage() {
            var t = txStore('readonly');
            var store = t.store;
            return new Promise(function (resolve, reject) {
                var total = 0;
                var count = 0;
                var req = store.openCursor();
                req.onsuccess = function () {
                    var cursor = req.result;
                    if (!cursor) { resolve({ bytes: total, files: count }); return; }
                    var v = cursor.value;
                    if (v.type === 'file') { total += v.size || 0; count += 1; }
                    cursor.continue();
                };
                req.onerror = function () { reject(req.error); };
            });
        },

        async search(query) {
            query = String(query || '').trim().toLowerCase();
            if (!query) { return []; }
            var all = await pReq(txStore('readonly').store.getAll());
            return all.filter(function (n) {
                return n.id !== ROOT && n.name.toLowerCase().indexOf(query) !== -1;
            }).slice(0, 200);
        },

        /* Build a File object for sharing/export. */
        async asFile(id) {
            var node = await this.get(id);
            if (!node || node.type !== 'file') { return null; }
            var blob = this.blobOf(node);
            if (!blob) { throw new Error('文件内容不可读'); }
            return new File([blob], node.name, { type: node.mime || 'application/octet-stream' });
        },
    };

    WH.DB = DB;
})();
