/* global WH */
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
 * MULTIPLE MACHINES
 * -----------------
 * The A end may talk to B directly and to one or more C machines that B
 * proxies.  Every request therefore carries an optional `device` id; a
 * separate socket is kept per (host, port, device):
 *
 *     ws://B:8070/ws                     -> B itself
 *     ws://B:8070/ws?device=192.168.1.7:8071  -> C, relayed by B
 *
 * Requests that were already in flight when a socket drops are rejected, and
 * the caller may fall back to plain fetch (B only - a C machine is not
 * reachable from the tablet).  `WH.wsTransport.state` still exposes the
 * primary (B) connection so older diagnostics keep working.
 */
(function () {
  'use strict';

  // FileBridge exposes its modules on window.WH; sim-lan uses APP. The module
  // is otherwise transport-only and free of app-specific state.
  var WH = window.WH = window.WH || {};
  var util = { setNet: function () {} };

  var WS_TIMEOUT = 20000;      // connect handshake budget
  var REQ_TIMEOUT = 180000;    // per-request budget (large chart downloads)

  var conns = {};              // key -> connection object
  var primaryKey = '';

  function wsUrl(host, port, device) {
    var url = 'ws://' + host + ':' + (port || 8070) + '/ws';
    if (device) { url += '?device=' + encodeURIComponent(device); }
    return url;
  }

  function isSupported() {
    return typeof window.WebSocket === 'function';
  }

  function keyOf(host, port, device) {
    return String(host || '').toLowerCase() + ':' + Number(port || 0) +
      '#' + String(device || '');
  }

  function makeConn(host, port, device) {
    return {
      host: host,
      port: port,
      device: device || '',
      sock: null,
      connecting: null,
      seq: 0,
      pending: {},
      streaming: null,
      ready: false,
      lastError: ''
    };
  }

  function getConn(host, port, device) {
    var key = keyOf(host, port, device);
    var conn = conns[key];
    if (!conn) {
      conn = makeConn(host, port, device);
      conns[key] = conn;
    }
    if (!device) { primaryKey = key; }
    return conn;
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
  function failAll(conn, reason) {
    var ids = Object.keys(conn.pending);
    ids.forEach(function (id) {
      var entry = conn.pending[id];
      delete conn.pending[id];
      if (entry.timer) { clearTimeout(entry.timer); }
      entry.reject(new Error(reason || 'WebSocket 已断开'));
    });
    conn.streaming = null;
  }

  function onClose(conn, ev) {
    conn.ready = false;
    conn.sock = null;
    conn.lastError = 'WebSocket 连接关闭' +
      (ev && ev.code ? (' (code ' + ev.code + ')') : '');
    failAll(conn, conn.lastError);
  }

  function onMessage(conn, ev) {
    // Binary frame: a chunk belonging to the request currently streaming.
    if (typeof ev.data !== 'string') {
      var current = conn.streaming;
      if (current && conn.pending[current]) {
        var cur = conn.pending[current];
        // Streaming mode: hand the chunk to the caller immediately and do NOT
        // keep it. The old code retained every chunk and then allocated a
        // second full-size buffer at the end (2x memory), which is why a large
        // download died at 100%.
        if (typeof cur.onChunk === 'function') {
          try { cur.onChunk(ev.data); } catch (e) { /* caller handles its own */ }
        } else {
          cur.chunks.push(ev.data);
        }
        cur.loaded += ev.data.byteLength || 0;
        if (cur.onProgress) {
          try { cur.onProgress(cur.loaded, cur.total || 0); } catch (e) { /* ignore */ }
        }
      }
      return;
    }

    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    var entry = conn.pending[msg.id];
    if (!entry) { return; }

    if (msg.error) {
      delete conn.pending[msg.id];
      conn.streaming = null;
      if (entry.timer) { clearTimeout(entry.timer); }
      entry.reject(new Error(msg.error));
      return;
    }

    if (msg.binary) {
      // Header frame for a large body; wait for the binary chunks.
      entry.head = msg;
      entry.chunks = entry.onChunk ? null : [];
      entry.streamed = typeof entry.onChunk === 'function';
      entry.remaining = msg.length || 0;
      entry.total = msg.length || 0;
      entry.loaded = 0;
      conn.streaming = msg.id;
      // Tell the caller the total right away so it can show 0 / total
      // instead of an indeterminate spinner.
      if (entry.onProgress) {
        try { entry.onProgress(0, entry.total); } catch (e) { /* ignore */ }
      }
      return;
    }

    // End marker for a large body: the binary chunks are now complete.
    if (msg.end && entry.head) {
      conn.streaming = null;
      delete conn.pending[msg.id];
      if (entry.timer) { clearTimeout(entry.timer); }
      if (entry.streamed) {
        // Chunks were delivered as they arrived; nothing is buffered here.
        entry.resolve(makeResponse(entry.head, null, true));
        return;
      }
      /*
       * Allocate the destination ONCE from the declared length and copy each
       * chunk straight into it. The previous version summed sizes first and
       * then allocated, so it held the chunks AND a second full copy at the
       * same time - at 1GB that is ~2GB peak in the tablet browser, which is
       * why large videos could not be opened.
       */
      var total = entry.total || 0;
      if (!total) {
        entry.chunks.forEach(function (c) { total += c.byteLength; });
      }
      var buf = new Uint8Array(total);
      var off = 0;
      entry.chunks.forEach(function (c) {
        var view = new Uint8Array(c);
        buf.set(view, off);
        off += view.byteLength;
      });
      // Drop the chunk references before handing the buffer over, so the
      // pieces can be collected while the Blob is being built.
      entry.chunks.length = 0;
      entry.chunks = null;
      entry.resolve(makeResponse(entry.head, buf.buffer));
      return;
    }

    delete conn.pending[msg.id];
    if (entry.timer) { clearTimeout(entry.timer); }
    entry.resolve(makeResponse(msg, msg.body ? b64decode(msg.body).buffer : new ArrayBuffer(0)));
  }

  /* Deliver the same shape the callers expect from fetch()/XHR, so the switch
   * between transports stays invisible to the rest of the app. */
  function makeResponse(head, buffer, streamed) {
    var headers = head.headers || {};
    var lower = {};
    Object.keys(headers).forEach(function (k) { lower[k.toLowerCase()] = headers[k]; });
    return {
      ok: head.status >= 200 && head.status < 300,
      status: head.status,
      _streamed: !!streamed,
      headers: {
        get: function (name) {
          var v = lower[String(name).toLowerCase()];
          return v === undefined ? null : v;
        }
      },
      _buffer: buffer,
      arrayBuffer: function () {
        if (streamed) { return Promise.reject(new Error('此响应已按流式消费')); }
        return Promise.resolve(buffer);
      },
      text: function () {
        if (streamed) { return Promise.reject(new Error('此响应已按流式消费')); }
        return Promise.resolve(new TextDecoder().decode(new Uint8Array(buffer)));
      },
      json: function () {
        if (streamed) { return Promise.reject(new Error('此响应已按流式消费')); }
        return Promise.resolve(JSON.parse(new TextDecoder().decode(new Uint8Array(buffer))));
      }
    };
  }

  function ensureOpen(host, port, device) {
    var conn = getConn(host, port, device);
    if (conn.ready && conn.sock && conn.sock.readyState === 1 &&
        conn.host === host && Number(conn.port) === Number(port)) {
      return Promise.resolve(true);
    }
    if (conn.connecting) { return conn.connecting; }
    if (!isSupported()) { return Promise.reject(new Error('此环境不支持 WebSocket')); }

    conn.host = host;
    conn.port = port;

    conn.connecting = new Promise(function (resolve, reject) {
      var sock;
      var url = wsUrl(host, port, device);
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) { return; }
        settled = true;
        conn.connecting = null;
        try { sock.close(); } catch (e) { /* ignore */ }
        reject(new Error('WebSocket 连接超时：' + url));
      }, WS_TIMEOUT);

      try {
        sock = new WebSocket(url);
      } catch (e) {
        clearTimeout(timer);
        conn.connecting = null;
        reject(e);
        return;
      }
      sock.binaryType = 'arraybuffer';

      sock.onopen = function () {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        conn.sock = sock;
        conn.ready = true;
        conn.lastError = '';
        conn.connecting = null;
        try {
          util.setNet('online', '已连接(WS) ' + host + ':' + port +
            (device ? ' · ' + device : ''));
        } catch (e) { /* ignore */ }
        resolve(true);
      };

      sock.onerror = function () {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        conn.connecting = null;
        conn.ready = false;
        conn.lastError = 'WebSocket 无法连接：' + url;
        reject(new Error(conn.lastError));
      };

      sock.onclose = function (ev) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          conn.connecting = null;
          conn.lastError = 'WebSocket 被关闭' +
            (ev && ev.code ? (' (code ' + ev.code + ')') : '');
          reject(new Error(conn.lastError));
          return;
        }
        onClose(conn, ev);
      };

      sock.onmessage = function (ev) { onMessage(conn, ev); };
    });

    return conn.connecting;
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
   * @param host   address of B (always the reachable hop)
   * @param port   B's port
   * @param device optional C device id; B relays to that machine
   * @returns Promise<{ok,status,headers,arrayBuffer,text,json}>
   */
  function request(host, port, method, path, options) {
    options = options || {};
    var device = options.device || '';
    // `params` is appended here so callers never have to hand-build a query
    // string; a path that already carries one is respected.
    if (options.params) {
      var qs = buildQuery(options.params);
      if (qs) {
        path += (path.indexOf('?') === -1 ? qs : '&' + qs.slice(1));
      }
    }
    var conn = getConn(host, port, device);
    return ensureOpen(host, port, device).then(function () {
      return new Promise(function (resolve, reject) {
        var sock = conn.sock;
        if (!sock || sock.readyState !== 1) {
          reject(new Error('WebSocket 未就绪'));
          return;
        }
        var id = ++conn.seq;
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

        // timeout: 0 means "no client-side budget" (used for big transfers).
        var budget = options.timeout === 0 ? 0 : (options.timeout || REQ_TIMEOUT);
        var timer = 0;
        if (budget) {
          timer = setTimeout(function () {
            var entry = conn.pending[id];
            if (!entry) { return; }
            delete conn.pending[id];
            if (conn.streaming === id) { conn.streaming = null; }
            entry.reject(new Error('WebSocket 请求超时：' + path));
          }, budget);
        }

        conn.pending[id] = {
          resolve: resolve, reject: reject, timer: timer,
          chunks: null, head: null,
          // Called with (loaded, total) as binary chunks arrive.
          onProgress: options.onProgress || null,
          // Called with each ArrayBuffer chunk when the caller wants to
          // consume the stream instead of buffering it.
          onChunk: options.onChunk || null,
          loaded: 0, total: 0,
        };

        // Cancellation: drop the pending entry and stop routing binary
        // frames to it. The server may still be sending; those frames are
        // ignored because there is no pending request for that id.
        if (options.signal) {
          var abort = function () {
            var entry = conn.pending[id];
            if (!entry) { return; }
            delete conn.pending[id];
            if (conn.streaming === id) { conn.streaming = null; }
            if (entry.timer) { clearTimeout(entry.timer); }
            var err = new Error('已取消');
            err.name = 'AbortError';
            entry.reject(err);
          };
          if (options.signal.aborted) {
            abort();
            return;
          }
          options.signal.addEventListener('abort', abort);
        }
        try {
          sock.send(JSON.stringify(payload));
        } catch (e) {
          delete conn.pending[id];
          if (timer) { clearTimeout(timer); }
          reject(e);
        }
      });
    });
  }

  function close(device) {
    Object.keys(conns).forEach(function (key) {
      var conn = conns[key];
      // `undefined` closes everything; a device id closes just that machine.
      if (device !== undefined && conn.device !== device) { return; }
      conn.ready = false;
      failAll(conn, '已断开连接');
      if (conn.sock) {
        try { conn.sock.close(); } catch (e) { /* ignore */ }
      }
      conn.sock = null;
      conn.connecting = null;
    });
  }

  function primaryConn() {
    if (primaryKey && conns[primaryKey]) { return conns[primaryKey]; }
    var keys = Object.keys(conns);
    if (keys.length) { return conns[keys[keys.length - 1]]; }
    return makeConn('', 0, '');
  }

  WH.wsTransport = {
    request: request,
    ensureOpen: ensureOpen,
    close: close,
    isSupported: isSupported,
    url: wsUrl,
    connection: getConn,
    get state() { return primaryConn(); },
    get connections() { return conns; }
  };
})();
