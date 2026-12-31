/*
 * Zip / 7z support for the A-side IndexedDB store.
 *
 * 7-Zip is compiled to WebAssembly (vendor/7zz.umd.js + embedded wasm in
 * vendor/7zz.wasm.b64.js). The wasm is embedded as base64 because the A page
 * is opened from file:// where fetch() of a local .wasm file is unreliable.
 *
 * The module is loaded lazily on the first archive operation; normal browsing
 * never pays for it. 7-Zip itself can read/write both zip and 7z, including
 * password-protected archives, so one implementation covers everything.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var DB = WH.DB;

    var scriptCache = {};
    var modulePromise = null;
    var capture = { logs: [], errs: [], active: false };
    var sequence = 0;
    var queue = Promise.resolve();

    function extOf(name) {
        var i = String(name || '').lastIndexOf('.');
        return i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
    }

    function formatOf(name) {
        var ext = extOf(name);
        return (ext === 'zip' || ext === '7z') ? ext : '';
    }

    function isArchive(name) {
        return !!formatOf(name);
    }

    function loadScript(src) {
        if (scriptCache[src]) { return scriptCache[src]; }
        scriptCache[src] = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = function () { resolve(); };
            s.onerror = function () {
                delete scriptCache[src];
                reject(new Error('无法加载组件: ' + src +
                    '（请确认 client-A 的 js/ 与 vendor/ 目录已完整拷贝）'));
            };
            document.head.appendChild(s);
        });
        return scriptCache[src];
    }

    function base64ToArrayBuffer(b64) {
        var bin = window.atob(String(b64 || ''));
        var len = bin.length;
        var bytes = new Uint8Array(len);
        for (var i = 0; i < len; i++) { bytes[i] = bin.charCodeAt(i); }
        return bytes.buffer;
    }

    function loadModule() {
        if (modulePromise) { return modulePromise; }
        modulePromise = (async function () {
            if (typeof window.WebAssembly === 'undefined') {
                throw new Error('当前浏览器不支持 WebAssembly，无法使用 zip/7z 压缩与解压');
            }
            // Older tablet WebViews may load a script whose syntax they cannot
            // parse: `onload` still fires but no global is created. Keep the
            // browser's own error text so the failure is diagnosable.
            var scriptErrors = [];
            var onError = function (ev) {
                if (ev && ev.message) { scriptErrors.push(String(ev.message)); }
            };
            if (window.addEventListener) { window.addEventListener('error', onError); }
            try {
                if (!window.FB7Z_WASM_BASE64) { await loadScript('vendor/7zz.wasm.b64.js'); }
                if (!window.SevenZip) { await loadScript('vendor/7zz.umd.js'); }
            } finally {
                if (window.removeEventListener) { window.removeEventListener('error', onError); }
            }
            // Normally the classic script's top-level `var` is already on
            // window; this also covers a global binding that stayed lexical.
            if (!window.SevenZip && typeof SevenZip !== 'undefined') {
                window.SevenZip = SevenZip;
            }
            if (!window.SevenZip) {
                throw new Error('7-Zip 组件未加载' +
                    (scriptErrors.length ? '：' + scriptErrors[0] : '（脚本已加载但没有注册组件）'));
            }
            if (!window.FB7Z_WASM_BASE64) { throw new Error('7-Zip 数据未加载'); }
            var wasmBinary = base64ToArrayBuffer(window.FB7Z_WASM_BASE64);
            var mod;
            try {
                mod = await window.SevenZip({
                    wasmBinary: wasmBinary,
                    // Never block waiting for a password prompt; -p is always
                    // supplied explicitly by the caller.
                    stdin: function () { return null; },
                    print: function (s) { if (capture.active) { capture.logs.push(String(s)); } },
                    printErr: function (s) { if (capture.active) { capture.errs.push(String(s)); } },
                });
            } catch (err) {
                var why = String((err && err.message) || err || '');
                if (/illegal type|BigInt|i64|WebAssembly/i.test(why)) {
                    throw new Error('当前浏览器的 WebAssembly 无法加载 7-Zip 组件（' +
                        why + '）；请升级 Chrome 或改用新版浏览器');
                }
                throw err;
            }
            // Some archive formats set extracted permissions to 000; ignore
            // that so folders remain traversable (same workaround as the npm
            // package's CLI wrapper).
            var chmodOrig = mod.FS.chmod;
            mod.FS.chmod = function (path, mode, dontFollow) {
                if (!mode) { return; }
                return chmodOrig.call(mod.FS, path, mode, dontFollow);
            };
            return mod;
        })();
        modulePromise.catch(function () { modulePromise = null; });
        return modulePromise;
    }

    function serialize(fn) {
        var run = queue.then(fn, fn);
        queue = run.catch(function () {});
        return run;
    }

    function run7z(sz, args) {
        capture.logs = [];
        capture.errs = [];
        capture.active = true;
        var code = 0;
        try {
            var ret = sz.callMain(args);
            code = (typeof ret === 'number') ? ret : 0;
        } catch (e) {
            if (e && (e.name === 'ExitStatus' || typeof e.status === 'number')) {
                code = e.status || 1;
            } else {
                capture.active = false;
                throw e;
            }
        }
        capture.active = false;
        return { code: code || 0, logs: capture.logs.slice(), errs: capture.errs.slice() };
    }

    function failureText(result, password) {
        var all = result.logs.concat(result.errs).join('\n');
        if (/wrong password|data error in encrypted|can not open encrypted archive/i.test(all)) {
            return password ? '解压失败：密码错误' : '解压失败：这个压缩包需要密码';
        }
        if (/can not open the file as archive|is not archive|unexpected end of archive|cannot open file as archive/i.test(all)) {
            return '解压失败：文件不是有效的压缩包，或已损坏';
        }
        var lines = all.split(/\r?\n/).map(function (s) {
            return s.replace(/[\b]+/g, '').trim();
        }).filter(Boolean);
        var tail = lines.length ? lines[lines.length - 1] : '';
        if (tail.length > 180) { tail = tail.slice(0, 180) + '…'; }
        return '压缩操作失败' + (tail ? '：' + tail : '（7-Zip 退出码 ' + result.code + '）');
    }

    function fsExists(sz, path) {
        try { sz.FS.stat(path); return true; } catch (e) { return false; }
    }

    function fsMkdirp(sz, path) {
        var parts = String(path || '').split('/').filter(Boolean);
        var cur = '';
        parts.forEach(function (p) {
            cur += '/' + p;
            if (!fsExists(sz, cur)) {
                try { sz.FS.mkdir(cur); } catch (e) { /* raced or exists */ }
            }
        });
    }

    function fsRemove(sz, path) {
        var st;
        try { st = sz.FS.stat(path); } catch (e) { return; }
        try {
            if (sz.FS.isDir(st.mode)) {
                var names = sz.FS.readdir(path).filter(function (n) {
                    return n !== '.' && n !== '..';
                });
                names.forEach(function (n) { fsRemove(sz, path.replace(/\/+$/, '') + '/' + n); });
                sz.FS.rmdir(path);
            } else {
                sz.FS.unlink(path);
            }
        } catch (e) { /* best effort */ }
    }

    function walkFs(sz, dir, prefix, out) {
        out = out || [];
        var names;
        try { names = sz.FS.readdir(dir).filter(function (n) { return n !== '.' && n !== '..'; }); }
        catch (e) { return out; }
        names.sort();
        names.forEach(function (n) {
            var abs = dir.replace(/\/+$/, '') + '/' + n;
            var rel = prefix ? prefix + '/' + n : n;
            var st;
            try { st = sz.FS.stat(abs); } catch (e) { return; }
            if (sz.FS.isLink(st.mode)) { return; }
            if (sz.FS.isDir(st.mode)) {
                out.push({ path: rel, isDir: true, abs: abs, size: 0 });
                walkFs(sz, abs, rel, out);
            } else {
                out.push({ path: rel, isDir: false, abs: abs, size: st.size || 0 });
            }
        });
        return out;
    }

    /** Normalize an archive entry path into safe single path components. */
    function safeParts(rel) {
        return String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean).map(function (part) {
            if (part === '.' || part === '..') { return '_'; }
            var clean = part.replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/g, '');
            if (!clean) { clean = '_'; }
            return clean.slice(0, 180);
        });
    }

    function mimeFor(name) {
        var ext = extOf(name);
        var map = {
            txt: 'text/plain', md: 'text/markdown', json: 'application/json',
            html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
            xml: 'text/xml', csv: 'text/csv', log: 'text/plain',
            png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
            webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
            mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
            zip: 'application/zip', '7z': 'application/x-7z-compressed',
        };
        return map[ext] || '';
    }

    async function childFolderLocal(parentId, name) {
        var items = await DB.list(parentId);
        var lower = String(name).toLowerCase();
        for (var i = 0; i < items.length; i++) {
            if (items[i].type === 'folder' &&
                String(items[i].name).toLowerCase() === lower) {
                return items[i];
            }
        }
        return DB.createFolder(parentId, name);
    }

    /**
     * Extract a zip/7z node from IndexedDB into targetId (default: its own
     * folder). Existing folders are merged; files are auto-renamed by DB.addFile.
     */
    function extractLocal(archiveNode, opts) {
        opts = opts || {};
        var self = this;
        var targetId = opts.targetId || archiveNode.parent || DB.ROOT;
        var password = String(opts.password || '');
        return serialize(async function () {
            var target = await DB.get(targetId);
            if (!target || target.type !== 'folder') { throw new Error('解压目标不是文件夹'); }
            var srcNode = await DB.get(archiveNode.id);
            var blob = DB.blobOf(srcNode);
            if (!blob) { throw new Error('压缩包内容不可读'); }
            var format = formatOf(archiveNode.name || srcNode.name) || 'zip';
            var sz = await loadModule();
            fsMkdirp(sz, '/fbwork');
            var work = '/fbwork/' + (++sequence) + '_' + Date.now().toString(36);
            var outDir = work + '/out';
            fsMkdirp(sz, outDir);
            try {
                var src = work + '/archive.' + format;
                var buf = await blob.arrayBuffer();
                sz.FS.writeFile(src, new Uint8Array(buf));
                var result = run7z(sz, ['x', src, '-o' + outDir, '-y', '-p' + password]);
                if (result.code !== 0) {
                    throw new Error(failureText(result, password));
                }
                var entries = walkFs(sz, outDir, '');
                var counts = { files: 0, folders: 0, skipped: 0 };
                var dirMap = { '': targetId };

                async function ensureDir(rel) {
                    if (dirMap[rel] !== undefined) { return dirMap[rel]; }
                    var bits = rel.split('/').filter(Boolean);
                    var cur = '';
                    var parentId = targetId;
                    for (var i = 0; i < bits.length; i++) {
                        cur = cur ? cur + '/' + bits[i] : bits[i];
                        if (dirMap[cur] === undefined) {
                            var made = await childFolderLocal(parentId, bits[i]);
                            dirMap[cur] = made.id;
                        }
                        parentId = dirMap[cur];
                    }
                    return parentId;
                }

                for (var i = 0; i < entries.length; i++) {
                    var e = entries[i];
                    var parts = safeParts(e.path);
                    if (!parts.length) { counts.skipped += 1; continue; }
                    var safeRel = parts.join('/');
                    if (e.isDir) {
                        await ensureDir(safeRel);
                        counts.folders += 1;
                    } else {
                        var parentRel = parts.slice(0, -1).join('/');
                        var parentId = await ensureDir(parentRel);
                        try {
                            var bytes = sz.FS.readFile(e.abs);
                            var name = parts[parts.length - 1];
                            var mime = mimeFor(name);
                            var fileBlob = new Blob([bytes], { type: mime });
                            await DB.addFile(parentId, name, fileBlob, mime);
                            counts.files += 1;
                        } catch (err) {
                            counts.skipped += 1;
                        }
                    }
                }
                void self;
                return counts;
            } finally {
                fsRemove(sz, work);
            }
        });
    }

    /**
     * Compress one or more IndexedDB nodes (files/folders) into a zip/7z
     * archive placed beside the first one. For multiple selected items every
     * item becomes a root entry of the archive - there is NO extra enclosing
     * root folder. The archive name is user-editable; its extension is forced
     * to match the chosen format.
     */
    function compressLocal(nodeOrNodes, opts) {
        opts = opts || {};
        var inputs = Array.isArray(nodeOrNodes) ? nodeOrNodes.slice() : [nodeOrNodes];
        var format = opts.format === '7z' ? '7z' : 'zip';
        var password = String(opts.password || '');
        return serialize(async function () {
            var sources = [];
            var names = {};
            for (var s = 0; s < inputs.length; s++) {
                if (!inputs[s]) { continue; }
                var src = await DB.get(inputs[s].id);
                if (!src) { continue; }
                if (src.id === DB.ROOT) { throw new Error('不能压缩根目录'); }
                var baseName = String(src.name || 'item');
                if (baseName === '.' || baseName === '..' || /[\\/]/.test(baseName)) {
                    throw new Error('名称不能用于压缩');
                }
                if (names[baseName.toLowerCase()]) {
                    throw new Error('选中的项目里有重名：' + baseName);
                }
                names[baseName.toLowerCase()] = true;
                sources.push(src);
            }
            if (!sources.length) { throw new Error('项目不存在'); }
            var first = sources[0];
            var parentId = first.parent || DB.ROOT;
            var parent = await DB.get(parentId);
            if (!parent || parent.type !== 'folder') {
                parentId = DB.ROOT;
                parent = await DB.get(DB.ROOT);
            }
            if (!parent) { throw new Error('目标文件夹不存在'); }
            var fallbackName = sources.length > 1
                ? ('压缩包.' + format)
                : (String(first.name || 'archive') + '.' + format);
            var wanted = String(opts.name || fallbackName).trim() || fallbackName;
            if (wanted.toLowerCase().lastIndexOf('.' + format) !== wanted.length - format.length - 1) {
                wanted += '.' + format;
            }
            var sz = await loadModule();
            fsMkdirp(sz, '/fbwork');
            var work = '/fbwork/' + (++sequence) + '_' + Date.now().toString(36);
            var itemsDir = work + '/items';
            var outDir = work + '/out';
            fsMkdirp(sz, itemsDir);
            fsMkdirp(sz, outDir);
            var fileCount = 0;
            try {
                async function walk(nodeId, abs) {
                    var kids = await DB.list(nodeId);
                    for (var i = 0; i < kids.length; i++) {
                        var k = kids[i];
                        if (k.type === 'folder') {
                            var sub = abs + '/' + k.name;
                            fsMkdirp(sz, sub);
                            await walk(k.id, sub);
                        } else {
                            var full = await DB.get(k.id);
                            var blob = DB.blobOf(full);
                            if (!blob) { continue; }
                            var bytes = new Uint8Array(await blob.arrayBuffer());
                            sz.FS.writeFile(abs + '/' + k.name, bytes);
                            fileCount += 1;
                        }
                    }
                }
                for (var j = 0; j < sources.length; j++) {
                    var one = sources[j];
                    var name = String(one.name);
                    var target = itemsDir + '/' + name;
                    if (one.type === 'folder') {
                        fsMkdirp(sz, target);
                        await walk(one.id, target);
                    } else {
                        var srcBlob = DB.blobOf(one);
                        if (!srcBlob) { throw new Error('文件内容不可读：' + name); }
                        sz.FS.writeFile(target, new Uint8Array(await srcBlob.arrayBuffer()));
                        fileCount += 1;
                    }
                }
                var archivePath = outDir + '/archive.' + format;
                // Switches first, then `--`, then the positional item names:
                // a file/folder named "-something" must not be parsed as a
                // 7-Zip switch.
                var args = ['a', archivePath, '-t' + format, '-mx=1', '-y'];
                if (password) { args.push('-p' + password); }
                args.push('--');
                for (var n = 0; n < sources.length; n++) {
                    args.push(String(sources[n].name));
                }
                sz.FS.chdir(itemsDir);
                var result = run7z(sz, args);
                if (result.code !== 0) {
                    throw new Error(failureText(result, password));
                }
                var archived = sz.FS.readFile(archivePath);
                var mime = format === 'zip' ? 'application/zip' : 'application/x-7z-compressed';
                var outBlob = new Blob([archived], { type: mime });
                var added = await DB.addFile(parentId, wanted, outBlob, mime);
                return {
                    node: added, name: added.name, bytes: outBlob.size,
                    files: fileCount, items: sources.length,
                };
            } finally {
                try { sz.FS.chdir('/'); } catch (e) { /* ignore */ }
                fsRemove(sz, work);
            }
        });
    }

    WH.Archive = {
        isArchive: isArchive,
        formatOf: formatOf,
        extractLocal: extractLocal,
        compressLocal: compressLocal,
        load: loadModule,
    };
})();
