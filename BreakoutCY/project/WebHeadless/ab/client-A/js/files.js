/*
 * WebHeadless A-side file bridge.
 *
 * Uploads (site -> A IndexedDB) and the background download save queue
 * (B-side task -> A IndexedDB) share the same local file dialog and use the
 * FileBridge IndexedDB ("filebridge" / nodes).  Saved downloads therefore
 * show up in 文件桥 → 本机文件.
 *
 * Downloads:
 *   B: {t:'download', id, name, size, mime, url, page, title, source, force}
 *   B: {t:'downloads', items:[...], version}
 *   A: {t:'download-save', id, folderPath, name}
 *   B: {t:'file-begin', id, tid, size, mime, name}
 *      binary 0x02 + uint32 tid + bytes
 *      {t:'file-end', id, tid, sent, error?}
 *   A: {t:'download-done', id}   (IndexedDB commit acknowledged)
 *
 * Uploads keep the old wire format:
 *   B->A upload-request; A->B upload-begin/end/commit/cancel + binary 0x03.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var UPLOAD_TAG = 0x03;
    var CHUNK = 256 * 1024;
    var MAX_BUFFERED = 4 * 1024 * 1024;
    var ASSIGN_KEY = 'wh.downloads.assign.v1';
    var AUTO_KEY = 'wh.downloads.auto.v1';
    var SAVE_RETRIES = 3;
    var SAVE_RETRY_DELAY = 5000;

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) { n.className = cls; }
        if (text !== undefined) { n.textContent = text; }
        return n;
    }

    function fmtSize(n) {
        n = Number(n) || 0;
        if (n < 1024) { return n + ' B'; }
        if (n < 1048576) { return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
        if (n < 1073741824) { return (n / 1048576).toFixed(1) + ' MB'; }
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function safeName(name, fallback) {
        name = String(name == null ? '' : name).replace(/\\/g, '/').split('/').pop().trim();
        name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
        return name || fallback || 'download.bin';
    }

    function extOf(name) {
        var s = String(name || '');
        var i = s.lastIndexOf('.');
        return i > 0 ? s.slice(i + 1).toLowerCase() : '';
    }

    var MIME_BY_EXT = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
        pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
        json: 'application/json', mp4: 'video/mp4', webm: 'video/webm',
        mp3: 'audio/mpeg', wav: 'audio/wav', zip: 'application/zip',
        doc: 'application/msword', docx:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xls: 'application/vnd.ms-excel', xlsx:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ppt: 'application/vnd.ms-powerpoint', pptx:
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    };

    /* Does a filename match an <input accept="..."> list? */
    function acceptMatch(accept, name, mime) {
        accept = String(accept || '').trim();
        if (!accept) { return true; }
        var ext = '.' + extOf(name);
        mime = String(mime || '') || MIME_BY_EXT[extOf(name)] || '';
        var parts = accept.split(',').map(function (s) { return s.trim().toLowerCase(); });
        for (var i = 0; i < parts.length; i++) {
            var a = parts[i];
            if (!a) { continue; }
            if (a.charAt(0) === '.') {
                if (ext === a || name.toLowerCase().slice(-a.length) === a) { return true; }
            } else if (a.slice(-2) === '/*') {
                if (mime.toLowerCase().indexOf(a.slice(0, -1)) === 0) { return true; }
            } else if (a.indexOf('/') !== -1) {
                if (mime.toLowerCase() === a) { return true; }
            }
        }
        return false;
    }

    function loadAssignments() {
        try {
            var raw = localStorage.getItem(ASSIGN_KEY);
            var parsed = raw ? JSON.parse(raw) : {};
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
            var out = {};
            Object.keys(parsed).forEach(function (id) {
                var a = parsed[id];
                if (!a || typeof a !== 'object') { return; }
                if (!a.folderId || !a.name) { return; }
                out[id] = {
                    id: id,
                    folderId: String(a.folderId),
                    folderPath: String(a.folderPath || ''),
                    name: String(a.name),
                    mime: String(a.mime || ''),
                    state: a.state === 'saved' ? 'saved' : 'pending',
                    nodeId: a.nodeId || '',
                    finalName: a.finalName || '',
                    savedAt: a.savedAt || 0,
                    retries: Number(a.retries) || 0,
                    lastError: String(a.lastError || ''),
                };
            });
            return out;
        } catch (e) {
            return {};
        }
    }

    function saveAssignments(map) {
        try { localStorage.setItem(ASSIGN_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
    }

    function loadAutoPending() {
        try {
            var raw = localStorage.getItem(AUTO_KEY);
            var parsed = raw ? JSON.parse(raw) : {};
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
            return parsed;
        } catch (e) {
            return {};
        }
    }

    function saveAutoPending(map) {
        try { localStorage.setItem(AUTO_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
    }

    function newConnId() {
        return 'c' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    }

    function Files(net, db, ui) {
        this.net = net;
        this.db = db;
        this.ui = ui;
        this.prompts = [];        // download save-location prompts
        this.dl = null;           // download prompt currently in the file dialog
        this.uploads = [];
        this.up = null;           // upload dialog/stream
        this.busy = false;
        this.dbReady = null;
        this.browseToken = 0;
        this.downloadPathSeq = 0;
        this.el = {
            backdrop: document.getElementById('fileBackdrop'),
            sheet: document.getElementById('fileSheet'),
            title: document.getElementById('fileTitle'),
            body: document.getElementById('fileBody'),
            close: document.getElementById('fileClose'),
            cancel: document.getElementById('fileCancel'),
            ok: document.getElementById('fileOk'),
        };

        this.assignments = loadAssignments();
        this.tasks = {};
        this._taskOrder = [];
        this._prompted = {};
        this._assignResent = {};
        this._savedAckSent = {};
        this._markerChecks = {};
        this._retryAfter = {};
        this._dismissed = {};
        this.autoPending = loadAutoPending();
        this._connId = newConnId();
        this._autoBusy = {};
        this.transfer = null;
        this.transferQueue = [];
        this._transferPendingId = '';
        this._transferWatchdog = 0;
        this._transferCancelSentAt = 0;
        this._savingId = '';

        this._bind();
        var self = this;
        net.on('json', function (msg) { self._onJson(msg); });
        net.on('filechunk', function (chunk) { self._onChunk(chunk); });
        net.on('close', function () { self._onClose(); });
        net.on('open', function () { self._connId = newConnId(); });
    }

    Files.prototype._bind = function () {
        var self = this;
        if (this.el.close) { this.el.close.addEventListener('click', function () { self._cancel(); }); }
        if (this.el.cancel) { this.el.cancel.addEventListener('click', function () { self._cancel(); }); }
        if (this.el.ok) { this.el.ok.addEventListener('click', function () { self._ok(); }); }
        if (this.el.backdrop) {
            this.el.backdrop.addEventListener('click', function () { self._cancel(); });
        }
        document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape' && self._visible()) {
                ev.preventDefault();
                self._cancel();
            }
        });
    };

    Files.prototype._visible = function () {
        return !!(this.el.sheet && this.el.sheet.classList.contains('open'));
    };

    Files.prototype._open = function (title, okLabel) {
        this.el.title.textContent = title;
        this.el.ok.textContent = okLabel;
        this.el.backdrop.classList.add('open');
        this.el.sheet.classList.add('open');
        this._setBusy(false);
        if (this.up) { this._updateUploadCount(); }
        if (this.dl) {
            this.el.ok.textContent = okLabel;
            this._renderDownload();
        }
    };

    Files.prototype._close = function () {
        if (this.el.backdrop) { this.el.backdrop.classList.remove('open'); }
        if (this.el.sheet) { this.el.sheet.classList.remove('open'); }
    };

    Files.prototype._setBusy = function (busy) {
        this.busy = !!busy;
        if (this.el.ok) { this.el.ok.disabled = !!busy; }
        if (this.el.cancel) { this.el.cancel.disabled = false; }
    };

    Files.prototype._ensureDb = function () {
        var self = this;
        if (!this.dbReady) {
            this.dbReady = this.db.init().catch(function (err) {
                self.dbReady = null;
                throw err;
            });
        }
        return this.dbReady;
    };

    Files.prototype._ensureFolder = function (parentId, name) {
        var db = this.db;
        return db.list(parentId).then(function (items) {
            var lower = String(name).toLowerCase();
            for (var i = 0; i < items.length; i++) {
                if (items[i].type === 'folder' &&
                    String(items[i].name).toLowerCase() === lower) {
                    return items[i];
                }
            }
            return db.createFolder(parentId, name).catch(function (err) {
                // A FILE named "download" already exists in the root; fall
                // back to "download (1)" instead of failing the whole save.
                if (/同名|已存在/.test(String(err && err.message || ''))) {
                    return db.createFolder(parentId, name + ' (1)');
                }
                throw err;
            });
        });
    };

    Files.prototype._pathOf = function (id) {
        return this.db.pathOf(id).then(function (nodes) {
            return '/' + nodes.map(function (n) { return n.name; }).join('/');
        });
    };

    /* ------------------------------------------------------------ routing */
    Files.prototype._onJson = function (msg) {
        if (!msg || !msg.t) { return; }
        if (msg.t === 'download') {
            this._queueDownloadPrompt(msg);
        } else if (msg.t === 'downloads') {
            this._onDownloads(msg);
        } else if (msg.t === 'file-begin') {
            this._beginTransfer(msg);
        } else if (msg.t === 'file-end') {
            this._finishTransfer(msg);
        } else if (msg.t === 'upload-request') {
            this.uploads.push(msg);
            this._pumpUpload();
        } else if (msg.t === 'upload-result') {
            this._uploadResult(msg);
        } else if (msg.t === 'upload-cancel') {
            this._externalUploadCancel(msg);
        }
    };

    Files.prototype._onChunk = function (chunk) {
        var x = this.transfer;
        if (!x || !chunk || chunk.tid !== x.tid) { return; }
        x.parts.push(new Blob([chunk.data]));
        x.loaded += (chunk.data && chunk.data.byteLength) || 0;
    };

    Files.prototype._onClose = function () {
        this.prompts = [];
        this.uploads = [];
        this.dl = null;
        if (this.up) { this.up.cancelled = true; }
        this.up = null;
        this.transfer = null;
        this.transferQueue = [];
        this._transferPendingId = '';
        clearTimeout(this._transferWatchdog);
        this._transferWatchdog = 0;
        this.tasks = {};
        this._taskOrder = [];
        this._prompted = {};
        this._assignResent = {};
        this._savedAckSent = {};
        this._markerChecks = {};
        this._retryAfter = {};
        this._dismissed = {};
        this._setBusy(false);
        this._close();
    };

    /* -------------------------------------------------- download prompts */
    Files.prototype._queueDownloadPrompt = function (msg) {
        if (!msg || !msg.id) { return; }
        var id = String(msg.id);
        var state = msg.state || '';
        if (state === 'saved' || state === 'failed' || state === 'canceled') { return; }
        if (msg.force) {
            delete this._dismissed[id];
        } else if (this._dismissed[id]) {
            return;
        }
        if (!msg.force && this.assignments[id]) {
            this._resendAssignment(id);
            return;
        }
        if (this._prompted[id]) { return; }
        if (this.dl && this.dl.id === id) { return; }
        for (var i = 0; i < this.prompts.length; i++) {
            if (this.prompts[i].id === id) { return; }
        }
        if (!this.assignments[id]) {
            // Remember that this prompt was still unresolved.  If the A page
            // dies before the user picks a folder, the next connection can
            // save the finished file to the default download folder.
            this.autoPending[id] = this._connId;
            saveAutoPending(this.autoPending);
        }
        this._prompted[id] = true;
        this.prompts.push(msg);
        this._pumpDownloadPrompt();
    };

    Files.prototype._pumpDownloadPrompt = function () {
        if (this.dl || this.up || this.busy) { return; }
        var msg = null;
        while (this.prompts.length) {
            var candidate = this.prompts.shift();
            var id = String(candidate.id || '');
            if (!id) { continue; }
            if (this._dismissed[id] && !candidate.force) { continue; }
            var task = this.tasks[id];
            if (task && (task.state === 'saved' || task.state === 'failed' || task.state === 'canceled')) {
                continue;
            }
            if (!candidate.force && this.assignments[id]) {
                this._resendAssignment(id);
                continue;
            }
            msg = candidate;
            break;
        }
        if (!msg) { return; }
        var self = this;
        var existing = this.assignments[msg.id];
        msg.id = String(msg.id);
        msg.force = !!msg.force;
        msg.hadAssignment = !!existing;
        this.dl = msg;
        this._ensureDb().then(function () {
            if (existing && existing.folderId) {
                return self.db.get(existing.folderId).then(function (node) {
                    if (node && node.type === 'folder') { return existing.folderId; }
                    return null;
                }).catch(function () { return null; });
            }
            return null;
        }).then(function (folderId) {
            if (folderId) { return folderId; }
            return self._ensureFolder(self.db.ROOT, 'download').then(function (folder) {
                return folder.id;
            });
        }).then(function (folderId) {
            self.dl.folderId = folderId;
            self.dl.browseId = folderId;
            self.dl.folderPath = existing ? existing.folderPath : '';
            self.dl.mime = msg.mime || (existing && existing.mime) || '';
            self.dl.size = msg.size || 0;
            self.dl.finalName = safeName(
                (existing && existing.name) || msg.name, 'download.bin'
            );
            self._open('保存到本机', '开始下载');
        }).catch(function (err) {
            self.dl = null;
            delete self._prompted[msg.id];
            self.ui.toast('本机文件库不可用：' + err.message, true);
            self._pumpDownloadPrompt();
        });
    };

    Files.prototype._renderDownload = function () {
        var dl = this.dl;
        if (!dl) { return; }
        var body = this.el.body;
        body.innerHTML = '';

        body.appendChild(el('p', 'file-hint',
            'B 端会在后台下载，A 可以继续浏览；下载完成后自动保存到本机文件桥，重新打开页面也会继续未完成的保存。' +
            (dl.size ? ' · ' + fmtSize(dl.size) : '')));

        var field = el('label', 'file-field');
        field.appendChild(el('span', '', '保存名称'));
        var input = document.createElement('input');
        input.type = 'text';
        input.value = dl.finalName;
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('autocapitalize', 'off');
        input.setAttribute('spellcheck', 'false');
        field.appendChild(input);
        body.appendChild(field);
        dl.nameInput = input;

        var bar = el('div', 'file-folderbar');
        bar.appendChild(el('span', 'save-label', '保存到'));
        var path = el('span', 'path', '…');
        bar.appendChild(path);
        body.appendChild(bar);
        dl.pathEl = path;

        var folderHint = el('p', 'file-hint',
            '点击文件夹进入；上方显示的文件夹就是保存位置。');
        body.appendChild(folderHint);
        dl.hintEl = folderHint;

        var browser = el('div', 'file-browser');
        body.appendChild(browser);
        dl.browserEl = browser;

        this._selectDownloadFolder(dl.folderId, true);
    };

    Files.prototype._selectDownloadFolder = function (folderId, quiet) {
        var self = this;
        var dl = this.dl;
        if (!dl) { return; }
        dl.folderId = folderId;
        dl.browseId = folderId;
        var seq = ++this.downloadPathSeq;
        if (dl.browserEl) { this._renderBrowser(dl.browserEl, 'download'); }
        this._pathOf(folderId).then(function (p) {
            if (seq !== self.downloadPathSeq || !self.dl || self.dl.folderId !== folderId) {
                return;
            }
            dl.folderPath = p;
            if (dl.pathEl) {
                dl.pathEl.textContent = p;
                dl.pathEl.title = p;
            }
            if (!quiet && dl.hintEl) {
                dl.hintEl.textContent = '当前文件夹已是保存位置：' + p;
            }
        }).catch(function () { /* keep the placeholder; save() revalidates */ });
    };

    Files.prototype._saveDownload = function () {
        var self = this;
        var dl = this.dl;
        if (!dl || this.busy) { return; }
        var name = safeName(dl.nameInput.value, dl.finalName);
        if (!name) { this.ui.toast('名称不能为空', true); return; }
        this._setBusy(true);
        this.el.ok.textContent = '准备中…';
        this._pathOf(dl.folderId).then(function (folderPath) {
            var assignment = {
                id: dl.id,
                folderId: dl.folderId,
                folderPath: folderPath,
                name: name,
                mime: dl.mime || '',
                state: 'pending',
                nodeId: '',
                finalName: '',
                savedAt: 0,
                retries: 0,
                lastError: '',
            };
            self.assignments[dl.id] = assignment;
            saveAssignments(self.assignments);
            if (self.autoPending[dl.id]) {
                delete self.autoPending[dl.id];
                saveAutoPending(self.autoPending);
            }
            self.net.send({
                t: 'download-save',
                id: dl.id,
                folderPath: folderPath,
                name: name,
            });
            var taskName = name;
            self.dl = null;
            self._setBusy(false);
            self._close();
            delete self._prompted[assignment.id];
            self.ui.toast('已选择保存位置，后台下载：' + taskName);
            self._pumpDownloadPrompt();
            self._pumpUpload();
        }).catch(function (err) {
            self._setBusy(false);
            self.el.ok.textContent = '开始下载';
            self.ui.toast('无法准备保存：' + err.message, true);
        });
    };

    /* ------------------------------------------------- download task list */
    Files.prototype._onDownloads = function (msg) {
        var self = this;
        var items = Array.isArray(msg.items) ? msg.items : [];
        var map = {};
        var order = [];
        items.forEach(function (t) {
            if (t && t.id) { map[t.id] = t; order.push(t.id); }
        });
        this.tasks = map;
        this._taskOrder = order;

        // Drop queued prompts for tasks that no longer need a location.
        this.prompts = this.prompts.filter(function (p) {
            var t = map[p.id];
            if (!t) { return false; }
            if (t.state === 'saved' || t.state === 'failed' || t.state === 'canceled') { return false; }
            if (t.localAssigned && !p.force) { return false; }
            return true;
        });
        Object.keys(this._prompted).forEach(function (id) {
            if (!map[id]) { delete self._prompted[id]; }
        });

        // Reconcile local assignments with the authoritative B-side list.
        Object.keys(this.assignments).forEach(function (id) {
            var a = self.assignments[id];
            var t = map[id];
            if (!t) {
                if (self._savingId !== id && !self._transferProtected(id)) {
                    delete self.assignments[id];
                    saveAssignments(self.assignments);
                }
                return;
            }
            if (t.state === 'saved') {
                delete self.assignments[id];
                self._dropTransferQueue(id);
                saveAssignments(self.assignments);
                return;
            }
            if (t.state === 'failed' || t.state === 'canceled') {
                if (self._savingId !== id && !self._transferProtected(id)) {
                    delete self.assignments[id];
                    self._dropTransferQueue(id);
                    saveAssignments(self.assignments);
                }
                return;
            }
            if (a.state === 'saved') {
                self._ackSaved(id);
                return;
            }
            if (!t.localAssigned) {
                self._resendAssignment(id);
            }
            if (t.state === 'completed' && t.localAssigned && t.available) {
                self._maybeRequestTransfer(id);
            }
        });

        // Tasks whose save prompt was still unresolved when the previous A
        // connection ended: once B has finished the file, save it to the
        // default download folder without making the user choose again.
        this._maybeAutoSave();

        // Prompt for server-side tasks that still lack a local destination.
        items.forEach(function (t) {
            if (!t || !t.id) { return; }
            if (t.localAssigned || t.state === 'saved' || t.state === 'failed' || t.state === 'canceled') {
                return;
            }
            if (self.assignments[t.id]) { return; }
            if (self.autoPending[t.id]) { return; }
            self._queueDownloadPrompt({
                t: 'download',
                id: t.id,
                name: t.name,
                size: t.size,
                mime: t.mime,
                url: t.url,
                page: t.page,
                title: t.title,
                source: t.source,
                state: t.state,
                force: false,
            });
        });
    };

    Files.prototype._maybeAutoSave = function () {
        var self = this;
        Object.keys(this.autoPending).forEach(function (id) {
            var owner = self.autoPending[id];
            if (!owner || owner === self._connId) { return; }
            var t = self.tasks[id];
            if (!t) {
                delete self.autoPending[id];
                saveAutoPending(self.autoPending);
                return;
            }
            if (self.assignments[id] || t.localAssigned) {
                delete self.autoPending[id];
                saveAutoPending(self.autoPending);
                return;
            }
            if (t.state === 'failed' || t.state === 'canceled' || t.state === 'saved') {
                delete self.autoPending[id];
                saveAutoPending(self.autoPending);
                return;
            }
            if (t.state !== 'completed' || !t.available || self._autoBusy[id]) { return; }
            self._autoBusy[id] = true;
            self._ensureDb().then(function () {
                return self._ensureFolder(self.db.ROOT, 'download');
            }).then(function (folder) {
                return self._pathOf(folder.id).then(function (folderPath) {
                    var name = safeName(t.name, 'download.bin');
                    self.assignments[id] = {
                        id: id,
                        folderId: folder.id,
                        folderPath: folderPath,
                        name: name,
                        mime: t.mime || '',
                        state: 'pending',
                        nodeId: '',
                        finalName: '',
                        savedAt: 0,
                        retries: 0,
                        lastError: '',
                        auto: true,
                    };
                    saveAssignments(self.assignments);
                    delete self.autoPending[id];
                    saveAutoPending(self.autoPending);
                    delete self._autoBusy[id];
                    self.net.send({
                        t: 'download-save',
                        id: id,
                        folderPath: folderPath,
                        name: name,
                    });
                });
            }).catch(function () {
                delete self._autoBusy[id];
            });
        });
    };

    Files.prototype._resendAssignment = function (id) {
        var a = this.assignments[id];
        if (!a) { return; }
        var now = Date.now();
        if (this._assignResent[id] && now - this._assignResent[id] < 1500) { return; }
        this._assignResent[id] = now;
        this.net.send({
            t: 'download-save',
            id: id,
            folderPath: a.folderPath || '',
            name: a.name || '',
        });
    };

    Files.prototype._ackSaved = function (id) {
        if (this._savedAckSent[id]) { return; }
        if (!this.net.isOpen()) { return; }
        this._savedAckSent[id] = true;
        this.net.send({ t: 'download-done', id: id });
    };

    /*
     * Ask B to show the save-location prompt again.  A native download page
     * uses this after the user has dismissed an earlier prompt; the task
     * itself stays alive on B the whole time.
     */
    Files.prototype.requestLocation = function (id, force) {
        if (!id) { return; }
        if (force) { delete this._dismissed[id]; }
        this.net.send({ t: 'download-prompt', id: id });
    };

    /* ---------------------------------------------------- background saves */
    Files.prototype._transferProtected = function (id) {
        return !!(this.transfer && this.transfer.id === id);
    };

    Files.prototype._dropTransferQueue = function (id) {
        this.transferQueue = this.transferQueue.filter(function (x) { return x !== id; });
        if (this.transfer && this.transfer.id === id) {
            this.net.send({ t: 'download-transfer-cancel', id: id, tid: this.transfer.tid });
            this.transfer = null;
        }
        if (this._transferPendingId === id) {
            this._transferPendingId = '';
            clearTimeout(this._transferWatchdog);
            this._transferWatchdog = 0;
        }
    };

    Files.prototype._maybeRequestTransfer = function (id) {
        var self = this;
        var a = this.assignments[id];
        var t = this.tasks[id];
        if (!a || a.state !== 'pending' || !t) { return; }
        if (t.state !== 'completed' || !t.localAssigned || !t.available) { return; }
        if (this.transfer && this.transfer.id === id) { return; }
        if (this._transferPendingId === id) { return; }
        if (this.transferQueue.indexOf(id) !== -1) { return; }
        if (this._savingId === id || this._markerChecks[id]) { return; }
        var now = Date.now();
        if (this._retryAfter[id] && now < this._retryAfter[id]) {
            setTimeout(function () { self._maybeRequestTransfer(id); }, this._retryAfter[id] - now + 50);
            return;
        }
        this._markerChecks[id] = true;
        this._ensureDb().then(function () {
            return self.db.findByDownloadId(id);
        }).then(function (node) {
            delete self._markerChecks[id];
            if (node) {
                self._finishSavedNode(id, node);
                return;
            }
            var current = self.tasks[id];
            if (!current || current.state !== 'completed' || !current.localAssigned) { return; }
            if (self.transferQueue.indexOf(id) === -1 && !(self.transfer && self.transfer.id === id)) {
                self.transferQueue.push(id);
            }
            self._pumpTransfer();
        }).catch(function () {
            delete self._markerChecks[id];
            var current = self.tasks[id];
            if (current && current.state === 'completed') {
                self.transferQueue.push(id);
                self._pumpTransfer();
            }
        });
    };

    Files.prototype._pumpTransfer = function () {
        if (this.transfer || this._transferPendingId || !this.net.isOpen()) { return; }
        var id = '';
        while (this.transferQueue.length) {
            var candidate = this.transferQueue.shift();
            var a = this.assignments[candidate];
            var t = this.tasks[candidate];
            if (!a || a.state !== 'pending' || !t || t.state !== 'completed' ||
                !t.localAssigned || !t.available || this._savingId === candidate) {
                continue;
            }
            id = candidate;
            break;
        }
        if (!id) { return; }
        var self = this;
        this._transferPendingId = id;
        this.net.send({ t: 'download-transfer', id: id });
        clearTimeout(this._transferWatchdog);
        this._transferWatchdog = setTimeout(function () {
            if (self._transferPendingId === id && !self.transfer) {
                self._transferPendingId = '';
                self._retryAfter[id] = Date.now() + 3000;
                self._pumpTransfer();
            }
        }, 15000);
    };

    Files.prototype._beginTransfer = function (msg) {
        if (!msg || !msg.id) { return; }
        var a = this.assignments[msg.id];
        if (!a) {
            this.net.send({ t: 'download-transfer-cancel', id: msg.id, tid: msg.tid });
            return;
        }
        clearTimeout(this._transferWatchdog);
        this._transferWatchdog = 0;
        this._transferPendingId = '';
        if (this.transfer) {
            // Only one A-side receiver is allowed.  Ask B to drop the newer
            // stream rather than corrupting the current parts array.
            if (this.transfer.id !== msg.id) {
                this.net.send({ t: 'download-transfer-cancel', id: msg.id, tid: msg.tid });
                return;
            }
        }
        this.transfer = {
            id: msg.id,
            tid: msg.tid,
            size: Number(msg.size) || 0,
            mime: msg.mime || a.mime || '',
            parts: [],
            loaded: 0,
        };
    };

    Files.prototype._finishTransfer = function (msg) {
        var x = this.transfer;
        if (!x) { return; }
        if (msg && msg.tid && x.tid && msg.tid !== x.tid) { return; }
        if (msg && msg.id && x.id && msg.id !== x.id) { return; }
        this.transfer = null;
        this._transferPendingId = '';
        if (msg && msg.error) {
            this._transferFailed(x, msg.error);
            return;
        }
        if (x.size && x.loaded !== x.size) {
            this._transferFailed(x, '文件不完整（收到 ' + x.loaded + ' / ' + x.size + ' 字节）');
            return;
        }
        var a = this.assignments[x.id];
        if (!a) {
            this.transferQueue = this.transferQueue.filter(function (id) { return id !== x.id; });
            this._pumpTransfer();
            return;
        }
        if (this._savingId) {
            this._transferFailed(x, '另一个文件正在写入本机，稍后重试');
            return;
        }
        this._savingId = x.id;
        x.size = x.size || x.loaded;
        a.state = 'saving';
        saveAssignments(this.assignments);
        this._saveTransfer(x);
    };

    Files.prototype._transferFailed = function (x, reason) {
        if (x && x.id) {
            this._retryAfter[x.id] = Date.now() + SAVE_RETRY_DELAY;
            var a = this.assignments[x.id];
            if (a) {
                a.lastError = String(reason || '传输失败');
                saveAssignments(this.assignments);
            }
            var self = this;
            setTimeout(function () { self._maybeRequestTransfer(x.id); }, SAVE_RETRY_DELAY + 50);
        }
        this._pumpTransfer();
        this.ui.toast('保存到本机失败：' + reason, true);
    };

    Files.prototype._resolveDownloadFolder = function (a) {
        var self = this;
        var db = this.db;
        return db.get(a.folderId).then(function (node) {
            if (node && node.type === 'folder') {
                return self._pathOf(node.id).then(function (p) {
                    return { folderId: node.id, folderPath: p, changed: false };
                });
            }
            throw new Error('missing folder');
        }).catch(function () {
            if (a.folderPath) {
                return db.resolvePath(a.folderPath).then(function (id) {
                    return db.get(id);
                }).then(function (node) {
                    if (!node || node.type !== 'folder') { throw new Error('missing path'); }
                    return self._pathOf(node.id).then(function (p) {
                        return { folderId: node.id, folderPath: p, changed: true };
                    });
                }).catch(function () { throw new Error('fallback'); });
            }
            throw new Error('fallback');
        }).catch(function () {
            return self._ensureFolder(db.ROOT, 'download').then(function (folder) {
                return self._pathOf(folder.id).then(function (p) {
                    return { folderId: folder.id, folderPath: p, changed: true };
                });
            });
        });
    };

    Files.prototype._saveTransfer = function (x) {
        var self = this;
        var a = this.assignments[x.id];
        if (!a) {
            this._savingId = '';
            this._pumpTransfer();
            return;
        }
        this._ensureDb().then(function () {
            return self.db.findByDownloadId(x.id).then(function (node) {
                if (node) {
                    return { node: node, folderPath: a.folderPath || '', existing: true };
                }
                return self._resolveDownloadFolder(a).then(function (resolved) {
                    if (resolved.changed) {
                        a.folderId = resolved.folderId;
                        a.folderPath = resolved.folderPath;
                        saveAssignments(self.assignments);
                    }
                    var name = safeName(a.name, 'download.bin');
                    var mime = x.mime || a.mime || 'application/octet-stream';
                    return self.db.addFileParts(
                        resolved.folderId, name, x.parts, x.size || x.loaded, mime,
                        { downloadId: x.id }
                    ).then(function (node) {
                        return {
                            node: node,
                            folderPath: resolved.folderPath,
                            existing: false,
                        };
                    });
                });
            });
        }).then(function (result) {
            self._savingId = '';
            var current = self.assignments[x.id];
            if (!current) { self._pumpTransfer(); return; }
            self._finishSavedNode(x.id, result.node, result.folderPath);
            self._pumpTransfer();
        }).catch(function (err) {
            self._savingId = '';
            var current = self.assignments[x.id];
            if (current) {
                current.retries = (current.retries || 0) + 1;
                current.lastError = String(err && err.message || err);
                current.state = current.retries >= SAVE_RETRIES ? 'error' : 'pending';
                saveAssignments(self.assignments);
                if (current.state === 'error') {
                    self.ui.toast('写入本机失败，已停止自动重试：' + current.lastError, true);
                } else {
                    self._retryAfter[x.id] = Date.now() + SAVE_RETRY_DELAY;
                    self.ui.toast('写入本机失败，稍后自动重试：' + current.lastError, true);
                    setTimeout(function () { self._maybeRequestTransfer(x.id); }, SAVE_RETRY_DELAY + 50);
                }
            }
            self._pumpTransfer();
        });
    };

    Files.prototype._finishSavedNode = function (id, node, folderPath) {
        var a = this.assignments[id];
        if (!a) { return; }
        var task = this.tasks[id];
        var path = folderPath || a.folderPath || '';
        if (!path && task && task.destination) { path = task.destination; }
        a.state = 'saved';
        a.nodeId = node.id;
        a.finalName = node.name;
        a.savedAt = Date.now();
        delete a.lastError;
        saveAssignments(this.assignments);
        this._ackSaved(id);
        var where = path || '本机文件';
        this.ui.toast('下载完成并已保存到 ' + where + '：' + node.name);
        this._dropTransferQueue(id);
    };

    /* ------------------------------------------------------------- upload */
    Files.prototype._pumpUpload = function () {
        if (this.up || this.dl || this.busy) { return; }
        var msg = this.uploads.shift();
        if (!msg) { return; }
        this.up = {
            msg: msg,
            folderId: this.db.ROOT,
            browseId: this.db.ROOT,
            selected: {},
            streaming: false,
            cancelled: false,
            accept: msg.accept || '',
            multiple: !!msg.multiple,
        };
        var self = this;
        this._ensureDb().then(function () {
            self._renderUpload();
            self._open('选择要上传的文件', '上传');
        }).catch(function (err) {
            self.ui.toast('本机文件库不可用：' + err.message, true);
            self.up = null;
            self._pumpUpload();
        });
    };

    Files.prototype._renderUpload = function () {
        var up = this.up;
        if (!up) { return; }
        var body = this.el.body;
        body.innerHTML = '';

        body.appendChild(el('p', 'file-hint',
            (up.msg.page ? '来自：' + up.msg.page + ' · ' : '') +
            (up.multiple ? '网站允许选择多个文件' : '网站只接受一个文件') +
            (up.accept ? ' · 类型：' + up.accept : '')));

        var browser = el('div', 'file-browser');
        body.appendChild(browser);
        up.browserEl = browser;

        var count = el('p', 'file-hint', '');
        body.appendChild(count);
        up.countEl = count;

        var progress = el('div', 'file-progress');
        progress.hidden = true;
        var track = el('div', 'bar');
        var fill = el('i');
        track.appendChild(fill);
        progress.appendChild(track);
        var txt = el('div', 'txt', '');
        progress.appendChild(txt);
        body.appendChild(progress);
        up.progressEl = progress;
        up.progressFill = fill;
        up.progressTxt = txt;

        this._updateUploadCount();
        this._renderBrowser(browser, 'upload');
    };

    Files.prototype._updateUploadCount = function () {
        if (!this.up || !this.up.countEl) { return; }
        var n = Object.keys(this.up.selected).length;
        this.up.countEl.textContent = n
            ? '已选择 ' + n + ' 个文件'
            : '还没有选择文件；点上面的文件行选择。';
        this.el.ok.disabled = n === 0 || this.busy;
    };

    Files.prototype._renderBrowser = function (container, mode) {
        var self = this;
        var up = this.up;
        var dl = this.dl;
        var browseId = mode === 'download' ? dl.browseId : up.browseId;
        var token = ++this.browseToken;
        container.innerHTML = '';
        container.appendChild(el('div', 'file-empty', '正在读取…'));

        Promise.all([this.db.pathOf(browseId), this.db.list(browseId)])
            .then(function (res) {
                if (token !== self.browseToken) { return; }
                var crumbs = res[0];
                var items = res[1];
                container.innerHTML = '';

                var crumbBar = el('div', 'file-crumbs');
                crumbs.forEach(function (node, index) {
                    if (index) { crumbBar.appendChild(el('span', 'sep', '›')); }
                    var b = el('button', '', node.name);
                    b.type = 'button';
                    b.addEventListener('click', function () {
                        if (mode === 'download') {
                            self._selectDownloadFolder(node.id);
                        } else {
                            up.browseId = node.id;
                            self._renderBrowser(container, mode);
                        }
                    });
                    crumbBar.appendChild(b);
                });
                container.appendChild(crumbBar);

                var folders = items.filter(function (n) { return n.type === 'folder'; });
                var files = items.filter(function (n) { return n.type === 'file'; });

                if (!folders.length && (mode === 'download' || !files.length)) {
                    container.appendChild(el('div', 'file-empty',
                        mode === 'download'
                            ? '这个文件夹没有子文件夹，文件会保存到这里'
                            : '这个文件夹是空的'));
                }

                folders.forEach(function (folder) {
                    var row = el('button', 'file-row');
                    row.type = 'button';
                    row.innerHTML = '<svg class="ic"><use href="#i-home"/></svg>' +
                        '<span class="fr-main"><span class="fr-name"></span></span>' +
                        '<span class="fr-meta">文件夹</span>';
                    row.querySelector('.fr-name').textContent = folder.name;
                    row.addEventListener('click', function () {
                        if (mode === 'download') {
                            self._selectDownloadFolder(folder.id);
                        } else {
                            up.browseId = folder.id;
                            self._renderBrowser(container, mode);
                        }
                    });
                    container.appendChild(row);
                });

                if (mode !== 'upload') { return; }
                if (!files.length) {
                    container.appendChild(el('div', 'file-empty', '没有文件'));
                    return;
                }

                files.forEach(function (file) {
                    var ok = acceptMatch(up.accept, file.name, file.mime);
                    var row = el('label', 'file-row' + (ok ? '' : ' disabled'));
                    row.title = ok ? file.name : '类型不符合网站要求（' + up.accept + '）';
                    var box = document.createElement('input');
                    box.type = 'checkbox';
                    box.disabled = !ok;
                    box.checked = !!up.selected[file.id];
                    if (!ok) { box.checked = false; }
                    var main = el('span', 'fr-main');
                    main.appendChild(el('span', 'fr-name', file.name));
                    main.appendChild(el('span', 'fr-meta', fmtSize(file.size) +
                        (file.mime ? ' · ' + file.mime : '')));
                    row.appendChild(box);
                    row.appendChild(main);
                    box.addEventListener('change', function () {
                        if (!ok) { return; }
                        if (box.checked) {
                            if (!up.multiple) { up.selected = {}; }
                            up.selected[file.id] = file;
                        } else {
                            delete up.selected[file.id];
                        }
                        if (!up.multiple) {
                            var all = container.querySelectorAll('input[type="checkbox"]');
                            for (var i = 0; i < all.length; i++) {
                                if (all[i] !== box) { all[i].checked = false; }
                            }
                        }
                        self._updateUploadCount();
                    });
                    container.appendChild(row);
                });
            })
            .catch(function (err) {
                if (token !== self.browseToken) { return; }
                container.innerHTML = '';
                container.appendChild(el('div', 'file-empty', '读取失败：' + err.message));
            });
    };

    Files.prototype._startUpload = function () {
        var self = this;
        var up = this.up;
        if (!up || this.busy) { return; }
        var files = Object.keys(up.selected).map(function (id) { return up.selected[id]; });
        if (!files.length) {
            this.ui.toast('请先选择文件', true);
            return;
        }
        this._setBusy(true);
        this.el.ok.textContent = '上传中…';
        up.streaming = true;
        up.cancelled = false;
        var tokens = [];
        var aborted = false;

        function fail(err) {
            aborted = true;
            up.cancelled = true;
            self.net.send({ t: 'upload-cancel', id: up.msg.id });
            self._resetUpload();
            self.ui.toast('上传失败：' + (err && err.message ? err.message : err), true);
        }

        (async function () {
            try {
                for (var i = 0; i < files.length; i++) {
                    if (up.cancelled) { throw new Error('已取消'); }
                    var node = await self.db.get(files[i].id);
                    var blob = self.db.blobOf(node);
                    if (!blob) { throw new Error('文件内容不可读：' + files[i].name); }
                    var token = 'u' + Date.now().toString(36) + '_' + i;
                    var tid = ((Date.now() % 1000000) * 10 + i) >>> 0;
                    var mime = node.mime || blob.type || '';
                    self.net.send({
                        t: 'upload-begin', id: up.msg.id, token: token, tid: tid,
                        name: node.name, size: blob.size, mime: mime,
                    });
                    var offset = 0;
                    while (offset < blob.size) {
                        if (up.cancelled) { throw new Error('已取消'); }
                        var buf = await blob.slice(offset, offset + CHUNK).arrayBuffer();
                        if (!self.net.sendBinary(UPLOAD_TAG, tid, buf)) {
                            throw new Error('连接已断开');
                        }
                        offset += buf.byteLength;
                        self._uploadProgress(i + 1, files.length, offset, blob.size, node.name);
                        await self._drain();
                    }
                    self.net.send({ t: 'upload-end', id: up.msg.id, token: token });
                    tokens.push(token);
                }
                if (up.cancelled) { throw new Error('已取消'); }
                self.net.send({ t: 'upload-commit', id: up.msg.id, tokens: tokens });
                if (up.progressTxt) {
                    up.progressEl.hidden = false;
                    up.progressTxt.textContent = '已提交，等待网站接收…';
                }
            } catch (err) {
                if (!aborted) { fail(err); }
            }
        })();
    };

    Files.prototype._drain = function () {
        var self = this;
        return new Promise(function (resolve) {
            var tries = 0;
            (function wait() {
                if (self.net.bufferedAmount() < MAX_BUFFERED || tries++ > 600) {
                    resolve();
                    return;
                }
                setTimeout(wait, 25);
            })();
        });
    };

    Files.prototype._uploadResult = function (msg) {
        var up = this.up;
        if (!up || (msg.id && msg.id !== up.msg.id)) { return; }
        if (msg.ok) {
            this.ui.toast('已提交 ' + (msg.count || 1) + ' 个文件给网站');
        } else {
            this.ui.toast('网站未接收文件：' + (msg.message || '未知原因'), true);
        }
        this._resetUpload();
        this._close();
        this._pumpDownloadPrompt();
        this._pumpUpload();
    };

    Files.prototype._externalUploadCancel = function (msg) {
        if (this.up && msg.id === this.up.msg.id) {
            this.ui.toast(msg.message || '网站已取消上传', true);
            this._resetUpload();
            this._close();
            this._pumpDownloadPrompt();
            this._pumpUpload();
            return;
        }
        this.uploads = this.uploads.filter(function (u) { return u.id !== msg.id; });
    };

    Files.prototype._resetUpload = function () {
        this.up = null;
        this._setBusy(false);
        this.el.ok.textContent = '上传';
    };

    /* ------------------------------------------------------------ helpers */
    Files.prototype._uploadProgress = function (index, count, loaded, total, name) {
        var up = this.up;
        if (!up) { return; }
        var pct = total ? Math.min(100, Math.round(loaded / total * 100)) : 0;
        up.progressEl.hidden = false;
        up.progressFill.style.width = pct + '%';
        up.progressTxt.textContent = '第 ' + index + '/' + count + ' 个：' + name +
            ' · ' + fmtSize(loaded) + ' / ' + fmtSize(total) + ' · ' + pct + '%';
    };

    Files.prototype._ok = function () {
        if (this.up) { this._startUpload(); return; }
        if (this.dl) { this._saveDownload(); }
    };

    Files.prototype._cancel = function () {
        var self = this;
        if (this.up) {
            this.up.cancelled = true;
            this.net.send({ t: 'upload-cancel', id: this.up.msg.id });
            this.up = null;
            this._setBusy(false);
            this._close();
            this._pumpDownloadPrompt();
            this._pumpUpload();
            return;
        }
        if (this.dl) {
            var id = this.dl.id;
            var hadAssignment = this.dl.hadAssignment;
            var force = this.dl.force;
            this.dl = null;
            // Dismissing the local save dialog is NOT a cancelation.  The
            // download is a B-side task; the user can pick a location later
            // from the download list.  Sending download-cancel here made a
            // large background download disappear just because the phone
            // sheet was closed (and let another A device cancel this one's
            // task).
            this._dismissed[id] = true;
            delete this._prompted[id];
            if (hadAssignment && force) {
                // Keeping the previous folder/name is the safe choice when a
                // "re-select location" prompt is dismissed.
                this.ui.toast('已保留原来的保存位置');
            } else if (!hadAssignment) {
                this.ui.toast('已收起保存框，任务仍在 B 端；可在下载列表重新选择位置');
            }
            this._setBusy(false);
            this._close();
            this._pumpDownloadPrompt();
            this._pumpUpload();
        }
    };

    WH.Files = Files;
})();
