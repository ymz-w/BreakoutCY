/*
 * WebHeadless A-side settings/clipboard helpers.
 *
 * Download list, resource sniffer and Cookie management are now real browser
 * tabs served by B (http://webheadless.local/downloads and /cookies); this
 * file only owns the small settings popover and the page -> device clipboard
 * bridge.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var COOKIE_PROFILE_KEY = 'wh.cookie.profile.v1';
    var AUDIO_KEY = 'wh.audio.v1';

    function $(id) { return document.getElementById(id); }

    function Tools(net, ui) {
        this.net = net;
        this.ui = ui;
        this.current = '';
        this.cookieMode = '';
        this._modeBusy = false;
        this._modeBusyTimer = 0;
        this.clipboard = '';
        this._clipMeta = null;
        this._clipPending = false;
        this._clipPendingTimer = 0;
        this._selectionCopyPending = false;
        this._selectionCopyTimer = 0;
        this.viewport = { w: 1280, h: 800 };
        this._viewportRequested = false;
        this._viewportDirty = false;
        this._cookieProfileRequested = false;
        this.audioEnabled = false;

        this.el = {
            backdrop: $('toolBackdrop'),
            settings: $('settingsSheet'),
            clipboard: $('clipboardSheet'),
            setCookies: $('setCookies'),
            setClipboard: $('setClipboard'),
            modeButtons: document.querySelectorAll('[data-cookie-mode]'),
            modeHint: $('cookieModeHint'),
            clipText: $('clipboardText'),
            clipMeta: $('clipboardMeta'),
            clipReadSel: $('clipboardReadSel'),
            clipReadPage: $('clipboardReadPage'),
            clipCopy: $('clipboardCopyLocal'),
            clipMenuInfo: $('clipMenuInfo'),
            viewportWidth: $('viewportWidth'),
            viewportHeight: $('viewportHeight'),
            viewportApply: $('viewportApply'),
            viewportHint: $('viewportHint'),
            audioButtons: document.querySelectorAll('[data-audio-mode]'),
            audioHint: $('audioHint'),
        };
        this._bind();
        try { this.audioEnabled = localStorage.getItem(AUDIO_KEY) === 'on'; } catch (e) { /* ignore */ }
        this._updateAudioUI();
        if (this.ui.audio) { this.ui.audio.setEnabled(this.audioEnabled); }
        var self = this;
        net.on('json', function (msg) { self._onJson(msg); });
        net.on('close', function () { self._onClose(); });
        this._updateModeUI();
        this._updateClipboardButtons();
    }

    Tools.prototype._bind = function () {
        var self = this;
        if (this.el.backdrop) {
            this.el.backdrop.addEventListener('click', function () { self.close(); });
        }
        var closes = document.querySelectorAll('.tool-close');
        for (var i = 0; i < closes.length; i++) {
            closes[i].addEventListener('click', function () { self.close(); });
        }
        document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape' && self.current) {
                ev.preventDefault();
                self.close();
            }
        });

        if (this.el.setCookies) {
            this.el.setCookies.addEventListener('click', function () {
                self.close();
                self.ui.openInternal('cookies');
            });
        }
        if (this.el.setClipboard) {
            this.el.setClipboard.addEventListener('click', function () { self.open('clipboard'); });
        }
        for (var m = 0; m < this.el.modeButtons.length; m++) {
            this.el.modeButtons[m].addEventListener('click', function () {
                var mode = this.getAttribute('data-cookie-mode');
                self.setCookieMode(mode);
            });
        }
        if (this.el.clipReadSel) {
            this.el.clipReadSel.addEventListener('click', function () { self.readClipboard('selection'); });
        }
        if (this.el.clipReadPage) {
            this.el.clipReadPage.addEventListener('click', function () { self.readClipboard('page'); });
        }
        if (this.el.clipCopy) {
            this.el.clipCopy.addEventListener('click', function () { self.copyLocal(); });
        }
        if (this.el.viewportApply) {
            this.el.viewportApply.addEventListener('click', function () { self.applyViewport(); });
        }
        if (this.el.viewportWidth) {
            this.el.viewportWidth.addEventListener('input', function () { self._viewportDirty = true; });
        }
        if (this.el.viewportHeight) {
            this.el.viewportHeight.addEventListener('input', function () { self._viewportDirty = true; });
        }
        var presets = document.querySelectorAll('[data-viewport]');
        for (var p = 0; p < presets.length; p++) {
            presets[p].addEventListener('click', function () {
                var parts = this.getAttribute('data-viewport').split('x');
                if (self.el.viewportWidth) { self.el.viewportWidth.value = parts[0]; }
                if (self.el.viewportHeight) { self.el.viewportHeight.value = parts[1]; }
                self.applyViewport();
            });
        }
        for (var a = 0; a < this.el.audioButtons.length; a++) {
            this.el.audioButtons[a].addEventListener('click', function () {
                self.setAudio(this.getAttribute('data-audio-mode') === 'on');
            });
        }
    };

    Tools.prototype._sheet = function (name) {
        if (name === 'settings') { return this.el.settings; }
        if (name === 'clipboard') { return this.el.clipboard; }
        return null;
    };

    Tools.prototype.open = function (name) {
        var sheet = this._sheet(name);
        if (!sheet) { return; }
        this.close();
        this.current = name;
        if (this.el.backdrop) { this.el.backdrop.classList.add('open'); }
        sheet.classList.add('open');
        if (name === 'settings') {
            this._updateModeUI();
            this._updateAudioUI();
        } else if (name === 'clipboard') {
            this.renderClipboard();
        }
    };

    Tools.prototype.close = function () {
        this.current = '';
        if (this.el.backdrop) { this.el.backdrop.classList.remove('open'); }
        if (this.el.settings) { this.el.settings.classList.remove('open'); }
        if (this.el.clipboard) { this.el.clipboard.classList.remove('open'); }
    };

    /* --------------------------------------------------------------- network */
    Tools.prototype._onJson = function (msg) {
        if (!msg || !msg.t) { return; }
        if (msg.t === 'hello' || msg.t === 'state') {
            if (msg.cookieMode) { this._setModeState(msg.cookieMode); }
            if (msg.viewport) { this._setViewportState(msg.viewport); }
            if (msg.t === 'hello') {
                this._maybeRestoreCookieProfile();
                this._maybeApplySavedViewport();
            }
        } else if (msg.t === 'cookie-mode') {
            this._setModeBusy(false);
            this._setModeState(msg.mode || this.cookieMode);
            this._saveCookieProfileMode(this.cookieMode);
        } else if (msg.t === 'cookies') {
            if (msg.mode) { this._setModeState(msg.mode); }
            if (Array.isArray(msg.profile)) {
                this._saveCookieProfile(msg.mode || this.cookieMode, msg.profile);
            }
        } else if (msg.t === 'cookie-profile') {
            if (msg.mode) { this._setModeState(msg.mode); }
            if (Array.isArray(msg.cookies)) {
                this._saveCookieProfile(msg.mode || this.cookieMode, msg.cookies);
            }
        } else if (msg.t === 'clipboard') {
            this._onClipboard(msg);
        } else if (msg.t === 'viewport') {
            this._setViewportState({ w: msg.width, h: msg.height }, true);
        }
    };

    Tools.prototype._onClose = function () {
        this._clipPending = false;
        this._selectionCopyPending = false;
        clearTimeout(this._clipPendingTimer);
        clearTimeout(this._selectionCopyTimer);
        this._setModeBusy(false);
        this._viewportRequested = false;
        this._cookieProfileRequested = false;
        this._updateClipboardButtons();
    };

    /* ------------------------------------------------------- cookies */
    Tools.prototype._loadCookieProfile = function () {
        try {
            var raw = localStorage.getItem(COOKIE_PROFILE_KEY);
            var parsed = raw ? JSON.parse(raw) : null;
            if (!parsed || typeof parsed !== 'object') { return null; }
            return {
                mode: parsed.mode === 'nocookie' ? 'nocookie'
                    : parsed.mode === 'preserve' ? 'preserve' : '',
                cookies: Array.isArray(parsed.cookies) ? parsed.cookies.slice(0, 2000) : [],
                updatedAt: Number(parsed.updatedAt) || 0,
            };
        } catch (e) {
            return null;
        }
    };

    Tools.prototype._saveCookieProfile = function (mode, cookies) {
        try {
            var previous = this._loadCookieProfile() || { cookies: [], mode: '' };
            var realMode = mode === 'nocookie' ? 'nocookie'
                : mode === 'preserve' ? 'preserve' : (previous.mode || '');
            localStorage.setItem(COOKIE_PROFILE_KEY, JSON.stringify({
                mode: realMode,
                cookies: (Array.isArray(cookies) ? cookies : []).slice(0, 2000),
                updatedAt: Date.now(),
            }));
        } catch (e) { /* localStorage quota / disabled; B still has its copy */ }
    };

    Tools.prototype._saveCookieProfileMode = function (mode) {
        var profile = this._loadCookieProfile() || { cookies: [] };
        this._saveCookieProfile(mode, profile.cookies);
    };

    Tools.prototype._maybeRestoreCookieProfile = function () {
        if (this._cookieProfileRequested) { return; }
        this._cookieProfileRequested = true;
        var profile = this._loadCookieProfile();
        if (!profile) { return; }
        if (!this.net.isOpen()) { return; }
        this.net.send({
            t: 'cookie-restore',
            mode: profile.mode || '',
            cookies: profile.cookies || [],
        });
    };

    /* ------------------------------------------------------- viewport */
    Tools.prototype._setViewportState = function (viewport, authoritative) {
        var w = Number(viewport && (viewport.w || viewport.width)) || 1280;
        var h = Number(viewport && (viewport.h || viewport.height)) || 800;
        if (w < h) { var t = w; w = h; h = t; }
        this.viewport = { w: w, h: h };
        if (authoritative) { this._viewportDirty = false; }
        if (this.el.viewportWidth && (!this._viewportDirty || authoritative)) {
            this.el.viewportWidth.value = String(w);
        }
        if (this.el.viewportHeight && (!this._viewportDirty || authoritative)) {
            this.el.viewportHeight.value = String(h);
        }
        if (this.el.viewportHint) {
            this.el.viewportHint.textContent = '当前 ' + w + '×' + h +
                '（仅本设备生效；固定横屏，服务端默认分辨率见配置文件）';
        }
    };

    Tools.prototype._maybeApplySavedViewport = function () {
        if (this._viewportRequested) { return; }
        this._viewportRequested = true;
        this._viewportDirty = true;
        var saved;
        try {
            saved = JSON.parse(localStorage.getItem('wh.viewport.v1') || 'null');
        } catch (e) {
            saved = null;
        }
        if (!saved || !saved.w || !saved.h) { return; }
        var w = Number(saved.w) || 0;
        var h = Number(saved.h) || 0;
        if (!w || !h) { return; }
        if (w === this.viewport.w && h === this.viewport.h) { return; }
        if (this.net.isOpen()) {
            this.net.send({ t: 'viewport', width: w, height: h });
        }
    };

    Tools.prototype.applyViewport = function () {
        if (!this.net.isOpen()) { this.ui.toast('尚未连接 B 端', true); return; }
        var w = parseInt(this.el.viewportWidth.value, 10);
        var h = parseInt(this.el.viewportHeight.value, 10);
        if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) {
            this.ui.toast('请输入有效的宽和高', true);
            return;
        }
        if (w < h) {
            var tmp = w; w = h; h = tmp;
            this.ui.toast('A 端固定横屏，已自动交换宽高');
        }
        w = Math.max(640, Math.min(3840, w));
        h = Math.max(360, Math.min(2160, h));
        this.el.viewportWidth.value = String(w);
        this.el.viewportHeight.value = String(h);
        try {
            localStorage.setItem('wh.viewport.v1', JSON.stringify({ w: w, h: h }));
        } catch (e) { /* ignore */ }
        this._viewportRequested = true;
        this.net.send({ t: 'viewport', width: w, height: h });
        this.ui.toast('正在调整远程画面为 ' + w + '×' + h + '…');
    };

    /* ---------------------------------------------------------- audio */
    Tools.prototype._updateAudioUI = function () {
        for (var i = 0; i < this.el.audioButtons.length; i++) {
            var btn = this.el.audioButtons[i];
            var on = btn.getAttribute('data-audio-mode') === 'on';
            btn.classList.toggle('active', on === this.audioEnabled);
        }
        if (this.el.audioHint) {
            this.el.audioHint.textContent = this.audioEnabled
                ? '已开启：只捕获当前远端页面的 WebAudio 和同源媒体音频；跨域受保护音视频会被浏览器静音。切到本地页面时自动暂停。'
                : '音频默认关闭。开启后只捕获当前远端页面的 WebAudio 和同源媒体音频；跨域受保护音视频会被浏览器静音，部分网站可能无效。';
        }
    };

    Tools.prototype.setAudio = function (enabled) {
        enabled = !!enabled;
        if (this.audioEnabled === enabled) { return; }
        this.audioEnabled = enabled;
        try { localStorage.setItem(AUDIO_KEY, enabled ? 'on' : 'off'); } catch (e) { /* ignore */ }
        this._updateAudioUI();
        if (this.ui.audio) { this.ui.audio.setEnabled(enabled); }
        this.ui.toast(enabled
            ? '已开启当前页音频（WebAudio / 同源媒体）'
            : '已关闭当前页音频');
    };

    /* ---------------------------------------------------------------- mode */
    Tools.prototype._setModeState = function (mode) {
        this.cookieMode = mode === 'nocookie' ? 'nocookie' : 'preserve';
        this._updateModeUI();
    };

    Tools.prototype._setModeBusy = function (busy) {
        clearTimeout(this._modeBusyTimer);
        this._modeBusy = !!busy;
        if (busy) {
            var self = this;
            this._modeBusyTimer = setTimeout(function () {
                self._modeBusy = false;
                self._updateModeUI();
            }, 6000);
        }
        this._updateModeUI();
    };

    Tools.prototype._updateModeUI = function () {
        if (!this.el.modeHint) { return; }
        for (var i = 0; i < this.el.modeButtons.length; i++) {
            var b = this.el.modeButtons[i];
            var mode = b.getAttribute('data-cookie-mode');
            b.classList.toggle('active', mode === this.cookieMode);
            b.disabled = this._modeBusy;
        }
        if (this.cookieMode === 'preserve') {
            this.el.modeHint.textContent =
                '保留 Cookie：Cookie 保存在本机 A 端，并在连接时回灌 B 端；更新或重启 B 后仍会恢复。';
        } else if (this.cookieMode === 'nocookie') {
            this.el.modeHint.textContent =
                '无 Cookie：当前会话可正常使用 Cookie，但断开后不会保留，下次连接从空白开始。';
        } else {
            this.el.modeHint.textContent = '正在读取 Cookie 模式…';
        }
    };

    Tools.prototype.setCookieMode = function (mode) {
        if (mode !== 'preserve' && mode !== 'nocookie') { return; }
        if (!this.net.isOpen()) { this.ui.toast('尚未连接 B 端', true); return; }
        if (this._modeBusy || mode === this.cookieMode) { return; }
        this._saveCookieProfileMode(mode);
        this._setModeBusy(true);
        this.net.send({ t: 'cookie-mode', mode: mode });
        this.ui.toast('正在切换 Cookie 模式…');
    };

    /* ------------------------------------------------------------- clipboard */
    Tools.prototype._updateClipboardButtons = function () {
        var hasText = !!this.clipboard;
        if (this.el.clipCopy) { this.el.clipCopy.disabled = this._clipPending || !hasText; }
        if (this.el.clipReadSel) { this.el.clipReadSel.disabled = this._clipPending; }
        if (this.el.clipReadPage) { this.el.clipReadPage.disabled = this._clipPending; }
    };

    Tools.prototype._renderClipboardMeta = function () {
        if (!this.el.clipMeta) { return; }
        if (!this.clipboard) {
            this.el.clipMeta.textContent = '';
            return;
        }
        var parts = [];
        if (this._clipMeta) {
            if (this._clipMeta.source === 'copy') { parts.push('来自页面复制'); }
            else if (this._clipMeta.source === 'page') { parts.push('来自页面正文'); }
            else if (this._clipMeta.source === 'selection') { parts.push('来自页面选区'); }
            if (this._clipMeta.title) { parts.push(this._clipMeta.title); }
            if (this._clipMeta.truncated) { parts.push('内容过长，已截断'); }
        }
        parts.push(this.clipboard.length + ' 个字符');
        this.el.clipMeta.textContent = parts.join(' · ');
    };

    Tools.prototype.renderClipboard = function () {
        if (!this.el.clipText) { return; }
        this.el.clipText.value = this.clipboard || '';
        this._renderClipboardMeta();
        this._updateClipboardButtons();
    };

    Tools.prototype._acceptClipboard = function (msg) {
        this.clipboard = String(msg.text || '');
        this._clipMeta = {
            source: msg.source || '',
            title: msg.title || '',
            url: msg.url || '',
            truncated: !!msg.truncated,
        };
        if (this.el.clipMenuInfo) {
            this.el.clipMenuInfo.textContent = this.clipboard ? '已同步' : '';
        }
        if (this.current === 'clipboard') { this.renderClipboard(); }
        else { this._updateClipboardButtons(); }
    };

    Tools.prototype._onClipboard = function (msg) {
        this._clipPending = false;
        clearTimeout(this._clipPendingTimer);
        if (!msg.ok) {
            this._updateClipboardButtons();
            if (msg.message) { this.ui.toast(msg.message, true); }
            return;
        }
        var autoCopy = this._selectionCopyPending && msg.source === 'selection';
        this._selectionCopyPending = false;
        clearTimeout(this._selectionCopyTimer);
        this._acceptClipboard(msg);
        if (autoCopy) {
            var self = this;
            this._copyText(this.clipboard).then(function (ok) {
                if (ok) {
                    self.ui.toast('已复制当前选中文字到本机剪贴板');
                } else {
                    self.open('clipboard');
                    self.ui.toast('已读取选中文字，请点“复制到本机剪贴板”', true);
                }
            });
            return;
        }
        if (msg.source === 'copy') {
            this.ui.toast('页面复制的文字已同步，打开“剪贴板”可写入本机');
        } else {
            this.ui.toast('已读取页面文字，确认后复制到本机');
        }
    };

    Tools.prototype.readClipboard = function (mode) {
        if (!this.net.isOpen()) { this.ui.toast('尚未连接 B 端', true); return; }
        if (this._clipPending) { return; }
        this._clipPending = true;
        clearTimeout(this._clipPendingTimer);
        var self = this;
        this._clipPendingTimer = setTimeout(function () {
            self._clipPending = false;
            self._updateClipboardButtons();
        }, 7000);
        this._updateClipboardButtons();
        this.net.send({ t: 'clipboard-read', mode: mode === 'page' ? 'page' : 'selection' });
        this.ui.toast(mode === 'page' ? '正在读取页面正文…' : '正在读取页面选中文字…');
    };

    /*
     * Bottom-bar / fullscreen "copy selection" button.  The remote selection
     * is fetched through the WS; if the browser still allows clipboard writes
     * after that round trip we write it immediately, otherwise the clipboard
     * panel opens so the user can press the one-tap local copy button.
     */
    Tools.prototype.copySelection = function () {
        if (!this.net.isOpen()) { this.ui.toast('尚未连接 B 端', true); return; }
        if (this._clipPending) { return; }
        this._clipPending = true;
        this._selectionCopyPending = true;
        clearTimeout(this._clipPendingTimer);
        clearTimeout(this._selectionCopyTimer);
        var self = this;
        this._selectionCopyTimer = setTimeout(function () {
            self._selectionCopyPending = false;
        }, 9000);
        this._clipPendingTimer = setTimeout(function () {
            self._clipPending = false;
            self._selectionCopyPending = false;
            self._updateClipboardButtons();
        }, 7000);
        this._updateClipboardButtons();
        this.net.send({ t: 'clipboard-read', mode: 'selection' });
        this.ui.toast('正在复制页面选中文字…');
    };

    Tools.prototype._legacyCopy = function (text) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        var ok = false;
        try {
            ta.focus();
            ta.select();
            ta.setSelectionRange(0, text.length);
            ok = document.execCommand('copy');
        } catch (e) {
            ok = false;
        }
        try { document.body.removeChild(ta); } catch (e) { /* ignore */ }
        return !!ok;
    };

    Tools.prototype._copyText = function (text) {
        if (this._legacyCopy(text)) { return Promise.resolve(true); }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                return navigator.clipboard.writeText(text).then(function () {
                    return true;
                }).catch(function () { return false; });
            }
        } catch (e) { /* ignore */ }
        return Promise.resolve(false);
    };

    Tools.prototype.copyLocal = function () {
        var self = this;
        var text = this.clipboard;
        if (!text) { this.ui.toast('剪贴板还没有内容', true); return; }
        this._copyText(text).then(function (ok) {
            if (ok) {
                self.ui.toast('已复制到本机剪贴板');
            } else {
                self.ui.toast('写入本机剪贴板失败；已选中文字，可长按复制', true);
                try {
                    if (self.el.clipText) {
                        self.el.clipText.focus();
                        self.el.clipText.select();
                    }
                } catch (e) { /* ignore */ }
            }
        });
    };

    WH.Tools = Tools;
})();
