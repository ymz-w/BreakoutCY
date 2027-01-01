/*
 * FileBridge A-side HTTP API client.
 *
 * Every call goes through the WebSocket tunnel first (the only transport the
 * tablet reliably has for a LAN address).  The client also knows WHICH remote
 * machine a call is for:
 *
 *     API.setBase('192.168.1.20', 8070)   // B - the address the tablet can reach
 *     API.setDevice('192.168.1.7:8071')   // C, relayed by B; '' means B itself
 *
 * C machines are only reachable through B, so there is deliberately no
 * fetch/XHR fallback for them: a failure is reported as "C 端不可达" instead
 * of quietly asking B and showing B's data.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};

    function joinBase(host, port) {
        host = String(host || '').trim();
        if (!host) { return ''; }
        if (/^https?:\/\//i.test(host)) {
            return host.replace(/\/+$/, '');
        }
        port = String(port || '8070').trim();
        return 'http://' + host + (port ? ':' + port : '');
    }

    function abortErr() {
        var e = new Error('已取消');
        e.name = 'AbortError';
        return e;
    }

    function httpError(message, status) {
        var e = new Error(message);
        e.code = 'http';
        e.status = status || 0;
        return e;
    }

    function cError(err) {
        var msg = (err && err.message) || '未知错误';
        var e = new Error('C 端不可达（经 B 中继）：' + msg);
        e.code = 'c-unreachable';
        e.cause = err;
        return e;
    }

    function Api() {
        this.base = '';
        this.serverInfo = null;
        // '' = B 端；其它值是 B 端登记的 C 端 id（host:port）。
        this.deviceId = '';
        this.deviceInfo = {};
    }

    Api.prototype.setBase = function (host, port) {
        this.base = joinBase(host, port);
        // Remembered separately for the WebSocket tunnel, which addresses the
        // server as host:port rather than by URL.
        var raw = String(host || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        var m = /^([^:]+):(\d+)$/.exec(raw);
        if (m) {
            this.host = m[1];
            this.port = Number(m[2]);
        } else {
            this.host = raw;
            this.port = Number(String(port || '8070').trim()) || 8070;
        }
        return this.base;
    };

    Api.prototype.isConfigured = function () {
        return !!this.base;
    };

    Api.prototype.setDevice = function (deviceId) {
        this.deviceId = String(deviceId || '');
    };

    Api.prototype.getDevice = function () {
        return this.deviceId;
    };

    Api.prototype._dev = function (explicit) {
        return explicit === undefined ? this.deviceId : String(explicit || '');
    };

    Api.prototype._url = function (path, params) {
        var url = this.base + path;
        if (params) {
            var qs = [];
            Object.keys(params).forEach(function (k) {
                var v = params[k];
                if (v === undefined || v === null) { return; }
                qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
            });
            if (qs.length) { url += (url.indexOf('?') === -1 ? '?' : '&') + qs.join('&'); }
        }
        return url;
    };

    /*
     * LAN traffic prefers the WebSocket tunnel.
     *
     * On the tablet, file:// -> private-IP fetch is blocked before the request
     * leaves the device, so every plain HTTP call fails however healthy the
     * server is. ws:// is not subject to that check. Plain fetch stays as the
     * fallback for B, so behaviour is unchanged wherever the tunnel is
     * unavailable.
     */
    Api.prototype._viaWs = function (path, options, device) {
        var T = window.WH && window.WH.wsTransport;
        if (!this.base || !T || !T.isSupported()) { return null; }
        var host = this.host, port = this.port;
        if (!host) { return null; }
        var qs = '';
        if (options.params) {
            var parts = [];
            Object.keys(options.params).forEach(function (k) {
                var v = options.params[k];
                if (v === undefined || v === null) { return; }
                parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
            });
            if (parts.length) { qs = '?' + parts.join('&'); }
        }
        var body;
        if (options.body !== undefined) {
            body = JSON.stringify(options.body);
        }
        return T.request(host, port, options.method || 'GET', path + qs, {
            headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
            body: body,
            timeout: options.timeout || 20000,
            device: device || '',
        });
    };

    Api.prototype._json = function (path, options) {
        var self = this;
        options = options || {};
        var device = this._dev(options.device);

        var viaWs = this._viaWs(path, options, device);
        if (viaWs) {
            return viaWs.then(function (res) {
                return res.text().then(function (text) {
                    var data = null;
                    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = null; }
                    if (!res.ok) {
                        var msg = (data && data.error) || ('HTTP ' + res.status);
                        throw httpError(msg, res.status);
                    }
                    if (!data) { throw httpError('B 端返回了无效数据', res.status); }
                    return data;
                });
            }).catch(function (err) {
                // A server verdict (HTTP error / bad JSON) is final.
                if (err && err.code === 'http') { throw err; }
                if (err && err.name === 'AbortError') { throw err; }
                // A C machine is only reachable through B; never fall back to
                // fetch (that would hit B and silently show the wrong files).
                if (device) { throw cError(err); }
                return self._jsonFetch(path, options);
            });
        }

        if (device) {
            return Promise.reject(new Error('C 端只能通过 B 端中继访问，请检查 WebSocket 是否可用'));
        }
        return this._jsonFetch(path, options);
    };

    Api.prototype._jsonFetch = function (path, options) {
        var self = this;
        options = options || {};
        var controller = null;
        var timer = 0;
        if (window.AbortController) {
            controller = new AbortController();
            timer = setTimeout(function () { controller.abort(); }, options.timeout || 20000);
        }
        var init = {
            method: options.method || 'GET',
            headers: {},
            cache: 'no-store',
        };
        if (controller) { init.signal = controller.signal; }
        if (options.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(options.body);
        }
        return fetch(this._url(path, options.params), init).then(function (res) {
            return res.text().then(function (text) {
                var data = null;
                try { data = text ? JSON.parse(text) : {}; } catch (e) { data = null; }
                if (!res.ok) {
                    var msg = (data && data.error) || ('HTTP ' + res.status);
                    throw httpError(msg, res.status);
                }
                if (!data) { throw new Error('B 端返回了无效数据'); }
                return data;
            });
        }).finally(function () {
            if (timer) { clearTimeout(timer); }
        });
    };

    Api.prototype.info = function (device) {
        var self = this;
        var dev = this._dev(device);
        return this._json('/api/info', { device: dev }).then(function (data) {
            if (!dev) { self.serverInfo = data; } else { self.deviceInfo[dev] = data; }
            return data;
        });
    };

    /*
     * Reachability probe used by the connect UI.
     *
     * A plain fetch() is the happy path, but restricted Android WebViews can
     * refuse a file:// (Origin: null) -> private-IP fetch before it is even
     * sent.  We therefore fall back to transports that are not subject to that
     * check (XHR, then an <img> pixel, then a <script> tag), and report which
     * one worked so failures stay diagnosable instead of surfacing as "404".
     */
    Api.prototype.probe = function (timeoutMs, device) {
        var self = this;
        var dev = this._dev(device);
        var limit = timeoutMs || 8000;

        // The tunnel is the only transport that gets past the tablet's
        // private-network block, so it is tried before anything else.
        var T = window.WH && window.WH.wsTransport;
        var wsTry = (T && T.isSupported() && this.host)
            ? T.request(this.host, this.port, 'GET', '/api/info',
                { timeout: limit, device: dev }).then(function (res) {
                    if (!res.ok) { throw httpError('HTTP ' + res.status, res.status); }
                    return res.json();
                }).then(function (info) {
                    if (!dev) { self.serverInfo = info; } else { self.deviceInfo[dev] = info; }
                    return { ok: true, via: 'websocket', info: info };
                })
            : Promise.reject(new Error('no websocket'));

        return wsTry.catch(function (wsErr) {
            if (wsErr && wsErr.code === 'http') { throw wsErr; }
            // A C machine is not directly reachable; report it clearly.
            if (dev) { throw cError(wsErr); }
            return self._probeLegacy(limit, wsErr);
        });
    };

    Api.prototype._probeLegacy = function (limit, firstErr) {
        var self = this;

        return this.info().then(function (info) {
            return { ok: true, via: 'fetch', info: info };
        }, function (fetchErr) {
            return self._probeXhr(limit).then(function (info) {
                return { ok: true, via: 'xhr', info: info };
            }, function () {
                return self._probeImage(limit).then(function () {
                    return { ok: true, via: 'img', info: null };
                }, function () {
                    var err = new Error(fetchErr && fetchErr.message
                        ? fetchErr.message : '无法连接 B 端');
                    err.code = 'unreachable';
                    throw err;
                });
            });
        });
    };

    Api.prototype._probeXhr = function (timeoutMs) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!window.XMLHttpRequest) { reject(new Error('no xhr')); return; }
            var xhr = new XMLHttpRequest();
            var timer = setTimeout(function () {
                try { xhr.abort(); } catch (e) { /* ignore */ }
                reject(new Error('超时'));
            }, timeoutMs);
            xhr.open('GET', self._url('/api/info', { _t: Date.now() }), true);
            xhr.onload = function () {
                clearTimeout(timer);
                var data = null;
                try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = null; }
                if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
                    self.serverInfo = data;
                    resolve(data);
                } else {
                    reject(new Error('HTTP ' + xhr.status));
                }
            };
            xhr.onerror = function () { clearTimeout(timer); reject(new Error('网络错误')); };
            xhr.ontimeout = function () { clearTimeout(timer); reject(new Error('超时')); };
            try { xhr.send(); } catch (e) { clearTimeout(timer); reject(e); }
        });
    };

    Api.prototype._probeImage = function (timeoutMs) {
        // JSON is not a decodable image, so <img> always ends in onerror; the
        // signal we want is how fast that happened.  A refused/blocked host
        // fails almost immediately, a reachable server that answered takes a
        // measurable round trip.  This is a last-resort heuristic only.
        var url = this.base + '/api/info?_t=' + Date.now();
        return new Promise(function (resolve, reject) {
            var started = Date.now();
            var img = new Image();
            var timer = setTimeout(function () { img.src = ''; reject(new Error('超时')); }, timeoutMs);
            img.onload = function () { clearTimeout(timer); resolve(true); };
            img.onerror = function () {
                clearTimeout(timer);
                if (Date.now() - started >= 40) { resolve(true); }
                else { reject(new Error('不可达')); }
            };
            img.src = url;
        });
    };

    Api.prototype.list = function (path, device) {
        return this._json('/api/list', { params: { path: path || '' }, device: device });
    };

    /** Deep filename search below `path` (maxDepth folder levels below it). */
    Api.prototype.search = function (path, query, maxDepth, device) {
        return this._json('/api/search', {
            params: {
                path: path || '',
                q: query || '',
                depth: (maxDepth === undefined || maxDepth === null) ? 3 : maxDepth,
            },
            device: device,
        });
    };

    Api.prototype.stat = function (path, device) {
        return this._json('/api/stat', { params: { path: path }, device: device });
    };

    Api.prototype.mkdir = function (parent, name, device) {
        return this._json('/api/mkdir', { method: 'POST', body: { path: parent, name: name }, device: device });
    };

    Api.prototype.newfile = function (parent, name, content, device) {
        return this._json('/api/newfile', {
            method: 'POST',
            body: { path: parent, name: name, content: content || '' },
            device: device,
        });
    };

    Api.prototype.rename = function (path, name, device) {
        return this._json('/api/rename', { method: 'POST', body: { path: path, name: name }, device: device });
    };

    Api.prototype.remove = function (paths, device) {
        return this._json('/api/delete', { method: 'POST', body: { paths: paths }, device: device });
    };

    /** Move files/folders into another directory; `name` optionally renames. */
    Api.prototype.move = function (paths, to, name, device) {
        var body = { paths: paths, to: to };
        if (name) { body.name = name; }
        return this._json('/api/move', { method: 'POST', body: body, device: device });
    };

    /** Read a text file for the online editor. */
    Api.prototype.readText = function (path, device) {
        return this._json('/api/read', { params: { path: path }, device: device });
    };

    /** Save edited text back to disk. */
    Api.prototype.writeText = function (path, text, device) {
        return this._json('/api/write', {
            method: 'POST',
            body: { path: path, text: text },
            device: device,
        });
    };

    /** Open a file/folder on the remote machine, exactly like a double-click. */
    Api.prototype.openPath = function (path, device) {
        return this._json('/api/open', {
            method: 'POST',
            body: { path: path },
            device: device,
            timeout: 30000,
        });
    };

    Api.prototype.clipboardGet = function (device) {
        return this._json('/api/clipboard', { device: device });
    };

    Api.prototype.clipboardSet = function (text, device) {
        return this._json('/api/clipboard', {
            method: 'POST', body: { text: text }, device: device,
        });
    };

    // ------------------------------------------------------------- C devices
    Api.prototype.devices = function () {
        return this._json('/api/c/list', { device: '' });
    };

    Api.prototype.addDevice = function (host, port, name) {
        return this._json('/api/c/add', {
            method: 'POST',
            body: { host: host, port: Number(port) || 8071, name: name || '' },
            device: '',
            timeout: 20000,
        });
    };

    Api.prototype.removeDevice = function (id) {
        return this._json('/api/c/remove', {
            method: 'POST', body: { id: id }, device: '',
        });
    };

    Api.prototype.pingDevice = function (id) {
        return this._json('/api/c/ping', {
            method: 'POST', body: { id: id }, device: '', timeout: 15000,
        });
    };

    // ------------------------------------------------------------- B <-> C copy
    Api.prototype.transfer = function (payload) {
        return this._json('/api/transfer', {
            method: 'POST', body: payload, device: '', timeout: 30000,
        });
    };

    Api.prototype.transferStatus = function (id) {
        return this._json('/api/transfer/status', {
            params: { id: id }, device: '', timeout: 15000,
        });
    };

    Api.prototype.transferCancel = function (id) {
        return this._json('/api/transfer/cancel', {
            method: 'POST', body: { id: id }, device: '',
        });
    };

    Api.prototype.download = function (path, onProgress, opts) {
        var self = this;
        opts = opts || {};
        var device = this._dev(opts.device);

        // Prefer the tunnel; bytes arrive as an ArrayBuffer.
        var T = window.WH && window.WH.wsTransport;
        if (this.host && T && T.isSupported()) {
            return T.request(this.host, this.port, 'GET', '/api/download',
                {
                    params: { path: path },
                    timeout: 0,
                    signal: opts.signal || null,
                    device: device,
                    // Report progress per chunk. Reporting once at the end made
                    // the bar sit at 0% and then snap to 100%, which is the
                    // "进度条没有用" report.
                    onProgress: onProgress || null,
                }).then(function (res) {
                    if (!res.ok) {
                        throw httpError('HTTP ' + res.status, res.status);
                    }
                    // Keep the server's Content-Type: without it blob.type is ""
                    // and <video>/<audio> cannot choose a decoder, which shows up
                    // as "this file cannot be played".
                    var type = '';
                    try {
                        type = String(res.headers.get('content-type') || '')
                            .split(';')[0].trim();
                    } catch (e) { /* header missing */ }
                    return res.arrayBuffer().then(function (buf) {
                        if (!buf || !buf.byteLength) { throw new Error('下载失败：空响应'); }
                        // Progress was already reported per chunk by the
                        // tunnel; a final call here would double-count.
                        return type ? new Blob([buf], { type: type }) : new Blob([buf]);
                    });
                }).catch(function (err) {
                    if (err && (err.code === 'http' || err.name === 'AbortError')) { throw err; }
                    if (device) { throw cError(err); }
                    return self._downloadXhr(path, onProgress, opts);
                });
        }

        if (device) {
            return Promise.reject(new Error('C 端只能通过 B 端中继访问'));
        }
        return this._downloadXhr(path, onProgress, opts);
    };

    /*
     * Streaming download, for files too large to join in memory.
     *
     * The tunnel hands over each 512 KB chunk as it arrives; the caller turns
     * it into a Blob immediately and drops the ArrayBuffer. Nothing in this
     * layer keeps the chunks, so peak memory stays at one chunk plus the list
     * of Blob handles. `onChunk` returning false cancels the transfer.
     */
    Api.prototype.downloadStream = function (path, onProgress, onChunk, signal, device) {
        var self = this;
        var T = window.WH && window.WH.wsTransport;
        var dev = this._dev(device);
        var got = 0;
        var cancelled = false;
        var chunkSink = function (buf) {
            got += (buf && buf.byteLength) || 0;
            if (cancelled) { return; }
            try {
                if (onChunk && onChunk(buf) === false) {
                    cancelled = true;
                }
            } catch (e) { /* caller's problem */ }
        };

        if (!(this.host && T && T.isSupported())) {
            if (dev) {
                return Promise.reject(new Error('C 端只能通过 B 端中继访问'));
            }
            return this._downloadXhr(path, onProgress, { onChunk: chunkSink, signal: signal });
        }

        return T.request(this.host, this.port, 'GET', '/api/download', {
            params: { path: path },
            timeout: 0,
            signal: signal || null,
            device: dev,
            onProgress: onProgress || null,
            onChunk: chunkSink,
        }).then(function (res) {
            if (!res.ok) {
                throw httpError('HTTP ' + res.status, res.status);
            }
            var type = '';
            var size = 0;
            try {
                type = String(res.headers.get('content-type') || '').split(';')[0].trim();
                size = Number(res.headers.get('content-length') || 0) || 0;
            } catch (e) { /* ignore */ }
            return { streamed: true, size: size || got, type: type };
        }).catch(function (err) {
            if (err && (err.code === 'http' || err.name === 'AbortError')) { throw err; }
            if (dev) { throw cError(err); }
            if (got) { throw err; }
            // The tunnel failed before any byte arrived: fall back to XHR.
            return self._downloadXhr(path, onProgress, { onChunk: chunkSink, signal: signal });
        });
    };

    /*
     * Read only the first `bytes` bytes of a file, for previewing a large text
     * file without downloading all of it. Uses an HTTP Range request, which
     * the server and the tunnel both forward.
     */
    Api.prototype.readHead = function (path, bytes, signal, device) {
        var self = this;
        bytes = Math.max(1, Number(bytes) || 262144);
        var range = 'bytes=0-' + (bytes - 1);
        var dev = this._dev(device);
        var T = window.WH && window.WH.wsTransport;
        if (this.host && T && T.isSupported()) {
            return T.request(this.host, this.port, 'GET', '/api/download', {
                params: { path: path },
                headers: { Range: range },
                timeout: 60000,
                signal: signal || null,
                device: dev,
            }).then(function (res) {
                if (!res.ok) { throw httpError('HTTP ' + res.status, res.status); }
                return res.arrayBuffer();
            }).catch(function (err) {
                if (err && (err.code === 'http' || err.name === 'AbortError')) { throw err; }
                if (dev) { throw cError(err); }
                return self._readHeadXhr(path, range, signal);
            });
        }
        if (dev) { return Promise.reject(new Error('C 端只能通过 B 端中继访问')); }
        return this._readHeadXhr(path, range, signal);
    };

    Api.prototype._readHeadXhr = function (path, range, signal) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', self._url('/api/download', { path: path }), true);
            xhr.responseType = 'arraybuffer';
            xhr.timeout = 60000;
            try { xhr.setRequestHeader('Range', range); } catch (e) { /* ignore */ }
            if (signal) {
                if (signal.aborted) { reject(abortErr()); return; }
                signal.addEventListener('abort', function () {
                    try { xhr.abort(); } catch (e) { /* ignore */ }
                    reject(abortErr());
                });
            }
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(xhr.response || new ArrayBuffer(0));
                } else {
                    reject(new Error('HTTP ' + xhr.status));
                }
            };
            xhr.onerror = function () { reject(new Error('网络错误')); };
            xhr.ontimeout = function () { reject(new Error('读取超时')); };
            xhr.send();
        });
    };

    Api.prototype._downloadXhr = function (path, onProgress, opts) {
        var self = this;
        opts = opts || {};
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', self._url('/api/download', { path: path }), true);
            xhr.responseType = 'blob';
            xhr.timeout = 0;
            var done = false;
            var finish = function (fn, value) {
                if (done) { return; }
                done = true;
                fn(value);
            };
            if (opts.signal) {
                if (opts.signal.aborted) { reject(abortErr()); return; }
                opts.signal.addEventListener('abort', function () {
                    try { xhr.abort(); } catch (e) { /* ignore */ }
                    finish(reject, abortErr());
                });
            }
            xhr.onprogress = function (ev) {
                if (onProgress && ev.lengthComputable) {
                    onProgress(ev.loaded, ev.total);
                }
            };
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    var blob = xhr.response;
                    if (!blob) {
                        finish(reject, new Error('下载失败：空响应'));
                        return;
                    }
                    if (opts.onChunk) {
                        // XHR cannot hand over partial bytes, so this fallback
                        // delivers the whole Blob in one call.
                        try { opts.onChunk(blob); } catch (e) { /* ignore */ }
                        finish(resolve, {
                            streamed: true,
                            size: blob.size,
                            type: blob.type || '',
                        });
                        return;
                    }
                    finish(resolve, blob);
                } else {
                    var msg = 'HTTP ' + xhr.status;
                    if (xhr.response && xhr.response.text) {
                        xhr.response.text().then(function (t) {
                            try { msg = JSON.parse(t).error || msg; } catch (e) { /* ignore */ }
                            finish(reject, new Error(msg));
                        }).catch(function () { finish(reject, new Error(msg)); });
                    } else {
                        finish(reject, new Error(msg));
                    }
                }
            };
            xhr.onerror = function () { finish(reject, new Error('网络错误，无法下载')); };
            xhr.ontimeout = function () { finish(reject, new Error('下载超时')); };
            xhr.onabort = function () { finish(reject, abortErr()); };
            xhr.send();
        });
    };

    Api.prototype.upload = function (dir, file, name, onProgress, overwrite, device) {
        var self = this;
        var dev = this._dev(device);

        // Prefer the tunnel: the file bytes travel as the request body.
        var T = window.WH && window.WH.wsTransport;
        if (this.host && T && T.isSupported() && file && file.arrayBuffer) {
            return file.arrayBuffer().then(function (buf) {
                return T.request(self.host, self.port, 'PUT', '/api/upload', {
                    params: { path: dir, name: name || file.name, overwrite: overwrite ? '1' : '0' },
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: buf,
                    timeout: 0,
                    device: dev,
                });
            }).then(function (res) {
                return res.text().then(function (text) {
                    var data = null;
                    try { data = JSON.parse(text || '{}'); } catch (e) { data = null; }
                    if (!res.ok || !data || !data.ok) {
                        throw httpError((data && data.error) || ('上传失败 HTTP ' + res.status),
                            res.status);
                    }
                    if (onProgress) { onProgress(file.size, file.size); }
                    return data;
                });
            }).catch(function (err) {
                // A server verdict (bad name, already exists, ...) is final;
                // only a transport failure is worth retrying over XHR.
                if (err && err.code === 'http') { throw err; }
                if (dev) { throw cError(err); }
                return self._uploadXhr(dir, file, name, onProgress, overwrite);
            });
        }

        if (dev) { return Promise.reject(new Error('C 端只能通过 B 端中继访问')); }
        return this._uploadXhr(dir, file, name, onProgress, overwrite);
    };

    Api.prototype._uploadXhr = function (dir, file, name, onProgress, overwrite) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            var url = self._url('/api/upload', {
                path: dir,
                name: name || file.name,
                overwrite: overwrite ? '1' : '0',
            });
            xhr.open('PUT', url, true);
            xhr.timeout = 0;
            if (xhr.upload) {
                xhr.upload.onprogress = function (ev) {
                    if (onProgress && ev.lengthComputable) {
                        onProgress(ev.loaded, ev.total);
                    }
                };
            }
            xhr.onload = function () {
                var data = null;
                try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = null; }
                if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
                    resolve(data);
                } else {
                    reject(new Error((data && data.error) || ('上传失败 HTTP ' + xhr.status)));
                }
            };
            xhr.onerror = function () { reject(new Error('网络错误，无法上传')); };
            xhr.ontimeout = function () { reject(new Error('上传超时')); };
            xhr.send(file);
        });
    };

    Api.prototype.downloadUrl = function (path, inline) {
        return this._url('/api/download', { path: path, inline: inline ? '1' : '0' });
    };

    Api.prototype.fileToBlob = function (file) {
        return file;
    };

    WH.joinBase = joinBase;
    WH.Api = new Api();
})();
