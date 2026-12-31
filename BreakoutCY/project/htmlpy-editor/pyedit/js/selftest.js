/* selftest.js —— 在真机上确认关键能力（Skulpt 版）
 *
 * 编辑器现在用的是 Skulpt（纯 JS，1MB 脚本），不再需要 wasm / fetch / 动态 import。
 * 真正需要确认的只有两件事：
 *   1) 文件桥（IndexedDB）能读写；
 *   2) 普通 <script> 能加载本地 vendor/skulpt/*.js（这是运行时的唯一通道）。
 * 其它检测项只作参考。
 */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };

  function env() {
    var dl = $('#env');
    var m = /(?:Chrome|Chromium)\/(\d+)/.exec(navigator.userAgent || '');
    var rows = [
      ['协议', location.protocol],
      ['页面地址', decodeURIComponent(location.href)],
      ['源（origin）', location.origin || '（file:// 下通常为 "null"）'],
      ['浏览器', navigator.userAgent],
      ['内核版本', m ? 'Chromium ' + m[1] : '（未识别）'],
      ['屏幕', window.screen.width + ' × ' + window.screen.height + ' @' + (window.devicePixelRatio || 1) + 'x'],
      ['IndexedDB', typeof indexedDB === 'undefined' ? '不可用' : '可用'],
      ['Python 内核', 'Skulpt 1.2.0（纯 JavaScript，无 wasm）'],
    ];
    rows.forEach(function (r) {
      var dt = document.createElement('dt');
      dt.textContent = r[0];
      var dd = document.createElement('dd');
      dd.textContent = r[1];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
  }

  function add(name, status, detail) {
    var list = $('#checks');
    var box = document.createElement('div');
    box.className = 'check';
    var chip = document.createElement('span');
    chip.className = 'chip ' + status;
    chip.textContent = status === 'pass' ? '通过' : status === 'fail' ? '失败' : '注意';
    var body = document.createElement('div');
    body.className = 'body';
    var nm = document.createElement('div');
    nm.className = 'name';
    nm.textContent = name;
    var de = document.createElement('div');
    de.className = 'detail';
    de.textContent = detail || '';
    body.appendChild(nm);
    body.appendChild(de);
    box.appendChild(chip);
    box.appendChild(body);
    list.appendChild(box);
  }

  function xhrBytes(url) {
    return new Promise(function (resolve) {
      var x = new XMLHttpRequest();
      try { x.open('GET', url, true); x.responseType = 'arraybuffer'; }
      catch (e) { resolve({ ok: false, msg: 'XHR 无法打开：' + e.message }); return; }
      x.onload = function () {
        var ok = (x.status === 0 || (x.status >= 200 && x.status < 300));
        var n = x.response ? x.response.byteLength : 0;
        resolve(n > 0 && ok ? { ok: true, status: x.status, bytes: n }
          : { ok: false, msg: '状态 ' + x.status + '，字节 ' + n });
      };
      x.onerror = function () { resolve({ ok: false, msg: 'onerror（被浏览器拦截或文件不存在）' }); };
      try { x.send(); } catch (e) { resolve({ ok: false, msg: 'send 抛错：' + e.message }); }
    });
  }

  async function run() {
    env();
    var checks = {};

    /* 1. 文件库 */
    var dbs = null;
    try { dbs = indexedDB.databases ? await indexedDB.databases() : null; } catch (e) { dbs = null; }
    var hasFB = dbs ? dbs.some(function (d) { return d.name === 'filebridge'; }) : null;
    if (hasFB === true) {
      try {
        var list = await window.PyStore.list('root');
        checks.filebridge = true;
        add('文件库 filebridge（共享库）', 'pass', '可读；本机文件根目录 ' + list.length + ' 个条目。');
      } catch (e) {
        checks.filebridge = false;
        add('文件库 filebridge（共享库）', 'fail', '库存在但读不了：' + (e.message || e));
      }
    } else if (hasFB === false) {
      checks.filebridge = false;
      add('文件库 filebridge（共享库）', 'warn',
        '还没有 filebridge 库（第一次打开编辑器时会自动创建；也可以先打开一次「文件桥」）。');
    } else {
      checks.filebridge = null;
      add('文件库 filebridge（共享库）', 'warn', '浏览器不支持 indexedDB.databases()，无法预先确认。');
    }

    /* 2. 普通 script（唯一必需通道） */
    var scriptOk = await new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = 'js/_probe.js?t=' + Date.now();
      s.onload = function () { resolve(true); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
    checks.script = scriptOk;
    add('普通 <script> 加载本地文件', scriptOk ? 'pass' : 'fail',
      scriptOk ? '可用（PyEdit 的 Python 内核就靠这个通道加载）。'
        : '连 <script> 都加载不了：页面文件可能不完整，或浏览器阻止了本地脚本。');

    /* 3. 运行时脚本能否读到（参考项：script 能加载就够了） */
    var sk = await xhrBytes('vendor/skulpt/skulpt.min.js');
    add('XHR 读 vendor/skulpt（参考）', sk.ok ? 'pass' : 'warn',
      sk.ok ? '可用（' + Math.round(sk.bytes / 1024) + ' KB）。不影响运行。'
        : '被拦：' + sk.msg + '\n不影响运行：Skulpt 用 <script> 加载。');

    /* 4. 结论 */
    var v = $('#verdict');
    v.hidden = false;
    v.innerHTML = '';
    var p = document.createElement('div');
    if (checks.script) {
      v.className = 'verdict good';
      p.innerHTML = '<b>结论：这台设备可以正常运行编辑器。</b> ' +
        'Python 内核是纯 JS 的 Skulpt（约 1MB），<code>&lt;script&gt;</code> 能加载就没问题。' +
        '请再点下面的「加载运行时并运行测试」做最终确认。';
    } else {
      v.className = 'verdict bad';
      p.innerHTML = '<b>结论：浏览器拦住了本地脚本。</b> ' +
        '这种情况连编辑器自己的 js 都加载不了，请确认文件是否完整拷贝、是否被安全软件拦截。';
    }
    v.appendChild(p);
  }

  /* ---------------- 实测 ---------------- */

  function pyOut(text, cls) {
    var pre = $('#py-out');
    pre.hidden = false;
    var s = document.createElement('span');
    if (cls) s.className = 'l-' + cls;
    s.textContent = text;
    pre.appendChild(s);
    pre.scrollTop = pre.scrollHeight;
  }

  $('#test-py').addEventListener('click', async function () {
    var btn = $('#test-py');
    btn.disabled = true;
    btn.textContent = '加载中…';
    var t0 = Date.now();
    pyOut('开始加载 Skulpt…\n');
    window.PyRuntime.configure({
      onStatus: function (s) { pyOut('[状态] ' + s + '\n', 'dim'); },
      onOut: function (s) { pyOut(s); },
      onErr: function (s) { pyOut(s, 'err'); },
    });
    try {
      await window.PyRuntime.load();
      pyOut('\n运行时加载完成，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒\n', 'ok');
      pyOut('--- 单行执行 ---\n');
      await window.PyRuntime.feed('print("6 * 7 =", 6 * 7)');
      pyOut('\n--- 多文件项目（main.py import helpers.py）---\n');
      var files = [
        { path: 'main.py', type: 'file', text: 'from helpers import triple\nprint("hello from main.py")\nprint("6 * 7 =", 6 * 7)\nprint("triple(14) =", triple(14))\n' },
        { path: 'helpers.py', type: 'file', text: 'def triple(n):\n    return n * 3\n' },
      ];
      var r = await window.PyRuntime.runFile(files, 'main.py');
      pyOut('\n[运行链路通过，' + r.ms + ' ms]\n', 'ok');
      btn.textContent = '再测一次';
    } catch (e) {
      pyOut('\n[失败] ' + ((e && e.message) ? e.message : e) + '\n', 'err');
      btn.textContent = '重试';
    } finally {
      btn.disabled = false;
    }
  });

  $('#rerun').addEventListener('click', function () { location.reload(); });

  run();
})();
