# FileBridge 本机文件库（IndexedDB）共享对接说明

> 面向：需要在**同一个“本机文件”目录**里读写文件的其它项目 / 其它 Agent。
> 版本：2026-12（FileBridge 本轮更新后）。
> **兼容性承诺：FileBridge 本轮没有改数据库名、版本、表结构或字段。**
> 按本文写入的文件，文件桥能正常列出、预览、编辑、重命名、删除、上传；
> 文件桥自己下载/导入的文件，其它项目也能直接读取。
>
> 本文附带的客户端代码已在真实 Edge（`file://` 页面）里对文件桥做过双向验证：
> 其它项目写入 → 文件桥列表/预览可读；文件桥写入 → 其它项目可读；
> `parts` 分片也能互相读取。

---

## 0. 先看这 5 条（踩错任何一条都会“看不到文件”）

1. **必须同源。** IndexedDB 按浏览器 + 源（origin）隔离。
   文件桥在平板上是用 **`file://`** 打开 `project/filebridge/abc/client-A/index.html` 的。
   其它项目也必须是**同一台设备、同一个浏览器、同一个用户配置**下的
   **`file://` 页面**。
   - ✅ `file:///sdcard/xxx/other/index.html`
   - ❌ `http://192.168.40.90:8080/...`（不同源，永远看不到）
   - ❌ 另一台手机 / 另一个浏览器 / 无痕模式（各自独立的库）

2. **数据库名固定：`filebridge`，版本固定：`1`。**
   **绝对不要**为了加自己的表把版本升到 2、3……
   文件桥用 `indexedDB.open('filebridge', 1)` 打开；库已存在版本 2 时，
   浏览器会直接抛 `VersionError`，文件桥会**整个打不开**（所有文件都像丢了）。
   需要自己的表 → 另开一个**不同名字**的数据库。

3. **表名固定：`nodes`；主键：`id`；索引：`parent`。**
   一个表同时存“文件夹”和“文件”，靠 `type: 'folder' | 'file'` 区分。
   文件桥的“本机文件”根目录固定是 `id: 'root'`，`parent: null`。

4. **所有 id / parent 都必须是字符串。**
   不要用数字 id。索引键的类型参与匹配，数字 `1` 和字符串 `'1'` 不是一回事，
   会出现“写进去了但列表里没有”。

5. **一次写入用一个 `readwrite` 事务，等 `transaction.oncomplete` 再算成功。**
   IndexedDB 事务是原子的：要么整个提交，要么整个回滚。
   这样即使写入失败（配额不足、页面被杀），也不会留下半截记录。

---

## 1. 数据模型（照抄即可）

```jsonc
// 文件夹
{
  "id": "n_lx2k9_ab12cd3",      // 字符串，全局唯一；不要用数字
  "parent": "root",              // 父文件夹 id；根目录的 parent 是 null
  "name": "共享目录",             // 显示名，不要含 \ / : * ? " < > |
  "type": "folder",
  "createdAt": 1765500000000,    // 毫秒时间戳（建议写）
  "updatedAt": 1765500000000
}

// 文件（普通写法：整个 Blob）
{
  "id": "n_lx2ka_ef45gh6",
  "parent": "n_lx2k9_ab12cd3",
  "name": "报告.pdf",
  "type": "file",
  "mime": "application/pdf",
  "size": 1234567,               // 必须等于 blob.size
  "blob": Blob,                  // 真正的文件内容
  "createdAt": 1765500000000,
  "updatedAt": 1765500000000
}

// 文件（大文件分片写法，可选；文件桥 2026-12 起支持）
{
  "id": "n_lx2kb_ij78kl9",
  "parent": "root",
  "name": "大视频.mp4",
  "type": "file",
  "mime": "video/mp4",
  "size": 1073741824,
  "parts": [Blob, Blob, Blob],   // 按顺序拼接；不要和 blob 同时存在
  "createdAt": 1765500000000,
  "updatedAt": 1765500000000
}
```

要点：

- `blob` 与 `parts` **二选一**。文件桥读取时：`blob` 优先，
  没有 `blob` 就把 `parts` 依次拼成 Blob（`new Blob(parts)`，不复制字节）。
- `size` 必须真实，文件桥用它显示大小和统计占用；写错只会显示错，不影响读。
- `mime` 可为空字符串；为空时文件桥按扩展名判断。
- `createdAt` / `updatedAt` 建议写，不写也能被列出。
- **父文件夹必须先存在**。`parent` 指向不存在的 id 时，节点是“孤儿”，
  哪个列表都不会显示（文件桥的修复扫描会把它计入 `orphaned`，但不会删）。

