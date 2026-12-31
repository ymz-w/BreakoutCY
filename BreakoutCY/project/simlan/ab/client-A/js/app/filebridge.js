/* global APP */
/*
 * Safe client for FileBridge's shared "本机文件" IndexedDB.
 *
 * Contract (see ../../../../../doc/INDEXEDDB-SHARED-API.md):
 *   database: filebridge, version 1, object store: nodes, keyPath: id
 *   root folder id: 'root' (string), index: parent
 *
 * We NEVER change the version, schema, unrelated nodes, or clear() anything.
 * Every chart zip lives in root/sim-phi-charts. New files use small Blob
 * `parts` (FileBridge supports them natively), so one huge Blob is never
 * written in a single oversized transaction.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'filebridge';
  var DB_VERSION = 1;
  var STORE = 'nodes';
  var ROOT = 'root';
  var CHARTS_FOLDER = 'sim-phi-charts';
  var PART_BYTES = 4 * 1024 * 1024;

  function uid() {
    return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  function cleanFolderName(name) {
    name = String(name == null ? '' : name).trim();
    if (!name) throw new Error('文件夹名称不能为空');
    if (/[\\/:*?"<>|]/.test(name)) throw new Error('文件夹名称包含非法字符');
    return name;
  }

  function cleanFileName(name) {
    var s = String(name == null ? '' : name).replace(/\\/g, '/');
    s = s.slice(s.lastIndexOf('/') + 1);
    s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
    s = s.replace(/[. ]+$/, '');
    if (!s) s = 'chart';
    if (!/\.zip$/i.test(s)) s += '.zip';
    if (s.length > 150) s = s.slice(0, 145).replace(/[. ]+$/, '') + '.zip';
    return s;
  }

  function splitExt(name) {
    var i = name.lastIndexOf('.');
    return i <= 0 ? [name, ''] : [name.slice(0, i), name.slice(i)];
  }

  function uniqueName(name, siblings) {
    var taken = {};
    siblings.forEach(function (s) { taken[String(s.name).toLowerCase()] = true; });
    if (!taken[name.toLowerCase()]) return name;
    var p = splitExt(name);
    for (var i = 1; i < 10000; i++) {
      var candidate = p[0] + ' (' + i + ')' + p[1];
      if (!taken[candidate.toLowerCase()]) return candidate;
    }
    return p[0] + ' (' + Date.now() + ')' + p[1];
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        var store;
        if (!db.objectStoreNames.contains(STORE)) {
          store = db.createObjectStore(STORE, { keyPath: 'id' });
        } else {
          store = req.transaction.objectStore(STORE);
        }
        if (!store.indexNames.contains('parent')) {
          store.createIndex('parent', 'parent', { unique: false });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* ignore */ }
        };
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          reject(new Error('共享库里没有 nodes 表：请先打开一次文件桥'));
          return;
        }
        var probe = db.transaction(STORE, 'readonly').objectStore(STORE);
        if (!probe.indexNames || !probe.indexNames.contains('parent')) {
          db.close();
          reject(new Error('共享库缺少 parent 索引：请先打开一次文件桥'));
          return;
        }
        resolve(db);
      };
      req.onerror = function () { reject(req.error || new Error('打开共享库失败')); };
      req.onblocked = function () { reject(new Error('文件桥数据库被其它页面占用')); };
    });
  }

  function wrap(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('文件桥请求失败')); };
    });
  }

  function tx(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var result;
        var settled = false;
        function fail(err) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (e) { /* ignore */ }
          reject(err);
        }
        try {
          result = fn(t.objectStore(STORE), t);
        } catch (e) {
          try { t.abort(); } catch (ignore) { /* ignore */ }
          fail(e);
          return;
        }
        if (result && typeof result.then === 'function') {
          result.catch(function (e) {
            try { t.abort(); } catch (ignore) { /* ignore */ }
            fail(e);
          });
        }
        t.oncomplete = function () {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (e) { /* ignore */ }
          resolve(result && result.__value !== undefined ? result.__value : result);
        };
        t.onerror = function () { fail(t.error || new Error('文件桥事务失败')); };
        t.onabort = function () { fail(t.error || new Error('文件桥事务被中止')); };
      });
    });
  }

  function list(parentId) {
    return tx('readonly', function (store) {
      return wrap(store.index('parent').getAll(parentId || ROOT)).then(function (items) {
        return (items || []).sort(function (a, b) {
          if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
          return String(a.name).localeCompare(String(b.name), 'zh-CN');
        });
      });
    });
  }

  function get(id) {
    return tx('readonly', function (store) { return wrap(store.get(id)); });
  }

  function blobOf(node) {
    if (!node) return null;
    if (node.blob instanceof Blob) return node.blob;
    if (Array.isArray(node.parts) && node.parts.length) {
      return new Blob(node.parts, { type: node.mime || '' });
    }
    return null;
  }

  function findOrCreateFolder(store, parentId, name) {
    var wanted = cleanFolderName(name).toLowerCase();
    var got = store.index('parent').getAll(parentId);
    return new Promise(function (resolve, reject) {
      got.onsuccess = function () {
        var kids = got.result || [];
        for (var i = 0; i < kids.length; i++) {
          if (String(kids[i].name).toLowerCase() !== wanted) continue;
          if (kids[i].type === 'folder') { resolve(kids[i]); return; }
          reject(new Error('同名文件已存在，无法创建文件夹：' + kids[i].name));
          return;
        }
        var now = Date.now();
        var node = {
          id: uid(), parent: parentId, name: cleanFolderName(name),
          type: 'folder', createdAt: now, updatedAt: now
        };
        try {
          var put = store.put(node);
          put.onerror = function () { reject(put.error || new Error('创建文件夹失败')); };
        } catch (e) { reject(e); return; }
        resolve(node);
      };
      got.onerror = function () { reject(got.error || new Error('读取文件夹失败')); };
    });
  }

  function ensureChartsFolder() {
    return tx('readwrite', function (store) {
      return findOrCreateFolder(store, ROOT, CHARTS_FOLDER);
    });
  }

  function arrayBufferOf(blob) { return blob.arrayBuffer(); }

  function sameBytes(a, b) {
    if (a.size !== b.size) return Promise.resolve(false);
    if (a.size === 0) return Promise.resolve(true);
    var probe = Math.min(65536, a.size);
    // Cheap head/tail probes avoid loading two completely different large
    // archives into memory just because they happen to have the same size.
    return Promise.all([
      arrayBufferOf(a.slice(0, probe)), arrayBufferOf(b.slice(0, probe)),
      arrayBufferOf(a.slice(Math.max(0, a.size - probe))),
      arrayBufferOf(b.slice(Math.max(0, b.size - probe)))
    ]).then(function (parts) {
      var x = new Uint8Array(parts[0]), y = new Uint8Array(parts[1]);
      if (x.length !== y.length) return false;
      for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      x = new Uint8Array(parts[2]); y = new Uint8Array(parts[3]);
      if (x.length !== y.length) return false;
      for (var j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
      return Promise.all([arrayBufferOf(a), arrayBufferOf(b)]).then(function (full) {
        var u = new Uint8Array(full[0]), v = new Uint8Array(full[1]);
        if (u.length !== v.length) return false;
        for (var k = 0; k < u.length; k++) if (u[k] !== v[k]) return false;
        return true;
      });
    }).catch(function () { return false; });
  }

  function findIdentical(kids, blob) {
    var sameSize = kids.filter(function (n) {
      return n && n.type === 'file' && Number(n.size) === blob.size;
    });
    return sameSize.reduce(function (chain, node) {
      return chain.then(function (found) {
        if (found) return found;
        var existing = blobOf(node);
        if (!existing || existing.size !== blob.size) return null;
        return sameBytes(existing, blob).then(function (same) { return same ? node : null; });
      });
    }, Promise.resolve(null));
  }

  function makeParts(blob) {
    var parts = [];
    if (!blob.size) {
      parts.push(blob);
      return parts;
    }
    for (var off = 0; off < blob.size; off += PART_BYTES) {
      parts.push(blob.slice(off, Math.min(blob.size, off + PART_BYTES)));
    }
    return parts;
  }

  /**
   * Save a zip under root/sim-phi-charts without overwriting user edits.
   * - same bytes already present: reuse it (no duplicate)
   * - same preferred name, different bytes: append " (2)" etc.
   * Returns {folderId, folderName, nodeId, id, name, size, existed}.
   */
  function saveZip(preferredName, blob, opts) {
    opts = opts || {};
    if (!(blob instanceof Blob)) return Promise.reject(new Error('saveZip 需要一个 Blob'));
    var wanted = cleanFileName(preferredName);

    return ensureChartsFolder().then(function (folder) {
      return list(folder.id).then(function (kids) {
        return findIdentical(kids, blob).then(function (same) {
          if (same) {
            return {
              folderId: folder.id, folderName: folder.name,
              nodeId: same.id, id: same.id, name: same.name,
              size: same.size, updatedAt: same.updatedAt || same.createdAt || 0,
              existed: true
            };
          }
          return tx('readwrite', function (store) {
            return new Promise(function (resolve, reject) {
              var got = store.index('parent').getAll(folder.id);
              got.onsuccess = function () {
                var siblings = got.result || [];
                var finalName = uniqueName(wanted, siblings);
                var parts = makeParts(blob);
                var now = Date.now();
                var node = {
                  id: uid(), parent: folder.id, name: finalName, type: 'file',
                  mime: 'application/zip', size: blob.size, parts: parts,
                  createdAt: now, updatedAt: now
                };
                try {
                  var put = store.put(node);
                  put.onerror = function () { reject(put.error || new Error('保存曲谱 zip 失败')); };
                } catch (e) { reject(e); return; }
                resolve({
                  folderId: folder.id, folderName: folder.name,
                  nodeId: node.id, id: node.id, name: finalName,
                  size: blob.size, updatedAt: node.updatedAt, existed: false
                });
              };
              got.onerror = function () { reject(got.error || new Error('读取目标文件夹失败')); };
            });
          });
        });
      });
    });
  }

  /**
   * List all zip files in root/sim-phi-charts. The folder is created lazily
   * only when the caller actually writes; listing a nonexistent folder returns
   * an empty list without mutating FileBridge.
   */
  function listCharts() {
    return list(ROOT).then(function (kids) {
      var folder = null;
      kids.forEach(function (k) {
        if (!folder && k.type === 'folder' &&
            String(k.name).toLowerCase() === CHARTS_FOLDER.toLowerCase()) folder = k;
      });
      if (!folder) return [];
      return list(folder.id).then(function (items) {
        return items.filter(function (n) {
          return n.type === 'file' && /\.zip$/i.test(String(n.name || ''));
        });
      });
    });
  }

  var api = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    ROOT: ROOT,
    CHARTS_FOLDER: CHARTS_FOLDER,
    list: list,
    get: get,
    blobOf: blobOf,
    ensureChartsFolder: ensureChartsFolder,
    listCharts: listCharts,
    saveZip: saveZip,
    cleanFileName: cleanFileName
  };

  if (global.APP) global.APP.filebridge = api;
  global.FileBridgeShared = api;
})(window);
