/* global APP */
/*
 * WebSocket transport for the LAN mode (A end).
 * ============================================
 *
 * WHY THIS EXISTS
 * ---------------
 * On the tablet the page is opened as file:// (Origin: null). Chrome then
 * blocks fetch/XHR to a private LAN address during the private-network
 * preflight: the request never leaves the device and the page only sees a
 * generic error. AnoVNC (6080/6081/6082) and WebHeadless work on the very same
 * tablet because they speak WebSocket, and ws:// performs no CORS preflight.
 *
 * So this module carries the same HTTP API over a WebSocket:
 *
 *     {id, method, path, headers, body}   ->  {id, status, headers, body}
 *
 * The B end runs the request against its own local HTTP service, so no server
 * routing had to change. Requests that were already in flight when the socket
 * drops are rejected, and every caller falls back to plain fetch - so if the
 * tunnel is unavailable the app behaves exactly as it did before.
 */
(function () {
  'use strict';

  var util = APP.util;

  var WS_TIMEOUT = 20000;      // connect handshake budget
  var REQ_TIMEOUT = 180000;    // idle budget; refreshed on every binary chunk
  var MAX_BACKOFF = 8000;

  var state = {
    host: '',
    port: 0,
    sock: null,
    connecting: null,   // Promise while a connect attempt is running
    seq: 0,
    pending: {},        // id -> {resolve, reject, timer, chunks, head}
    streaming: null,    // id of the request currently receiving binary chunks
    backoff: 0,
    lastError: '',
    ready: false
  };

  function wsUrl(host, port) {
    return 'ws://' + host + ':' + (port || 8765) + '/ws';
  }

  function isSupported() {
    return typeof window.WebSocket === 'function';
  }

  function b64encode(bytes) {
    var bin = '';
    var view = new Uint8Array(bytes);
    var CHUNK = 0x8000;
    for (var i = 0; i < view.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, view.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function b64decode(text) {
    var bin = atob(text || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
    return out;
  }

  /* Fail every in-flight request when the socket goes away, so callers can
   * fall back to fetch instead of hanging until their timeout. */
  function failAll(reason) {
    var ids = Object.keys(state.pending);
    ids.forEach(function (id) {
      var entry = state.pending[id];
      delete state.pending[id];
      if (entry.timer) { clearTimeout(entry.timer); }
      entry.reject(new Error(reason || 'WebSocket 已断开'));
    });
    state.streaming = null;
  }

  function onClose(ev) {
    state.ready = false;
    state.sock = null;
    state.lastError = 'WebSocket 连接关闭' + (ev && ev.code ? (' (code ' + ev.code + ')') : '');
    failAll(state.lastError);
  }

  function onMessage(ev) {
    // Binary frame: a chunk belonging to the request currently streaming.
    if (typeof ev.data !== 'string') {
      var current = state.streaming;
      if (current && state.pending[current]) {
        var stream = state.pending[current];
        stream.chunks.push(ev.data);
        stream.received = (stream.received || 0) + ev.data.byteLength;
        if (stream.touch) { stream.touch(); }
        if (stream.onProgress) {
          try { stream.onProgress(stream.received, stream.remaining || 0); } catch (e) { /* ignore */ }
        }
      }
      return;
    }

    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    var entry = state.pending[msg.id];
    if (!entry) { return; }

    if (msg.error) {
      delete state.pending[msg.id];
      state.streaming = null;
      if (entry.timer) { clearTimeout(entry.timer); }
      entry.reject(new Error(msg.error));
      return;
    }

    if (msg.binary) {
      // Header frame for a large body; wait for the binary chunks.
      entry.head = msg;
      entry.chunks = [];
      entry.remaining = msg.length || 0;
      entry.received = 0;
      state.streaming = msg.id;
      if (entry.touch) { entry.touch(); }
      return;
    }

    // End marker for a large body: the binary chunks are now complete.
    if (msg.end && entry.chunks) {
      state.streaming = null;
      delete state.pending[msg.id];
      if (entry.timer) { clearTimeout(entry.timer); }
      var total = 0;
      entry.chunks.forEach(function (c) { total += c.byteLength; });
      if (entry.remaining && total !== entry.remaining) {
        state.streaming = null;
        entry.reject(new Error('曲谱包传输不完整：收到 ' + total + ' / ' + entry.remaining + ' 字节'));
        return;
      }
      var buf = new Uint8Array(total);
      var off = 0;
      entry.chunks.forEach(function (c) { buf.set(new Uint8Array(c), off); off += c.byteLength; });
      entry.resolve(makeResponse(entry.head, buf.buffer));
      return;
    }

    delete state.pending[msg.id];
    if (entry.timer) { clearTimeout(entry.timer); }
    entry.resolve(makeResponse(msg, msg.body ? b64decode(msg.body).buffer : new ArrayBuffer(0)));
  }

  /* Deliver the same shape the callers expect from fetch()/XHR, so the switch
   * between transports stays invisible to the rest of the app. */
  function makeResponse(head, buffer) {
    var headers = head.headers || {};
    var lower = {};
    Object.keys(headers).forEach(function (k) { lower[k.toLowerCase()] = headers[k]; });
    return {
      ok: head.status >= 200 && head.status < 300,
      status: head.status,
      headers: {
        get: function (name) {
          var v = lower[String(name).toLowerCase()];
          return v === undefined ? null : v;
        }
      },
      _buffer: buffer,
      arrayBuffer: function () { return Promise.resolve(buffer); },
      text: function () { return Promise.resolve(new TextDecoder().decode(new Uint8Array(buffer))); },
      json: function () {
        return Promise.resolve(JSON.parse(new TextDecoder().decode(new Uint8Array(buffer))));
      }
    };
  }

  function ensureOpen(host, port) {
    if (state.ready && state.sock && state.sock.readyState === 1 &&
        state.host === host && Number(state.port) === Number(port)) {
      return Promise.resolve(true);
    }
    if (state.connecting) { return state.connecting; }
    if (!isSupported()) { return Promise.reject(new Error('此环境不支持 WebSocket')); }

    state.host = host;
    state.port = port;

    state.connecting = new Promise(function (resolve, reject) {
      var sock;
      var url = wsUrl(host, port);
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) { return; }
        settled = true;
        state.connecting = null;
        try { sock.close(); } catch (e) { /* ignore */ }
        reject(new Error('WebSocket 连接超时：' + url));
      }, WS_TIMEOUT);

      try {
        sock = new WebSocket(url);
      } catch (e) {
        clearTimeout(timer);
        state.connecting = null;
        reject(e);
        return;
      }
      sock.binaryType = 'arraybuffer';

      sock.onopen = function () {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        state.sock = sock;
        state.ready = true;
        state.backoff = 0;
        state.lastError = '';
        state.connecting = null;
        try { util.setNet('online', '已连接(WS) ' + host + ':' + port); } catch (e) { /* ignore */ }
        resolve(true);
      };

      sock.onerror = function () {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        state.connecting = null;
        state.ready = false;
        state.lastError = 'WebSocket 无法连接：' + url;
        reject(new Error(state.lastError));
      };

      sock.onclose = function (ev) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          state.connecting = null;
          state.lastError = 'WebSocket 被关闭' + (ev && ev.code ? (' (code ' + ev.code + ')') : '');
          reject(new Error(state.lastError));
          return;
        }
        onClose(ev);
      };

      sock.onmessage = onMessage;
    });

    return state.connecting;
  }

  function buildQuery(params) {
    if (!params) { return ''; }
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === undefined || v === null) { return; }
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /**
   * One request over the tunnel.
   * @returns Promise<{ok,status,headers,arrayBuffer,text,json}>
   */
  function request(host, port, method, path, options) {
    options = options || {};
    // `params` is appended here so callers never have to hand-build a query
    // string; a path that already carries one is respected.
    if (options.params) {
      var qs = buildQuery(options.params);
      if (qs) {
        path += (path.indexOf('?') === -1 ? qs : '&' + qs.slice(1));
      }
    }
    return ensureOpen(host, port).then(function () {
      return new Promise(function (resolve, reject) {
        var sock = state.sock;
        if (!sock || sock.readyState !== 1) {
          reject(new Error('WebSocket 未就绪'));
          return;
        }
        var id = ++state.seq;
        var payload = { id: id, method: method || 'GET', path: path };
        if (options.headers) { payload.headers = options.headers; }
        if (options.body !== undefined && options.body !== null) {
          var raw = options.body;
          if (typeof raw === 'string') {
            payload.body = b64encode(new TextEncoder().encode(raw).buffer);
          } else if (raw instanceof ArrayBuffer) {
            payload.body = b64encode(raw);
          } else if (raw && raw.buffer) {
            payload.body = b64encode(raw.buffer);
          } else {
            payload.body = b64encode(new TextEncoder().encode(String(raw)).buffer);
          }
        }

        var timer = null;
        var entry = {
          resolve: resolve, reject: reject, timer: null, chunks: null, head: null,
          onProgress: options.onProgress || null,
          touch: function () {
            if (entry.timer) { clearTimeout(entry.timer); }
            entry.timer = setTimeout(function () {
              var current = state.pending[id];
              if (!current) { return; }
              delete state.pending[id];
              if (state.streaming === id) { state.streaming = null; }
              current.reject(new Error('WebSocket 请求超时：' + path));
            }, options.timeout || REQ_TIMEOUT);
          }
        };
        entry.touch();
        timer = entry.timer;
        state.pending[id] = entry;
        try {
          sock.send(JSON.stringify(payload));
        } catch (e) {
          delete state.pending[id];
          clearTimeout(timer);
          reject(e);
        }
      });
    });
  }

  function close() {
    state.ready = false;
    failAll('已断开连接');
    if (state.sock) {
      try { state.sock.close(); } catch (e) { /* ignore */ }
    }
    state.sock = null;
    state.connecting = null;
  }

  APP.wsTransport = {
    request: request,
    ensureOpen: ensureOpen,
    close: close,
    isSupported: isSupported,
    url: wsUrl,
    state: state
  };
})();
