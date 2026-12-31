/* ==========================================================================
 * app.js —— A 端界面逻辑
 *
 * 界面只做三件事：
 *   1. 显示与 B 端的连接情况
 *   2. 显示「本机是否被禁止访问 B 的 8021」，以及当前是禁止还是放行
 *   3. 提供「禁止 / 放行」两个就地展开的按钮
 *
 * 不使用任何 confirm() / alert() / 浮层 —— 平板上会「布局了但不绘制」。
 * ========================================================================== */
(function (global) {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    conn: 'idle',
    connDetail: '',
    blocked: null,        // null = 未知；true = 已禁止；false = 放行
    ip: '—',
    port: 8021,
    admin: null,
    lastError: '',
    peers: [],
    busy: false
  };

  /* ---------------- 渲染 ---------------- */
  function render() {
    renderConn();
    renderMain();
    renderPeers();
  }

  function renderConn() {
    var dot = $('connDot');
    dot.className = 'dot ' + (state.conn === 'open' ? 'open'
                             : state.conn === 'connecting' ? 'connecting'
                             : state.conn === 'closed' ? 'closed' : '');
    var label = state.conn === 'open' ? '已连接 B 端'
              : state.conn === 'connecting' ? '正在连接 B 端…'
              : state.conn === 'closed' ? '未连接' : '尚未开始连接';
    $('connText').textContent = label;
    $('connSub').textContent = state.connDetail || '';
  }

  function renderMain() {
    var el = $('bigState');
    var note = $('bigNote');

    if (state.blocked === null) {
      el.className = 'big-state unknown';
      el.textContent = '状态未知';
      note.textContent = '需要先连上 B 端才能读到状态。';
    } else if (state.blocked) {
      el.className = 'big-state blocked';
      el.textContent = '已禁止访问';
      note.textContent = '本机（' + state.ip + '）当前无法访问 B 端的 '
                       + state.port + ' 端口。';
    } else {
      el.className = 'big-state allowed';
      el.textContent = '放行中';
      note.textContent = '本机（' + state.ip + '）当前可以访问 B 端的 '
                       + state.port + ' 端口。';
    }

    $('kvIp').textContent = state.ip;
    $('kvPort').textContent = String(state.port);
    $('kvPerm').textContent = state.admin === null ? '未知'
                            : state.admin ? 'B 端有管理员权限' : 'B 端无管理员权限';

    // 按钮可用性：只有连着、知道自己状态、且不在忙时才能操作
    var connected = state.conn === 'open';
    var canOperate = connected && state.blocked !== null && !state.busy;
    $('btnBlock').disabled = !canOperate || state.blocked === true;
    $('btnUnblock').disabled = !canOperate || state.blocked === false;

    if (state.admin === false) {
      $('kvPerm').textContent = 'B 端无管理员权限（操作会失败）';
    }
  }

  function renderPeers() {
    var box = $('peerList');
    var peers = state.peers || [];
    if (!peers.length) {
      box.innerHTML = '<div class="peer"><span class="k">暂无其他 A 端记录</span></div>';
      return;
    }
    var html = '';
    for (var i = 0; i < peers.length; i++) {
      var p = peers[i];
      var isSelf = p.ip === state.ip;
      html += '<div class="peer">'
            + '<span>' + esc(p.ip) + (isSelf ? ' <span class="conn-sub">（本机）</span>' : '') + '</span>'
            + '<span class="tag ' + (p.blocked ? 'blocked' : 'allowed') + '">'
            + (p.blocked ? '已禁止' : '放行') + '</span>'
            + '</div>';
    }
    box.innerHTML = html;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- 提示 ---------------- */
  var toastTimer = null;
  function toast(msg, kind) {
    var el = $('toast');
    if (!msg) {
      el.style.display = 'none';
      return;
    }
    el.className = 'toast ' + (kind || 'info');
    el.textContent = msg;
    el.style.display = 'block';
    if (toastTimer) global.clearTimeout(toastTimer);
    // 成功/提示类自动消失，错误类留着让人看清
    if (kind !== 'err') {
      toastTimer = global.setTimeout(function () { el.style.display = 'none'; }, 4000);
    }
  }

  /* ---------------- 状态吸收 ---------------- */
  function absorb(res) {
    if (typeof res.blocked === 'boolean') state.blocked = res.blocked;
    if (res.ip) state.ip = res.ip;
    if (typeof res.target_port === 'number') state.port = res.target_port;
    if (typeof res.admin === 'boolean') state.admin = res.admin;
    state.lastError = res.last_error || '';
    if (res.peers) state.peers = res.peers;

    if (state.admin === false) {
      toast('B 端没有以管理员身份运行，禁止/放行操作会失败。请用 start_b.bat 重启。', 'err');
    } else if (state.lastError) {
      toast('B 端上一次操作有问题：' + state.lastError, 'err');
    }
    render();
  }

  /* ---------------- 就地展开的确认条 ---------------- */
  function confirmInline(text, onYes) {
    var box = $('confirm');
    box.innerHTML = '';
    var q = document.createElement('div');
    q.className = 'q';
    q.textContent = text;
    var row = document.createElement('div');
    row.className = 'row';

    var yes = document.createElement('button');
    yes.className = 'success';
    yes.textContent = '确定';
    yes.onclick = function () { hideConfirm(); onYes(); };

    var no = document.createElement('button');
    no.className = 'ghost';
    no.textContent = '取消';
    no.onclick = hideConfirm;

    row.appendChild(yes);
    row.appendChild(no);
    box.appendChild(q);
    box.appendChild(row);
    box.style.display = 'block';
  }

  function hideConfirm() {
    var box = $('confirm');
    box.style.display = 'none';
    box.innerHTML = '';
  }

  /* ---------------- 操作 ---------------- */
  function doAction(kind) {
    state.busy = true;
    render();
    var p = kind === 'block' ? global.API.block() : global.API.unblock();
    p.then(function (res) {
      absorb(res);
      toast(kind === 'block'
        ? '已禁止本机访问 B 端 ' + res.target_port + ' 端口'
        : '已放行本机访问 B 端 ' + res.target_port + ' 端口', 'ok');
    }).catch(function (err) {
      toast(err.message || '操作失败', 'err');
      // 失败后主动拉一次真实状态，避免界面停在错误假设上
      return global.API.status().then(absorb).catch(function () {});
    }).then(function () {
      state.busy = false;
      render();
    });
  }

  function refresh() {
    if (global.API.transport().state !== 'open') {
      toast('尚未连接 B 端，无法刷新。', 'err');
      return;
    }
    global.API.status().then(function (res) {
      absorb(res);
      toast('状态已刷新', 'ok');
    }).catch(function (err) {
      toast(err.message || '刷新失败', 'err');
    });
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    var t = global.API.init();
    t.onStateChange = function (s, detail) {
      state.conn = s;
      state.connDetail = detail || '';
      if (s !== 'open') {
        state.blocked = null;      // 断开后状态不再可信
        state.admin = null;
      }
      render();
    };
    t.onEvent = function (kind, res) {
      if (kind === 'status' && res && res.ok) absorb(res);
    };

    $('btnBlock').onclick = function () {
      confirmInline('确定要禁止本机（' + state.ip + '）访问 B 端 '
                    + state.port + ' 端口吗？', function () { doAction('block'); });
    };
    $('btnUnblock').onclick = function () {
      confirmInline('确定要放行本机（' + state.ip + '）访问 B 端 '
                    + state.port + ' 端口吗？', function () { doAction('unblock'); });
    };
    $('btnRefresh').onclick = refresh;

    // 地址设置：B 端换 IP 或首次使用时手工填
    var input = $('wsHost');
    try {
      input.value = global.localStorage.getItem('ab8021.wsUrl') || '192.168.40.90';
    } catch (e) {
      input.value = '192.168.40.90';
    }
    $('btnApplyHost').onclick = function () {
      var v = (input.value || '').trim();
      if (!v) { toast('请填写 B 端地址', 'err'); return; }
      t.setHost(v);
      try { global.localStorage.setItem('ab8021.wsUrl', v); } catch (e) {}
      toast('已保存地址，正在重连…', 'info');
      t.close();
      global.setTimeout(function () { t.connect(); }, 200);
    };

    render();
    t.connect();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
