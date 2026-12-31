/* ==========================================================================
 * api.js —— A 端业务接口（所有网络调用集中在这里）
 *
 * 上层（app.js）只调这里的方法，不直接碰 WebSocket。
 * 好处：隧道出问题、或将来换通道时，只需要改这一个文件。
 * ========================================================================== */
(function (global) {
  'use strict';

  var transport = null;

  var API = {
    /** 拿到传输层实例（app.js 用来注册状态回调） */
    transport: function () { return transport; },

    init: function (opts) {
      transport = new global.WSTransport(opts || {});
      return transport;
    },

    /**
     * 统一应答处理：B 端约定 {ok:true,...} / {ok:false,error:"..."}。
     * 失败时抛出带中文原因的错误，交由 UI 就地显示。
     */
    _unwrap: function (res) {
      if (!res || typeof res !== 'object') {
        throw new Error('B 端返回了无法识别的数据');
      }
      if (res.ok === false) {
        throw new Error(res.error || 'B 端拒绝了该操作');
      }
      return res;
    },

    status: function () {
      return transport.request('status').then(API._unwrap);
    },

    block: function () {
      return transport.request('block').then(API._unwrap);
    },

    unblock: function () {
      return transport.request('unblock').then(API._unwrap);
    },

    list: function () {
      return transport.request('list').then(API._unwrap);
    },

    hello: function () {
      return transport.request('hello').then(API._unwrap);
    }
  };

  global.API = API;
})(window);
