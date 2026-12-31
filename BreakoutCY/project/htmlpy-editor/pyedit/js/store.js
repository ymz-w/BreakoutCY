/* store.js —— 与「文件桥」共享的本机文件库客户端（IndexedDB）
 *
 * 硬约束（来自 INDEXEDDB-SHARED-API.md）：
 *   - 库名 filebridge、版本 1，绝不升级
 *   - 表 nodes，keyPath = id，index parent
 *   - id / parent 一律字符串；type 只能是 'folder' | 'file'
 *   - 一个 readwrite 事务里完成「查重 + put」，等 oncomplete 才算成功
 *   - 不 clear()、不 deleteDatabase()、不改表结构
 *
 * 本模块只做通用节点读写；「PyEditor 目录 / 项目」的语义在 app.js。
 */
(function (global) {
  'use strict';

  var DB_NAME = 'filebridge';
  var DB_VERSION = 1;
  var STORE = 'nodes';
  var ROOT = 'root';

  var conn = null;

  function uid() {
    return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  function err(msg, code) {
    var e = new Error(msg);
    if (code) e.code = code;
    return e;
  }

  /* ---------------- 连接 ---------------- */

  function open() {
    if (conn) return Promise.resolve(conn);
    return new Promise(function (resolve, reject) {
      var req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) { reject(e); return; }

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
      req.onblocked = function () {
        reject(err('共享库被其它页面占用（onblocked），请关闭其它文件桥页面后重试', 'E_BLOCKED'));
      };
      req.onerror = function () {
        var e = req.error;
        if (e && e.name === 'VersionError') {
          reject(err('共享库 filebridge 的版本不是 1（被别的程序升级过），为避免损坏数据，本程序不会改库结构。', 'E_VERSION'));
        } else {
          reject(e || err('打开 IndexedDB 失败'));
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* ignore */ }
          if (conn === db) conn = null;
        };
        db.onclose = function () {
          if (conn === db) conn = null;
        };
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          reject(err('共享库里没有 nodes 表：请先打开一次「文件桥」', 'E_NOSTORE'));
          return;
        }
        conn = db;
        resolve(db);
      };
    });
  }

  function close() {
    if (conn) {
      try { conn.close(); } catch (e) { /* ignore */ }
      conn = null;
    }
  }

  function withDB(fn) {
    return open().then(function (db) {
      return Promise.resolve()
        .then(function () { return fn(db); })
        .catch(function (e) {
          if (e && (e.name === 'InvalidStateError' || e.name === 'TransactionInactiveError')) {
            conn = null;
            return open().then(function (db2) { return fn(db2); });
          }
          throw e;
        });
    });
  }

  /* ---------------- 小工具 ---------------- */

  function reqP(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || err('IndexedDB 请求失败')); };
    });
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || err('事务失败')); };
      tx.onabort = function () { reject(tx.error || err('事务被中止')); };
    });
  }

  function cleanName(name) {
    var s = String(name == null ? '' : name).trim();
    if (!s) throw err('名称不能为空', 'E_NAME');
    if (/[\\/:*?"<>|]/.test(s)) throw err('名称不能包含 \\ / : * ? " < > |', 'E_NAME');
    if (s === '.' || s === '..') throw err('名称不能是 . 或 ..', 'E_NAME');
    if (s.length > 120) throw err('名称太长（最多 120 字）', 'E_NAME');
    return s;
  }

  /** 同事务内读某目录的子项（禁止跨 await，事务会被自动提交）。 */
  function kidsOf(store, parentId, cb) {
    var req = store.index('parent').getAll(parentId);
    req.onsuccess = function () { cb(req.result || []); };
    req.onerror = function () { cb([]); };
  }

  function findSame(kids, name) {
    var lower = String(name).toLowerCase();
    for (var i = 0; i < kids.length; i++) {
      if (String(kids[i].name).toLowerCase() === lower) return kids[i];
    }
    return null;
  }

  /* ---------------- 读 ---------------- */

  function list(parentId) {
    parentId = parentId || ROOT;
    return withDB(function (db) {
      var t = db.transaction(STORE, 'readonly');
      var store = t.objectStore(STORE);
      return reqP(store.index('parent').getAll(parentId)).then(function (items) {
        items.sort(function (a, b) {
          if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
          return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true });
        });
        return items;
      });
    });
  }

  /** 递归列出 rootId 下所有后代（不含 root 本身）。 */
  function listTree(rootId) {
    var out = [];
    var frontier = [rootId];
    return (function next() {
      if (!frontier.length) return Promise.resolve(out);
      var parents = frontier.slice();
      frontier = [];
      return withDB(function (db) {
        var t = db.transaction(STORE, 'readonly');
        var store = t.objectStore(STORE);
        var index = store.index('parent');
        var groups = parents.map(function (pid) {
          return reqP(index.getAll(pid)).catch(function () { return []; });
        });
        return Promise.all(groups);
      }).then(function (pages) {
        pages.forEach(function (kids) {
          kids.forEach(function (n) {
            out.push(n);
            if (n.type === 'folder') frontier.push(n.id);
          });
        });
        return next();
      });
    })();
  }

  function get(id) {
    return withDB(function (db) {
      var t = db.transaction(STORE, 'readonly');
      return reqP(t.objectStore(STORE).get(id)).then(function (n) { return n || null; });
    });
  }

  function blobOf(node) {
    if (!node) return null;
    if (node.blob) return node.blob;
    if (node.parts && node.parts.length) {
      return new Blob(node.parts, { type: node.mime || '' });
    }
    return null;
  }

  /* ---------------- 写 ---------------- */

  /** 确保 parent 下有一个同名文件夹；存在则返回（不报错）。 */
  function ensureFolder(parentId, name) {
    parentId = parentId || ROOT;
    try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var store = t.objectStore(STORE);
        var result = null;
        var ready = false;

        kidsOf(store, parentId, function (kids) {
          var same = findSame(kids, name);
          if (same) {
            if (same.type !== 'folder') {
              reject(err('同名文件已存在：' + same.name, 'E_CONFLICT'));
              try { t.abort(); } catch (e) { /* ignore */ }
              return;
            }
            result = same;
            ready = true;
            return;
          }
          var now = Date.now();
          result = {
            id: uid(), parent: parentId, name: name, type: 'folder',
            createdAt: now, updatedAt: now,
          };
          store.put(result);
          ready = true;
        });

        t.oncomplete = function () {
          if (ready && result) resolve(result);
          else reject(err('创建文件夹失败'));
        };
        t.onerror = t.onabort = function () {
          reject(t.error || err('创建文件夹失败'));
        };
      });
    });
  }

  /** 明确新建文件夹；同名（不论文件还是文件夹）都报错。 */
  function createFolder(parentId, name) {
    parentId = parentId || ROOT;
    try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var store = t.objectStore(STORE);
        var now = Date.now();
        var node = {
          id: uid(), parent: parentId, name: name, type: 'folder',
          createdAt: now, updatedAt: now,
        };
        kidsOf(store, parentId, function (kids) {
          if (findSame(kids, name)) {
            reject(err('同名文件或文件夹已存在：' + name, 'E_CONFLICT'));
            try { t.abort(); } catch (e) { /* ignore */ }
            return;
          }
          store.put(node);
        });
        t.oncomplete = function () { resolve(node); };
        t.onerror = t.onabort = function () { reject(t.error || err('创建文件夹失败')); };
      });
    });
  }

  /**
   * 写入文件。
   * opts.mime、opts.onConflict: 'rename'(默认) | 'overwrite' | 'fail'
   */
  function addFile(parentId, name, blob, opts) {
    opts = opts || {};
    parentId = parentId || ROOT;
    try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
    if (!(blob instanceof Blob)) return Promise.reject(err('第三个参数必须是 Blob'));
    var mime = opts.mime || blob.type || 'application/octet-stream';
    var conflict = opts.onConflict || 'rename';

    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var store = t.objectStore(STORE);
        var result = null;

        kidsOf(store, parentId, function (kids) {
          var same = findSame(kids, name);
          if (same && same.type === 'file' && conflict === 'overwrite') {
            same.blob = blob;
            delete same.parts;
            same.size = blob.size;
            same.mime = mime;
            same.updatedAt = Date.now();
            store.put(same);
            result = same;
            return;
          }
          if (same && conflict === 'fail') {
            reject(err('同名文件或文件夹已存在：' + same.name, 'E_CONFLICT'));
            try { t.abort(); } catch (e) { /* ignore */ }
            return;
          }
          var finalName = same ? uniqueIn(kids, name) : name;
          var now = Date.now();
          result = {
            id: uid(), parent: parentId, name: finalName, type: 'file',
            mime: mime, size: blob.size, blob: blob,
            createdAt: now, updatedAt: now,
          };
          store.put(result);
        });

        t.oncomplete = function () { resolve(result); };
        t.onerror = t.onabort = function () { reject(t.error || err('写入文件失败')); };
      });
    });
  }

  function uniqueIn(siblings, name) {
    var lower = String(name).toLowerCase();
    var taken = Object.create(null);
    siblings.forEach(function (s) { taken[String(s.name).toLowerCase()] = true; });
    if (!taken[lower]) return name;
    var i = name.lastIndexOf('.');
    var stem = i <= 0 ? name : name.slice(0, i);
    var ext = i <= 0 ? '' : name.slice(i);
    for (var n = 1; n < 9999; n++) {
      var c = stem + ' (' + n + ')' + ext;
      if (!taken[c.toLowerCase()]) return c;
    }
    return stem + ' (' + Date.now() + ')' + ext;
  }

  /** 覆盖已有文件的 blob（保留 id / parent / name，文件桥里的位置不变）。 */
  function writeFile(id, blob, mime) {
    if (!(blob instanceof Blob)) return Promise.reject(err('内容必须是 Blob'));
    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var store = t.objectStore(STORE);
        var got = store.get(id);
        var gone = false;
        got.onsuccess = function () {
          var n = got.result;
          if (!n) { gone = true; try { t.abort(); } catch (e) { /* ignore */ } return; }
          if (n.type !== 'file') { gone = true; try { t.abort(); } catch (e) { /* ignore */ } return; }
          n.blob = blob;
          delete n.parts;
          n.size = blob.size;
          if (mime) n.mime = mime;
          n.updatedAt = Date.now();
          store.put(n);
        };
        t.oncomplete = function () { resolve(true); };
        t.onerror = t.onabort = function () {
          if (gone) reject(err('文件已不存在（可能被其它页面删除）', 'E_GONE'));
          else reject(t.error || err('保存失败'));
        };
      });
    });
  }

  function renameNode(id, newName) {
    try { newName = cleanName(newName); } catch (e) { return Promise.reject(e); }
    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var store = t.objectStore(STORE);
        var got = store.get(id);
        var node = null;
        var conflict = false;
        got.onsuccess = function () {
          node = got.result;
          if (!node) return;      // 交给 oncomplete 判定
          kidsOf(store, node.parent, function (kids) {
            var same = findSame(kids, newName);
            if (same && same.id !== id) {
              conflict = true;
              reject(err('同目录已有同名项：' + same.name, 'E_CONFLICT'));
              try { t.abort(); } catch (e) { /* ignore */ }
              return;
            }
            node.name = newName;
            node.updatedAt = Date.now();
            store.put(node);
          });
        };
        t.oncomplete = function () {
          if (!node) reject(err('节点不存在（可能已被删除）', 'E_GONE'));
          else resolve(node);
        };
        t.onerror = t.onabort = function () {
          if (conflict) return;
          reject(t.error || err('重命名失败'));
        };
      });
    });
  }

  /** 删除单个节点（不递归）。 */
  function removeNode(id) {
    return withDB(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        t.objectStore(STORE).delete(id);
        t.oncomplete = function () { resolve(true); };
        t.onerror = t.onabort = function () { reject(t.error || err('删除失败')); };
      });
    });
  }

  /** 递归删除（文件夹会连同所有后代）。 */
  function removeTree(id) {
    return collectSubtree(id).then(function (ids) {
      return deleteIds(ids);
    });
  }

  function collectSubtree(id) {
    var out = [id];
    var frontier = [id];
    return (function next() {
      if (!frontier.length) return Promise.resolve(out);
      var parents = frontier.slice();
      frontier = [];
      return withDB(function (db) {
        var t = db.transaction(STORE, 'readonly');
        var idx = t.objectStore(STORE).index('parent');
        return Promise.all(parents.map(function (pid) {
          return reqP(idx.getAll(pid)).catch(function () { return []; });
        }));
      }).then(function (pages) {
        pages.forEach(function (kids) {
          kids.forEach(function (n) {
            out.push(n.id);
            if (n.type === 'folder') frontier.push(n.id);
          });
        });
        return next();
      });
    })();
  }

  function deleteIds(ids) {
    var CHUNK = 400;
    var i = 0;
    return (function step() {
      if (i >= ids.length) return Promise.resolve(true);
      var part = ids.slice(i, i + CHUNK);
      i += CHUNK;
      return withDB(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction(STORE, 'readwrite');
          var store = t.objectStore(STORE);
          part.forEach(function (id) { store.delete(id); });
          t.oncomplete = function () { resolve(true); };
          t.onerror = t.onabort = function () { reject(t.error || err('删除失败')); };
        });
      }).then(step);
    })();
  }

  /* ---------------- 其它 ---------------- */

  /** 某节点从项目根（exclusiveId）起的相对路径；找不到返回 null。 */
  function pathOf(id, exclusiveId) {
    var names = [];
    return (function walk(cur) {
      if (cur == null || cur === exclusiveId) return Promise.resolve(names.reverse().join('/'));
      return get(cur).then(function (n) {
        if (!n) return null;
        names.push(n.name);
        return walk(n.parent);
      });
    })(id);
  }

  function exists(parentId, name) {
    return list(parentId).then(function (kids) {
      return !!findSame(kids, name);
    });
  }

  global.PyStore = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE: STORE,
    ROOT: ROOT,
    uid: uid,
    open: open,
    close: close,
    list: list,
    listTree: listTree,
    get: get,
    blobOf: blobOf,
    ensureFolder: ensureFolder,
    createFolder: createFolder,
    addFile: addFile,
    writeFile: writeFile,
    renameNode: renameNode,
    removeNode: removeNode,
    removeTree: removeTree,
    pathOf: pathOf,
    exists: exists,
  };

  if (typeof module === 'object' && module.exports) module.exports = global.PyStore;
})(typeof self !== 'undefined' ? self : this);
