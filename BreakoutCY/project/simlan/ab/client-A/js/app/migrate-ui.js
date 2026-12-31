/* global APP */
(function () {
  'use strict';

  var util = APP.util;
  var state = {
    records: [],
    busy: false,
    migrationDone: false,
    deleted: false
  };

  function el(id) { return document.getElementById(id); }

  function setStatus(text, kind) {
    var node = el('migrate-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'migrate-status' + (kind ? ' ' + kind : '');
  }

  function setProgress(done, total) {
    var box = el('migrate-progress');
    var bar = box && box.querySelector('i');
    if (!box || !bar) return;
    box.classList.toggle('hidden', !total);
    bar.style.width = total ? Math.round(done / total * 100) + '%' : '0';
  }

  function setBusy(busy) {
    state.busy = !!busy;
    var start = el('migrate-start');
    var rescan = el('migrate-rescan');
    var del = el('migrate-delete');
    if (start) {
      start.disabled = state.busy || !state.records.length;
      start.classList.toggle('disabled', start.disabled);
    }
    if (rescan) {
      rescan.disabled = state.busy;
      rescan.classList.toggle('disabled', rescan.disabled);
    }
    if (del) {
      del.disabled = state.busy || !state.migrationDone;
      del.classList.toggle('disabled', del.disabled);
    }
  }

  function rowBadge(index) {
    var rows = util.$$('.migrate-row');
    for (var i = 0; i < rows.length; i++) {
      if (Number(rows[i].getAttribute('data-index')) === index) return rows[i].querySelector('.migrate-badge');
    }
    return null;
  }

  function badge(index, text, kind) {
    var node = rowBadge(index);
    if (!node) return;
    node.textContent = text;
    node.className = 'migrate-badge' + (kind ? ' ' + kind : '');
  }

  function render(records) {
    var list = el('migrate-list');
    var count = el('migrate-old-count');
    if (count) count.textContent = records.length ? '（' + records.length + ' 首）' : '';
    if (!list) return;
    list.innerHTML = '';
    if (!records.length) {
      list.appendChild(util.el('div', {
        class: 'migrate-empty',
        text: state.deleted ? '旧曲库已删除。' : '旧曲库里没有曲谱。'
      }));
      return;
    }
    records.forEach(function (rec, index) {
      var row = util.el('div', { class: 'migrate-row', 'data-index': String(index) });
      var main = util.el('div', { class: 'migrate-row-main' });
      main.appendChild(util.el('div', {
        class: 'migrate-row-name',
        text: rec.name || '未命名曲谱'
      }));
      var pieces = [
        rec.source === 'phira' ? 'Phira #' + rec.phiraId : '本地导入',
        rec.files && rec.files.length ? rec.files.length + ' 个文件' : (rec.manifest ? rec.manifest.length + ' 个文件' : ''),
        util.fmtBytes(rec.bytes),
        util.fmtDate(rec.createdAt)
      ].filter(Boolean);
      main.appendChild(util.el('div', {
        class: 'migrate-row-sub',
        text: pieces.join(' · ') + ' · ' + rec.id
      }));
      row.appendChild(main);
      row.appendChild(util.el('span', { class: 'migrate-badge', text: '待迁移' }));
      list.appendChild(row);
    });
  }

  function zipName(rec) {
    var base = String(rec.name || 'chart').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'chart';
    if (rec.source === 'phira' && rec.phiraId) return 'phira-' + rec.phiraId + '-' + base + '.zip';
    return base + '.zip';
  }

  function scan() {
    if (state.busy) return Promise.resolve();
    state.deleted = false;
    state.migrationDone = false;
    state.records = [];
    state.busy = true;
    render([]);
    var list = el('migrate-list');
    if (list) list.innerHTML = '<div class="migrate-empty">扫描中…</div>';
    var confirm = el('migrate-delete-confirm');
    if (confirm) confirm.classList.add('hidden');
    setBusy(true); // mark scan in progress without treating it as migration
    setStatus('正在扫描旧曲库 sim-phi-phira…', 'busy');
    setProgress(0, 0);

    return APP.idb.list().then(function (records) {
      state.records = records;
      state.migrationDone = records.length === 0;
      state.busy = false;
      render(records);
      setBusy(false);
      if (!records.length) {
        setStatus('旧曲库是空的，无需迁移；如需清理，可直接删除旧曲库数据库。', 'ok');
      } else {
        setStatus('扫描到 ' + records.length + ' 首旧曲谱。点击“开始迁移”，只会在全部成功后启用删除。', '');
      }
    }).catch(function (err) {
      state.records = [];
      state.migrationDone = false;
      state.busy = false;
      if (list) list.innerHTML = '<div class="migrate-empty">扫描失败：' + util.esc(err.message || String(err)) + '</div>';
      setBusy(false);
      setStatus('读取旧曲库失败：' + (err.message || err), 'err');
    });
  }

  async function migrate() {
    if (state.busy || !state.records.length) return;
    state.busy = true;
    state.migrationDone = false;
    setBusy(true);
    var confirm = el('migrate-delete-confirm');
    if (confirm) confirm.classList.add('hidden');
    var records = state.records.slice();
    var migrated = 0, existed = 0, failed = 0;
    setProgress(0, records.length);
    setStatus('准备迁移 ' + records.length + ' 首曲谱…', 'busy');

    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      setStatus('迁移 ' + (i + 1) + ' / ' + records.length + '：' + (rec.name || rec.id), 'busy');
      badge(i, '读取旧数据…', 'busy');
      try {
        var full = await APP.idb.hydrate(rec);
        if (!full || !Array.isArray(full.files) || !full.files.length) {
          throw new Error('旧记录没有可导出的曲谱文件');
        }
        badge(i, '重新打包 zip…', 'busy');
        var zipBlob = await APP.zipExport.fromRecord(full);
        badge(i, '写入文件桥…', 'busy');
        var info = await APP.filebridge.saveZip(zipName(rec), zipBlob);
        if (!info || Number(info.size) !== zipBlob.size) {
          throw new Error('文件桥返回的大小与生成的 zip 不一致');
        }
        if (info.existed) existed++; else migrated++;
        badge(i, info.existed ? '已存在' : '已迁移', 'ok');
      } catch (err) {
        failed++;
        badge(i, '失败', 'err');
        var sub = rowBadge(i);
        if (sub && sub.parentNode) {
          var detail = util.el('div', { class: 'migrate-row-sub', text: '失败原因：' + (err.message || err) });
          sub.parentNode.appendChild(detail);
        }
        console.warn('[migrate] ' + rec.id + ': ' + (err.message || err));
      }
      setProgress(i + 1, records.length);
      await util.sleep(0);
    }

    state.migrationDone = failed === 0;
    state.busy = false;
    setBusy(false);
    if (state.migrationDone) {
      setStatus('迁移完成：新保存 ' + migrated + ' 首，复用已有 ' + existed + ' 首。' +
        '现在可以选择“删除旧曲库”。图文件桥的 sim-phi-charts 已包含全部曲谱。', 'ok');
    } else {
      setStatus('迁移结束：成功 ' + migrated + ' 首，复用 ' + existed + ' 首，失败 ' + failed +
        ' 首。只要有失败项，就保持旧曲库不删除；可修正后重新扫描再迁移。', 'err');
    }
  }

  function askDelete() {
    if (!state.migrationDone || state.busy) return;
    var box = el('migrate-delete-confirm');
    if (box) box.classList.remove('hidden');
    setStatus('请确认是否删除旧曲库数据库；此操作只影响 sim-phi-phira，不影响文件桥。', '');
  }

  function cancelDelete() {
    var box = el('migrate-delete-confirm');
    if (box) box.classList.add('hidden');
  }

  function deleteOldDatabase() {
    if (!state.migrationDone || state.busy) return Promise.resolve();
    cancelDelete();
    state.busy = true;
    setBusy(true);
    setStatus('正在删除旧曲库数据库 sim-phi-phira…', 'busy');
    return APP.idb.close().then(function () {
      return new Promise(function (resolve, reject) {
        var req;
        try {
          req = indexedDB.deleteDatabase(APP.idb.DB_NAME);
        } catch (e) { reject(e); return; }
        req.onsuccess = function () { resolve(); };
        req.onerror = function () { reject(req.error || new Error('删除旧曲库失败')); };
        req.onblocked = function () {
          reject(new Error('删除被其它页面阻止：请关闭仍开着曲谱应用的标签页后重试'));
        };
      });
    }).then(function () {
      try { localStorage.removeItem('spp.lastRecord'); } catch (e) { /* ignore */ }
      state.records = [];
      state.migrationDone = false;
      state.deleted = true;
      state.busy = false;
      render([]);
      setProgress(0, 0);
      setBusy(false);
      setStatus('旧曲库已删除。文件桥的 root/sim-phi-charts 未受影响，可返回曲谱应用继续使用。', 'ok');
    }).catch(function (err) {
      state.busy = false;
      setBusy(false);
      setStatus('未删除旧曲库：' + (err.message || err), 'err');
    });
  }

  function init() {
    var rescan = el('migrate-rescan');
    var start = el('migrate-start');
    var del = el('migrate-delete');
    var yes = el('migrate-delete-yes');
    var no = el('migrate-delete-no');
    if (rescan) rescan.addEventListener('click', scan);
    if (start) start.addEventListener('click', function () { migrate(); });
    if (del) del.addEventListener('click', askDelete);
    if (yes) yes.addEventListener('click', function () { deleteOldDatabase(); });
    if (no) no.addEventListener('click', cancelDelete);
    scan();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