---

## 2. 可直接复制的共享客户端（`FBShared`）

把下面整段放到其它项目的页面里（经典脚本，不需要打包工具）。
它只做几件事：打开共享库、列目录、读节点、取内容、确保文件夹、写文件。

```js
/* fb-shared-idb.js —— 与 FileBridge 共用“本机文件”库
 * 兼容：filebridge / version 1 / nodes / keyPath:id / index:parent
 * 约束：不要改 DB_VERSION；不要 clear()；不要 deleteDatabase()。
 */
(function (global) {
    'use strict';

    var DB_NAME = 'filebridge';
    var DB_VERSION = 1;      // 必须与文件桥一致，绝不升级
    var STORE = 'nodes';
    var ROOT = 'root';

    function open() {
        return new Promise(function (resolve, reject) {
            var req;
            try {
                req = indexedDB.open(DB_NAME, DB_VERSION);
            } catch (e) { reject(e); return; }

            // 如果文件桥还没打开过，就按文件桥完全相同的结构把库建好。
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
                // 别的页面要升级时，主动让路，避免把对方 blocked 死。
                db.onversionchange = function () { db.close(); };
                if (!db.objectStoreNames.contains(STORE)) {
                    db.close();
                    reject(new Error('共享库里没有 nodes 表：请先打开一次文件桥'));
                    return;
                }
                resolve(db);
            };
            req.onerror = function () { reject(req.error || new Error('打开 IndexedDB 失败')); };
            req.onblocked = function () {
                reject(new Error('IndexedDB 被其它页面占用（onblocked）'));
            };
        });
    }

    function reqP(request) {
        return new Promise(function (resolve, reject) {
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () {
                reject(request.error || new Error('IndexedDB 请求失败'));
            };
        });
    }

    function done(tx) {
        return new Promise(function (resolve, reject) {
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error || new Error('事务失败')); };
            tx.onabort = function () { reject(tx.error || new Error('事务被中止')); };
        });
    }

    function uid() {
        return 'n_' + Date.now().toString(36) + '_' +
            Math.random().toString(36).slice(2, 9);
    }

    function cleanName(name) {
        name = String(name == null ? '' : name).trim();
        if (!name) { throw new Error('名称不能为空'); }
        if (/[\\/:*?"<>|]/.test(name)) {
            throw new Error('名称不能包含 \\ / : * ? " < > |');
        }
        return name;
    }

    function splitExt(name) {
        var i = name.lastIndexOf('.');
        if (i <= 0) { return [name, '']; }
        return [name.slice(0, i), name.slice(i)];
    }

    function uniqueName(name, siblings) {
        var taken = {};
        siblings.forEach(function (s) { taken[String(s.name).toLowerCase()] = true; });
        if (!taken[name.toLowerCase()]) { return name; }
        var p = splitExt(name);
        for (var i = 1; i < 9999; i++) {
            var candidate = p[0] + ' (' + i + ')' + p[1];
            if (!taken[candidate.toLowerCase()]) { return candidate; }
        }
        return p[0] + ' (' + Date.now() + ')' + p[1];
    }

    /** 列出某个文件夹的直接子项。parentId 传 'root' 或省略 = 本机文件根。 */
    function list(parentId) {
        parentId = parentId || ROOT;
        return open().then(function (db) {
            var t = db.transaction(STORE, 'readonly');
            var index = t.objectStore(STORE).index('parent');
            return reqP(index.getAll(parentId)).then(function (items) {
                db.close();
                items.sort(function (a, b) {
                    if (a.type !== b.type) { return a.type === 'folder' ? -1 : 1; }
                    return String(a.name).localeCompare(String(b.name), 'zh-CN');
                });
                return items;
            }, function (err) { db.close(); throw err; });
        });
    }

    function get(id) {
        return open().then(function (db) {
            var t = db.transaction(STORE, 'readonly');
            return reqP(t.objectStore(STORE).get(id)).then(function (node) {
                db.close();
                return node || null;
            }, function (err) { db.close(); throw err; });
        });
    }

    /** 取真实内容：兼容文件桥的 blob 和 parts 两种存法。 */
    function blobOf(node) {
        if (!node) { return null; }
        if (node.blob) { return node.blob; }
        if (node.parts && node.parts.length) {
            return new Blob(node.parts, { type: node.mime || '' });
        }
        return null;
    }

    /** 确保某目录下有一个同名文件夹；返回该文件夹节点。 */
    function ensureFolder(parentId, name) {
        parentId = parentId || ROOT;
        try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
        return open().then(function (db) {
            return new Promise(function (resolve, reject) {
                var t = db.transaction(STORE, 'readwrite');
                var store = t.objectStore(STORE);
                var got = store.index('parent').getAll(parentId);
                var result = null;

                got.onsuccess = function () {
                    var kids = got.result || [];
                    var lower = name.toLowerCase();
                    for (var i = 0; i < kids.length; i++) {
                        if (String(kids[i].name).toLowerCase() !== lower) { continue; }
                        if (kids[i].type === 'folder') {
                            result = kids[i];
                            return;
                        }
                        // 同名的是文件：不能再建同名文件夹，让调用方处理。
                        reject(new Error('同名文件已存在：' + kids[i].name));
                        t.abort();
                        return;
                    }
                    var now = Date.now();
                    result = {
                        id: uid(), parent: parentId, name: name, type: 'folder',
                        createdAt: now, updatedAt: now,
                    };
                    store.put(result);
                };
                t.oncomplete = function () { db.close(); resolve(result); };
                t.onerror = t.onabort = function () {
                    db.close();
                    reject(t.error || new Error('创建文件夹失败'));
                };
            });
        });
    }

    /**
     * 写入一个文件。
     * @param {string} parentId   目标文件夹 id（'root' = 本机文件根）
     * @param {string} name       文件名
     * @param {Blob}   blob       内容（不要传 ArrayBuffer/string）
     * @param {object} [opts]
     *        opts.mime        MIME 类型
     *        opts.onConflict  'rename'(默认) | 'overwrite' | 'fail'
     * @returns {Promise<object>} 实际写入的节点（rename 后 name 可能变了）
     */
    function addFile(parentId, name, blob, opts) {
        opts = opts || {};
        parentId = parentId || ROOT;
        try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
        if (!(blob instanceof Blob)) {
            return Promise.reject(new Error('第三个参数必须是 Blob'));
        }
        var mime = opts.mime || blob.type || 'application/octet-stream';
        var conflict = opts.onConflict || 'rename';

        return open().then(function (db) {
            return new Promise(function (resolve, reject) {
                var t = db.transaction(STORE, 'readwrite');
                var store = t.objectStore(STORE);
                var got = store.index('parent').getAll(parentId);
                var result = null;

                got.onsuccess = function () {
                    var kids = got.result || [];
                    var lower = name.toLowerCase();
                    var same = null;
                    for (var i = 0; i < kids.length; i++) {
                        if (String(kids[i].name).toLowerCase() === lower) {
                            same = kids[i];
                            break;
                        }
                    }

                    if (same && same.type === 'file' && conflict === 'overwrite') {
                        // 覆盖内容但保留 id：文件桥里的引用、标签页都继续有效。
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
                        reject(new Error('同名文件或文件夹已存在：' + same.name));
                        t.abort();
                        return;
                    }
                    var finalName = same ? uniqueName(name, kids) : name;
                    var now = Date.now();
                    result = {
                        id: uid(),
                        parent: parentId,
                        name: finalName,
                        type: 'file',
                        mime: mime,
                        size: blob.size,
                        blob: blob,
                        createdAt: now,
                        updatedAt: now,
                    };
                    store.put(result);
                };
                t.oncomplete = function () { db.close(); resolve(result); };
                t.onerror = t.onabort = function () {
                    db.close();
                    reject(t.error || new Error('写入文件失败'));
                };
            });
        });
    }

    /**
     * 只给“大文件/分片”场景用：直接写 parts 数组，不合并成大 Blob。
     * parts 顺序就是文件顺序；size 必须等于总字节数。
     */
    function addFileParts(parentId, name, parts, size, mime, opts) {
        opts = opts || {};
        parentId = parentId || ROOT;
        try { name = cleanName(name); } catch (e) { return Promise.reject(e); }
        if (!Array.isArray(parts) || !parts.length) {
            return Promise.reject(new Error('parts 不能为空'));
        }
        try {
            parts = parts.map(function (p) {
                if (!(p instanceof Blob)) {
                    throw new Error('parts 里必须都是 Blob');
                }
                return p;
            });
        } catch (e) { return Promise.reject(e); }

        var total = 0;
        parts.forEach(function (p) { total += p.size; });
        if (size != null && Number(size) !== total) {
            return Promise.reject(new Error('size 与 parts 总字节不一致'));
        }
        var realMime = mime || 'application/octet-stream';
        var conflict = opts.onConflict || 'rename';

        return open().then(function (db) {
            return new Promise(function (resolve, reject) {
                var t = db.transaction(STORE, 'readwrite');
                var store = t.objectStore(STORE);
                var got = store.index('parent').getAll(parentId);
                var result = null;

                got.onsuccess = function () {
                    var kids = got.result || [];
                    var lower = name.toLowerCase();
                    var same = null;
                    for (var i = 0; i < kids.length; i++) {
                        if (String(kids[i].name).toLowerCase() === lower) {
                            same = kids[i];
                            break;
                        }
                    }
                    if (same && same.type === 'file' && conflict === 'overwrite') {
                        delete same.blob;
                        same.parts = parts;
                        same.size = total;
                        same.mime = realMime;
                        same.updatedAt = Date.now();
                        store.put(same);
                        result = same;
                        return;
                    }
                    if (same && conflict === 'fail') {
                        reject(new Error('同名文件或文件夹已存在：' + same.name));
                        t.abort();
                        return;
                    }
                    var finalName = same ? uniqueName(name, kids) : name;
                    var now = Date.now();
                    result = {
                        id: uid(),
                        parent: parentId,
                        name: finalName,
                        type: 'file',
                        mime: realMime,
                        size: total,
                        parts: parts,
                        createdAt: now,
                        updatedAt: now,
                    };
                    store.put(result);
                };
                t.oncomplete = function () { db.close(); resolve(result); };
                t.onerror = t.onabort = function () {
                    db.close();
                    reject(t.error || new Error('写入分片失败'));
                };
            });
        });
    }

    global.FBShared = {
        DB_NAME: DB_NAME,
        DB_VERSION: DB_VERSION,
        STORE: STORE,
        ROOT: ROOT,
        open: open,
        list: list,
        get: get,
        blobOf: blobOf,
        ensureFolder: ensureFolder,
        addFile: addFile,
        addFileParts: addFileParts,
    };
})(window);
```

