/* global APP, hook */
(function () {
  'use strict';

  var util = APP.util;
  var state = {
    page: 1,
    order: '-updated',
    search: '',
    count: 0,
    items: [],
    loading: false,
    loadedOnce: false,
    detail: null,
    busy: false,
    hasMore: false
  };

  function el(id) { return document.getElementById(id); }

  function savedIds() {
    return APP.state.savedIds || (APP.state.savedIds = {});
  }

  function isSaved(id) { return !!savedIds()[id]; }

  function refreshSaved() {
    return APP.idb.keys().then(function (keys) {
      var map = {};
      keys.forEach(function (k) { map[k] = true; });
      APP.state.savedIds = map;
      return map;
    }).catch(function () { return {}; });
  }

  /*
   * Covers are fetched over the WebSocket tunnel and shown from a blob: URL.
   * A direct <img src="http://192.168.x.x/..."> is an HTTP request to a private
   * address and is blocked on the tablet just like fetch is.
   *
   * Do NOT wait for IntersectionObserver here. On the tablet the observer could
   * miss cards after the LAN gate swapped from display:none to block, so a
   * cover only started loading after the card was tapped. Instead every card
   * enqueues its cover immediately; a small concurrency limit keeps the
   * single-connection tunnel responsive while still prefetching the whole page.
   */
  var coverCache = {};
  var coverQueue = [];
  var coverActive = 0;
  var COVER_CONCURRENCY = 4;

  function markCoverError(img) {
    if (!img) return;
    img.style.display = 'none';
    var thumb = img.parentNode;
    if (thumb && !thumb.querySelector('.ph')) {
      thumb.appendChild(util.el('div', { class: 'ph', text: 'φ' }));
    }
  }

  function coverFetch(task) {
    var src = task.src;
    if (coverCache[src]) return Promise.resolve(coverCache[src]);
    return APP.phira.imageBlobUrl(src, false).then(function (url) {
      if (!url) throw new Error('封面地址为空');
      coverCache[src] = url;
      return url;
    }).catch(function (err) {
      if (task.attempt >= 2) throw err;
      task.attempt++;
      return util.sleep(450 * task.attempt).then(function () { return coverFetch(task); });
    });
  }

  function pumpCovers() {
    while (coverActive < COVER_CONCURRENCY && coverQueue.length) {
      var task = coverQueue.shift();
      coverActive++;
      (function (t) {
        coverFetch(t).then(function (url) {
          if (t.img._coverSrc !== t.src) return;
          t.img.style.display = '';
          t.img.src = url;
        }).catch(function () {
          if (t.img._coverSrc === t.src) markCoverError(t.img);
        }).then(function () {
          coverActive--;
          pumpCovers();
        });
      })(task);
    }
  }

  function loadCover(img, src) {
    if (!img) return;
    if (!src) { markCoverError(img); return; }
    img._coverSrc = src;
    if (!APP.phira.imageBlobUrl) { img.src = src; return; }
    if (coverCache[src]) {
      img.style.display = '';
      img.src = coverCache[src];
      return;
    }
    coverQueue.push({ img: img, src: src, attempt: 0 });
    pumpCovers();
  }

  function lazyImage(src) {
    var img = util.el('img', { alt: '', decoding: 'async' });
    img.addEventListener('load', function () { img.classList.add('loaded'); });
    img.addEventListener('error', function () { markCoverError(img); });
    loadCover(img, src);
    return img;
  }

  /* --------------------------------- list --------------------------------- */
  function setStatus(text) {
    var node = el('phira-status');
    if (node) node.textContent = text || '';
  }

  function updateMeta() {
    // One statistic line only. Previously "共 N 首曲谱" and "已显示 X / N"
    // were rendered at the same time, which looked like two conflicting
    // counts (especially after downloads). The pagination state is now folded
    // into the single total line.
    var shown = state.items.length;
    var total = el('phira-total');
    if (total) {
      if (!state.count) {
        total.textContent = state.loadedOnce ? '没有找到曲谱' : '';
      } else if (shown && shown < state.count) {
        total.textContent = '共 ' + state.count + ' 首曲谱 · 已显示 ' + shown + ' 首';
      } else {
        total.textContent = '共 ' + state.count + ' 首曲谱';
      }
    }
    var pageinfo = el('phira-pageinfo');
    if (pageinfo) pageinfo.textContent = '';
    var more = el('phira-more');
    if (more) {
      more.classList.toggle('hidden', !state.count || !state.hasMore);
      more.disabled = state.loading;
      more.textContent = state.loading ? '加载中…' : '加载更多';
    }
  }

  function makeCard(item) {
    var card = util.el('div', { class: 'chart-card', 'data-id': item.id });
    var thumb = util.el('div', { class: 'thumb' });
    thumb.appendChild(lazyImage(APP.phira.imageUrl(item.illustration, true)));
    if (item.level) thumb.appendChild(util.el('span', { class: 'lvl', text: item.level }));
    if (isSaved('phira:' + item.id)) thumb.appendChild(util.el('span', { class: 'saved', text: '已保存' }));

    var body = util.el('div', { class: 'body' });
    body.appendChild(util.el('div', { class: 'name', text: item.name || '未命名' }));
    body.appendChild(util.el('div', {
      class: 'sub',
      text: item.charter ? '谱师 · ' + item.charter : (item.composer || '')
    }));
    var meta = util.el('div', { class: 'meta' });
    meta.appendChild(util.el('span', { class: 'star', text: '★ ' + (item.rating ? Number(item.rating).toFixed(2) : '—') }));
    meta.appendChild(util.el('span', { class: 'spacer' }));
    if (item.ranked) meta.appendChild(util.el('span', { class: 'badge gold', text: 'Ranked' }));
    body.appendChild(meta);

    card.appendChild(thumb);
    card.appendChild(body);
    card.addEventListener('click', function () { openDetail(item.id); });
    return card;
  }

  function renderItems(items, append) {
    var grid = el('phira-grid');
    if (!grid) return;
    if (!append) grid.innerHTML = '';
    if (!state.items.length) {
      grid.appendChild(util.el('div', {
        class: 'empty',
        html: '<div class="empty-icon">φ</div><strong>没有匹配的曲谱</strong><span>换个关键词试试，或清空搜索条件</span>'
      }));
      return;
    }
    items.forEach(function (item) { grid.appendChild(makeCard(item)); });
  }

  function syncSavedBadges() {
    var cards = util.$$('#phira-grid .chart-card');
    cards.forEach(function (card) {
      var id = card.getAttribute('data-id');
      var saved = isSaved('phira:' + id);
      var badge = card.querySelector('.saved');
      if (saved && !badge) {
        var thumb = card.querySelector('.thumb');
        if (thumb) thumb.appendChild(util.el('span', { class: 'saved', text: '已保存' }));
      } else if (!saved && badge) {
        badge.parentNode.removeChild(badge);
      }
    });
  }

  function loadPage(page, append) {
    if (state.loading) return;
    if (APP.phira.isLan() && APP.lan && !APP.lan.ready()) {
      APP.lan.showGate();
      return;
    }
    state.loading = true;
    updateMeta();
    setStatus(append ? '加载更多…' : '加载中…');

    APP.phira.list({
      page: page,
      pageNum: APP.config.pageSize,
      order: state.order,
      search: state.search
    }).then(function (json) {
      var results = json.results || [];
      state.count = Number(json.count) || 0;
      state.page = page;
      state.items = append ? state.items.concat(results) : results;
      state.hasMore = state.items.length < state.count && results.length > 0;
      state.loadedOnce = true;
      renderItems(results, append);
      updateMeta();
      setStatus('');
    }).catch(function (err) {
      setStatus('');
      if (!append) {
        state.items = [];
        state.hasMore = false;
        var grid = el('phira-grid');
        if (grid) {
          grid.innerHTML = '';
          var box = util.el('div', {
            class: 'empty',
            html: '<div class="empty-icon">!</div><strong>曲库加载失败</strong><span>' +
              util.esc(err.message || '网络错误') + '</span>'
          });
          var retry = util.el('button', { class: 'btn', text: '重试' });
          retry.addEventListener('click', function () { loadPage(1, false); });
          box.appendChild(retry);
          grid.appendChild(box);
        }
      }
      updateMeta();
      util.toast(err.message || '曲库加载失败', 'err');
    }).then(function () {
      state.loading = false;
      updateMeta();
    });
  }

  function reload() {
    state.page = 1;
    state.items = [];
    state.hasMore = false;
    loadPage(1, false);
  }

  function loadMore() {
    if (state.loading || !state.hasMore) return;
    loadPage(state.page + 1, true);
  }

  /* -------------------------------- detail -------------------------------- */
  function showBrowse() {
    state.detail = null;
    var browse = el('phira-browse');
    var detail = el('phira-detail');
    if (browse) browse.classList.remove('hidden');
    if (detail) { detail.classList.add('hidden'); detail.innerHTML = ''; }
    if (APP.lan && APP.phira.isLan()) APP.lan.setDetailMode(false);
  }

  function showDetailView() {
    var browse = el('phira-browse');
    var detail = el('phira-detail');
    if (browse) browse.classList.add('hidden');
    if (detail) detail.classList.remove('hidden');
    if (APP.lan && APP.phira.isLan()) APP.lan.setDetailMode(true);
  }

  function metaRow(dt, dd) {
    var row = util.el('div');
    row.appendChild(util.el('dt', { text: dt }));
    row.appendChild(util.el('dd', { text: dd === null || dd === undefined || dd === '' ? '—' : dd, title: dd || '' }));
    return row;
  }

  function renderDetail(d) {
    state.detail = d;
    var host = el('phira-detail');
    if (!host) return;
    host.innerHTML = '';
    showDetailView();

    var saved = isSaved('phira:' + d.id);
    host.appendChild(util.el('div', { class: 'detail-top' }, [
      util.el('button', { class: 'btn ghost small', text: '← 返回列表', onclick: showBrowse })
    ]));

    var hero = util.el('div', { class: 'panel detail-hero' });

    var cover = util.el('div', { class: 'detail-cover' });
    var coverImg = util.el('img', { alt: '', decoding: 'async' });
    loadCover(coverImg, APP.phira.imageUrl(d.illustration, false));
    coverImg.addEventListener('error', function () {
      coverImg.style.display = 'none';
      if (!cover.querySelector('.ph')) cover.appendChild(util.el('div', { class: 'ph', text: 'φ' }));
    });
    cover.appendChild(coverImg);

    var info = util.el('div', { class: 'detail-info' });
    info.appendChild(util.el('h2', { text: d.name || '未命名曲谱' }));
    info.appendChild(util.el('p', { class: 'detail-artist', text: (d.composer || '未知曲师') }));

    var badges = util.el('div', { class: 'badges' });
    if (d.level) badges.appendChild(util.el('span', { class: 'badge accent', text: d.level }));
    if (d.ranked) badges.appendChild(util.el('span', { class: 'badge gold', text: 'Ranked' }));
    if (d.stable) badges.appendChild(util.el('span', { class: 'badge', text: 'Stable' }));
    if (d.reviewed) badges.appendChild(util.el('span', { class: 'badge', text: '已审核' }));
    (d.tags || []).forEach(function (t) {
      if (['regular', 'troll', 'plain', 'visual'].indexOf(t) >= 0) return;
      badges.appendChild(util.el('span', { class: 'tag', text: t }));
    });
    info.appendChild(badges);

    var grid = util.el('div', { class: 'detail-grid' });
    grid.appendChild(metaRow('谱师', d.charter));
    grid.appendChild(metaRow('曲师', d.composer));
    grid.appendChild(metaRow('曲绘', d.illustrator || '—'));
    grid.appendChild(metaRow('评分', d.rating ? Number(d.rating).toFixed(3) + '（' + (d.ratingCount || 0) + ' 人）' : '—'));
    grid.appendChild(metaRow('谱面 ID', '#' + d.id));
    grid.appendChild(metaRow('更新于', util.fmtIso(d.chartUpdated || d.updated)));
    info.appendChild(grid);

    if (d.description) {
      info.appendChild(util.el('div', { class: 'detail-desc', text: d.description }));
    }

    var actions = util.el('div', { class: 'detail-actions' });
    var progress = util.el('div', { class: 'detail-progress hidden' }, [util.el('i')]);
    var button = util.el('button', { class: 'btn primary', text: saved ? '载入到模拟器' : '下载并载入' });
    var status = util.el('span', { class: 'detail-status', text: saved ? '已保存在本地曲库' : '' });
    actions.appendChild(button);
    actions.appendChild(progress);
    actions.appendChild(status);

    if (saved) {
      /*
       * Inline confirmation, matching the library grid and the file bridge.
       * The modal version had to be positioned across the viewport, which the
       * tablet's WebView does not lay out reliably - so 移除 could behave like
       * a dead button. This expands in normal flow below the action row.
       */
      var del = util.el('button', { class: 'btn ghost danger', text: '从曲库移除' });
      var deleteBar = null;

      function closeDeleteBar() {
        if (deleteBar && deleteBar.parentNode) { deleteBar.parentNode.removeChild(deleteBar); }
        deleteBar = null;
      }

      del.addEventListener('click', function () {
        if (deleteBar) { closeDeleteBar(); return; }

        deleteBar = util.el('div', { class: 'lib-confirm' });
        deleteBar.appendChild(util.el('span', { class: 'lib-confirm-msg',
          text: '确定从本地曲库中删除「' + (d.name || '未命名') + '」？不可恢复。' }));

        var yes = util.el('button', { class: 'btn small danger', text: '确认删除' });
        var no = util.el('button', { class: 'btn ghost small', text: '取消' });
        yes.type = 'button';
        no.type = 'button';

        yes.addEventListener('click', function () {
          yes.classList.add('disabled');
          yes.textContent = '删除中';
          APP.idb.del('phira:' + d.id).then(function () {
            return refreshSaved();
          }).then(function () {
            closeDeleteBar();
            renderDetail(d);
            if (APP.libraryUI) { APP.libraryUI.refresh(); }
            util.toast('已删除', 'ok');
          }).catch(function (err) {
            util.toast('删除失败：' + (err.message || err), 'err');
          });
        });
        no.addEventListener('click', function () { closeDeleteBar(); });

        deleteBar.appendChild(yes);
        deleteBar.appendChild(no);
        // Directly beneath the action row this button lives in.
        if (actions.parentNode) {
          actions.parentNode.insertBefore(deleteBar, actions.nextSibling);
        } else {
          actions.appendChild(deleteBar);
        }
      });
      actions.appendChild(del);
    }

    button.addEventListener('click', function () {
      if (state.busy) return;
      if (isSaved('phira:' + d.id)) {
        loadSaved(d);
      } else {
        download(d, { button: button, progress: progress, status: status });
      }
    });

    info.appendChild(actions);
    hero.appendChild(cover);
    hero.appendChild(info);
    host.appendChild(hero);
  }

  function loadSaved(d) {
    var id = 'phira:' + d.id;
    APP.idb.get(id).then(function (rec) {
      if (!rec) throw new Error('本地记录不存在');
      return APP.loader.loadRecord(rec);
    }).then(function () {
      util.toast('已载入：' + (d.name || ''), 'ok');
      APP.switchTab('player');
    }).catch(function (err) {
      util.toast('载入失败：' + err.message, 'err');
    });
  }

  function openDetail(id) {
    if (APP.phira.isLan() && APP.lan && !APP.lan.ready()) {
      APP.lan.showGate();
      return;
    }
    var localId = 'phira:' + id;
    APP.phira.detail(id).catch(function (err) {
      return APP.idb.get(localId).then(function (rec) {
        if (rec) return rec;
        throw err;
      });
    }).then(function (d) {
      if (d && d.id === localId) {
        // offline fallback: build a detail view from the local record
        renderDetail({
          id: id,
          name: d.name,
          level: d.level,
          charter: d.charter,
          composer: d.composer,
          illustrator: d.illustrator,
          description: d.description,
          tags: d.tags || [],
          rating: d.rating,
          ratingCount: d.ratingCount,
          ranked: d.ranked,
          illustration: null
        });
        var host = el('phira-detail');
        var cover = host && host.querySelector('.detail-cover');
        if (cover && d.cover) {
          cover.innerHTML = '';
          cover.appendChild(util.el('img', { src: d.cover, alt: '' }));
        }
        util.toast('离线模式：显示本地保存的信息', 'warn');
        return;
      }
      renderDetail(d);
    }).catch(function (err) {
      util.toast('获取详情失败：' + err.message, 'err');
    });
  }

  /* ------------------------------- download ------------------------------- */
  function setProgress(node, loaded, total) {
    if (!node) return;
    var bar = node.querySelector('i');
    if (!bar) return;
    if (total > 0) bar.style.width = Math.min(100, Math.round(loaded / total * 100)) + '%';
    else bar.style.width = '60%';
    node.classList.remove('hidden');
  }

  function download(d, ui) {
    state.busy = true;
    if (ui.button) { ui.button.classList.add('disabled'); ui.button.textContent = '下载中…'; }
    if (ui.status) ui.status.textContent = '0%';
    if (ui.progress) ui.progress.classList.remove('hidden');

    APP.phira.fetchBinary(d.file, function (loaded, total) {
      if (ui.progress) setProgress(ui.progress, loaded, total);
      if (ui.status) {
        ui.status.textContent = total
          ? Math.round(loaded / total * 100) + '% · ' + util.fmtBytes(loaded) + ' / ' + util.fmtBytes(total)
          : util.fmtBytes(loaded);
      }
    }).then(function (buffer) {
      if (ui.status) ui.status.textContent = '解压中…';
      return importZipBuffer(buffer, d, function (text) {
        if (ui.status) ui.status.textContent = text;
      });
    }).then(function (rec) {
      state.busy = false;
      if (ui.progress) ui.progress.classList.add('hidden');
      if (ui.button) { ui.button.classList.remove('disabled'); ui.button.textContent = '载入到模拟器'; }
      if (ui.status) ui.status.textContent = '已保存到本地曲库';
      util.toast('已下载并载入：' + rec.name, 'ok');
      if (state.detail && state.detail.id === d.id) renderDetail(state.detail);
      if (APP.libraryUI) APP.libraryUI.refresh();
    }).catch(function (err) {
      state.busy = false;
      if (ui.progress) ui.progress.classList.add('hidden');
      if (ui.button) { ui.button.classList.remove('disabled'); ui.button.textContent = '下载并载入'; }
      if (ui.status) ui.status.textContent = '';
      if (err && err.code === 'cors') {
        showCorsHelp(d);
      } else {
        util.toast('下载失败：' + (err.message || err) + '（可重试）', 'err');
      }
    });
  }

  function showCorsHelp(d) {
    var direct = d.file;
    var proxy = APP.phira.proxyBase();
    util.modal({
      title: '需要手动导入曲谱包',
      body:
        '<p>浏览器以 <code>file://</code> 打开页面时，Phira 的文件 CDN 不允许跨域读取曲谱压缩包（这是服务端 CORS 限制，不是应用 bug）。</p>' +
        '<p><b>方法一：</b>点击下面按钮下载 zip，下载完成后点「选择 zip 文件」导入。导入后会自动保存到 IndexedDB 并载入模拟器。</p>' +
        '<p><b>方法二：</b>在「Phira 曲库 → 下载被浏览器跨域拦截？」中填写一个代理地址' +
        (proxy ? '（当前已填写）' : '（例如局域网 Fork 的 B 端）') + '，即可自动下载。</p>',
      okText: '选择 zip 文件',
      cancelText: '关闭',
      onMount: function (body) {
        var link = util.el('a', {
          class: 'btn ghost',
          href: direct,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: '① 下载 zip',
          style: 'display:inline-flex;margin-right:8px;text-decoration:none'
        });
        body.appendChild(link);
        body.appendChild(util.el('p', {
          class: 'muted',
          text: '如果浏览器直接打开了一串乱码，请右键另存为 .zip。'
        }));
      },
      onClose: function (ok) {
        if (!ok) return;
        setTimeout(function () {
          var input = el('phira-zip-input');
          if (input) input.click();
        }, 80);
      }
    });
  }

  /* -------------------------------- import ------------------------------- */
  function preferredZipName(record, explicit) {
    if (explicit) return explicit;
    var name = (record && record.name) || 'chart';
    if (record && record.source === 'phira' && record.phiraId) {
      return 'phira-' + record.phiraId + '-' + name + '.zip';
    }
    return name + '.zip';
  }

  function firstValue() {
    for (var i = 0; i < arguments.length; i++) {
      var v = arguments[i];
      if (v !== null && v !== undefined && String(v).trim() !== '') return v;
    }
    return '';
  }

  function importZipBuffer(buffer, hint, onStatus, opts) {
    onStatus = onStatus || function () {};
    opts = opts || {};
    var existing = opts.existing || null;
    var meta = null;
    var entries = null;
    // zip.extract transfers `buffer` to its worker. Keep a Blob reference for
    // FileBridge before that happens; for an already-owned File/Blob this is
    // zero-copy and avoids a second full-size copy of a large archive.
    var zipBlob = (opts.zipBlob instanceof Blob)
      ? opts.zipBlob
      : new Blob([buffer], { type: 'application/zip' });

    return APP.zip.extract(buffer, {
      onProgress: function (n, total) {
        onStatus('解压中 ' + n + (total ? ' / ' + total : ''));
      }
    }).then(function (list) {
      entries = list;
      meta = APP.zip.parseMeta(entries);
      if (!meta.chartFile) throw new Error('压缩包里没有找到谱面文件（.json / .pec）');
      onStatus('生成封面…');
      return APP.zip.makeCover(entries.filter(function (f) { return f.name === meta.imageFile; })[0], 400);
    }).then(function (cover) {
      var name = firstValue(hint && hint.name, meta.name, existing && existing.name,
        opts.fileNameHint, '未命名曲谱');
      var phiraId = (hint && hint.id) || (existing && existing.phiraId) || null;
      var id = opts.recordId || (existing && existing.id) ||
        (phiraId ? 'phira:' + phiraId : 'local:' + util.hash(name + '|' + meta.chartFile + '|' + entries.length));
      var bytes = 0;
      entries.forEach(function (f) { bytes += (f.data && f.data.byteLength) || 0; });

      var record = {
        id: id,
        source: (existing && existing.source) || (phiraId ? 'phira' : 'local'),
        phiraId: phiraId,
        name: name,
        level: firstValue(hint && hint.level, meta.level, existing && existing.level),
        difficulty: (hint && hint.difficulty) || (existing && existing.difficulty) || null,
        charter: firstValue(hint && hint.charter, meta.charter, existing && existing.charter),
        composer: firstValue(hint && hint.composer, meta.composer, existing && existing.composer),
        illustrator: firstValue(hint && hint.illustrator, meta.illustrator, existing && existing.illustrator),
        description: firstValue(hint && hint.description, meta.description, existing && existing.description),
        tags: (hint && hint.tags) || (existing && existing.tags) || meta.tags || [],
        rating: (hint && hint.rating) || (existing && existing.rating) || null,
        ratingCount: (hint && hint.ratingCount) || (existing && existing.ratingCount) || 0,
        ranked: !!((hint && hint.ranked) || (existing && existing.ranked)),
        uploader: (hint && hint.uploader) || (existing && existing.uploader) || null,
        chartFile: meta.chartFile,
        audioFile: meta.audioFile,
        imageFile: meta.imageFile,
        aspectRatio: meta.aspectRatio,
        files: entries.map(function (f) { return { name: f.name, data: f.data }; }),
        // If the new zip has an image but thumbnail generation failed, keep
        // the previous card cover rather than making the saved chart go blank.
        cover: cover || (meta.imageFile && existing && existing.cover ? existing.cover : null),
        bytes: bytes,
        createdAt: (existing && existing.createdAt) || Date.now(),
        sessionId: (existing && existing.sessionId) || APP.state.sessionId
      };

      if (opts.skipFilebridge) {
        if (opts.filebridge) record.filebridge = opts.filebridge;
        else if (existing && existing.filebridge) record.filebridge = existing.filebridge;
        return record;
      }
      if (!APP.filebridge) return record;

      onStatus('保存到文件桥…');
      return APP.filebridge.saveZip(preferredZipName(record, opts.fileName), zipBlob).then(function (info) {
        record.filebridge = {
          folderId: info.folderId,
          fileId: info.nodeId,
          fileName: info.name,
          size: info.size,
          updatedAt: info.updatedAt || 0
        };
        return record;
      }).catch(function (err) {
        // A broken/unavailable FileBridge must never prevent the chart from
        // being saved to the local library. Tell the user, then continue.
        console.warn('[filebridge] auto-save failed:', err);
        util.toast('文件桥保存失败（本地曲库仍会保存）：' + (err.message || err), 'warn', 7000);
        return record;
      });
    }).then(function (record) {
      onStatus('写入 IndexedDB…');
      return APP.idb.storeRecord(record, {
        chunkBytes: opts.chunkBytes,
        yieldMs: opts.yieldMs,
        onProgress: function (done, total, bytesDone, totalBytes) {
          var pct = totalBytes ? Math.round(bytesDone / totalBytes * 100) : 100;
          onStatus('写入本地 ' + done + ' / ' + total + ' · ' + pct + '%');
        }
      }).then(function (saved) {
        if (opts.skipLoad) { onStatus(''); return saved; }
        onStatus('载入模拟器…');
        return refreshSaved().then(function () {
          syncSavedBadges();
          return APP.loader.loadRecord(saved, {
            onProgress: function (n, total) { onStatus('载入 ' + n + ' / ' + total); }
          }).then(function () { return saved; });
        });
      });
    });
  }

  function importZipFile(file) {
    if (!file) return Promise.resolve();
    util.toast('正在导入 ' + file.name + ' …');
    return file.arrayBuffer().then(function (buffer) {
      return importZipBuffer(buffer, null, function (text) { setStatus(text); }, {
        zipBlob: file, fileName: file.name, fileNameHint: file.name.replace(/\.zip$/i, '')
      });
    }).then(function (rec) {
      setStatus('');
      util.toast('已导入并载入：' + rec.name, 'ok');
      if (APP.libraryUI) APP.libraryUI.refresh();
      APP.switchTab('player');
    }).catch(function (err) {
      setStatus('');
      util.toast('导入失败：' + (err.message || err), 'err');
    });
  }

  /* --------------------------- FileBridge sync --------------------------- */
  var bridgeSyncPromise = null;

  function setBridgeStatus(text, kind) {
    var node = el('library-fb-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = 'library-fb-status' + (kind ? ' ' + kind : '');
  }

  function fileBridgeSignature(file) {
    return String(file.id) + '|' + Number(file.size) + '|' + Number(file.updatedAt || 0);
  }

  function newestFileFirst(a, b) {
    var d = Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    if (d) return d;
    d = Number(b.createdAt || 0) - Number(a.createdAt || 0);
    if (d) return d;
    return String(b.name || '').localeCompare(String(a.name || ''));
  }

  // Re-downloading an updated Phira chart (or re-uploading an edited zip into
  // FileBridge) leaves the previous version next to the new one; FileBridge
  // names the newcomer "<name> (1).zip". Group those versions by their Phira
  // id or base name so only the newest one enters the local library.
  function fileGroupKey(file) {
    var pid = util.phiraIdOfName(file.name);
    if (pid) return 'phira:' + pid;
    return 'name:' + util.zipStem(file.name);
  }

  function buildLocalIndex(records) {
    var entries = [];
    function add(rec) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].rec.id === rec.id) {
          entries[i] = { rec: rec, keys: util.chartIdentityKeys(rec) };
          return;
        }
      }
      entries.push({ rec: rec, keys: util.chartIdentityKeys(rec) });
    }
    (records || []).forEach(add);
    return {
      add: add,
      find: function (file) {
        var keys = [];
        var pid = util.phiraIdOfName(file.name);
        if (pid) keys.push('phira:' + pid);
        keys.push('fbfile:' + file.id);
        keys.push('zipname:' + util.zipStem(file.name));
        for (var k = 0; k < keys.length; k++) {
          for (var i = 0; i < entries.length; i++) {
            if (entries[i].keys.indexOf(keys[k]) >= 0) return entries[i].rec;
          }
        }
        return null;
      }
    };
  }

  function mergeGroupRecords(group, keeper) {
    var merged = {};
    Object.keys(keeper).forEach(function (k) { merged[k] = keeper[k]; });
    var latestFb = keeper.filebridge || null;
    group.forEach(function (rec) {
      if (rec === keeper) return;
      if (rec.filebridge && (!latestFb ||
          Number(rec.filebridge.updatedAt || 0) > Number(latestFb.updatedAt || 0))) {
        latestFb = rec.filebridge;
      }
      Object.keys(rec).forEach(function (k) {
        if (k === 'id' || k === 'files' || k === 'manifest' || k === 'generation' ||
            k === 'storageVersion' || k === 'filebridge') return;
        var cur = merged[k];
        if (cur === undefined || cur === null || cur === '' ||
            (Array.isArray(cur) && !cur.length)) {
          if (rec[k] !== undefined && rec[k] !== null) merged[k] = rec[k];
        }
      });
    });
    if (latestFb) merged.filebridge = latestFb;
    var times = group.map(function (rec) { return Number(rec.createdAt) || 0; })
      .filter(function (n) { return n > 0; });
    if (times.length) merged.createdAt = Math.min.apply(null, times);
    var pid = '';
    group.some(function (rec) { pid = util.recordPhiraId(rec); return !!pid; });
    if (pid) merged.phiraId = pid;
    return merged;
  }

  // Move a record created from a "phira-<id>-..." FileBridge zip under the
  // canonical "phira:<id>" key so the Phira page's 已保存 badge and the
  // library count agree. Only the metadata key moves; chunk data stays under
  // the same generation.
  function rekeyToPhira(rec) {
    var pid = util.recordPhiraId(rec);
    if (!pid) return Promise.resolve(false);
    var want = 'phira:' + pid;
    if (rec.id === want) {
      if (String(rec.phiraId || '') === pid) return Promise.resolve(false);
      rec.phiraId = pid;
      return APP.idb.put(rec).then(function () { return false; });
    }
    return APP.idb.get(want).then(function (existing) {
      if (existing) return false;
      var moved = {};
      Object.keys(rec).forEach(function (k) { moved[k] = rec[k]; });
      moved.id = want;
      moved.phiraId = pid;
      if (!moved.source || moved.source === 'local') moved.source = 'phira';
      return APP.idb.put(moved).then(function () {
        return APP.idb.delMeta ? APP.idb.delMeta(rec.id) : APP.idb.del(rec.id);
      }).then(function () { return true; });
    });
  }

  // Collapse records that are different representations of the same chart.
  // Only strong identities are used (Phira id, same FileBridge node, same zip
  // stem); unrelated charts are never touched.
  function repairLocalDuplicates() {
    return APP.idb.list().then(function (records) {
      var groups = util.groupByChartIdentity(records);
      var removed = 0;
      var rekeyed = 0;
      var chain = Promise.resolve();
      groups.forEach(function (group) {
        chain = chain.then(function () {
          var keeper = util.pickKeeper(group) || group[0];
          var merged = group.length > 1 ? mergeGroupRecords(group, keeper) : keeper;
          var extra = group.filter(function (rec) { return rec !== keeper; });
          var deletes = extra.reduce(function (c, rec) {
            return c.then(function () {
              // Never drop chunks that the surviving record still references.
              if (keeper.generation && rec.generation === keeper.generation && APP.idb.delMeta) {
                return APP.idb.delMeta(rec.id);
              }
              return APP.idb.del(rec.id);
            });
          }, Promise.resolve());
          return deletes.then(function () {
            removed += extra.length;
            if (group.length > 1) {
              return APP.idb.put(merged).then(function () { return merged; });
            }
            return merged;
          }).then(function (rec) {
            return rekeyToPhira(rec).then(function (changed) { if (changed) rekeyed++; });
          });
        });
      });
      return chain.then(function () { return { removed: removed, rekeyed: rekeyed }; });
    }).catch(function (err) {
      console.warn('[library] duplicate cleanup failed:', err);
      return { removed: 0, rekeyed: 0 };
    });
  }

  /*
   * One-way sync FileBridge -> the local offline library. This is what makes
   * zips that were moved into or edited inside FileBridge usable by the app:
   * new charts are imported, edited charts replace the matching local record,
   * and unchanged files are skipped without reading their bytes. Old versions
   * of the same chart that FileBridge kept alongside a newer one are ignored.
   * Nothing is written back to FileBridge here, so a sync can never create a
   * loop or overwrite the user's edited original.
   */
  function syncFromFileBridge() {
    if (bridgeSyncPromise) return bridgeSyncPromise;
    if (!APP.filebridge) return Promise.resolve(0);
    setBridgeStatus('检查文件桥曲谱…', 'busy');

    bridgeSyncPromise = APP.filebridge.listCharts().then(function (files) {
      return APP.idb.list().then(function (local) {
        var groups = {};
        var groupOrder = [];
        files.forEach(function (file) {
          var key = fileGroupKey(file);
          if (!groups[key]) { groups[key] = []; groupOrder.push(key); }
          groups[key].push(file);
        });
        var index = buildLocalIndex(local);
        var imported = 0;
        var skipped = 0;
        var superseded = 0;
        var failed = 0;

        return groupOrder.reduce(function (chain, key) {
          var sorted = groups[key].slice().sort(newestFileFirst);
          return chain.then(function () {
            var done = false;
            return sorted.reduce(function (sub, file) {
              return sub.then(function () {
                if (done) { superseded++; return; }
                var existing = index.find(file);
                var sig = fileBridgeSignature(file);
                if (existing && existing.filebridge &&
                    existing.filebridge.fileId === file.id &&
                    fileBridgeSignature({
                      id: existing.filebridge.fileId,
                      size: existing.filebridge.size,
                      updatedAt: existing.filebridge.updatedAt
                    }) === sig) {
                  done = true;
                  skipped++;
                  return;
                }
                var blob = APP.filebridge.blobOf(file);
                if (!blob) { failed++; return; }
                setBridgeStatus('同步文件桥：' + file.name, 'busy');
                var pid = util.phiraIdOfName(file.name);
                return blob.arrayBuffer().then(function (buffer) {
                  return importZipBuffer(buffer, pid ? { id: pid } : null, function () {}, {
                    skipLoad: true,
                    skipFilebridge: true,
                    existing: existing,
                    recordId: existing ? existing.id : null,
                    zipBlob: blob,
                    fileNameHint: String(file.name).replace(/\.zip$/i, ''),
                    filebridge: {
                      folderId: file.parent,
                      fileId: file.id,
                      fileName: file.name,
                      size: file.size,
                      updatedAt: file.updatedAt || 0
                    }
                  });
                }).then(function (rec) {
                  imported++;
                  done = true;
                  index.add(rec);
                }).catch(function (err) {
                  failed++;
                  console.warn('[filebridge sync] ' + file.name + ': ' + (err.message || err));
                });
              });
            }, Promise.resolve());
          });
        }, Promise.resolve()).then(function () {
          // Also repairs duplicates left behind by older versions of the app
          // (for example the same chart imported once per FileBridge version).
          return repairLocalDuplicates();
        }).then(function (repair) {
          var parts = [];
          if (imported) parts.push('新增/更新 ' + imported + ' 首');
          if (skipped) parts.push('跳过 ' + skipped + ' 首');
          if (superseded) parts.push('忽略旧版本 ' + superseded + ' 个');
          if (failed) parts.push('失败 ' + failed + ' 首');
          if (repair.removed) parts.push('清理重复 ' + repair.removed + ' 条');
          if (repair.rekeyed) parts.push('归并 ' + repair.rekeyed + ' 条');
          var changed = !!(imported || superseded || failed || repair.removed || repair.rekeyed);
          if (!files.length) {
            setBridgeStatus('文件桥 sim-phi-charts 中没有 zip' +
              (repair.removed ? '（清理重复 ' + repair.removed + ' 条）' : ''), '');
          } else if (!changed) {
            setBridgeStatus('文件桥已是最新（' + (skipped || files.length) + ' 首）', 'ok');
          } else {
            setBridgeStatus('文件桥同步：' + parts.join('，'), failed ? 'err' : 'ok');
          }
          if (imported || repair.removed || repair.rekeyed) {
            return refreshSaved().then(function () {
              syncSavedBadges();
              if (APP.libraryUI) return APP.libraryUI.refresh();
            }).then(function () { return imported; });
          }
          return imported;
        });
      });
    }).catch(function (err) {
      setBridgeStatus('文件桥不可用：' + (err.message || err), 'err');
      // FileBridge is optional; local duplicates should still be repaired.
      return repairLocalDuplicates().then(function (repair) {
        if (repair.removed || repair.rekeyed) {
          return refreshSaved().then(function () {
            syncSavedBadges();
            if (APP.libraryUI) return APP.libraryUI.refresh();
          }).then(function () { return 0; });
        }
        return 0;
      });
    }).then(function (n) {
      bridgeSyncPromise = null;
      return n;
    });
    return bridgeSyncPromise;
  }

  /* --------------------------------- init -------------------------------- */
  function init() {
    var search = el('phira-search');
    var order = el('phira-order');
    var btn = el('phira-search-btn');
    var refresh = el('phira-refresh');
    var importBtn = el('phira-import');
    var fileInput = el('phira-zip-input');
    var proxyInput = el('phira-proxy');
    var proxySave = el('phira-proxy-save');
    var more = el('phira-more');

    if (proxyInput) proxyInput.value = APP.phira.getProxy() || '';

    function doSearch() {
      state.search = search ? search.value.trim() : '';
      reload();
    }

    if (btn) btn.addEventListener('click', doSearch);
    if (search) {
      search.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
      });
      search.addEventListener('input', util.debounce(doSearch, 1000));
    }
    if (order) order.addEventListener('change', function () {
      state.order = order.value;
      reload();
    });
    if (refresh) refresh.addEventListener('click', function () { reload(); });
    if (more) more.addEventListener('click', loadMore);
    if (importBtn) importBtn.addEventListener('click', function () { if (fileInput) fileInput.click(); });
    if (fileInput) fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (f) importZipFile(f);
    });
    if (proxySave) proxySave.addEventListener('click', function () {
      APP.phira.setProxy(proxyInput ? proxyInput.value : '');
      util.toast('代理地址已保存', 'ok');
      reload();
    });

    refreshSaved().then(function () {
      if (state.loadedOnce) syncSavedBadges();
    });
  }

  function ensureLoaded() {
    if (state.loadedOnce || state.loading) return;
    loadPage(1, false);
  }

  APP.phiraUI = {
    init: init,
    ensureLoaded: ensureLoaded,
    reload: reload,
    openDetail: openDetail,
    importZipFile: importZipFile,
    importZipBuffer: importZipBuffer,
    syncFromFileBridge: syncFromFileBridge,
    repairLocalDuplicates: repairLocalDuplicates,
    uniqueRecords: function (records) {
      var groups = util.groupByChartIdentity(records || []);
      var out = groups.map(function (group) { return util.pickKeeper(group); });
      out.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      return out;
    },
    refreshSaved: refreshSaved,
    showBrowse: showBrowse
  };
})();
