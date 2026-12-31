/* global APP */
(function () {
  'use strict';

  var DB_NAME = 'sim-phi-phira';
  var DB_VERSION = 1;
  var STORE = 'charts';
  var INTERNAL = '__spp_internal__:';
  var STAGE_PREFIX = INTERNAL + 'stage:';
  var CHUNK_PREFIX = INTERNAL + 'chunk:';
  var STORAGE_VERSION = 2;
  var CHUNK_BYTES = 4 * 1024 * 1024;
  var STALE_MS = 12 * 60 * 60 * 1000;

  var dbPromise = null;
  var closing = false;
  var saveQueues = {};

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('当前浏览器不支持 IndexedDB'));
        return;
      }
      var req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function (ev) {
        var db = ev.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          var store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
          store.createIndex('source', 'source');
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () {
          try { db.close(); } catch (e) { /* ignore */ }
          dbPromise = null;
        };
        db.onclose = function () { dbPromise = null; };
        if (!db.objectStoreNames.contains(STORE)) {
          db.close();
          dbPromise = null;
          reject(new Error('曲库数据库缺少 charts 表'));
          return;
        }
        resolve(db);
      };
      req.onerror = function () {
        reject(req.error || new Error('IndexedDB 打开失败'));
      };
      req.onblocked = function () {
        reject(new Error('IndexedDB 被其它页面占用，请关闭其它标签页后重试'));
      };
    });
    return dbPromise.catch(function (err) {
      // A rejected open must not poison every later retry.
      dbPromise = null;
      throw err;
    });
  }

  function tx(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var store = t.objectStore(STORE);
        var result;
        var settled = false;
        function fail(err) {
          if (settled) return;
          settled = true;
          reject(err);
        }
        try {
          result = fn(store);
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
          resolve(result && result.__value !== undefined ? result.__value : result);
        };
        t.onerror = function () { fail(t.error || new Error('IndexedDB 事务失败')); };
        t.onabort = function () { fail(t.error || new Error('IndexedDB 事务被中止')); };
      });
    });
  }

  function wrap(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB 请求失败')); };
    });
  }

  function isInternal(key) {
    return typeof key === 'string' && key.indexOf(INTERNAL) === 0;
  }

  function chunkKey(generation, fileIndex, chunkIndex) {
    return CHUNK_PREFIX + generation + ':' + fileIndex + ':' + chunkIndex;
  }

  function generationPrefix(generation) {
    return CHUNK_PREFIX + generation + ':';
  }

  function deleteRange(store, prefix) {
    if (typeof IDBKeyRange !== 'undefined' && store.delete) {
      store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
    }
  }

  function normalizeBlob(data) {
    if (typeof Blob !== 'undefined' && data instanceof Blob) return data;
    if (data instanceof ArrayBuffer) return new Blob([data]);
    if (data && ArrayBuffer.isView(data)) return new Blob([data]);
    return null;
  }

  function list() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var store = t.objectStore(STORE);
        var out = [];
        var req = store.openCursor();
        req.onsuccess = function () {
          var cursor = req.result;
          if (!cursor) return;
          if (!isInternal(cursor.key)) out.push(cursor.value);
          cursor.continue();
        };
        t.oncomplete = function () {
          out.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
          resolve(out);
        };
        t.onerror = t.onabort = function () {
          reject(t.error || new Error('读取本地曲库失败'));
        };
      });
    });
  }

  function keys() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var req = t.objectStore(STORE).openKeyCursor();
        var out = [];
        req.onsuccess = function () {
          var cursor = req.result;
          if (!cursor) return;
          if (!isInternal(cursor.key)) out.push(cursor.key);
          cursor.continue();
        };
        t.oncomplete = function () { resolve(out); };
        t.onerror = t.onabort = function () { reject(t.error || new Error('读取曲库索引失败')); };
      });
    });
  }

  function count() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var req = t.objectStore(STORE).openKeyCursor();
        var n = 0;
        req.onsuccess = function () {
          var cursor = req.result;
          if (!cursor) return;
          if (!isInternal(cursor.key)) n++;
          cursor.continue();
        };
        t.oncomplete = function () { resolve(n); };
        t.onerror = t.onabort = function () { reject(t.error || new Error('读取曲库数量失败')); };
      });
    });
  }

  function deleteGeneration(generation) {
    if (!generation) return Promise.resolve();
    var prefix = generationPrefix(generation);
    return tx('readwrite', function (store) {
      deleteRange(store, prefix);
    });
  }

  function discardDraft(id, generation) {
    return tx('readwrite', function (store) {
      if (generation) deleteRange(store, generationPrefix(generation));
      store.delete(STAGE_PREFIX + id);
    });
  }

  function storeRecordNow(record, opts) {
    opts = opts || {};
    if (!record || !record.id) return Promise.reject(new Error('曲谱记录缺少 id'));
    var id = String(record.id);
    var sourceFiles = record.files;

    // Compatibility for metadata-only records (and for callers that already
    // provide a v2 record). Binary chart files always go through the chunked
    // path below; put() remains a raw, single-record escape hatch.
    if (!Array.isArray(sourceFiles) || !sourceFiles.length) {
      if (record.storageVersion === STORAGE_VERSION && record.manifest) {
        return tx('readwrite', function (store) { store.put(record); }).then(function () { return record; });
      }
      return tx('readwrite', function (store) {
        var r = store.put(record);
        return wrap(r).then(function () { return record; });
      });
    }

    var generation = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    var chunkBytes = Number(opts.chunkBytes) > 0 ? Number(opts.chunkBytes) : CHUNK_BYTES;
    var blobs = [];
    var manifest = [];
    var totalChunks = 0;
    var totalBytes = 0;

    try {
      sourceFiles.forEach(function (f) {
        if (!f || !f.name) throw new Error('曲谱文件清单缺少文件名');
        var blob = normalizeBlob(f.data);
        if (!blob) throw new Error('曲谱文件数据类型不受支持：' + f.name);
        var chunks = Math.max(1, Math.ceil(blob.size / chunkBytes));
        blobs.push(blob);
        manifest.push({
          name: String(f.name),
          size: blob.size,
          mime: blob.type || '',
          chunks: chunks
        });
        totalChunks += chunks;
        totalBytes += blob.size;
      });
    } catch (e) {
      return Promise.reject(e);
    }

    var meta = {};
    Object.keys(record).forEach(function (k) { meta[k] = record[k]; });
    delete meta.files;
    meta.id = id;
    meta.storageVersion = STORAGE_VERSION;
    meta.generation = generation;
    meta.manifest = manifest;
    meta.updatedAt = Date.now();

    var stage = {
      id: STAGE_PREFIX + id,
      recordId: id,
      generation: generation,
      createdAt: Date.now(),
      totalChunks: totalChunks,
      totalBytes: totalBytes
    };

    var previousGeneration = null;
    var doneChunks = 0;
    var bytesDone = 0;

    return open().then(function () {
      return tx('readonly', function (store) {
        return Promise.all([
          wrap(store.get(id)),
          wrap(store.get(STAGE_PREFIX + id))
        ]);
      });
    }).then(function (pair) {
      var old = pair[0];
      var previousStage = pair[1];
      if (old && old.generation) previousGeneration = old.generation;
      // An earlier write that was killed before it could clean up leaves a
      // stage record plus some unreferenced chunks. We are about to replace
      // that stage key, so remove the abandoned generation first; otherwise
      // its chunks would become impossible to find again.
      var abandoned = previousStage && previousStage.generation !== generation
        ? previousStage.generation : null;
      return (abandoned ? deleteGeneration(abandoned).catch(function () {}) : Promise.resolve())
        .then(function () {
          return tx('readwrite', function (store) { store.put(stage); });
        });
    }).then(function () {
      // A simple sequential chain keeps transaction count bounded and gives
      // the browser's event loop / UI a chance to breathe between chunks.
      var chain = Promise.resolve();
      blobs.forEach(function (blob, fileIndex) {
        var count = manifest[fileIndex].chunks;
        for (var c = 0; c < count; c++) {
          (function (fi, ci, blobRef) {
            chain = chain.then(function () {
              if (closing) {
                var stop = new Error('页面正在关闭，已取消本次写入');
                stop.code = 'aborted';
                throw stop;
              }
              var start = ci * chunkBytes;
              var part = blobRef.slice(start, Math.min(blobRef.size, start + chunkBytes));
              return tx('readwrite', function (store) {
                store.put({ id: chunkKey(generation, fi, ci), data: part });
              }).then(function () {
                doneChunks++;
                bytesDone += part.size;
                if (opts.onProgress) {
                  try { opts.onProgress(doneChunks, totalChunks, bytesDone, totalBytes); } catch (e) { /* ignore */ }
                }
                return sleep(opts.yieldMs === undefined ? 0 : opts.yieldMs);
              });
            });
          })(fileIndex, c, blob);
        }
      });
      return chain;
    }).then(function () {
      if (closing) {
        var stop = new Error('页面正在关闭，已取消本次保存');
        stop.code = 'aborted';
        throw stop;
      }
      // The visible switch is a single transaction: before this commits all
      // readers keep seeing the old record (or no record); after it commits
      // every chunk is already durable.
      return tx('readwrite', function (store) {
        store.put(meta);
        store.delete(STAGE_PREFIX + id);
      }).then(function () {
        if (previousGeneration && previousGeneration !== generation) {
          return deleteGeneration(previousGeneration).catch(function () { /* best-effort GC */ })
            .then(function () { return meta; });
        }
        return meta;
      });
    }).catch(function (err) {
      // Best-effort cleanup. Even if the page dies before this runs, staged
      // chunks are unreachable and are swept after STALE_MS on a later visit.
      return discardDraft(id, generation).catch(function () {}).then(function () {
        if (err && (err.name === 'QuotaExceededError' || err.code === 22)) {
          throw new Error('本地存储空间不足，请删除一些曲谱后重试');
        }
        throw err;
      });
    });
  }

  function storeRecord(record, opts) {
    var id = record && record.id ? String(record.id) : '';
    if (!id) return storeRecordNow(record, opts);
    var previous = saveQueues[id] || Promise.resolve();
    var task = previous.catch(function () {}).then(function () {
      return storeRecordNow(record, opts);
    });
    var tail = task.then(function (value) {
      if (saveQueues[id] === tail) delete saveQueues[id];
      return value;
    }, function (err) {
      if (saveQueues[id] === tail) delete saveQueues[id];
      throw err;
    });
    saveQueues[id] = tail;
    return tail;
  }

  function hydrate(record) {
    if (!record) return Promise.resolve(record);
    if (record.storageVersion !== STORAGE_VERSION || !Array.isArray(record.manifest)) {
      return Promise.resolve(record);
    }
    var generation = record.generation;
    var files = [];

    function readFile(f, fileIndex) {
      var out = new Uint8Array(f.size || 0);
      var offset = 0;
      var chain = Promise.resolve();
      for (var c = 0; c < f.chunks; c++) {
        (function (ci) {
          chain = chain.then(function () {
            return tx('readonly', function (store) {
              return wrap(store.get(chunkKey(generation, fileIndex, ci)));
            }).then(function (part) {
              if (!part || !(part.data instanceof Blob)) {
                throw new Error('本地曲谱数据不完整：' + f.name);
              }
              return part.data.arrayBuffer();
            }).then(function (buf) {
              var bytes = new Uint8Array(buf);
              if (offset + bytes.byteLength > out.byteLength) {
                throw new Error('本地曲谱数据长度异常：' + f.name);
              }
              out.set(bytes, offset);
              offset += bytes.byteLength;
            });
          });
        })(c);
      }
      return chain.then(function () {
        if (offset !== f.size) throw new Error('本地曲谱数据长度异常：' + f.name);
        files.push({ name: f.name, data: out.buffer });
      });
    }

    var chain = Promise.resolve();
    record.manifest.forEach(function (f, i) {
      chain = chain.then(function () { return readFile(f, i); });
    });
    return chain.then(function () {
      var full = {};
      Object.keys(record).forEach(function (k) { full[k] = record[k]; });
      full.files = files;
      return full;
    });
  }

  function del(id) {
    return tx('readwrite', function (store) {
      return new Promise(function (resolve, reject) {
        var got = store.get(id);
        got.onsuccess = function () {
          var rec = got.result;
          store.delete(id);
          store.delete(STAGE_PREFIX + id);
          if (rec && rec.storageVersion === STORAGE_VERSION && rec.generation) {
            deleteRange(store, generationPrefix(rec.generation));
          }
          resolve(true);
        };
        got.onerror = function () { reject(got.error || new Error('删除读取失败')); };
      });
    });
  }

  // Remove only the visible metadata entry. Unlike del(), this keeps the
  // generation's chunk records: used when a record is moved to another id
  // (for example a FileBridge-synced chart adopting its canonical "phira:id").
  function delMeta(id) {
    return tx('readwrite', function (store) {
      store.delete(id);
      store.delete(STAGE_PREFIX + id);
    });
  }

  function cleanupStale(maxAgeMs) {
    maxAgeMs = maxAgeMs === undefined ? STALE_MS : maxAgeMs;
    var cutoff = Date.now() - maxAgeMs;
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var store = t.objectStore(STORE);
        var range = IDBKeyRange.bound(STAGE_PREFIX, STAGE_PREFIX + '\uffff');
        var req = store.openCursor(range);
        var stale = [];
        req.onsuccess = function () {
          var cursor = req.result;
          if (!cursor) return;
          var value = cursor.value;
          if (value && value.createdAt && value.createdAt < cutoff) stale.push(value);
          cursor.continue();
        };
        t.oncomplete = function () { resolve(stale); };
        t.onerror = t.onabort = function () {
          reject(t.error || new Error('清理暂存曲谱失败'));
        };
      });
    }).then(function (stale) {
      return stale.reduce(function (chain, stage) {
        return chain.then(function () {
          return tx('readwrite', function (store) {
            deleteRange(store, generationPrefix(stage.generation));
            store.delete(STAGE_PREFIX + stage.recordId);
          });
        }).catch(function () { /* GC must never block startup */ });
      }, Promise.resolve());
    }).catch(function () { /* optional housekeeping */ });
  }

  function close() {
    var pending = dbPromise;
    dbPromise = null;
    if (!pending) return Promise.resolve();
    return pending.then(function (db) {
      try { db.close(); } catch (e) { /* ignore */ }
    }, function () { /* ignore */ });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', function () { closing = true; });
    if (window.addEventListener) {
      window.addEventListener('pageshow', function () { closing = false; });
    }
  }

  var idb = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    CHUNK_BYTES: CHUNK_BYTES,
    open: open,
    close: close,

    // Raw single-record write, kept for small metadata/test records. New chart
    // saves (with binary files) use storeRecord() below.
    put: function (record) {
      return tx('readwrite', function (store) {
        var r = store.put(record);
        return wrap(r);
      }).catch(function (e) {
        if (e && (e.name === 'QuotaExceededError' || e.code === 22)) {
          throw new Error('本地存储空间不足，请删除一些曲谱后重试');
        }
        throw e;
      });
    },

    storeRecord: storeRecord,
    hydrate: hydrate,

    get: function (id) {
      return tx('readonly', function (store) {
        return wrap(store.get(id));
      });
    },

    has: function (id) {
      return tx('readonly', function (store) {
        return wrap(store.count(id)).then(function (n) { return n > 0; });
      });
    },

    list: list,
    keys: keys,
    del: del,
    delMeta: delMeta,

    clear: function () {
      return tx('readwrite', function (store) {
        var r = store.clear();
        return wrap(r);
      });
    },

    count: count,
    cleanupStale: cleanupStale,

    estimate: function () {
      if (navigator.storage && navigator.storage.estimate) {
        return navigator.storage.estimate().catch(function () { return null; });
      }
      return Promise.resolve(null);
    }
  };

  APP.idb = idb;
})();
