/*
 * A-side current-page audio playback.
 *
 * B sends WebM/Opus chunks captured from Web Audio and same-origin media
 * elements.  We append them to a live MediaSource attached to a hidden
 * <audio> element.  This path needs no extra browser permissions, so it also
 * works in Termux Chromium; cross-origin protected media is intentionally out
 * of scope (Chromium mutes it for page-level capture).
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var MIME = 'audio/webm; codecs="opus"';

    function AudioPlayer(net, ui) {
        this.net = net;
        this.ui = ui;
        this.el = document.getElementById('remoteAudio');
        this.wantEnabled = false;
        this.contextActive = false;
        this.tid = 0;
        this.mediaSource = null;
        this.sb = null;
        this.url = '';
        this.pending = [];
        this.updating = false;
        this._lastSent = null;
        this._playBlocked = false;
        this._blockedToast = false;

        var self = this;
        net.on('audiochunk', function (chunk) { self._onChunk(chunk); });
        net.on('json', function (msg) {
            if (msg && msg.t === 'audio') { self._onAudioState(msg); }
        });
        net.on('open', function () {
            self._lastSent = null;
            self._sendMode();
        });
        net.on('close', function () {
            self._lastSent = null;
            self._stop();
        });
        window.addEventListener('pointerdown', function () {
            if (self._playBlocked) {
                self._playBlocked = false;
                self._tryPlay();
            }
        }, true);
        window.addEventListener('keydown', function () {
            if (self._playBlocked) {
                self._playBlocked = false;
                self._tryPlay();
            }
        }, true);
    }

    AudioPlayer.prototype._effective = function () {
        return !!(this.wantEnabled && this.contextActive);
    };

    AudioPlayer.prototype._sendMode = function () {
        if (!this.net.isOpen()) { return; }
        var on = this._effective();
        if (this._lastSent === on) { return; }
        this._lastSent = on;
        this.net.send({ t: 'audio-mode', enabled: on });
    };

    AudioPlayer.prototype.setEnabled = function (enabled) {
        this.wantEnabled = !!enabled;
        if (!this.wantEnabled) { this._stop(); }
        this._sendMode();
    };

    AudioPlayer.prototype.setContextActive = function (active) {
        active = !!active;
        if (this.contextActive === active) { return; }
        this.contextActive = active;
        if (!active) { this._stop(); }
        this._sendMode();
    };

    AudioPlayer.prototype._onAudioState = function (msg) {
        if (!msg.enabled) {
            this._stop();
            if (msg.reason && this.wantEnabled && this.contextActive && this.ui) {
                this.ui.toast('音频不可用：' + msg.reason, true);
            }
            return;
        }
        if (!this._effective()) {
            this._stop();
            return;
        }
        this._startStream(Number(msg.tid) || 0);
    };

    AudioPlayer.prototype._startStream = function (tid) {
        this._stop();
        if (!this._effective()) { return; }
        if (!window.MediaSource || typeof MediaSource.isTypeSupported !== 'function' ||
                !MediaSource.isTypeSupported(MIME)) {
            if (this.ui) {
                this.ui.toast('当前浏览器不支持远程音频播放', true);
            }
            return;
        }
        this.tid = tid;
        this._playBlocked = false;
        var self = this;
        try {
            var ms = new MediaSource();
            this.mediaSource = ms;
            ms.addEventListener('sourceopen', function () { self._onSourceOpen(ms); });
            this.url = URL.createObjectURL(ms);
            this.el.src = this.url;
            try { this.el.load(); } catch (e) { /* ignore */ }
            this._tryPlay();
        } catch (e) {
            this._stop();
        }
    };

    AudioPlayer.prototype._onSourceOpen = function (ms) {
        if (ms !== this.mediaSource) { return; }
        try {
            this.sb = ms.addSourceBuffer(MIME);
            this.sb.mode = 'segments';
            var self = this;
            this.sb.addEventListener('updateend', function () { self._afterUpdate(); });
            this._afterUpdate();
        } catch (e) {
            this._stop();
            if (this.ui) { this.ui.toast('音频解码初始化失败：' + e.message, true); }
        }
    };

    AudioPlayer.prototype._onChunk = function (chunk) {
        if (!chunk || !this._effective()) { return; }
        if (!chunk.tid || Number(chunk.tid) !== this.tid) { return; }
        if (!this.mediaSource) {
            // Usually B's "audio enabled" message arrives first; tolerate a
            // slightly early first chunk.
            this._startStream(this.tid);
        }
        if (!chunk.data || !chunk.data.byteLength) { return; }
        this.pending.push(chunk.data);
        this._afterUpdate();
    };

    AudioPlayer.prototype._afterUpdate = function () {
        var sb = this.sb;
        var ms = this.mediaSource;
        if (!sb || !ms || ms.readyState !== 'open') { return; }
        if (sb.updating) { return; }
        if (this.pending.length) {
            var data = this.pending.shift();
            try {
                sb.appendBuffer(data);
            } catch (e) {
                this.pending = [];
                this._stop();
            }
            return;
        }
        if (!sb.buffered.length) { return; }
        var end = sb.buffered.end(sb.buffered.length - 1);
        var start = sb.buffered.start(0);
        var audio = this.el;
        try {
            if (!audio.paused) {
                // Stay close to the live edge without constantly seeking.
                if (audio.currentTime < end - 1.2) {
                    audio.currentTime = Math.max(0, end - 0.35);
                }
            } else if (audio.currentTime < end - 0.5) {
                audio.currentTime = Math.max(0, end - 0.35);
            }
            if (audio.paused) { this._tryPlay(); }
            if (!this.pending.length && audio.currentTime - start > 12) {
                try {
                    sb.remove(start, audio.currentTime - 4);
                } catch (e) { /* ignore */ }
            }
        } catch (e) { /* ignore */ }
    };

    AudioPlayer.prototype._tryPlay = function () {
        var self = this;
        var audio = this.el;
        if (!audio || !audio.src) { return; }
        var p = null;
        try { p = audio.play(); } catch (e) { p = null; }
        if (p && typeof p.catch === 'function') {
            p.catch(function () {
                if (self._playBlocked) { return; }
                self._playBlocked = true;
                if (!self._blockedToast && self.ui) {
                    self._blockedToast = true;
                    self.ui.toast('音频已开启，请点击页面任意位置开始播放', true);
                }
            });
        }
        if (!audio.paused) { this._playBlocked = false; }
    };

    AudioPlayer.prototype._stop = function () {
        this.tid = 0;
        this.pending = [];
        this.sb = null;
        this.mediaSource = null;
        try {
            this.el.pause();
        } catch (e) { /* ignore */ }
        try {
            this.el.removeAttribute('src');
            this.el.load();
        } catch (e) { /* ignore */ }
        if (this.url) {
            try { URL.revokeObjectURL(this.url); } catch (e) { /* ignore */ }
            this.url = '';
        }
        this._playBlocked = false;
    };

    WH.AudioPlayer = AudioPlayer;
})();