> 说明：`addFileParts` 不会把分片合并成大 Blob；它直接把 `parts` 数组写进节点，
> 和文件桥的存法完全一致。边下边写的用法见第 6 节。
> 普通项目直接 `addFile` 存一个 Blob 即可，Chrome 会把它作为 blob 引用存放，
> **不要**先 `arrayBuffer()` / base64。

---

## 3. 典型用法

### 3.1 放进“本机文件”根目录（和文件桥完全同一个列表）

```js
FBShared.addFile('root', '共享说明.txt',
    new Blob(['来自其它项目\n'], { type: 'text/plain' }),
    { mime: 'text/plain;charset=utf-8' })
  .then(function (node) {
      console.log('已写入', node.name, node.id);
  });
```

### 3.2 建一个专用子目录（推荐，避免和用户的文件混在一起）

```js
FBShared.ensureFolder('root', '其它项目').then(function (folder) {
    return FBShared.addFile(folder.id, '导出.json',
        new Blob([JSON.stringify({ hello: 'world' })],
                 { type: 'application/json' }),
        { mime: 'application/json' });
});
```

### 3.3 读取文件桥里的文件

```js
FBShared.list('root').then(function (items) {
    items.forEach(function (n) {
        if (n.type !== 'file') { return; }
        var blob = FBShared.blobOf(n);   // 兼容 blob 和 parts
        console.log(n.name, n.size, blob && blob.size);
    });
});
```

