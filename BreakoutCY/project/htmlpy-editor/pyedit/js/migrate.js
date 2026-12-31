/* migrate.js —— 把 old 版（py_editor / files）的数据复制到 PyEditor/<项目>/
 *
 * 原则：
 *   - 只读旧库，绝不删除 / 修改 / clear / deleteDatabase
 *   - 写入走文件桥共享库（filebridge v1），只创建 PyEditor 下的项目目录
 *   - 同名同内容跳过；同名不同内容自动改名，不覆盖
 */
(function () {
  'use strict';

  var C = window.PyEditCore;
  var Store = window.PyStore;
  var OLD_DB = 'py_editor';
  var OLD_STORE = 'files';
  var ROOT_NAME = 'PyEditor';

  var rows = [];
  var rootFolder = null;
  var running = false;

  var $ = function (s) { return document.querySelector(s); };

  document.addEventListener('DOMContentLoaded', init);

  function log(text, cls) {
    var box = $('#log');
    box.hidden = false;
    var span = document.createElement('span');
    if (cls) span.className = 'l-' + cls;
    span.textContent = text + '\n';
    box.appendChild(span);
    box.scrollTop = box.scrollHeight;
  }

  function reqP(r) {
    return new Promise(function (res, rej) {
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }

  function hasDatabase(name) {
    if (!indexedDB.databases) return Promise.resolve(null);
    return indexedDB.databases().then(function (list) {
      return list.some(function (d) { return d.name === name; });
    }, function () { return null; });
  }

  function openOldDB() {
    return new Promise(function (resolve, reject) {
      var req;
      try { req = indexedDB.open(OLD_DB); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        // 旧库不存在时不建空库（避免污染）：中止升级。
        try { req.transaction.abort(); } catch (e) { /* ignore */ }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('打开旧库失败')); };
      req.onblocked = function () { reject(new Error('旧库被其它页面占用')); };
    });
  }

  async function init() {
    var exists = await hasDatabase(OLD_DB);
    if (exists === false) {
      showEmpty('没有找到旧版数据',
        '没有检测到 py_editor 数据库。如果你之前用的是 old 版编辑器，请确认现在这个页面与它是在同一个浏览器、同一个用户配置下打开的（file:// 同源）。');
      $('#db-state').textContent = '未发现旧库';
      return;
    }

    var db;
    try {
      db = await openOldDB();
    } catch (e) {
      showEmpty('无法读取旧版数据', e.message || String(e));
      $('#db-state').textContent = '旧库不可读';
      return;
    }

    if (!db.objectStoreNames.contains(OLD_STORE)) {
      try { db.close(); } catch (e) { /* ignore */ }
      showEmpty('旧库里没有 files 表',
        '数据库 py_editor 存在，但结构不像 old 版编辑器（缺少 files 表）。为避免误操作，本页不会动它。');
      $('#db-state').textContent = '结构不匹配';
      return;
    }

    var all;
    try {
      var tx = db.transaction(OLD_STORE, 'readonly');
      all = await reqP(tx.objectStore(OLD_STORE).getAll());
    } catch (e) {
      showEmpty('读取旧库失败', e.message || String(e));
      return;
    } finally {
      try { db.close(); } catch (e) { /* ignore */ }
    }

    if (!all || !all.length) {
      showEmpty('旧库里没有文件', '数据库存在，但 files 表是空的，没有需要导入的内容。');
      $('#db-state').textContent = '旧库为空';
      return;
    }

    $('#db-state').textContent = '发现旧库：' + all.length + ' 个文件（只读）';
    buildRows(all);
    $('#pick-card').hidden = false;
    $('#target-card').hidden = false;
    updateCount();
  }

  function showEmpty(title, desc) {
    $('#empty-card').hidden = false;
    $('#empty-title').textContent = title;
    $('#empty-desc').textContent = desc || '';
  }

  function buildRows(records) {
    var tbody = $('#file-rows');
    tbody.textContent = '';
    rows = records.map(function (rec, i) {
      var content = typeof rec.content === 'string' ? rec.content
        : (rec.content == null ? '' : String(rec.content));
      var size = new Blob([content]).size;
      var safe = C.sanitizeName(rec.name || ('file-' + (i + 1) + '.py'), 'untitled.py');
      var row = { rec: rec, content: content, safeName: safe, checked: true };

      var tr = document.createElement('tr');

      var td0 = document.createElement('td');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.addEventListener('change', function () {
        row.checked = cb.checked;
        updateCount();
      });
      td0.appendChild(cb);

      var td1 = document.createElement('td');
      var nm = document.createElement('div');
      nm.className = 'nm';
      nm.textContent = rec.name || safe;
      td1.appendChild(nm);
      if (safe !== (rec.name || safe)) {
        var hint = document.createElement('div');
        hint.className = 'note warn';
        hint.textContent = '含非法字符，导入为：' + safe;
        td1.appendChild(hint);
      }
      if (rec.updatedAt) {
        var dt = document.createElement('div');
        dt.className = 'note';
        dt.textContent = new Date(rec.updatedAt).toLocaleString();
        td1.appendChild(dt);
      }

      var td2 = document.createElement('td');
      td2.className = 'note';
      td2.textContent = C.formatSize(size);

      var td3 = document.createElement('td');
      var prev = document.createElement('div');
      prev.className = 'prev';
      prev.textContent = content.slice(0, 300).replace(/\s+/g, ' ');
      td3.appendChild(prev);

      tr.appendChild(td0); tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3);
      tbody.appendChild(tr);
      return row;
    });
  }

  function updateCount() {
    var n = rows.filter(function (r) { return r.checked; }).length;
    $('#sel-count').textContent = '已选 ' + n + ' / ' + rows.length;
  }

  $('#check-all').addEventListener('change', function () {
    var on = $('#check-all').checked;
    rows.forEach(function (r) { r.checked = on; });
    document.querySelectorAll('#file-rows input[type=checkbox]').forEach(function (cb) { cb.checked = on; });
    updateCount();
  });

  $('#target-name').addEventListener('input', function () {
    var v = C.validateName($('#target-name').value);
    $('#target-path').textContent = ROOT_NAME + '/' + (v.ok ? v.name : '（名称不合法）') + '/';
  });

  $('#import-btn').addEventListener('click', async function () {
    if (running) return;
    var nameCheck = C.validateName($('#target-name').value);
    if (!nameCheck.ok) { toastMsg(nameCheck.msg, true); return; }
    var picked = rows.filter(function (r) { return r.checked; });
    if (!picked.length) { toastMsg('没有选中任何文件', true); return; }

    running = true;
    var btn = $('#import-btn');
    btn.disabled = true;
    $('#log').hidden = false;
    $('#log').textContent = '';
    $('#result').hidden = true;

    var imported = 0;
    var skipped = 0;
    var failed = 0;

    try {
      log('连接文件库…');
      rootFolder = await Store.ensureFolder(Store.ROOT, ROOT_NAME);
      var project = await Store.ensureFolder(rootFolder.id, nameCheck.name);
      log('目标目录：' + ROOT_NAME + '/' + nameCheck.name + '/', 'ok');

      for (var i = 0; i < picked.length; i++) {
        var r = picked[i];
        var label = r.rec.name || r.safeName;
        try {
          var siblings = await Store.list(project.id);
          var same = siblings.filter(function (s) {
            return String(s.name).toLowerCase() === r.safeName.toLowerCase();
          })[0];
          var finalName = r.safeName;

          if (same && same.type === 'file') {
            var existing = Store.blobOf(await Store.get(same.id));
            var text = existing ? await existing.text() : '';
            if (text === r.content) {
              skipped++;
              log('跳过（内容已存在）：' + label, 'warn');
              continue;
            }
            finalName = C.uniqueName(r.safeName, siblings);
          } else if (same) {
            finalName = C.uniqueName(r.safeName, siblings);
          }

          var blob = new Blob([r.content], { type: C.mimeOf(finalName) });
          var node = await Store.addFile(project.id, finalName, blob, {
            mime: C.mimeOf(finalName),
            onConflict: 'fail',
          });
          imported++;
          log('导入：' + label + (node.name !== label ? '  →  ' + node.name : ''), 'ok');
        } catch (e) {
          failed++;
          log('失败：' + label + ' —— ' + (e.message || e), 'err');
        }
      }

      localStorage.setItem('pyedit.lastProject', project.id);
      var msg = '完成：导入 ' + imported + '，跳过 ' + skipped + '，失败 ' + failed + '。';
      log(msg, failed ? 'warn' : 'ok');
      var res = $('#result');
      res.hidden = false;
      res.innerHTML = '';
      var span = document.createElement('span');
      span.className = failed ? 'warn' : 'ok';
      span.textContent = msg + ' ';
      res.appendChild(span);
      var a = document.createElement('a');
      a.className = 'btn primary';
      a.href = 'index.html';
      a.textContent = '打开编辑器查看';
      a.style.marginLeft = '8px';
      res.appendChild(a);

      if (imported + skipped > 0) {
        $('#db-state').textContent = '导入完成（旧库原样保留）';
      }
    } catch (e) {
      log('中断：' + (e.message || e), 'err');
      toastMsg('导入中断：' + (e.message || e), true);
    } finally {
      running = false;
      btn.disabled = false;
    }
  });

  function toastMsg(msg, isErr) {
    var res = $('#result');
    res.hidden = false;
    res.textContent = msg;
    res.className = 'toast-inline ' + (isErr ? 'err' : 'ok');
  }
})();
