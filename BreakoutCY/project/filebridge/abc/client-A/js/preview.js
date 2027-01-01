/*
 * FileBridge preview / editor.
 *
 * PDF.js, mammoth, SheetJS and JSZip are loaded lazily only when a file of
 * that type is opened, so the file manager starts instantly and offline.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};

    function fmtSize(n) {
        if (n === undefined || n === null) { return ''; }
        n = Number(n);
        if (n < 1024) { return n + ' B'; }
        if (n < 1024 * 1024) { return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
        if (n < 1024 * 1024 * 1024) { return (n / 1048576).toFixed(1) + ' MB'; }
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function extOf(name) {
        var i = String(name).lastIndexOf('.');
        return i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
    }

    /*
     * Browsers choose the media pipeline from the Blob's MIME type. Files
     * imported from the device or stored before MIME guessing existed often
     * carry application/octet-stream (or an empty type), which makes <audio>
     * silently refuse to play. Derive the type from the extension when the
     * stored type is not useful.
     */
    var MEDIA_MIME = {
        mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
        wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
        flac: 'audio/flac', opus: 'audio/ogg',
        mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
        ogv: 'video/ogg', mov: 'video/quicktime', mkv: 'video/x-matroska',
        avi: 'video/x-msvideo',
    };

    function mediaMimeFor(name, mime, tag) {
        var m = String(mime || '').split(';')[0].trim().toLowerCase();
        var byExt = MEDIA_MIME[extOf(name)] || '';
        if (tag === 'audio') {
            if (m.indexOf('audio/') === 0) { return m; }
            if (byExt.indexOf('audio/') === 0) { return byExt; }
        } else if (tag === 'video') {
            if (m.indexOf('video/') === 0) { return m; }
            if (byExt.indexOf('video/') === 0) { return byExt; }
        }
        if (m && m !== 'application/octet-stream') { return m; }
        return byExt || m;
    }

    function kindOf(name, mime) {
        var ext = extOf(name);
        mime = mime || '';
        if (mime.indexOf('image/') === 0 || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].indexOf(ext) !== -1) {
            return 'image';
        }
        // Audio extensions win over a misleading video/* MIME (some systems
        // report .m4a as video/mp4); otherwise an audio-only file would be
        // mounted in a <video> element and look unplayable.
        if (mime.indexOf('audio/') === 0 ||
            ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus'].indexOf(ext) !== -1) {
            return 'audio';
        }
        if (mime.indexOf('video/') === 0 || ['mp4', 'webm', 'ogv', 'mov', 'm4v'].indexOf(ext) !== -1) {
            return 'video';
        }
        if (ext === 'pdf' || mime === 'application/pdf') { return 'pdf'; }
        if (ext === 'docx') { return 'docx'; }
        if (['xlsx', 'xls', 'csv'].indexOf(ext) !== -1) { return 'sheet'; }
        if (ext === 'pptx') { return 'pptx'; }
        /*
         * HTML is not shown as source text on the phone: it opens as a real
         * page in a sandboxed iframe, with same-folder assets inlined so a
         * downloaded page that references ./app.js still runs.
         */
        if (ext === 'html' || ext === 'htm') { return 'html'; }
        /*
         * Legacy binary Office formats are NOT OOXML zips, so the mammoth /
         * JSZip renderers cannot read them at all. Naming them as their own
         * kind lets the viewer explain WHY and offer a useful action, instead
         * of the generic "unsupported format" dead end the user hit.
         */
        if (['doc', 'ppt', 'odt', 'odp', 'rtf'].indexOf(ext) !== -1) { return 'legacy'; }
        if (['txt', 'md', 'markdown', 'json', 'js', 'ts', 'css', 'xml',
             'log', 'ini', 'cfg', 'conf', 'yml', 'yaml', 'py', 'sh', 'bat', 'ps1',
             'java', 'c', 'cpp', 'h', 'sql', 'toml', 'env'].indexOf(ext) !== -1 ||
            mime.indexOf('text/') === 0) {
            return 'text';
        }
        return 'other';
    }

    var scriptCache = {};
    function loadScript(src) {
        if (scriptCache[src]) { return scriptCache[src]; }
        scriptCache[src] = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = function () { resolve(); };
            s.onerror = function () {
                delete scriptCache[src];
                reject(new Error('无法加载组件: ' + src));
            };
            document.head.appendChild(s);
        });
        return scriptCache[src];
    }

    function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) { node.className = cls; }
        if (text !== undefined) { node.textContent = text; }
        return node;
    }

    function Preview() {
        this.token = 0;
        this.current = null;
        this.urls = [];
        this.pdf = null;
        this.mode = 'view';
        this.text = '';
        this.blob = null;
        this.opts = null;

        this.modal = document.getElementById('previewModal');
        this.titleEl = document.getElementById('previewTitle');
        this.metaEl = document.getElementById('previewMeta');
        this.body = document.getElementById('previewBody');
        this.editBtn = document.getElementById('previewEdit');
        this.saveBtn = document.getElementById('previewSave');
        this.cancelBtn = document.getElementById('previewCancel');
        this.shareBtn = document.getElementById('previewShare');
        this.closeBtn = document.getElementById('previewClose');
        this.fullBtn = document.getElementById('previewFull');
        this.head = this.modal.querySelector('.preview-head');

        var self = this;
        this.closeBtn.addEventListener('click', function () { self.close(); });
        this.editBtn.addEventListener('click', function () { self.enterEdit(); });
        this.cancelBtn.addEventListener('click', function () { self.cancelEdit(); });
        this.saveBtn.addEventListener('click', function () { self.saveEdit(); });
        this.shareBtn.addEventListener('click', function () { self.share(); });
        this.fullBtn.addEventListener('click', function () { self.toggleFullscreen(); });

        // In CSS fullscreen the header is hidden; a tap brings it back so the
        // user is never stuck without a visible way out.
        this.modal.addEventListener('click', function (ev) {
            if (!self.modal.classList.contains('fs-css')) { return; }
            if (self.head && self.head.contains(ev.target)) { return; }
            self.modal.classList.toggle('show-head');
        });

        var root = document.documentElement;
        root.addEventListener('fullscreenchange', function () { self._syncFullIcon(); });
        root.addEventListener('webkitfullscreenchange', function () { self._syncFullIcon(); });
    }

    /* Reflect the current state on the button icon. */
    Preview.prototype._syncFullIcon = function () {
        if (!this.fullBtn) { return; }
        var on = this.modal.classList.contains('fs-css');
        this.fullBtn.title = on ? '退出全屏' : '全屏';
        this.fullBtn.innerHTML = '<svg class="ic"><use href="#i-' +
            (on ? 'collapse' : 'expand') + '"/></svg>';
    };

    /*
     * Fullscreen for the preview.
     *
     * Two paths are applied together: the CSS mode always works (it pins the
     * modal to the viewport), and the real Fullscreen API is requested as an
     * upgrade when the browser allows it - the same belt-and-braces approach
     * the other projects in this workspace use, because a restrictive WebView
     * may reject the API but never the CSS.
     */
    Preview.prototype.toggleFullscreen = function () {
        var doc = document;
        var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
        var cssOn = this.modal.classList.contains('fs-css');

        if (fsEl || cssOn) {
            if (fsEl) {
                var exit = doc.exitFullscreen || doc.webkitExitFullscreen;
                if (exit) {
                    try {
                        var r = exit.call(doc);
                        if (r && r.catch) { r.catch(function () {}); }
                    } catch (e) { /* ignore */ }
                }
            }
            this.modal.classList.remove('fs-css');
            this.modal.classList.remove('show-head');
            this._syncFullIcon();
            return;
        }

        this.modal.classList.add('fs-css');
        this._syncFullIcon();

        var root = doc.documentElement;
        var req = root.requestFullscreen || root.webkitRequestFullscreen ||
            root.mozRequestFullScreen;
        if (!req) { return; }
        try {
            var p = req.call(root);
            if (p && p.catch) { p.catch(function () {}); }
        } catch (e) { /* CSS mode is already active */ }
    };

    Preview.prototype._revoke = function () {
        this.urls.forEach(function (u) {
            try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
        });
        this.urls = [];
    };

    Preview.prototype._objectUrl = function (blob) {
        var url = URL.createObjectURL(blob);
        this.urls.push(url);
        return url;
    };

    Preview.prototype._setHeader = function (opts) {
        this.titleEl.textContent = opts.name || '预览';
        this.metaEl.textContent = [fmtSize(opts.size || (opts.blob && opts.blob.size)), extOf(opts.name).toUpperCase()]
            .filter(Boolean).join('  ·  ');
        this.editBtn.hidden = true;
        this.saveBtn.hidden = true;
        this.cancelBtn.hidden = true;
        this.shareBtn.hidden = false;
        // Fullscreen is only offered where it helps: visual media and images.
        if (this.fullBtn) {
            var k = kindOf(opts.name, opts.blob && opts.blob.type);
            this.fullBtn.hidden = !(k === 'image' || k === 'video' || k === 'pdf');
        }
    };

    Preview.prototype.open = async function (opts) {
        this.close(true);
        this.token += 1;
        var token = this.token;
        this.opts = opts;
        this.blob = opts.blob;
        this.mode = 'view';
        this._setHeader(opts);
        this.modal.classList.add('open');
        document.body.classList.add('modal-open');
        this.body.classList.remove('text-mode');
        var kind = kindOf(opts.name, opts.blob && opts.blob.type);
        if (opts.blob && opts.blob.size === 0 && !(kind === 'text' && opts.nodeId)) {
            this._message('空文件', '这个文件没有内容。');
            return;
        }
        this._loading('正在准备预览…');
        try {
            if (kind === 'image') { await this._renderImage(token); }
            else if (kind === 'video') { await this._renderMedia(token, 'video'); }
            else if (kind === 'audio') { await this._renderMedia(token, 'audio'); }
            else if (kind === 'text') { await this._renderText(token); }
            else if (kind === 'pdf') { await this._renderPdf(token); }
            else if (kind === 'docx') { await this._renderDocx(token); }
            else if (kind === 'sheet') { await this._renderSheet(token); }
            else if (kind === 'pptx') { await this._renderPptx(token); }
            else if (kind === 'legacy') { this._renderLegacy(kind, opts.name); }
            else { this._renderOther(); }
        } catch (err) {
            if (token !== this.token) { return; }
            console.error(err);
            this._message('预览失败', err.message || String(err));
        }
    };

    Preview.prototype.close = function (silent) {
        this.token += 1;
        // Leave fullscreen before tearing the content down, otherwise the
        // browser stays in fullscreen with an empty document.
        if (this.modal.classList.contains('fs-css')) {
            this.modal.classList.remove('fs-css');
            this.modal.classList.remove('show-head');
            var doc = document;
            var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
            if (fsEl) {
                var exit = doc.exitFullscreen || doc.webkitExitFullscreen;
                if (exit) {
                    try {
                        var r = exit.call(doc);
                        if (r && r.catch) { r.catch(function () {}); }
                    } catch (e) { /* ignore */ }
                }
            }
            this._syncFullIcon();
        }
        this._revoke();
        if (this.pdf) {
            try { this.pdf.destroy(); } catch (e) { /* ignore */ }
            this.pdf = null;
        }
        if (this.modal) { this.modal.classList.remove('open'); }
        document.body.classList.remove('modal-open');
        if (this.body && !silent) { this.body.innerHTML = ''; }
        this.current = null;
        this.mode = 'view';
        this.opts = null;
        this.blob = null;
    };

    Preview.prototype._loading = function (text) {
        this.body.innerHTML = '';
        var box = el('div', 'preview-loading');
        box.appendChild(el('div', 'spinner'));
        box.appendChild(el('p', 'preview-loading-text', text || '加载中…'));
        this.body.appendChild(box);
    };

    Preview.prototype._message = function (title, message) {
        this.body.innerHTML = '';
        var box = el('div', 'preview-message');
        box.appendChild(el('div', 'preview-message-icon', '!'));
        box.appendChild(el('h3', '', title));
        box.appendChild(el('p', '', message));
        this.body.appendChild(box);
    };

    Preview.prototype._renderImage = function (token) {
        var self = this;
        var url = this._objectUrl(this.blob);
        var wrap = el('div', 'image-viewport');
        var img = new Image();
        img.className = 'preview-image';
        img.draggable = false;
        wrap.appendChild(img);
        /*
         * Image paging in the normal (non-fullscreen) viewer. The caller
         * supplies the sequence in the list's CURRENT sort order; the two
         * buttons sit on the left/right edges and are hidden by CSS while the
         * viewer is in fullscreen / focus mode. They are real buttons so they
         * remain reachable by touch and keyboard, with disabled states at the
         * first / last image.
         */
        if (this.opts && typeof this.opts.onImageNav === 'function') {
            var mkNav = function (dir, cls, label, glyph, enabled) {
                var b = el('button', 'image-nav ' + cls, glyph);
                b.type = 'button';
                b.title = label;
                b.setAttribute('aria-label', label);
                b.disabled = !enabled;
                // Do not let the pan/zoom pointer handlers swallow the tap.
                b.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                b.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    ev.preventDefault();
                    if (!b.disabled) { self.opts.onImageNav(dir); }
                });
                wrap.appendChild(b);
            };
            mkNav(-1, 'image-prev', '上一张图片', '<', !!this.opts.imageHasPrev);
            mkNav(1, 'image-next', '下一张图片', '>', !!this.opts.imageHasNext);
        }
        this.body.innerHTML = '';
        this.body.appendChild(wrap);

        var scale = 1, tx = 0, ty = 0, rot = 0;
        var pointers = new Map();
        var startDist = 0, startScale = 1, panX = 0, panY = 0, panning = false;
        var lastTap = 0, lastTapX = 0, lastTapY = 0;

        function apply() {
            img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) rotate(' + rot + 'deg) scale(' + scale + ')';
        }
        function reset() { scale = 1; tx = 0; ty = 0; rot = 0; apply(); }
        // Exposed for the toolbar button in the workbench header.
        this._rotate = function () {
            rot = (rot + 90) % 360;
            apply();
            return rot;
        };
        function zoom(delta, cx, cy) {
            var r = wrap.getBoundingClientRect();
            var ox = cx === undefined ? r.width / 2 : cx - r.left - r.width / 2;
            var oy = cy === undefined ? r.height / 2 : cy - r.top - r.height / 2;
            var next = Math.max(1, Math.min(6, scale + delta));
            tx -= ox * (next - scale) / scale;
            ty -= oy * (next - scale) / scale;
            scale = next;
            if (scale === 1) { tx = 0; ty = 0; }
            apply();
        }

        wrap.addEventListener('wheel', function (ev) {
            ev.preventDefault();
            zoom(ev.deltaY < 0 ? 0.25 : -0.25, ev.clientX, ev.clientY);
        }, { passive: false });

        wrap.addEventListener('pointerdown', function (ev) {
            wrap.setPointerCapture && wrap.setPointerCapture(ev.pointerId);
            pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
            if (pointers.size === 2) {
                var ps = Array.from(pointers.values());
                startDist = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) || 1;
                startScale = scale;
                panning = false;
            } else if (scale > 1) {
                panning = true;
                panX = ev.clientX - tx;
                panY = ev.clientY - ty;
            }
        });
        wrap.addEventListener('pointermove', function (ev) {
            if (!pointers.has(ev.pointerId)) { return; }
            pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
            if (pointers.size === 2) {
                var ps = Array.from(pointers.values());
                var dist = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) || 1;
                scale = Math.max(1, Math.min(6, startScale * dist / startDist));
                if (scale === 1) { tx = 0; ty = 0; }
                apply();
            } else if (panning) {
                tx = ev.clientX - panX;
                ty = ev.clientY - panY;
                apply();
            }
            ev.preventDefault();
        });
        function up(ev) {
            pointers.delete(ev.pointerId);
            panning = false;
            if (pointers.size === 0) {
                var now = Date.now();
                var far = Math.hypot(ev.clientX - lastTapX, ev.clientY - lastTapY) > 30;
                if (now - lastTap < 320 && !far) {
                    if (scale > 1) { reset(); } else { zoom(1.5, ev.clientX, ev.clientY); }
                    lastTap = 0;
                } else {
                    lastTap = now; lastTapX = ev.clientX; lastTapY = ev.clientY;
                }
            }
        }
        wrap.addEventListener('pointerup', up);
        wrap.addEventListener('pointercancel', function (ev) { pointers.delete(ev.pointerId); panning = false; });

        return new Promise(function (resolve, reject) {
            img.onload = function () {
                if (token !== self.token) { return resolve(); }
                resolve();
            };
            img.onerror = function () { reject(new Error('图片无法解码')); };
            img.src = url;
        });
    };

    Preview.prototype._renderMedia = function (token, tag) {
        var self = this;
        var mime = mediaMimeFor(this.opts.name, this.opts.mime || this.blob.type, tag);
        var blob = this.blob;
        if (mime && blob.type !== mime) {
            try { blob = new Blob([blob], { type: mime }); } catch (e) { /* keep original */ }
        }
        var url = this._objectUrl(blob);
        var media = document.createElement(tag);
        media.className = 'preview-media';
        media.controls = true;
        media.playsInline = true;
        media.preload = 'metadata';
        media.src = url;
        this.body.innerHTML = '';
        var wrap = el('div', 'media-wrap');
        wrap.appendChild(media);
        this.body.appendChild(wrap);
        try { media.load(); } catch (e) { /* ignore */ }
        media.onerror = function () {
            if (token === self.token) {
                var code = media.error ? mediacodeName(media.error.code) : '';
                var note = el('p', 'preview-note',
                    '无法播放' + (code ? '（' + code + '）' : '') +
                    '：浏览器可能不支持此编码，或文件类型不正确。可点右上角导出后用系统播放器打开。');
                wrap.appendChild(note);
            }
        };
        return Promise.resolve();
    };

    function mediacodeName(code) {
        return {
            1: '已中止', 2: '网络错误', 3: '解码失败', 4: '格式不支持',
        }[code] || '';
    }

    Preview.prototype._decodeText = async function () {
        var buf = await this.blob.arrayBuffer();
        var text = new TextDecoder('utf-8').decode(buf);
        // Some Windows text files are GBK; try it when UTF-8 produced
        // replacement characters.
        if (text.indexOf('\uFFFD') !== -1) {
            try {
                var gbk = new TextDecoder('gbk').decode(buf);
                if (gbk.indexOf('\uFFFD') < text.indexOf('\uFFFD')) {
                    text = gbk;
                }
            } catch (e) { /* ignore */ }
        }
        return text;
    };

    /*
     * Text reading view. The pre carries the editor background for all real
     * lines (including blank lines, which still contain a newline character);
     * the wrapper is pure black and the tail is empty, so scrolling past the
     * last line reveals black and the last line can reach the top of the pane.
     */
    Preview.prototype._showTextView = function (text) {
        var self = this;
        this.body.classList.add('text-mode');
        this.body.innerHTML = '';
        var wrap = el('div', 'text-view-wrap');
        var pre = el('pre', 'text-view');
        pre.textContent = text;
        wrap.appendChild(pre);
        var tail = el('div', 'text-view-tail');
        wrap.appendChild(tail);
        this.body.appendChild(wrap);
        var token = this.token;
        var fit = function () {
            if (token !== self.token) { return; }
            var lh = 20;
            try {
                var cs = window.getComputedStyle ? window.getComputedStyle(pre) : null;
                var v = cs ? parseFloat(cs.lineHeight) : 0;
                if (v && !isNaN(v)) { lh = v; }
            } catch (e) { /* keep default */ }
            var h = (self.body.clientHeight || 0) - lh;
            tail.style.height = Math.max(0, h) + 'px';
        };
        if (window.requestAnimationFrame) {
            requestAnimationFrame(fit);
        } else {
            setTimeout(fit, 0);
        }
        setTimeout(fit, 150);
    };

    Preview.prototype._renderText = async function (token) {
        var text = await this._decodeText();
        if (token !== this.token) { return; }
        this.text = text;
        this._showTextView(text);
        if (this.opts.nodeId) {
            this.editBtn.hidden = false;
        }
    };

    Preview.prototype.enterEdit = function () {
        if (!this.opts || !this.opts.nodeId) { return; }
        this.mode = 'edit';
        this.body.classList.remove('text-mode');
        this.body.innerHTML = '';
        var area = el('textarea', 'text-editor');
        area.value = this.text;
        area.spellcheck = false;
        this.body.appendChild(area);
        this.editBtn.hidden = true;
        this.shareBtn.hidden = true;
        this.saveBtn.hidden = false;
        this.cancelBtn.hidden = false;
        area.focus();
        try { area.setSelectionRange(area.value.length, area.value.length); } catch (e) { /* ignore */ }
    };

    Preview.prototype.cancelEdit = function () {
        if (this.mode !== 'edit') { return; }
        this.mode = 'view';
        this.shareBtn.hidden = false;
        this.saveBtn.hidden = true;
        this.cancelBtn.hidden = true;
        this.editBtn.hidden = false;
        this._showTextView(this.text);
    };

    Preview.prototype.saveEdit = async function () {
        var area = this.body.querySelector('.text-editor');
        if (!area) { return; }
        var text = area.value;
        var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        try {
            await WH.DB.updateBlob(this.opts.nodeId, blob, 'text/plain;charset=utf-8');
            this.text = text;
            this.blob = blob;
            this.opts.size = blob.size;
            this._setHeader(this.opts);
            this.mode = 'view';
            this.shareBtn.hidden = false;
            this.saveBtn.hidden = true;
            this.cancelBtn.hidden = true;
            this.editBtn.hidden = false;
            this._showTextView(text);
            if (this.opts.onSaved) { this.opts.onSaved(blob); }
            if (WH.UI) { WH.UI.toast('已保存到本机文件'); }
        } catch (err) {
            if (WH.UI) { WH.UI.toast('保存失败: ' + err.message, true); }
        }
    };

    Preview.prototype.share = function () {
        var self = this;
        var blob = this.blob;
        if (!blob) { return; }
        var name = this.opts.name || 'file';
        var file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
        if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
            navigator.share({ files: [file], title: name }).catch(function () { /* cancelled */ });
            return;
        }
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    };

    Preview.prototype._renderPdf = async function (token) {
        var self = this;
        await loadScript('vendor/pdf.min.js');
        if (token !== this.token) { return; }
        if (!window.pdfjsLib) { throw new Error('PDF 组件未加载'); }
        pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
        var data = new Uint8Array(await this.blob.arrayBuffer());
        var pdf = await pdfjsLib.getDocument({ data: data }).promise;
        if (token !== this.token) {
            try { pdf.destroy(); } catch (e) { /* ignore */ }
            return;
        }
        this.pdf = pdf;
        this.body.innerHTML = '';
        var wrap = el('div', 'pdf-wrap');
        var status = el('div', 'preview-note', '共 ' + pdf.numPages + ' 页，正在渲染…');
        wrap.appendChild(status);
        this.body.appendChild(wrap);

        var maxPages = Math.min(pdf.numPages, 15);
        var width = Math.max(280, Math.min(900, this.body.clientWidth - 24));
        for (var i = 1; i <= maxPages; i++) {
            if (token !== this.token) { return; }
            status.textContent = '正在渲染第 ' + i + ' / ' + maxPages + ' 页…';
            var page = await pdf.getPage(i);
            var base = page.getViewport({ scale: 1 });
            var scale = Math.min(2.2, width / base.width);
            var viewport = page.getViewport({ scale: scale });
            var canvas = document.createElement('canvas');
            canvas.className = 'pdf-page';
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            var ctx = canvas.getContext('2d');
            await page.render({ canvasContext: ctx, viewport: viewport }).promise;
            if (token !== this.token) { return; }
            var box = el('div', 'pdf-page-box');
            box.appendChild(canvas);
            box.appendChild(el('span', 'pdf-page-no', String(i)));
            wrap.appendChild(box);
        }
        if (pdf.numPages > maxPages) {
            status.textContent = '已显示前 ' + maxPages + ' 页（共 ' + pdf.numPages + ' 页）';
        } else {
            status.textContent = '共 ' + pdf.numPages + ' 页';
        }
    };

    Preview.prototype._renderDocx = async function (token) {
        await loadScript('vendor/mammoth.browser.min.js');
        if (token !== this.token) { return; }
        if (!window.mammoth) { throw new Error('DOCX 组件未加载'); }
        var arrayBuffer = await this.blob.arrayBuffer();
        var result = await mammoth.convertToHtml({ arrayBuffer: arrayBuffer });
        if (token !== this.token) { return; }
        this.body.innerHTML = '';
        var article = el('article', 'doc-body');
        article.innerHTML = result.value || '<p class="muted">文档为空</p>';
        this.body.appendChild(article);
        if (result.messages && result.messages.length) {
            this.body.appendChild(el('div', 'preview-note', '提示：复杂版式可能有简化显示'));
        }
    };

    Preview.prototype._renderSheet = async function (token) {
        await loadScript('vendor/xlsx.full.min.js');
        if (token !== this.token) { return; }
        if (!window.XLSX) { throw new Error('表格组件未加载'); }
        var buf = new Uint8Array(await this.blob.arrayBuffer());
        var wb = XLSX.read(buf, { type: 'array' });
        if (token !== this.token) { return; }
        this.body.innerHTML = '';
        var wrap = el('div', 'sheet-wrap');
        var names = wb.SheetNames.slice(0, 20);
        names.forEach(function (name, index) {
            var section = el('section', 'sheet-section');
            section.appendChild(el('h3', 'sheet-title', name));
            var scroll = el('div', 'table-scroll');
            try {
                var html = XLSX.utils.sheet_to_html(wb.Sheets[name], { id: 'sheet-' + index });
                var doc = new DOMParser().parseFromString(html, 'text/html');
                var table = doc.querySelector('table');
                if (table) {
                    table.className = 'sheet-table';
                    scroll.appendChild(table);
                } else {
                    scroll.appendChild(el('div', 'muted', '空工作表'));
                }
            } catch (e) {
                scroll.appendChild(el('div', 'muted', '无法解析工作表: ' + e.message));
            }
            section.appendChild(scroll);
            wrap.appendChild(section);
        });
        this.body.appendChild(wrap);
    };

    Preview.prototype._renderPptx = async function (token) {
        await loadScript('vendor/jszip.min.js');
        if (token !== this.token) { return; }
        if (!window.JSZip) { throw new Error('PPTX 组件未加载'); }
        var zip = await JSZip.loadAsync(await this.blob.arrayBuffer());
        if (token !== this.token) { return; }

        var slides = Object.keys(zip.files).filter(function (n) {
            return /^ppt\/slides\/slide\d+\.xml$/.test(n);
        }).sort(function (a, b) {
            return parseInt(a.match(/(\d+)/)[1], 10) - parseInt(b.match(/(\d+)/)[1], 10);
        });

        this.body.innerHTML = '';
        var wrap = el('div', 'ppt-wrap');
        wrap.appendChild(el('div', 'preview-note', 'PPT 以文字 + 媒体方式预览，动画和精确版式会简化'));

        for (var i = 0; i < slides.length; i++) {
            if (token !== this.token) { return; }
            var xml = await zip.file(slides[i]).async('string');
            var doc = new DOMParser().parseFromString(xml, 'application/xml');
            var texts = Array.prototype.map.call(doc.getElementsByTagName('a:t'), function (n) {
                return n.textContent;
            }).filter(function (t) { return t && t.trim(); });
            var card = el('div', 'ppt-slide');
            card.appendChild(el('div', 'ppt-num', '幻灯片 ' + (i + 1)));
            var content = el('div', 'ppt-text');
            if (!texts.length) {
                content.appendChild(el('span', 'muted', '（无文字内容）'));
            } else {
                texts.forEach(function (t) {
                    content.appendChild(el('p', '', t));
                });
            }
            card.appendChild(content);
            wrap.appendChild(card);
        }

        var media = Object.keys(zip.files).filter(function (n) {
            return /^ppt\/media\/.+\.(png|jpe?g|gif|webp|bmp)$/i.test(n);
        });
        if (media.length) {
            var gallery = el('div', 'ppt-gallery');
            gallery.appendChild(el('h3', '', '媒体图片（' + media.length + '）'));
            for (var j = 0; j < Math.min(media.length, 24); j++) {
                var f = zip.file(media[j]);
                if (!f) { continue; }
                var blob = await f.async('blob');
                if (token !== this.token) { return; }
                var img = new Image();
                img.className = 'ppt-image';
                img.src = this._objectUrl(blob);
                gallery.appendChild(img);
            }
            wrap.appendChild(gallery);
        }
        this.body.appendChild(wrap);
    };

    Preview.prototype._renderHtml = async function (token) {
        var self = this;
        var blob = this.blob;
        if (!blob) { throw new Error('文件内容为空'); }
        // HTML is a page, not a text document: it is NOT subject to the
        // 1 MB text-preview cap. The user's "最大文件打开限制" is the only
        // size gate (checked before the viewer opens), so render the whole
        // blob the user allowed us to open.
        var buf = await blob.arrayBuffer();
        var text = decodeTextBytes(new Uint8Array(buf));
        var doc;
        try {
            doc = new DOMParser().parseFromString(text, 'text/html');
        } catch (e) {
            doc = null;
        }
        if (token !== this.token) { return; }

        if (doc && typeof this.opts.loadAsset === 'function') {
            try { await this._inlineHtmlAssets(doc, token); } catch (e) { /* best effort */ }
        }
        if (token !== this.token) { return; }

        var html = doc ? ('<!DOCTYPE html>' + doc.documentElement.outerHTML) : text;
        this.body.innerHTML = '';
        var frame = document.createElement('iframe');
        frame.className = 'html-frame';
        // No allow-same-origin: the page is untrusted and gets an opaque
        // origin, but scripts still run, which is what "open the page" means.
        frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals allow-downloads');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.srcdoc = html;
        this.body.appendChild(frame);
        void self;
    };

    /*
     * Pull same-folder resources (scripts, styles, images) into the HTML as
     * data: URLs. On the A end the page is file:// and the HTML often lives in
     * IndexedDB, so there is no origin for a relative URL to resolve against;
     * without this an offline page would open but every asset would 404.
     */
    Preview.prototype._inlineHtmlAssets = async function (doc, token) {
        var self = this;
        var loadAsset = this.opts.loadAsset;
        var budget = 8 * 1024 * 1024;   // total inlined bytes
        var used = 0;
        var attrs = [
            ['script', 'src'], ['img', 'src'], ['source', 'src'],
            ['video', 'poster'], ['link', 'href'],
        ];

        for (var a = 0; a < attrs.length; a++) {
            var tag = attrs[a][0], attr = attrs[a][1];
            var nodes = doc.querySelectorAll(tag + '[' + attr + ']');
            for (var i = 0; i < nodes.length; i++) {
                if (token !== self.token) { return; }
                if (tag === 'link' && String(nodes[i].getAttribute('rel') || '').toLowerCase() !== 'stylesheet') {
                    continue;
                }
                var raw = nodes[i].getAttribute(attr);
                if (!isRelativeUrl(raw)) { continue; }
                if (used > budget) { return; }
                try {
                    var blob = await loadAsset(raw);
                    if (!blob) { continue; }
                    used += blob.size || 0;
                    nodes[i].setAttribute(attr, await blobToDataUrl(blob));
                } catch (e) { /* leave the original; the page still loads */ }
            }
        }

        // url(...) inside <style> blocks and style="" attributes.
        var styles = doc.querySelectorAll('style');
        for (var s = 0; s < styles.length; s++) {
            if (token !== self.token) { return; }
            var css = styles[s].textContent || '';
            var replaced = await self._inlineCssUrls(css, loadAsset, budget - used);
            used += replaced.used || 0;
            if (replaced.text !== css) { styles[s].textContent = replaced.text; }
        }
    };

    Preview.prototype._inlineCssUrls = async function (css, loadAsset, budget) {
        var re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
        var out = '';
        var last = 0;
        var used = 0;
        var m;
        while ((m = re.exec(css))) {
            out += css.slice(last, m.index);
            last = re.lastIndex;
            var raw = m[2];
            if (!isRelativeUrl(raw) || used > budget) { out += m[0]; continue; }
            try {
                var blob = await loadAsset(raw);
                if (!blob) { out += m[0]; continue; }
                used += blob.size || 0;
                out += 'url("' + (await blobToDataUrl(blob)) + '")';
            } catch (e) { out += m[0]; }
        }
        out += css.slice(last);
        return { text: out, used: used };
    };

    /*
     * Old binary Office formats (.doc / .ppt).
     *
     * There is no in-browser renderer for these, but they are OLE compound
     * documents and their text is recoverable: Word keeps a piece table and
     * PowerPoint keeps TextCharsAtom/TextBytesAtom records. We parse those
     * directly, so the file OPENS and is readable even though the layout is
     * simplified. This is deliberately honest in the header: "文字版".
     */
    Preview.prototype._renderLegacy = function (kind, name) {
        var self = this;
        var token = this.token;
        var ext = extOf(name);
        this.body.innerHTML = '';
        var box = el('div', 'media-loading');
        box.appendChild(el('div', 'spinner'));
        box.appendChild(el('span', '', '正在解析旧版 Office 文件…'));
        this.body.appendChild(box);

        this.blob.arrayBuffer().then(function (ab) {
            if (self.token !== token) { return; }
            var cfb = readCfb(ab);
            var text = '';
            if (cfb) {
                if (ext === 'doc') { text = extractDocText(cfb); }
                else if (ext === 'ppt') { text = extractPptText(cfb); }
            }
            self.body.innerHTML = '';
            if (!text || !text.trim()) {
                self._renderLegacyMessage(ext, name);
                return;
            }
            self.body.appendChild(el('div', 'preview-note',
                '旧版 .' + ext + ' 文件：已提取文字内容，版式和图片会简化。'));
            var pre = el('pre', 'legacy-text', text);
            self.body.appendChild(pre);
        }).catch(function () {
            self.body.innerHTML = '';
            self._renderLegacyMessage(ext, name);
        });
    };

    Preview.prototype._renderLegacyMessage = function (ext, name) {
        var self = this;
        var box = el('div', 'media-message');
        box.appendChild(el('b', '', name));
        box.appendChild(el('p', '',
            '这是旧版 Office 格式（.' + ext + '），没有提取到可读文字。' +
            '可以在电脑上另存为 .docx / .pptx 后再打开。'));
        var btn = el('button', 'primary small', '导出 / 分享');
        btn.addEventListener('click', function () { self.share(); });
        box.appendChild(btn);
        this.body.appendChild(box);
    };


    Preview.prototype._renderOther = function () {
        var self = this;
        this.body.innerHTML = '';
        var box = el('div', 'preview-message');
        box.appendChild(el('div', 'preview-message-icon', extOf(this.opts.name).slice(0, 4).toUpperCase() || '?'));
        box.appendChild(el('h3', '', this.opts.name));
        var isArchive = typeof this.opts.onExtract === 'function';
        box.appendChild(el('p', '', isArchive
            ? '这是压缩包，可解压到本机文件后打开；也可以先导出。'
            : '此格式暂不支持内置预览。你可以导出/分享后用手机上的应用打开。'));
        if (isArchive) {
            var extractBtn = el('button', 'primary small', '解压…');
            extractBtn.addEventListener('click', function () {
                self.opts.onExtract();
            });
            box.appendChild(extractBtn);
        }
        var btn = el('button', 'primary small', '导出 / 分享');
        btn.addEventListener('click', function () { self.share(); });
        box.appendChild(btn);
        this.body.appendChild(box);
    };

    function decodeTextBytes(bytes) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) { /* not UTF-8 */ }
        try { return new TextDecoder('gbk').decode(bytes); } catch (e) { /* ignore */ }
        return new TextDecoder('utf-8').decode(bytes);
    }

    function isRelativeUrl(url) {
        var s = String(url || '').trim();
        if (!s) { return false; }
        // Root-absolute paths and schemes cannot be resolved against an
        // IndexedDB folder, so they are left untouched. "./" and "../" are
        // fine - the asset loaders walk the real folder tree.
        return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(s);
    }

    function blobToDataUrl(blob) {
        return new Promise(function (resolve, reject) {
            var fr = new FileReader();
            fr.onload = function () { resolve(String(fr.result)); };
            fr.onerror = function () { reject(new Error('读取资源失败')); };
            fr.readAsDataURL(blob);
        });
    }

    // ------------------------------------------------------- OLE 复合文档
    function u16le(b, o) { return (b[o] | (b[o + 1] << 8)) >>> 0; }
    function u32le(b, o) {
        return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
    }

    function decodeUtf16(bytes) {
        try { return new TextDecoder('utf-16le').decode(bytes); } catch (e) { return ''; }
    }

    function decodeCp1252(bytes) {
        try { return new TextDecoder('windows-1252').decode(bytes); } catch (e) {
            var out = '';
            for (var i = 0; i < bytes.length; i++) { out += String.fromCharCode(bytes[i]); }
            return out;
        }
    }

    function concatBytes(parts, total) {
        var out = new Uint8Array(total);
        var off = 0;
        parts.forEach(function (p) { out.set(p, off); off += p.length; });
        return off === total ? out : out.subarray(0, off);
    }

    /*
     * Read an OLE2 / Compound File Binary container. This is the format both
     * legacy .doc and .ppt use; it is a tiny FAT filesystem with 512-byte
     * sectors, a directory and (for small streams) a mini-FAT.
     */
    function readCfb(ab) {
        var u8 = new Uint8Array(ab);
        if (u8.length < 512) { return null; }
        var sig = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        for (var i = 0; i < 8; i++) { if (u8[i] !== sig[i]) { return null; } }

        var sectorSize = 1 << u16le(u8, 30);
        var miniSize = 1 << u16le(u8, 32);
        var numFat = u32le(u8, 44);
        var dirStart = u32le(u8, 48);
        var miniCutoff = u32le(u8, 56);
        var miniFatStart = u32le(u8, 60);
        var numMiniFat = u32le(u8, 64);
        var difatStart = u32le(u8, 68);
        var numDifat = u32le(u8, 72);
        if (!sectorSize || sectorSize > 65536) { return null; }

        function sectorOff(s) { return (s + 1) * sectorSize; }
        function sectorBytes(s) {
            var off = sectorOff(s);
            if (off < 0 || off + sectorSize > u8.length) { return null; }
            return u8.subarray(off, off + sectorSize);
        }

        var difat = [];
        for (var d = 0; d < 109 && difat.length < numFat; d++) {
            var s = u32le(u8, 76 + d * 4);
            if (s < 0xFFFFFFFA) { difat.push(s); }
        }
        var ds = difatStart;
        var dguard = 0;
        while (ds < 0xFFFFFFFA && dguard++ < numDifat + 16) {
            var sec = sectorBytes(ds);
            if (!sec) { break; }
            for (var k = 0; k < sectorSize / 4 - 1 && difat.length < numFat; k++) {
                var v = u32le(sec, k * 4);
                if (v < 0xFFFFFFFA) { difat.push(v); }
            }
            ds = u32le(sec, sectorSize - 4);
        }

        var fat = [];
        difat.forEach(function (fs) {
            var sec = sectorBytes(fs);
            if (!sec) { return; }
            for (var j = 0; j < sectorSize / 4; j++) { fat.push(u32le(sec, j * 4)); }
        });

        function chain(start) {
            var out = [];
            var cur = start;
            var guard = 0;
            while (cur < 0xFFFFFFFA && guard++ < 4000000) {
                out.push(cur);
                var next = fat[cur];
                if (next === undefined || next >= 0xFFFFFFFA) { break; }
                cur = next;
            }
            return out;
        }

        function readChain(start, size) {
            var parts = [];
            var remain = (size === undefined) ? Infinity : size;
            var list = chain(start);
            for (var j = 0; j < list.length && remain > 0; j++) {
                var sec = sectorBytes(list[j]);
                if (!sec) { break; }
                var n = Math.min(sectorSize, remain);
                parts.push(sec.subarray(0, n));
                remain -= n;
            }
            var total = (size === undefined)
                ? parts.reduce(function (a, p) { return a + p.length; }, 0)
                : Math.min(size, parts.reduce(function (a, p) { return a + p.length; }, 0));
            return concatBytes(parts, total);
        }

        // Directory
        var dirData = readChain(dirStart);
        var entries = [];
        for (var o = 0; o + 128 <= dirData.length; o += 128) {
            var type = dirData[o + 66];
            if (type === 0) { break; }
            var nameLen = u16le(dirData, o + 64);
            if (nameLen < 2 || nameLen > 64) { continue; }
            var name = decodeUtf16(dirData.subarray(o, o + nameLen - 2));
            entries.push({
                name: name,
                type: type,
                start: u32le(dirData, o + 116),
                size: u32le(dirData, o + 120),
            });
        }

        var root = entries.filter(function (e) { return e.type === 5; })[0] || null;
        var miniStream = root ? readChain(root.start, root.size) : new Uint8Array(0);

        // Mini FAT
        var miniFat = [];
        if (miniFatStart < 0xFFFFFFFA && numMiniFat) {
            var mf = readChain(miniFatStart);
            for (var mi = 0; mi + 4 <= mf.length; mi += 4) { miniFat.push(u32le(mf, mi)); }
        }

        function readMini(start, size) {
            var parts = [];
            var cur = start;
            var remain = size;
            var guard = 0;
            while (cur < 0xFFFFFFFA && remain > 0 && guard++ < 4000000) {
                var off = cur * miniSize;
                if (off + miniSize > miniStream.length) { break; }
                var n = Math.min(miniSize, remain);
                parts.push(miniStream.subarray(off, off + n));
                remain -= n;
                var next = miniFat[cur];
                if (next === undefined || next >= 0xFFFFFFFA) { break; }
                cur = next;
            }
            return concatBytes(parts, size - remain);
        }

        function stream(name) {
            var e = entries.filter(function (x) {
                return x.type === 2 && x.name === name;
            })[0];
            if (!e) { return null; }
            return e.size < miniCutoff ? readMini(e.start, e.size)
                : readChain(e.start, e.size);
        }

        return { entries: entries, stream: stream };
    }

    function cleanOfficeText(text) {
        return String(text || '')
            .replace(/\r\n?/g, '\n')
            .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, function (c) {
                if (c === '\x07') { return '\t'; }
                return '';
            })
            .replace(/[\uF000-\uF0FF]/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .replace(/[ \t]+\n/g, '\n')
            .trim();
    }

    /** Word 97 piece-table text extraction. */
    function extractDocText(cfb) {
        var wd = cfb.stream('WordDocument');
        if (!wd || wd.length < 0x200) { return ''; }
        var tbl = cfb.stream('1Table') || cfb.stream('0Table');
        var text = '';
        try {
            if (tbl && wd.length > 0x1AA) {
                var fcClx = u32le(wd, 0x01A2);
                var lcb = u32le(wd, 0x01A6);
                if (fcClx >= 0 && lcb > 0 && fcClx + lcb <= tbl.length) {
                    var clx = tbl.subarray(fcClx, fcClx + lcb);
                    var i = 0;
                    var plc = null;
                    while (i < clx.length) {
                        if (clx[i] === 1) {
                            var cb = u16le(clx, i + 1);
                            i += 3 + cb;
                        } else if (clx[i] === 2) {
                            var len = u32le(clx, i + 1);
                            plc = clx.subarray(i + 5, i + 5 + len);
                            break;
                        } else { i++; }
                    }
                    if (plc && plc.length >= 4) {
                        var n = Math.floor((plc.length - 4) / 12);
                        var pcdOff = 4 * (n + 1);
                        var parts = [];
                        for (var k = 0; k < n; k++) {
                            var cpS = u32le(plc, 4 * k);
                            var cpE = u32le(plc, 4 * k + 4);
                            var chars = cpE - cpS;
                            if (chars <= 0 || chars > 5000000) { continue; }
                            var fcRaw = u32le(plc, pcdOff + k * 8 + 2);
                            var compressed = (fcRaw & 0x40000000) !== 0;
                            var fc = fcRaw & 0x3FFFFFFF;
                            if (compressed) {
                                fc = Math.floor(fc / 2);
                                parts.push(decodeCp1252(wd.subarray(fc, fc + chars)));
                            } else {
                                parts.push(decodeUtf16(wd.subarray(fc, fc + chars * 2)));
                            }
                        }
                        text = parts.join('');
                    }
                }
            }
        } catch (e) { text = ''; }

        if (!text || cleanOfficeText(text).length < 4) {
            // Fallback: Word 6/95 or a damaged piece table. Pull readable runs
            // out of the raw stream; crude but far better than "cannot open".
            text = heuristicRuns(decodeUtf16(wd), 4) || heuristicRuns(decodeCp1252(wd), 4);
        }
        return cleanOfficeText(text);
    }

    /** PowerPoint TextCharsAtom / TextBytesAtom extraction. */
    function extractPptText(cfb) {
        var s = cfb.stream('PowerPoint Document');
        if (!s) { return ''; }
        var out = [];
        var seen = {};
        var guard = 0;

        function push(t) {
            t = String(t || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim();
            if (!t || t.length < 2) { return; }
            if (seen[t]) { return; }
            seen[t] = true;
            out.push(t);
        }

        function walk(start, end, depth) {
            if (depth > 24 || end > s.length) { return; }
            var p = start;
            while (p + 8 <= end && guard++ < 300000) {
                var verInst = u16le(s, p);
                var type = u16le(s, p + 2);
                var len = u32le(s, p + 4);
                var body = p + 8;
                var next = body + len;
                if (next > end || next < p) { break; }
                if (type === 0x0FA0) { push(decodeUtf16(s.subarray(body, next))); }
                else if (type === 0x0FA8) { push(decodeCp1252(s.subarray(body, next))); }
                else if (type === 0x0FBA) {
                    push(decodeCp1252(s.subarray(body, next)).replace(/\0+$/, ''));
                } else if ((verInst & 0x000F) === 0x000F) {
                    walk(body, next, depth + 1);
                }
                p = next;
            }
        }
        walk(0, s.length, 0);
        return cleanOfficeText(out.join('\n'));
    }

    /** Keep runs of printable characters at least `min` long. */
    function heuristicRuns(text, min) {
        var out = [];
        var run = '';
        for (var i = 0; i < text.length; i++) {
            var c = text.charCodeAt(i);
            var printable = (c === 9 || c === 10 || c === 13 || c >= 32) &&
                !(c >= 0xE000 && c <= 0xF8FF) && c !== 0xFFFD;
            if (printable) {
                run += text.charAt(i);
            } else {
                if (run.trim().length >= (min || 4)) { out.push(run.trim()); }
                run = '';
            }
        }
        if (run.trim().length >= (min || 4)) { out.push(run.trim()); }
        return out.join('\n');
    }

    /*
     * The workbench viewer.
     *
     * Everything (images, media, PDF, Office, HTML) is rendered into the
     * in-layout .media-body pane. It reuses Preview's renderers but never the
     * fixed modal, so opening a second file REPLACES the first instead of
     * stacking two viewers on top of each other.
     */
    var paneToken = 0;
    function Pane() {
        this.current = null;
        this.kind = '';
    }

    Pane.prototype.kindOf = kindOf;

    Pane.prototype.open = async function (body, opts) {
        this.close();
        paneToken += 1;
        var token = paneToken;
        var view = Object.create(Preview.prototype);
        view.token = token;
        view.body = body;
        view.urls = [];
        view.opts = opts || {};
        view.blob = view.opts.blob;
        view.mode = 'view';
        view.pdf = null;
        this.current = view;
        var kind = kindOf(view.opts.name, view.blob && view.blob.type);
        this.kind = kind;

        body.innerHTML = '';
        body.classList.remove('text-mode');
        if (!view.blob) {
            view._message('无法打开', '没有文件内容。');
            return;
        }
        if (view.blob.size === 0 && kind !== 'text') {
            view._message('空文件', '这个文件没有内容。');
            return;
        }
        view._loading('正在准备预览…');
        try {
            if (kind === 'image') { await view._renderImage(token); }
            else if (kind === 'video') { await view._renderMedia(token, 'video'); }
            else if (kind === 'audio') { await view._renderMedia(token, 'audio'); }
            else if (kind === 'pdf') { await view._renderPdf(token); }
            else if (kind === 'docx') { await view._renderDocx(token); }
            else if (kind === 'sheet') { await view._renderSheet(token); }
            else if (kind === 'pptx') { await view._renderPptx(token); }
            else if (kind === 'html') { await view._renderHtml(token); }
            else if (kind === 'legacy') { view._renderLegacy(kind, view.opts.name); }
            else if (kind === 'text') { await view._renderText(token); }
            else { view._renderOther(); }
        } catch (err) {
            if (token !== paneToken) { return; }
            body.innerHTML = '';
            view._message('预览失败', err.message || String(err));
        }
    };

    Pane.prototype.close = function () {
        paneToken += 1;
        var v = this.current;
        if (v) {
            v.token = -1;
            try { v._revoke(); } catch (e) { /* ignore */ }
            if (v.pdf) {
                try { v.pdf.destroy(); } catch (e) { /* ignore */ }
                v.pdf = null;
            }
        }
        this.current = null;
        this.kind = '';
    };

    Pane.prototype.rotate = function () {
        if (this.current && typeof this.current._rotate === 'function') {
            return this.current._rotate();
        }
        return undefined;
    };

    WH.Pane = new Pane();
    /*
     * Exposed so the legacy-Office parser can be tested against real OLE
     * fixtures without a browser (see test_source_isolation.js).
     */
    WH.LegacyOffice = {
        readCfb: readCfb,
        extractDocText: extractDocText,
        extractPptText: extractPptText,
    };
    WH.Preview = new Preview();
    WH.fmtSize = fmtSize;
    WH.extOf = extOf;
})();