### 3.4 读取/修改后写回（保留 id，文件桥里的位置不变）

```js
FBShared.get(id).then(function (node) {
    var blob = FBShared.blobOf(node);
    return blob.text().then(function (text) {
        var next = text + '\n追加一行';
        return FBShared.addFile(node.parent, node.name,
            new Blob([next], { type: node.mime || 'text/plain' }),
            { mime: node.mime, onConflict: 'overwrite' });
    });
});
```

### 3.5 删除（其它项目要删自己写的文件时）

```js
function removeNode(id) {
    return FBShared.open().then(function (db) {
        return new Promise(function (resolve, reject) {
            var t = db.transaction('nodes', 'readwrite');
            t.objectStore('nodes').delete(id);
            t.oncomplete = function () { db.close(); resolve(true); };
            t.onerror = t.onabort = function () {
                db.close(); reject(t.error || new Error('删除失败'));
            };
        });
    });
}
```

> 删除文件夹不会自动删子节点。文件桥的“删除文件夹”是递归的；
> 其它项目若要递归删除，请自己先遍历 `list(id)` 再逐个删，或直接调文件桥 API。

---

## 4. 文件桥会怎么对待这些文件

| 操作 | 文件桥行为 |
|---|---|
| 列表 | `DB.list(parent)` 直接读 `nodes`，按文件夹优先、名称排序 |
| 预览/打开 | `DB.get(id)` → `blobOf(node)`，所以 `blob` 和 `parts` 都支持 |
| 文本编辑保存 | `DB.writeFile(id, blob)`：覆盖 `blob`、删除 `parts`、保留 id |
| 重命名 | 只改 `name`；同目录同名会被拒绝 |
| 移动 | 改 `parent`；不会动物件内容 |
| 删除 | 按 id 递归删除（文件夹） |
| 上传到 B 端 | `DB.get` → `blobOf` → PUT 原始字节 |
| 导出/分享 | `DB.asFile` → `new File([blobOf(node)], ...)` |
| 占用统计 | 累加 `size`（不读 blob） |

