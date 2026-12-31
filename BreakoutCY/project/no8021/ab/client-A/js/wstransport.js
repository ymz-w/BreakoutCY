/* ==========================================================================
 * wstransport.js —— A 端 WebSocket 传输层（可复用）
 *
 * 为什么只有这一条通道：A 端是 Chrome + file:// 页面，
 *   fetch / XHR / <img> 打到私有 IP 一律被拦（请求根本不发出）；
 *   只有 ws:// 可靠。所以 B 端的一切能力都从这条链路上走。
 *
 * 本模块负责：连接、自动重连、请求/应答按 id 配对、超时。
 * 业务语义不在这里，见 api.js。
 * ========================================================================== */
(function (global) {
  'use strict';

  var DEFAULTS = {
    // B 端地址：默认取「本页所在主机」，file:// 下取不到，故留可配置项
    host: null,
    port: 8120,
    path: '/',
    // 重连退避（毫秒），逐级放大，封顶 5s
    backoff: [500, 1000, 2000, 3000, 5000],
    // 单条请求超时
    requestTimeout: 15000,
    // 心跳间隔：A 端每 20s 发一次 ping，兼作「保持 status 新鲜」
    heartbeat: 20000
  };

  var WS_URL_STORAGE_KEY = 'ab8021.wsUrl';

  function WSTransport(opts) {
    opts = opts || {};
    this.opts = {
      host: opts.host || DEFAULTS.host,
      port: opts.port || DEFAULTS.port,
      path: opts.path || DEFAULTS.path,
      backoff: opts.backoff || DEFAULTS.backoff,
      requestTimeout: opts.requestTimeout || DEFAULTS.requestTimeout,
      heartbeat: opts.heartbeat || DEFAULTS.heartbeat
    };
    this.sock = null;
    this.state = 'idle';      // idle | connecting | open | closed
    this._seq = 0;
    this._pending = {};       // id -> {resolve, reject, timer}
    this._attempt = 0;
    this._manualClose = false;
    this._hbTimer = null;
    this._reconnectTimer = null;

    // 事件回调（由 app.js 注册）
    this.onStateChange = null;
    this.onEvent = null;      // B 端主动推送（本项目暂未用到，留扩展位）
  }

  /* ---------------- 地址 ---------------- */
  WSTransport.prototype.getUrl = function () {
    var host = this.opts.host;
    if (!host) {
      // file:// 打开时 location.hostname 为空，退回保存过的地址
      try {
        host = global.localStorage.getItem(WS_URL_STORAGE_KEY) || '';
      } catch (e) {
        host = '';
      }
    }
    if (!host) host = '192.168.40.90';   // AB架构说明.md 里 B 端固定地址
    if (host.indexOf('ws://') === 0 || host.indexOf('wss://') === 0) return host;
    return 'ws://' + host + ':' + this.opts.port + this.opts.path;
  };

  WSTransport.prototype.setHost = function (host) {
    this.opts.host = host;
    try {
      global.localStorage.setItem(WS_URL_STORAGE_KEY, host);
    } catch (e) { /* 隐私模式下可能失败，忽略 */ }
  };

  /* ---------------- 状态 ---------------- */
  WSTransport.prototype._setState = function (s, detail) {
    if (this.state === s) return;
    this.state = s;
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(s, detail || '');
    }
  };

  /* ---------------- 连接 ---------------- */
  WSTransport.prototype.connect = function () {
    var self = this;
    if (this.state === 'connecting' || this.state === 'open') return;
    this._manualClose = false;
    this._setState('connecting');

    var url;
    try {
      url = this.getUrl();
    } catch (e) {
      this._setState('closed', '地址无效');
      return;
    }

    var sock;
    try {
      sock = new WebSocket(url);
    } catch (e) {
      // 地址非法时构造就会抛
      this._setState('closed', '地址无效：' + url);
      this._scheduleReconnect();
      return;
    }
    this.sock = sock;

    sock.onopen = function () {
      self._attempt = 0;
      self._setState('open', url);
      self._startHeartbeat();
      // 一连上就问一次状态，让界面立刻反映现实
      self.request('status').then(function (res) {
        if (typeof self.onEvent === 'function') self.onEvent('status', res);
      }).catch(function () { /* 忽略：open 之后紧接着的首次查询失败不致命 */ });
    };

    sock.onmessage = function (ev) {
      var msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      if (msg && typeof msg.id !== 'undefined' && msg.id !== null
          && self._pending[msg.id]) {
        var p = self._pending[msg.id];
        delete self._pending[msg.id];
        if (p.timer) global.clearTimeout(p.timer);
        p.resolve(msg);
      } else if (typeof self.onEvent === 'function') {
        self.onEvent('push', msg);
      }
    };

    sock.onerror = function () {
      // onerror 之后必然跟 onclose，重连逻辑统一放 onclose，这里只记状态
      self._setState('closed', '连接出错');
    };

    sock.onclose = function (ev) {
      self._stopHeartbeat();
      self.sock = null;
      self._failAllPending('连接已断开');
      var why = '已断开';
      if (ev && ev.code === 1006) why = '无法连接（B 端没起？地址不对？不在同一局域网？）';
      else if (ev && ev.code) why = '已断开（code ' + ev.code + '）';
      self._setState('closed', why);
      if (!self._manualClose) self._scheduleReconnect();
    };
  };

  WSTransport.prototype._scheduleReconnect = function () {
    var self = this;
    if (this._reconnectTimer) return;
    var list = this.opts.backoff;
    var delay = list[Math.min(this._attempt, list.length - 1)];
    this._attempt += 1;
    this._reconnectTimer = global.setTimeout(function () {
      self._reconnectTimer = null;
      self.connect();
    }, delay);
  };

  WSTransport.prototype.close = function () {
    this._manualClose = true;
    this._stopHeartbeat();
    if (this._reconnectTimer) {
      global.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.sock) {
      try { this.sock.close(); } catch (e) { /* ignore */ }
    }
    this.sock = null;
    this._setState('closed', '已手动断开');
  };

  /* ---------------- 心跳 ---------------- */
  WSTransport.prototype._startHeartbeat = function () {
    var self = this;
    this._stopHeartbeat();
    if (!this.opts.heartbeat) return;
    this._hbTimer = global.setInterval(function () {
      if (self.state !== 'open') return;
      self.request('status').then(function (res) {
        if (typeof self.onEvent === 'function') self.onEvent('status', res);
      }).catch(function () { /* 下一轮再说 */ });
    }, this.opts.heartbeat);
  };

  WSTransport.prototype._stopHeartbeat = function () {
    if (this._hbTimer) {
      global.clearInterval(this._hbTimer);
      this._hbTimer = null;
    }
  };

  /* ---------------- 请求 ---------------- */
  WSTransport.prototype.request = function (cmd, extra) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (self.state !== 'open' || !self.sock) {
        reject(new Error('尚未连接到 B 端'));
        return;
      }
      var id = ++self._seq;
      var payload = { id: id, cmd: cmd };
      if (extra) {
        for (var k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
        }
      }
      var timer = global.setTimeout(function () {
        if (self._pending[id]) {
          delete self._pending[id];
          reject(new Error('请求超时（' + cmd + '）'));
        }
      }, self.opts.requestTimeout);

      self._pending[id] = { resolve: resolve, reject: reject, timer: timer };
      try {
        self.sock.send(JSON.stringify(payload));
      } catch (e) {
        delete self._pending[id];
        global.clearTimeout(timer);
        reject(new Error('发送失败：' + e.message));
      }
    });
  };

  WSTransport.prototype._failAllPending = function (reason) {
    for (var id in this._pending) {
      if (!Object.prototype.hasOwnProperty.call(this._pending, id)) continue;
      var p = this._pending[id];
      if (p.timer) global.clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this._pending = {};
  };

  global.WSTransport = WSTransport;
})(window);
