/* global APP */
(function () {
  'use strict';

  var util = APP.util;
  var ENDPOINT_KEY = 'spp.endpoint';
  var PROXY_KEY = 'spp.proxy';
  var API_TIMEOUT = 40000;

  var state = {
    connected: false,
    host: '',
    port: 0,
    info: null
  };

  function isLan() { return APP.config.mode === 'lan'; }

  function trimBase(s) {
    return String(s || '').trim().replace(/\/+$/, '');
  }

  function proxyBase() {
    var p = trimBase(util.storage.get(PROXY_KEY, ''));
    if (!p) return '';
    if (!/^https?:\/\//i.test(p)) p = 'http://' + p;
    return p.replace(/\/+$/, '');
  }

  function lanBase() {
    return 'http://' + state.host + ':' + state.port;
  }

  function buildQuery(params) {
    if (!params) return '';
    var parts = [];
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      if (v === null || v === undefined || v === '') return;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    return parts.length ? '?' + parts.join('&') : '';
  }

  function timeoutSignal(ms) {
    if (window.AbortController) {
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, ms);
      return { signal: ctrl.signal, done: function () { clearTimeout(timer); } };
    }
    return { signal: undefined, done: function () {} };
  }

  /*
   * Map a low-level transport failure onto an explanation the user can act on.
   * A blocked private-network fetch and a genuinely missing server look almost
   * identical to the page, so spell out both possibilities instead of echoing
   * a bare "Failed to fetch".
   */
  function connectError(e) {
    var msg = (e && e.message) || '';
    if (e && e.name === 'AbortError') {
      return '连接超时：请检查 B 端是否启动、IP 是否正确、防火墙端口是否放行';
    }
    if (e && e.status === 404) {
      return '连接失败：B 端返回 404。通常说明端口不是 PhiraHub 的服务端口，或服务未启动';
    }
    if (/Failed to fetch|NetworkError|Load failed|Network request failed|network|unreachable|timeout/i.test(msg)) {
      return '无法连接 B 端：请确认服务已启动、地址与端口正确、防火墙已放行该端口';
    }
    return '连接失败：' + (msg || '未知错误');
  }

  /*
   * LAN mode prefers the WebSocket tunnel.
   *
   * The tablet blocks file:// -> private-IP fetch, so on device A every plain
   * HTTP request fails no matter how healthy the server is. WebSocket is not
   * subject to that check, so route LAN traffic through it and keep fetch as
   * the fallback (desktop testing, a future browser that allows it, or a B end
   * too old to speak the tunnel).
   */
  function wsRequest(path, query, timeout, onProgress) {
    var T = APP.wsTransport;
    if (!isLan() || !T || !T.isSupported()) { return null; }
    return T.request(state.host, state.port, 'GET', '/api' + path + query,
      { timeout: timeout || API_TIMEOUT, onProgress: onProgress });
  }

  /* The original streaming fetch download, kept as the fallback path. */
  function fetchBinaryDirect(finalUrl, direct, onProgress, timeout) {
    var t = timeoutSignal(timeout || 600000);
    return fetch(finalUrl, { signal: t.signal, credentials: 'omit' }).then(function (res) {
      if (!res.ok) {
        t.done();
        var err = new Error('下载失败：HTTP ' + res.status);
        err.code = 'http';
        throw err;
      }
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || !res.body.getReader) {
        return res.arrayBuffer().then(function (buf) {
          t.done();
          if (onProgress) onProgress(buf.byteLength, buf.byteLength);
          return buf;
        });
      }
      var reader = res.body.getReader();
      var chunks = [];
      var loaded = 0;
      var lastTick = 0;
      return (function pump() {
        return reader.read().then(function (step) {
          if (step.done) {
            t.done();
            var out = new Uint8Array(loaded);
            var offset = 0;
            chunks.forEach(function (c) { out.set(c, offset); offset += c.byteLength; });
            if (onProgress) onProgress(loaded, total || loaded);
            return out.buffer;
          }
          chunks.push(step.value);
          loaded += step.value.byteLength;
          var now = Date.now();
          if (onProgress && (now - lastTick > 120)) {
            lastTick = now;
            onProgress(loaded, total);
          }
          return pump();
        });
      })();
    }, function (e) {
      t.done();
      var err = new Error(direct
        ? '浏览器阻止了跨域下载（phira-cdn 不允许 file:// 来源）'
        : '下载失败：' + (e && e.message ? e.message : '网络错误'));
      err.code = direct ? 'cors' : (navigator.onLine === false ? 'offline' : 'network');
      throw err;
    });
  }

  function requestJson(url, timeout) {
    var t = timeoutSignal(timeout || API_TIMEOUT);
    return fetch(url, { signal: t.signal, credentials: 'omit' }).then(function (res) {
      t.done();
      if (!res.ok) {
        var err = new Error('接口返回 HTTP ' + res.status);
        err.code = 'http';
        err.status = res.status;
        throw err;
      }
      return res.json().catch(function () {
        var err = new Error('接口返回了无法解析的数据');
        err.code = 'parse';
        throw err;
      });
    }, function (e) {
      t.done();
      var err = new Error(e && e.name === 'AbortError' ? '请求超时' : '网络请求失败（可能是跨域或离线）');
      err.code = navigator.onLine === false ? 'offline' : 'network';
      throw err;
    });
  }

  // 列表 / 详情优先走 phira.5wyxi.com（与 phira.moe 前端一致，实测比
  // api.phira.cn 快很多），失败时自动切换到备用域名。LAN 模式只请求 B 端，
  // 由 B 端负责上游的故障转移。
  function apiUrls(path, query) {
    var urls = [];
    if (isLan()) {
      urls.push(lanBase() + '/api' + path + query);
      return urls;
    }
    urls.push(trimBase(APP.config.apiBase) + path + query);
    var fallback = trimBase(APP.config.apiFallback || '');
    if (fallback && fallback !== trimBase(APP.config.apiBase)) {
      urls.push(fallback + path + query);
    }
    return urls;
  }

  function requestApi(path, query, timeout) {
    var urls = apiUrls(path, query);
    var index = 0;

    function next(lastError) {
      if (index >= urls.length) {
        throw lastError || new Error('接口请求失败');
      }
      var url = urls[index++];
      return requestJson(url, timeout).catch(function (err) {
        // 4xx 是业务错误，不值得换域名重试
        if (err.code === 'http' && err.status < 500 && err.status !== 429) throw err;
        return next(err);
      });
    }

    // LAN: try the tunnel first; only a transport-level failure falls back.
    var viaWs = wsRequest(path, query, timeout);
    if (viaWs) {
      return viaWs.then(function (res) {
        if (!res.ok) {
          var err = new Error('接口返回 HTTP ' + res.status);
          err.code = 'http';
          err.status = res.status;
          throw err;
        }
        return res.json().catch(function () {
          var err = new Error('接口返回了无法解析的数据');
          err.code = 'parse';
          throw err;
        });
      }).catch(function (err) {
        // A real HTTP/parse answer is the server's verdict - keep it.
        if (err.code === 'http' || err.code === 'parse') { throw err; }
        // Otherwise the tunnel itself failed; use plain fetch instead.
        return Promise.resolve().then(function () { return next(err); });
      });
    }

    return Promise.resolve().then(function () { return next(null); });
  }

  var api = {
    isLan: isLan,
    state: state,
    proxyBase: proxyBase,

    init: function () {
      var saved = util.storage.json(ENDPOINT_KEY, null);
      if (saved && saved.host) {
        state.host = saved.host;
        state.port = Number(saved.port) || APP.config.lan.defaultPort;
      }
    },

    isConnected: function () { return !isLan() || state.connected; },

    endpoint: function () { return { host: state.host, port: state.port }; },

    /**
     * Connect to the companion server (Windows or Android Termux; LAN fork only).
     * Accepts "192.168.1.7", "192.168.1.7:8765", "http://192.168.1.7" ...
     */
    connect: function (hostInput, portInput) {
      var host = String(hostInput || '').trim();
      var port = Number(portInput) || 0;
      host = host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      var m = /^([^:]+):(\d+)$/.exec(host);
      if (m) { host = m[1]; port = Number(m[2]); }
      if (!host) return Promise.reject(new Error('请输入 B 端的 IP 地址或主机名'));
      if (!port) port = APP.config.lan.defaultPort;

      var probe = 'http://' + host + ':' + port + '/api/health';

      /*
       * A restricted Android WebView can refuse a file:// (Origin: null) fetch
       * to a private IP before the request ever leaves the device. The failure
       * is generic and reads like the server returned 404, even though the
       * server is healthy - WebSocket projects (AnoVNC, WebHeadless) never hit
       * it because ws:// has no CORS preflight, which is exactly why they
       * connect on device A while the Phira LAN fork did not.
       *
       * So try fetch, then XMLHttpRequest, then an <img> pixel. Whichever
       * transport answers wins, and the error we raise names the real cause.
       */
      function fetchProbe() {
        var t = timeoutSignal(7000);
        return fetch(probe + '?t=' + Date.now(), { signal: t.signal, credentials: 'omit' })
          .then(function (res) {
            t.done();
            if (!res.ok) {
              var err = new Error('B 端返回 HTTP ' + res.status + '，请确认服务已启动');
              err.status = res.status;
              throw err;
            }
            return res.json();
          }, function (e) {
            t.done();
            throw e;
          });
      }

      function xhrProbe() {
        return new Promise(function (resolve, reject) {
          if (!window.XMLHttpRequest) { reject(new Error('no xhr')); return; }
          var xhr = new XMLHttpRequest();
          var timer = setTimeout(function () {
            try { xhr.abort(); } catch (err) { /* ignore */ }
            reject(new Error('timeout'));
          }, 7000);
          xhr.open('GET', probe + '?t=' + Date.now(), true);
          xhr.onload = function () {
            clearTimeout(timer);
            var data = null;
            try { data = JSON.parse(xhr.responseText || '{}'); } catch (err) { data = null; }
            if (xhr.status >= 200 && xhr.status < 300 && data) { resolve(data); }
            else { reject(new Error('HTTP ' + xhr.status)); }
          };
          xhr.onerror = function () { clearTimeout(timer); reject(new Error('network')); };
          xhr.ontimeout = function () { clearTimeout(timer); reject(new Error('timeout')); };
          try { xhr.send(); } catch (err) { clearTimeout(timer); reject(err); }
        });
      }

      function imgProbe() {
        return new Promise(function (resolve, reject) {
          var started = Date.now();
          var img = new Image();
          var timer = setTimeout(function () { img.src = ''; reject(new Error('timeout')); }, 7000);
          img.onload = function () { clearTimeout(timer); resolve({ ok: true }); };
          // JSON is not a decodable image, so even a good response ends in
          // onerror; a measurable round trip still proves the host answered.
          img.onerror = function () {
            clearTimeout(timer);
            if (Date.now() - started >= 40) { resolve({ ok: true }); }
            else { reject(new Error('unreachable')); }
          };
          img.src = probe + '?t=' + Date.now();
        });
      }

      /*
       * On the tablet the WebSocket tunnel is the only transport that gets
       * past the private-network block, so try it FIRST; the other three are
       * kept for desktop browsers and for a B end without the tunnel.
       */
      function wsProbe() {
        var T = APP.wsTransport;
        if (!T || !T.isSupported()) { return Promise.reject(new Error('no websocket')); }
        return T.request(host, port, 'GET', '/api/health?t=' + Date.now(), { timeout: 8000 })
          .then(function (res) {
            if (!res.ok) { throw new Error('HTTP ' + res.status); }
            return res.json();
          });
      }

      return wsProbe().catch(function () {
        return fetchProbe();
      }).catch(function () {
        return xhrProbe();
      }).catch(function () {
        return imgProbe();
      }).then(function (json) {
        if (!json || json.ok !== true) throw new Error('B 端响应异常');
        state.host = host;
        state.port = port;
        state.connected = true;
        state.info = json;
        util.storage.set(ENDPOINT_KEY, JSON.stringify({ host: host, port: port }));
        util.setNet('online', '已连接 ' + host + ':' + port);
        return json;
      }, function (e) {
        state.connected = false;
        throw new Error(connectError(e));
      });
    },

    disconnect: function () {
      state.connected = false;
      state.info = null;
      // Drop the tunnel too; a later connect() re-establishes it.
      if (APP.wsTransport) { APP.wsTransport.close(); }
      util.setNet('offline', '未连接');
    },

    forget: function () {
      util.storage.remove(ENDPOINT_KEY);
      api.disconnect();
    },

    autoConnect: function () {
      if (!isLan()) return Promise.resolve(true);
      var saved = util.storage.json(ENDPOINT_KEY, null);
      if (!saved || !saved.host) return Promise.resolve(false);
      return api.connect(saved.host, saved.port).then(function () { return true; }, function () { return false; });
    },

    list: function (params) {
      var query = buildQuery({
        page: params.page || 1,
        pageNum: params.pageNum || APP.config.pageSize,
        order: params.order || '-updated',
        search: params.search || '',
        tags: params.tags || '',
        division: params.division || '',
        rating: params.rating || ''
      });
      return requestApi('/chart', query, API_TIMEOUT).then(function (json) {
        if (!json || !Array.isArray(json.results)) throw new Error('曲谱列表数据异常');
        return json;
      });
    },

    detail: function (id) {
      return requestApi('/chart/' + encodeURIComponent(id), '', API_TIMEOUT);
    },

    imageUrl: function (url, thumb) {
      if (!url) return '';
      var target = String(url);
      if (thumb && !/\.thumbnail$/.test(target)) target += '.thumbnail';
      if (isLan()) return lanBase() + '/api/img?url=' + encodeURIComponent(target);
      var proxy = proxyBase();
      if (proxy) return proxy + '/api/img?url=' + encodeURIComponent(target);
      return target;
    },

    /*
     * Load a cover image as a blob URL.
     *
     * <img src="http://192.168.x.x/..."> is itself an HTTP request to a private
     * address, so on the tablet it is blocked the same way fetch is. Pulling
     * the bytes over the tunnel and handing the <img> a local blob: URL keeps
     * covers working without any image-specific HTTP traffic.
     */
    imageBlobUrl: function (url, thumb) {
      if (!url) return Promise.resolve('');

      /*
       * Accept BOTH shapes:
       *   - a raw Phira file URL  (https://phira.5wyxi.com/files/xxx)
       *   - an already-built /api/img?... URL from imageUrl()
       *
       * The callers pass whichever they happen to hold, and re-wrapping a built
       * URL would nest the proxy (…/api/img?url=http%3A%2F%2F…%2Fapi%2Fimg…),
       * which the B end rejects as a disallowed upstream host - that is what
       * made every cover fail to appear.
       */
      var raw = String(url);
      var target;
      var m = /[?&]url=([^&]*)/.exec(raw);
      if (m) {
        // Already a proxy URL: take the original target back out of it.
        try { target = decodeURIComponent(m[1]); } catch (e) { target = m[1]; }
      } else {
        target = raw;
        if (thumb && !/\.thumbnail$/.test(target)) target += '.thumbnail';
      }

      if (!isLan()) { return Promise.resolve(api.imageUrl(target, false)); }

      function attempt(n) {
        var viaWs = wsRequest('/img', '?url=' + encodeURIComponent(target), 45000);
        if (!viaWs) { return Promise.reject(new Error('WebSocket 不可用')); }
        return viaWs.then(function (res) {
          if (!res.ok) {
            var httpErr = new Error('封面请求失败：HTTP ' + res.status);
            httpErr.code = 'http';
            httpErr.status = res.status;
            throw httpErr;
          }
          return res.arrayBuffer();
        }).catch(function (err) {
          // A real HTTP error (404 etc.) will not improve by asking again.
          if (err && err.code === 'http') { throw err; }
          if (n >= 3) { throw err; }
          return util.sleep(400 * n).then(function () { return attempt(n + 1); });
        });
      }

      return attempt(1).then(function (buf) {
        var type = 'image/png';
        try {
          var head = new Uint8Array(buf.slice(0, 4));
          if (head[0] === 0xFF && head[1] === 0xD8) { type = 'image/jpeg'; }
          else if (head[0] === 0x89 && head[1] === 0x50) { type = 'image/png'; }
          else if (head[0] === 0x47 && head[1] === 0x49) { type = 'image/gif'; }
          else if (head[0] === 0x52 && head[1] === 0x49) { type = 'image/webp'; }
        } catch (e) { /* keep the default */ }
        return URL.createObjectURL(new Blob([buf], { type: type }));
      }).catch(function (err) {
        // Off-device (or a LAN fork talking to an old B end) the plain URL can
        // still work. On the tablet a private-IP <img> is blocked, so fail
        // explicitly and let the UI retry rather than hiding the real error.
        if (!isLan()) { return api.imageUrl(target, false); }
        throw err;
      });
    },

    fileUrl: function (url) {
      var target = String(url || '');
      if (isLan()) return lanBase() + '/api/file?url=' + encodeURIComponent(target);
      var proxy = proxyBase();
      if (proxy) return proxy + '/api/file?url=' + encodeURIComponent(target);
      return target;
    },

    fetchBinary: function (url, onProgress) {
      var finalUrl = api.fileUrl(url);
      var direct = !isLan() && !proxyBase();
      var attempts = 0;

      function fallback(err) {
        if (err && err.code === 'http') { return Promise.reject(err); }
        return fetchBinaryDirect(finalUrl, direct, onProgress, 600000);
      }

      function viaTunnel() {
        var viaWs = wsRequest('/file', '?url=' + encodeURIComponent(url), 180000, onProgress);
        if (!viaWs) { return fallback(new Error('WebSocket 不可用')); }
        attempts++;
        return viaWs.then(function (res) {
          if (!res.ok) {
            var err = new Error('下载失败：HTTP ' + res.status);
            err.code = 'http';
            throw err;
          }
          return res.arrayBuffer();
        }).then(function (buf) {
          if (onProgress) { onProgress(buf.byteLength, buf.byteLength); }
          return buf;
        }).catch(function (err) {
          if (err && err.code === 'http') { throw err; }
          // The idle timeout in wsTransport is refreshed for every binary
          // chunk, so this only fires after a real stall. Retry twice before
          // giving up - a single dropped tunnel frame must not lose a big zip.
          if (attempts < 3) {
            return util.sleep(700 * attempts).then(viaTunnel);
          }
          return fallback(err);
        });
      }

      return viaTunnel();
    },

    setProxy: function (value) {
      var v = trimBase(value);
      if (v) util.storage.set(PROXY_KEY, v);
      else util.storage.remove(PROXY_KEY);
    },

    getProxy: function () { return util.storage.get(PROXY_KEY, ''); }
  };

  APP.phira = api;
})();