因此：**只要字段写对，其它项目写入的文件和文件桥自己下载的文件没有区别。**

---

## 5. 写入安全：你最担心的“一个坏键导致全部不可访问”

先给结论：

- **IndexedDB 不会因为一条记录写坏就让整个库不可读。** 事务是原子的，
  一次 `put` 要么完整提交、要么完全回滚；不会有“写了一半”的记录。
- 真正会让“全部文件像丢了一样”的，是下面几种**人为操作**：
  1. **升级数据库版本**（`open(name, 2)`）→ 文件桥 `open(name, 1)` 抛
     `VersionError`，整个功能起不来。**绝对不要做。**
  2. **`objectStore.clear()` / `indexedDB.deleteDatabase()`** → 真删。
  3. 写入不可克隆的对象（函数、DOM 节点、循环引用）→ `DataCloneError`，
     事务回滚；本身不会伤其它记录，但如果代码没捕获，会表现为“保存失败”。
  4. 配额耗尽（`QuotaExceededError`）→ 当前事务回滚；如果浏览器存储已经
     接近上限，后续写入都会失败。先清理空间或调用
     `navigator.storage.persist()` 申请持久化。
  5. 页面在事务提交前被杀 → 该事务回滚，旧数据仍在。
- 文件桥 2026-12 起还加了两层保护：
  - `DB.list()` 的 `getAll` 失败时自动退化为游标逐条读，**跳过坏键**；
  - 设置页「检查并修复本机文件」只删除**读不出来的那一条**，不碰健康文件。

### 写文件时的硬性规则

1. **一个 `readwrite` 事务里完成“查重 + put”**，并等 `oncomplete`。
   不要先 `getAll` 提交、再开新事务 `put`（中间可能被别的页面插入同名项）。
2. **节点只用普通对象、字符串、数字、布尔、Blob、数组。**
   不要塞函数、类实例、DOM、`FileSystemHandle`。
3. **`id` 必须全局唯一**；建议用本文的 `uid()`。
4. **`parent` 必须先存在**，且类型是字符串。
5. **`type` 只能是 `'folder'` 或 `'file'`**，不要写 `'dir'`
   （`dir` 是 B 端/设备端的写法，本机库不认）。
6. **同名检查用 `toLowerCase()`**，和文件桥保持一致（Windows 习惯）。
7. **写完通知页面刷新**：IndexedDB 没有跨标签页变更事件，
   文件桥不会自动感知其它项目刚写的文件；回到文件桥后退出目录再进即可刷新。
8. 大文件**直接存 Blob**；不要 `FileReader.readAsArrayBuffer` 再转 base64。
   1 GB 文件那样做会先把内存打爆。

---

## 6. 大文件与 `parts`（可选，进阶）

文件桥本轮把“下载大文件”改成了分片写入：

- 每收到 512KB 的 WebSocket 分片 → `new Blob([chunk])`；
- 分片 Blob 放进数组，**不合并成一个大 ArrayBuffer**；
- 结束时一次 `put({ size, parts: [Blob...] })`；
- 读取时 `DB.blobOf(node)` 用 `new Blob(parts)` 懒拼接。

其它项目如果也要写超大文件，可以照这个模式：

