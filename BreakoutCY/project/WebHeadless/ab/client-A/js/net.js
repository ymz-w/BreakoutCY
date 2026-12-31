/*
 * WebHeadless A-side WebSocket client.
 * Classic script, no module loading (file:// safe).
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};

    function buildWsUrl(host, port, path, deviceId) {
        host = String(host || '').trim();
        port = String(port || '8090').trim();
        path = String(path == null ? '/' : path).trim();
        if (!host) {
            return '';
        }
        if (/^wss?:\/\//i.test(host)) {
            return host;
        }
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
            var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
            host = proto + host;
        }
        // Keep an explicitly typed port; otherwise append the port field.
        var m = host.match(/^(wss?:\/\/)([^/:]+)(:\d+)?(\/.*)?$/i);
        if (m) {
            host = m[1] + m[2] + (m[3] || (port ? ':' + port : '')) + (m[4] || '');
        }
        if (!path) {
            path = '/';
        }
        if (path.charAt(0) !== '/') {
            path = '/' + path;
        }
        var url = host.replace(/\/+$/, '') + path;
        if (deviceId) {
            url += (url.indexOf('?') === -1 ? '?' : '&') +
                'wh_device=' + encodeURIComponent(String(deviceId));
        }
        return url;
    }

    function deviceId() {
        // Stable per browser profile.  The server scopes download prompts and
        // task ownership to this id so multiple A tablets do not cancel or
        // overwrite each other's tasks.
        try {
            var id = localStorage.getItem('wh.device.v1');
            if (!id) {
                id = 'a' + Date.now().toString(36) + '-' +
                    Math.random().toString(36).slice(2, 10);
                localStorage.setItem('wh.device.v1', id);
            }
            return id;
        } catch (e) {
            return '';
        }
    }

    function Net() {
        this.url = '';
        this.ws = null;
        this.handlers = {};
        this.attempt = 0;
        this.manual = false;
        this.reconnectTimer = 0;
        this.heartbeatTimer = 0;
        this.lastSeen = 0;
        this.connectedOnce = false;
    }

    Net.prototype.on = function (event, fn) {
        (this.handlers[event] = this.handlers[event] || []).push(fn);
        return this;
    };

    Net.prototype.emit = function (event) {
        var args = Array.prototype.slice.call(arguments, 1);
        var list = this.handlers[event] || [];
        for (var i = 0; i < list.length; i++) {
            try {
                list[i].apply(null, args);
            } catch (e) {
                console.error('handler ' + event, e);
            }
        }
    };

    Net.prototype.isOpen = function () {
        return !!this.ws && this.ws.readyState === 1;
    };

    Net.prototype.connect = function (url) {
        this.url = url;
        this.manual = false;
        this.attempt = 0;
        this.connectedOnce = false;
        this._clearReconnect();
        this._open();
    };

    Net.prototype._open = function () {
        var self = this;
        this._teardown();
        if (!this.url) {
            return;
        }
        var ws;
        try {
            ws = new WebSocket(this.url);
        } catch (e) {
            this.emit('error', '无法创建 WebSocket: ' + e.message);
            this._scheduleReconnect();
            return;
        }
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        this.emit('connecting');

        ws.onopen = function () {
            if (self.ws !== ws) { return; }
            self.attempt = 0;
            self.lastSeen = Date.now();
            self.emit('open');
            self._startHeartbeat();
        };

        ws.onmessage = function (ev) {
            if (self.ws !== ws) { return; }
            self.lastSeen = Date.now();
            if (typeof ev.data === 'string') {
                var msg;
                try {
                    msg = JSON.parse(ev.data);
                } catch (e) {
                    return;
                }
                self.emit('json', msg);
            } else if (ev.data instanceof ArrayBuffer) {
                var u8 = new Uint8Array(ev.data);
                if (u8.length && u8[0] === 1) {
                    // 0x01 + JPEG screencast frame
                    self.emit('frame', ev.data.slice(1));
                } else if (u8.length >= 5 && u8[0] === 2) {
                    // 0x02 + uint32 transfer id + file bytes
                    var tid = new DataView(ev.data, 1, 4).getUint32(0);
                    self.emit('filechunk', { tid: tid, data: ev.data.slice(5) });
                } else if (u8.length >= 5 && u8[0] === 4) {
                    // 0x04 + uint32 audio stream id + WebM/Opus bytes
                    var atid = new DataView(ev.data, 1, 4).getUint32(0);
                    self.emit('audiochunk', { tid: atid, data: ev.data.slice(5) });
                } else {
                    // Older server: raw JPEG, no tag.
                    self.emit('frame', ev.data);
                }
            }
        };

        ws.onerror = function () {
            if (self.ws !== ws) { return; }
            self.emit('error', 'WebSocket 连接出错');
        };

        ws.onclose = function (ev) {
            if (self.ws !== ws) { return; }
            self.ws = null;
            self._stopHeartbeat();
            self.emit('close', ev && ev.code, ev && ev.reason);
            if (!self.manual) {
                self._scheduleReconnect();
            }
        };
    };

    Net.prototype._teardown = function () {
        this._stopHeartbeat();
        if (this.ws) {
            var old = this.ws;
            this.ws = null;
            old.onopen = old.onmessage = old.onerror = old.onclose = null;
            try { old.close(); } catch (e) { /* ignore */ }
        }
    };

    Net.prototype._scheduleReconnect = function () {
        var self = this;
        this._clearReconnect();
        if (this.manual) { return; }
        if (this.attempt >= 6) {
            this.emit('exhausted');
            return;
        }
        var delay = [800, 1500, 2500, 4000, 6000, 8000][this.attempt] || 8000;
        this.attempt += 1;
        this.emit('reconnecting', this.attempt, delay);
        this.reconnectTimer = setTimeout(function () {
            self.reconnectTimer = 0;
            self._open();
        }, delay);
    };

    Net.prototype._clearReconnect = function () {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = 0;
        }
    };

    Net.prototype._startHeartbeat = function () {
        var self = this;
        this._stopHeartbeat();
        this.heartbeatTimer = setInterval(function () {
            if (!self.isOpen()) { return; }
            if (Date.now() - self.lastSeen > 45000) {
                self.emit('error', '连接超时');
                try { self.ws.close(); } catch (e) { /* ignore */ }
                return;
            }
            self.send({ t: 'ping', ts: Date.now() });
        }, 15000);
    };

    Net.prototype._stopHeartbeat = function () {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = 0;
        }
    };

    Net.prototype.send = function (obj) {
        if (!this.isOpen()) {
            return false;
        }
        try {
            this.ws.send(JSON.stringify(obj));
            return true;
        } catch (e) {
            return false;
        }
    };

    /*
     * Send a tagged binary frame (upload chunks).  `tag` is 0x03 for an
     * upload; the 4-byte transfer id lets the B side reject stale data.
     */
    Net.prototype.sendBinary = function (tag, tid, buffer) {
        if (!this.isOpen()) { return false; }
        try {
            var out = new Uint8Array(5 + buffer.byteLength);
            out[0] = tag;
            new DataView(out.buffer, 1, 4).setUint32(0, tid, false);
            out.set(new Uint8Array(buffer), 5);
            this.ws.send(out.buffer);
            return true;
        } catch (e) {
            return false;
        }
    };

    Net.prototype.bufferedAmount = function () {
        return this.ws ? (this.ws.bufferedAmount || 0) : 0;
    };

    Net.prototype.disconnect = function (silent) {
        this.manual = true;
        this.connectedOnce = false;
        this._clearReconnect();
        this._stopHeartbeat();
        this._teardown();
        if (!silent) {
            this.emit('close', 1000, 'manual');
        }
    };

    WH.buildWsUrl = buildWsUrl;
    WH.deviceId = deviceId;
    WH.Net = new Net();
})();