```js
var parts = [];
// 循环：收到一块数据
parts.push(new Blob([chunk]));      // chunk: ArrayBuffer / Uint8Array
// 结束：
FBShared.addFileParts(folderId, 'big.bin', parts, totalBytes,
                      'application/octet-stream', { onConflict: 'rename' });
```

注意：

- `parts` 里必须都是 Blob；顺序就是文件顺序；
- `size` 必须等于所有分片字节数之和；
- **不要**同时写 `blob` 和 `parts`；
- 分片数量不要极端（几千个可以，几十万个会让列表/统计变慢）。

---

## 7. 并发 / 多页面

- 多个页面同时打开同一个库是允许的；每个页面各自 `open()`、用完 `close()`。
- 本文的写法是“每次操作 open 一个连接，操作完 close”，最省心。
- 如果长期保持连接，务必设置：
  ```js
  db.onversionchange = function () { db.close(); };
  ```
  否则将来文件桥升级版本时会被你的页面 `blocked` 住。
- 不要在两个标签页里同时“覆盖同一个 id 的大文件”；后提交的覆盖先提交的
  （IndexedDB 没有乐观锁）。需要互斥时用 `localStorage` 或 BroadcastChannel
  自己做锁。

---

## 8. 自检（30 秒确认真的同库）

在其它项目的页面控制台执行：

```js
indexedDB.databases().then(console.log);
// 应能看到 {name: 'filebridge', version: 1}

FBShared.list('root').then(function (items) {
    console.log('根目录条目', items.map(function (n) {
        return n.type + ':' + n.name;
    }));
});
```

然后在文件桥里：

1. 打开「本机文件」；
2. 应看到 `其它项目` 文件夹 / 刚写的文件；
3. 点开能预览，重命名能生效，删除能删掉。

反向验证：在文件桥里下载/新建一个文件，回到其它项目执行
`FBShared.list('root')`，应能列出同一个名字和同一个 `id`。

---

## 9. 常见故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| `FBShared.list` 为空，但文件桥里有文件 | 不同源（http vs file / 另一浏览器 / 无痕） | 用同一浏览器、同一配置、`file://` 打开 |
| `VersionError` | 有人把库升到了 2+ | 不要升版本；如已发生，需把版本改回 1 或另开新库（**不要删库**） |
| 文件桥打开后空白/报错 | 共享库缺 `nodes` 表 | 用本文 `open()` 的 `onupgradeneeded` 建表；或先打开一次文件桥 |
| 写进去但列表没有 | `parent` 是数字 / 指向不存在的 id / id 重复 | 全部用字符串；先建父文件夹 |
| 文件桥里能看到但打不开 | 节点没有 `blob`/`parts`，或 `parts` 里有非 Blob | 用 `FBShared.blobOf` 自检 |
| `DataCloneError` | 节点里塞了函数/DOM/循环引用 | 只放可结构化克隆的普通数据 |
| `QuotaExceededError` | 空间不足 | 清理旧文件；`navigator.storage.estimate()` 查看 |
| 另一个标签页写完后文件桥不刷新 | IDB 无变更事件 | 退出目录再进 / 刷新页面 |

---

## 10. 明确禁止

- ❌ `indexedDB.open('filebridge', 2)` 或更高版本
- ❌ 在 `onupgradeneeded` 里删表、改主键、改索引
- ❌ `store.clear()`、`indexedDB.deleteDatabase('filebridge')`
- ❌ 把 `nodes` 里的记录整体读出来再“重写整个库”
- ❌ 用 `localStorage` 存文件内容（配额只有几 MB）
- ❌ 把二进制转 base64 存字符串
- ❌ 在文件桥正在写大文件时，另一个页面去 `clear()` 或升级

---

## 11. 变更记录

| 日期 | 变化 | 对其它项目的影响 |
|---|---|---|
| 2026-12 | 文件桥支持大文件分片 `parts`；增加坏键隔离与「检查并修复」 | **结构未变**；旧写法 `blob` 继续有效 |
| 之前 | `filebridge` v1 / `nodes` / `keyPath:id` / `index:parent` | 本文基线 |

---

## 12. 一句话给其它 Agent

> 用 `indexedDB.open('filebridge', 1)`，在 `nodes` 表里按
> `{id, parent, name, type, mime, size, blob, createdAt, updatedAt}` 写，
> `parent: 'root'` 就是文件桥的“本机文件”根目录；
> **不要升版本、不要 clear、不要转 base64**，写完等 `oncomplete`。
> 页面必须是同一设备同一浏览器的 `file://` 页面。
