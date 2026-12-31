/*
 * Native A-side pages: home, download center, resource sniffer, Cookie
 * manager and page source.
 *
 * These used to be HTML pages served by the headless browser and streamed as
 * JPEG frames.  They are now ordinary local DOM on the tablet: text stays
 * sharp, scrolling/touch/inputs behave normally and no round trip through the
 * remote browser is needed.  All data still travels over the WebSocket.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var DOWNLOAD_CACHE_KEY = 'wh.downloads.cache.v1';

    var KIND_META = {
        home: { title: '主页', url: 'http://webheadless.local/' },
        downloads: { title: '下载列表', url: 'http://webheadless.local/downloads' },
        resources: { title: '资源嗅探', url: 'http://webheadless.local/downloads?tab=resources' },
        cookies: { title: 'Cookie 管理', url: 'http://webheadless.local/cookies' },
        source: { title: '查看源码', url: 'http://webheadless.local/source' },
    };

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function fmtSize(n) {
        n = Number(n) || 0;
        if (n < 1024) { return n + ' B'; }
        if (n < 1048576) { return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
        if (n < 1073741824) { return (n / 1048576).toFixed(1) + ' MB'; }
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function fmtTime(seconds) {
        if (!seconds) { return ''; }
        var d = new Date(seconds * 1000);
        if (isNaN(d.getTime())) { return ''; }
        function p(n) { return n < 10 ? '0' + n : String(n); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function hostOf(url) {
        try {
            var u = new URL(url);
            return u.host || u.protocol;
        } catch (e) {
            return String(url || '').replace(/^[a-z]+:\/\//i, '').split('/')[0];
        }
    }

    function sourceLabel(t) {
        switch (t.source) {
            case 'browser': return '网页下载';
            case 'resource': return '资源嗅探';
            case 'current': return '当前地址';
            case 'retry': return '重新下载';
            default: return '手动下载';
        }
    }

    function stateInfo(t) {
        if (t.state === 'saved') { return { text: '已保存', cls: 'ok' }; }
        if (t.state === 'completed') {
            if (t.transferActive) { return { text: '正在写入本机', cls: 'run' }; }
            return { text: t.localAssigned ? '等待自动保存' : '等待选择保存位置', cls: 'warn' };
        }
        if (t.state === 'downloading') { return { text: 'B 端下载中', cls: 'run' }; }
        if (t.state === 'queued') {
            return { text: t.localAssigned ? '准备开始下载' : '等待选择保存位置', cls: 'warn' };
        }
        if (t.state === 'failed') { return { text: '下载失败', cls: 'bad' }; }
        if (t.state === 'canceled') { return { text: '已取消', cls: 'muted' }; }
        return { text: t.state || '未知', cls: 'muted' };
    }

    function progressInfo(t) {
        var size = Number(t.size) || 0;
        var loaded = Number(t.loaded) || 0;
        var label = '';
        var percent = 0;
        var show = false;
        if (t.state === 'completed' && t.transferActive && size > 0) {
            loaded = Number(t.transferLoaded) || 0;
            percent = Math.max(0, Math.min(100, Math.round(loaded / size * 100)));
            label = '正在传送到 A 端 · ' + fmtSize(loaded) + ' / ' + fmtSize(size) + ' · ' + percent + '%';
            show = true;
        } else if ((t.state === 'downloading' || t.state === 'completed') && size > 0) {
            percent = Math.max(0, Math.min(100, Math.round(loaded / size * 100)));
            label = fmtSize(loaded) + ' / ' + fmtSize(size) + ' · ' + percent + '%';
            show = true;
        } else if (t.state === 'downloading') {
            label = 'B 端已接收 ' + fmtSize(loaded) + '（总大小未知）';
            show = true;
        }
        return { show: show, percent: percent, label: label };
    }

    function resourceKind(kind) {
        var map = {
            video: '视频', audio: '音频', image: '图片', document: '文档',
            archive: '压缩包', installer: '安装包', other: '文件',
        };
        return map[kind] || '文件';
    }

    function cookieKey(c) {
        return String(c.name) + '\u001f' + String(c.domain) + '\u001f' + String(c.path || '/');
    }

    function groupCookies(list) {
        var map = {};
        list.forEach(function (c) {
            var site = c.site || c.domain || '(未知站点)';
            if (!map[site]) { map[site] = { site: site, cookies: [], domains: {} }; }
            map[site].cookies.push(c);
            map[site].domains[c.domain || ''] = true;
        });
        return Object.keys(map).map(function (site) {
            var g = map[site];
            g.domains = Object.keys(g.domains).filter(Boolean);
            g.count = g.cookies.length;
            return g;
        }).sort(function (a, b) {
            if (b.count !== a.count) { return b.count - a.count; }
            return a.site.localeCompare(b.site, 'zh-CN');
        });
    }

    function loadCachedTasks() {
        try {
            var raw = localStorage.getItem(DOWNLOAD_CACHE_KEY);
            var parsed = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(parsed)) { return []; }
            return parsed.filter(function (t) {
                return t && typeof t === 'object' && t.id;
            }).slice(0, 240).map(function (t) {
                t._localOnly = false;
                return t;
            });
        } catch (e) {
            return [];
        }
    }

    function cacheTaskList(tasks) {
        try {
            var clean = (tasks || []).slice(0, 240).map(function (t) {
                var copy = {};
                Object.keys(t).forEach(function (key) {
                    if (key.charAt(0) !== '_') { copy[key] = t[key]; }
                });
                return copy;
            });
            localStorage.setItem(DOWNLOAD_CACHE_KEY, JSON.stringify(clean));
        } catch (e) { /* localStorage quota / disabled */ }
    }

    function flagText(c) {
        var parts = [];
        if (c.httpOnly) { parts.push('HttpOnly'); }
        if (c.secure) { parts.push('Secure'); }
        if (c.sameSite) { parts.push('SameSite=' + c.sameSite); }
        if (c.session) { parts.push('会话'); } else { parts.push('到期 ' + fmtTime(c.expires)); }
        if (c.valueLength) {
            parts.push('值 ' + c.valuePreview + ' (' + c.valueLength + ' 字符)');
        }
        return parts.join(' · ');
    }

    function Pages(net, ui) {
        this.net = net;
        this.ui = ui;
        this.root = $('localPage');
        this.tab = null;
        this.tasks = loadCachedTasks();
        this._serverSnapshotSeen = false;
        this._pendingRemoves = {};
        this._cacheTimer = 0;
        this.resources = [];
        this.cookies = [];
        this.cookieMode = '';
        this.groups = [];
        this.notice = { text: '', bad: false, until: 0 };
        this.noticeTimer = 0;
        this.armed = {};
        this.actionBusy = {};
        this.clearArmed = false;
        this.clearTimer = 0;
        this._bind();
        var self = this;
        net.on('json', function (msg) { self._onJson(msg); });
        net.on('close', function () { self._onClose(); });
        setInterval(function () {
            if (self.tab && self.tab.kind === 'resources' && self.net.isOpen()) {
                self.net.send({ t: 'resources-get' });
            }
        }, 1600);
    }

    Pages.prototype._bind = function () {
        var self = this;
        this.root.addEventListener('click', function (ev) {
            var nav = ev.target.closest ? ev.target.closest('[data-lp-nav]') : null;
            if (nav) {
                self.goKind(nav.getAttribute('data-lp-nav'), {});
                return;
            }
            var dtab = ev.target.closest ? ev.target.closest('[data-lp-dtab]') : null;
            if (dtab) {
                self.setDownloadTab(dtab.getAttribute('data-lp-dtab'));
                return;
            }
            var action = ev.target.closest ? ev.target.closest('[data-lp-action]') : null;
            if (action) {
                self._taskAction(action.getAttribute('data-lp-action'),
                    action.getAttribute('data-id'));
                return;
            }
            var res = ev.target.closest ? ev.target.closest('[data-lp-resource]') : null;
            if (res) {
                self._resourceDownload(res.getAttribute('data-lp-resource'));
                return;
            }
            var siteOpen = ev.target.closest ? ev.target.closest('[data-lp-site-open]') : null;
            if (siteOpen) {
                self._openSite(Number(siteOpen.getAttribute('data-lp-site-open')));
                return;
            }
            var siteDel = ev.target.closest ? ev.target.closest('[data-lp-site-delete]') : null;
            if (siteDel) {
                self._deleteSite(Number(siteDel.getAttribute('data-lp-site-delete')));
                return;
            }
            var home = ev.target.closest ? ev.target.closest('[data-lp-url]') : null;
            if (home) {
                self.ui.navigate(home.getAttribute('data-lp-url'));
                return;
            }
            var refresh = ev.target.closest ? ev.target.closest('[data-lp-refresh]') : null;
            if (refresh) {
                self.reload();
                return;
            }
            if (ev.target.closest && ev.target.closest('[data-lp-cookie-refresh]')) {
                self.net.send({ t: 'cookie-list' });
                return;
            }
            if (ev.target.closest && ev.target.closest('[data-lp-cookie-back]')) {
                self.goBack();
                return;
            }
            if (ev.target.closest && ev.target.closest('[data-lp-select-all]')) {
                self._toggleAllCookies();
                return;
            }
            if (ev.target.closest && ev.target.closest('[data-lp-delete-selected]')) {
                self._deleteSelectedCookies();
                return;
            }
            if (ev.target.closest && ev.target.closest('[data-lp-cookie-clear]')) {
                self._clearCookies();
                return;
            }
        });
        this.root.addEventListener('submit', function (ev) {
            var form = ev.target.closest ? ev.target.closest('[data-lp-search]') : null;
            if (!form) { return; }
            ev.preventDefault();
            var input = form.querySelector('input');
            var value = input ? input.value.trim() : '';
            if (value) { self.ui.navigate(value); }
        });
    };

    /* --------------------------------------------------------------- state */
    Pages.prototype._onClose = function () {
        cacheTaskList(this.tasks);
        this._serverSnapshotSeen = false;
        this.resources = [];
        this.cookies = [];
        this.groups = [];
    };

    Pages.prototype._onJson = function (msg) {
        if (!msg || !msg.t) { return; }
        if (msg.t === 'downloads') {
            this._mergeServerTasks(Array.isArray(msg.items) ? msg.items : []);
            if (this._is('downloads')) { this.render(); }
        } else if (msg.t === 'resources') {
            this.resources = Array.isArray(msg.items) ? msg.items : [];
            if (this._is('resources')) { this.render(); }
        } else if (msg.t === 'cookies') {
            this.cookies = Array.isArray(msg.cookies) ? msg.cookies : [];
            this.cookieMode = msg.mode || this.cookieMode;
            this.groups = groupCookies(this.cookies);
            if (this._is('cookies')) { this.render(); }
        } else if (msg.t === 'cookie-mode') {
            this.cookieMode = msg.mode || this.cookieMode;
            if (this._is('cookies')) { this.render(); }
        } else if (msg.t === 'source') {
            this.ui.openSourceTab(msg);
        }
    };

    Pages.prototype._scheduleTaskCache = function () {
        var self = this;
        if (this._cacheTimer) { return; }
        this._cacheTimer = setTimeout(function () {
            self._cacheTimer = 0;
            cacheTaskList(self.tasks);
        }, 900);
    };

    Pages.prototype._mergeServerTasks = function (serverItems) {
        var map = {};
        var seen = {};
        var serverIds = {};
        var now = Date.now();
        serverItems.forEach(function (t) {
            if (!t || !t.id) { return; }
            serverIds[t.id] = true;
            if (this._pendingRemoves[t.id]) {
                if (now - this._pendingRemoves[t.id] < 5000) { return; }
                delete this._pendingRemoves[t.id];
            }
            t._localOnly = false;
            map[t.id] = t;
            seen[t.id] = true;
        }, this);
        this.tasks.forEach(function (old) {
            if (!old || !old.id || seen[old.id]) { return; }
            if (this._pendingRemoves[old.id]) {
                if (now - this._pendingRemoves[old.id] < 5000) { return; }
                delete this._pendingRemoves[old.id];
            }
            old._localOnly = this._serverSnapshotSeen;
            map[old.id] = old;
        }, this);
        Object.keys(this._pendingRemoves).forEach(function (id) {
            if (!serverIds[id]) { delete this._pendingRemoves[id]; }
        });
        this.tasks = Object.keys(map).map(function (id) { return map[id]; });
        this.tasks.sort(function (a, b) {
            return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
        });
        this._serverSnapshotSeen = true;
        this._scheduleTaskCache();
    };

    Pages.prototype._is = function (kind) {
        return !!(this.tab && this.tab.kind === kind);
    };

    Pages.prototype._setNotice = function (text, bad) {
        var self = this;
        this.notice = { text: text || '', bad: !!bad, until: Date.now() + 5000 };
        clearTimeout(this.noticeTimer);
        if (text) {
            this.noticeTimer = setTimeout(function () {
                self.notice = { text: '', bad: false, until: 0 };
                if (self.tab) { self.render(); }
            }, 5000);
        }
        if (this.tab) { this.render(); }
    };

    /* ---------------------------------------------------------- tab hooks */
    Pages.prototype.show = function (tab) {
        if (this.tab === tab && this.root && !this.root.hidden) {
            return;
        }
        this.tab = tab || null;
        if (!this.root) { return; }
        this.root.hidden = !this.tab;
        if (!this.tab) { return; }
        this.root.scrollTop = 0;
        this.render();
        this.refreshData();
    };

    Pages.prototype.hide = function () {
        this.tab = null;
        if (this.root) { this.root.hidden = true; }
    };

    Pages.prototype.refreshData = function () {
        if (!this.tab || !this.net.isOpen()) { return; }
        if (this.tab.kind === 'downloads') {
            this.net.send({ t: 'downloads-get' });
        } else if (this.tab.kind === 'resources') {
            this.net.send({ t: 'resources-get' });
        } else if (this.tab.kind === 'cookies') {
            this.net.send({ t: 'cookie-list' });
        }
    };

    Pages.prototype.reload = function () {
        if (!this.tab) { return; }
        this.refreshData();
        this.render();
    };

    Pages.prototype.goKind = function (kind, opts) {
        if (!this.tab) { return; }
        this.ui.setLocalPageInTab(this.tab, kind, opts || {}, true);
        this.root.scrollTop = 0;
        this.render();
        this.refreshData();
    };

    Pages.prototype.setDownloadTab = function (name) {
        if (!this.tab) { return; }
        var kind = name === 'resources' ? 'resources' : 'downloads';
        this.ui.setLocalPageInTab(this.tab, kind, {}, false);
        this.render();
        this.refreshData();
    };

    Pages.prototype.goBack = function () {
        if (!this.tab) { return false; }
        if (this.tab.index > 0) {
            this.tab.index -= 1;
            var entry = this.tab.history[this.tab.index];
            this.ui.setLocalPageInTab(this.tab, entry.kind, entry.opts || {}, false);
            this.render();
            this.refreshData();
            return true;
        }
        return false;
    };

    Pages.prototype.goForward = function () {
        if (!this.tab) { return false; }
        if (this.tab.index < this.tab.history.length - 1) {
            this.tab.index += 1;
            var entry = this.tab.history[this.tab.index];
            this.ui.setLocalPageInTab(this.tab, entry.kind, entry.opts || {}, false);
            this.render();
            this.refreshData();
            return true;
        }
        return false;
    };

    /* -------------------------------------------------------------- render */
    Pages.prototype.render = function () {
        if (!this.tab || !this.root) { return; }
        var kind = this.tab.kind;
        if (kind === 'home') { this._renderHome(); }
        else if (kind === 'downloads') { this._renderDownloads(); }
        else if (kind === 'resources') { this._renderResources(); }
        else if (kind === 'cookies') { this._renderCookies(); }
        else if (kind === 'source') { this._renderSource(); }
    };

    Pages.prototype._navHeader = function (active) {
        return '<header class="lp-head">' +
            '<div class="lp-brand small">WebHeadless</div>' +
            '<nav class="lp-nav">' +
                '<button type="button" data-lp-nav="home"' + (active === 'home' ? ' class="active"' : '') + '>主页</button>' +
                '<button type="button" data-lp-nav="downloads"' + (active === 'downloads' ? ' class="active"' : '') + '>下载与嗅探</button>' +
                '<button type="button" data-lp-nav="cookies"' + (active === 'cookies' ? ' class="active"' : '') + '>Cookie</button>' +
            '</nav>' +
        '</header>';
    };

    Pages.prototype._renderHome = function () {
        this.root.innerHTML =
            '<div class="lp-home"><div class="lp-home-inner">' +
                '<div class="lp-home-brand">WebHeadless</div>' +
                '<p class="lp-home-sub">你的无头浏览器已经就绪。主页和下载、Cookie 管理现在直接由这台平板显示，文字更清晰，触摸也更接近正常浏览器。</p>' +
                '<form class="lp-search" data-lp-search="1">' +
                    '<input type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="搜索网页或输入网址…">' +
                    '<button type="submit">前往</button>' +
                '</form>' +
                '<div class="lp-links">' +
                    '<button type="button" data-lp-nav="downloads">下载与资源嗅探</button>' +
                    '<button type="button" data-lp-nav="cookies">Cookie 管理</button>' +
                    '<button type="button" data-lp-url="https://www.bing.com">Bing</button>' +
                    '<button type="button" data-lp-url="https://www.baidu.com">百度</button>' +
                    '<button type="button" data-lp-url="https://github.com">GitHub</button>' +
                    '<button type="button" data-lp-url="https://www.wikipedia.org">Wikipedia</button>' +
                '</div>' +
                '<div class="lp-foot"><span>WebHeadless · 原生 A 端页面</span><span>数据只在局域网内传输</span></div>' +
            '</div></div>';
    };

    Pages.prototype._renderDownloads = function () {
        this.root.innerHTML =
            '<div class="lp-wrap">' +
                this._navHeader('downloads') +
                '<div class="lp-title-row"><div><h1>下载中心</h1>' +
                    '<p class="lp-sub">任务在 B 端后台执行；A 断开或关闭页面不会中止。保存位置由当前设备选择。</p></div>' +
                    '<div class="lp-toolbar"><button type="button" class="lp-btn" data-lp-refresh="1">刷新</button></div>' +
                '</div>' +
                '<div class="lp-tabs">' +
                    '<button type="button" class="lp-tab-btn active" data-lp-dtab="downloads">下载列表</button>' +
                    '<button type="button" class="lp-tab-btn" data-lp-dtab="resources">资源嗅探</button>' +
                '</div>' +
                (this.notice.text ? '<div class="lp-notice' + (this.notice.bad ? ' bad' : '') + '">' + esc(this.notice.text) + '</div>' : '') +
                '<p class="lp-summary" id="lpDlSummary"></p>' +
                '<div class="lp-list" id="lpTaskList"></div>' +
            '</div>';
        this._fillTasks();
    };

    Pages.prototype._fillTasks = function () {
        var root = $('lpTaskList');
        var summary = $('lpDlSummary');
        if (!root) { return; }
        if (!this.tasks.length) {
            root.innerHTML = '<div class="lp-empty">还没有下载记录。可以在任意页面通过菜单选择“下载当前页面”，视频/图片/PDF 等资源会出现在“资源嗅探”里。</div>';
            if (summary) { summary.textContent = '暂无下载记录'; }
            return;
        }
        var activeCount = this.tasks.filter(function (t) {
            return !t._localOnly &&
                (t.state === 'downloading' || t.state === 'queued' || t.transferActive);
        }).length;
        var localCount = this.tasks.filter(function (t) { return !!t._localOnly; }).length;
        if (summary) {
            summary.textContent = '共 ' + this.tasks.length + ' 条记录' +
                (activeCount ? '，' + activeCount + ' 条正在进行' : '') +
                (localCount ? '，' + localCount + ' 条仅本机' : '');
        }
        var self = this;
        root.innerHTML = this.tasks.map(function (t) {
            var localOnly = !!t._localOnly;
            var info = localOnly ? { text: '仅本机记录', cls: 'muted' } : stateInfo(t);
            var p = localOnly ? { show: false, percent: 0, label: '' } : progressInfo(t);
            var meta = [sourceLabel(t), hostOf(t.url), fmtSize(t.size), fmtTime(t.createdAt)];
            if (t.mime) { meta.push(t.mime); }
            var status = '';
            if (localOnly) {
                status = 'B 端已没有对应任务；这条记录来自 A 端本机下载列表缓存。';
            } else if (t.state === 'downloading') {
                status = p.label || 'B 端正在下载，A 端可以继续浏览或关闭本页面。';
            } else if (t.state === 'completed') {
                if (t.transferActive) { status = p.label; }
                else if (t.localAssigned) { status = 'B 端已完成，等待自动发送到 A 端。'; }
                else { status = 'B 端已完成，等待在 A 端选择保存位置。'; }
            } else if (t.state === 'queued') {
                status = 'B 端准备开始下载（保存位置可稍后选择）。';
            } else if (t.state === 'failed') {
                status = t.error || '下载失败';
            } else if (t.state === 'canceled') {
                status = t.error || '已取消';
            } else if (t.state === 'saved') {
                status = '已保存到 A 端文件桥' + (t.savedAt ? ' · ' + fmtTime(t.savedAt) : '');
            }
            var buttons = [];
            var active = t.state === 'queued' || t.state === 'downloading';
            if (localOnly) {
                buttons.push('<button class="lp-btn danger small" type="button" data-lp-action="forget" data-id="' +
                    esc(t.id) + '">删除本机记录</button>');
            }
            if (!localOnly && !t.localAssigned &&
                    (t.state === 'queued' || t.state === 'downloading')) {
                buttons.push('<button class="lp-btn blue small" type="button" data-lp-action="prompt" data-id="' + esc(t.id) + '">选择保存位置</button>');
            }
            if (!localOnly && active) {
                buttons.push('<button class="lp-btn danger small" type="button" data-lp-action="cancel" data-id="' + esc(t.id) + '">取消下载</button>');
            }
            if (!localOnly && t.state === 'completed' && t.available) {
                buttons.push('<button class="lp-btn blue small" type="button" data-lp-action="prompt" data-id="' + esc(t.id) + '">' +
                    (t.localAssigned ? '重新选择保存位置' : '保存到本机') + '</button>');
            }
            if (!localOnly && t.canRetry && !active) {
                buttons.push('<button class="lp-btn small" type="button" data-lp-action="retry" data-id="' + esc(t.id) + '">重新下载</button>');
            }
            if (!localOnly && t.state !== 'downloading' && !t.transferActive) {
                var removeLabel = self.armed[t.id] ? '再点一次删除记录' : '删除记录';
                buttons.push('<button class="lp-btn danger small" type="button" data-lp-action="remove" data-id="' + esc(t.id) + '">' + removeLabel + '</button>');
            }
            var dest = '';
            if (t.localAssigned && t.destination) {
                dest = '<div class="lp-dest">A 端保存位置：' + esc(t.destination) +
                    (t.destName ? ' · ' + esc(t.destName) : '') + '</div>';
            }
            return '<article class="lp-card"><div class="lp-card-top">' +
                '<div><h2 class="lp-name">' + esc(t.name) + '</h2>' +
                '<p class="lp-meta">' + esc(meta.filter(Boolean).join(' · ')) + '</p></div>' +
                '<div class="lp-actions"><span class="lp-badge ' + info.cls + '">' + esc(info.text) + '</span>' +
                buttons.join('') + '</div></div>' +
                (p.show ? '<div class="lp-progress"><i style="width:' + p.percent + '%"></i></div>' : '') +
                '<div class="lp-status">' + esc(status) + '</div>' + dest + '</article>';
        }).join('');
    };

    Pages.prototype._renderResources = function () {
        this.root.innerHTML =
            '<div class="lp-wrap">' +
                this._navHeader('downloads') +
                '<div class="lp-title-row"><div><h1>资源嗅探</h1>' +
                    '<p class="lp-sub">汇总当前会话捕获的视频、音频、图片、文档、压缩包等资源。</p></div>' +
                    '<div class="lp-toolbar"><button type="button" class="lp-btn" data-lp-refresh="1">刷新</button></div>' +
                '</div>' +
                '<div class="lp-tabs">' +
                    '<button type="button" class="lp-tab-btn" data-lp-dtab="downloads">下载列表</button>' +
                    '<button type="button" class="lp-tab-btn active" data-lp-dtab="resources">资源嗅探</button>' +
                '</div>' +
                (this.notice.text ? '<div class="lp-notice' + (this.notice.bad ? ' bad' : '') + '">' + esc(this.notice.text) + '</div>' : '') +
                '<p class="lp-summary" id="lpResSummary"></p>' +
                '<div class="lp-list" id="lpResourceList"></div>' +
            '</div>';
        this._fillResources();
    };

    Pages.prototype._fillResources = function () {
        var root = $('lpResourceList');
        var summary = $('lpResSummary');
        if (!root) { return; }
        if (!this.resources.length) {
            root.innerHTML = '<div class="lp-empty">当前会话还没有捕获到可下载资源。让页面里的视频、音频、图片、PDF、压缩包等加载一次，再回来刷新。</div>';
            if (summary) { summary.textContent = '当前会话暂无资源'; }
            return;
        }
        if (summary) {
            summary.textContent = '当前会话共捕获 ' + this.resources.length +
                ' 个资源；点击“下载到本机”后，A 端会弹出保存位置选择。';
        }
        root.innerHTML = this.resources.map(function (r) {
            var meta = [hostOf(r.url), fmtSize(r.size), r.mime || ''].filter(Boolean).join(' · ');
            return '<article class="lp-card"><div class="lp-card-top">' +
                '<div><h2 class="lp-name"><span class="lp-resource-kind ' + esc(r.kind || 'other') + '">' +
                    esc(resourceKind(r.kind)) + '</span>' + esc(r.name || r.url) + '</h2>' +
                    '<p class="lp-meta">' + esc(meta) + '</p>' +
                    (r.page ? '<p class="lp-meta">来源页面：' + esc(r.page) + '</p>' : '') +
                '</div><div class="lp-actions"><button class="lp-btn blue small" type="button" data-lp-resource="' +
                    esc(r.id) + '">下载到本机</button></div></div></article>';
        }).join('');
    };

    Pages.prototype._renderCookies = function () {
        var site = this.tab.opts && this.tab.opts.site;
        if (site) { this._renderCookieDetail(site); return; }
        var self = this;
        var modeText = this.cookieMode === 'preserve'
            ? '当前模式：保留 Cookie（保存在 B 端，重连后恢复）'
            : this.cookieMode === 'nocookie'
                ? '当前模式：无 Cookie（当前会话可用，断开后不保留）'
                : '当前 Cookie 模式未知';
        this.root.innerHTML =
            '<div class="lp-wrap">' +
                this._navHeader('cookies') +
                '<div class="lp-title-row"><div><h1>Cookie 管理</h1>' +
                    '<p class="lp-sub">按网站聚合。可以进入站点逐个勾选删除，也可以一键删除整站。</p></div>' +
                    '<div class="lp-toolbar"><button type="button" class="lp-btn" data-lp-cookie-refresh="1">刷新</button></div>' +
                '</div>' +
                (this.notice.text ? '<div class="lp-notice' + (this.notice.bad ? ' bad' : '') + '">' + esc(this.notice.text) + '</div>' : '') +
                '<div class="lp-cookie-toolbar"><span class="lp-summary">' + esc(modeText) + '</span>' +
                    '<button class="lp-btn danger small" type="button" data-lp-cookie-clear="1">' +
                    (this.clearArmed ? '再点一次确认清除全部' : '清除全部') + '</button></div>' +
                '<div class="lp-site-grid" id="lpSiteList">' +
                    (!this.cookies.length
                        ? '<div class="lp-empty">当前会话没有可管理的 Cookie。</div>'
                        : this.groups.map(function (g, index) {
                            return '<article class="lp-card"><div class="lp-card-top">' +
                                '<div><h2 class="lp-name">' + esc(g.site) + '</h2>' +
                                '<p class="lp-meta">' + g.count + ' 个 Cookie' +
                                (g.domains.length ? ' · ' + esc(g.domains.join(' / ')) : '') + '</p></div>' +
                                '<div class="lp-actions">' +
                                    '<button class="lp-btn blue small" type="button" data-lp-site-open="' + index + '">进入站点</button>' +
                                    '<button class="lp-btn danger small" type="button" data-lp-site-delete="' + index + '">一键删除</button>' +
                                '</div></div></article>';
                        }).join('')) +
                '</div>' +
            '</div>';
    };

    Pages.prototype._renderCookieDetail = function (site) {
        var self = this;
        var group = null;
        for (var i = 0; i < this.groups.length; i++) {
            if (this.groups[i].site === site) { group = this.groups[i]; break; }
        }
        var rows = group ? group.cookies : [];
        this.root.innerHTML =
            '<div class="lp-wrap">' +
                this._navHeader('cookies') +
                '<div class="lp-title-row"><div><h1>' + esc(site) + '</h1>' +
                    '<p class="lp-sub">共 ' + rows.length + ' 个 Cookie · 勾选后点“删除所选”。</p></div>' +
                    '<div class="lp-toolbar"><button type="button" class="lp-btn" data-lp-cookie-back="1">返回站点</button>' +
                    '<button type="button" class="lp-btn" data-lp-cookie-refresh="1">刷新</button></div>' +
                '</div>' +
                (this.notice.text ? '<div class="lp-notice' + (this.notice.bad ? ' bad' : '') + '">' + esc(this.notice.text) + '</div>' : '') +
                '<div class="lp-detail" id="lpCookieDetail">' +
                    (rows.length
                        ? rows.map(function (c, index) {
                            return '<label class="lp-cookie-row">' +
                                '<input type="checkbox" data-lp-cookie-index="' + index + '">' +
                                '<span class="lp-cookie-main">' +
                                    '<span class="lp-cookie-name">' + esc(c.name || '(未命名)') + '</span>' +
                                    '<span class="lp-cookie-domain">' + esc(c.domain || '') + '</span>' +
                                    '<span class="lp-cookie-meta">' + esc((c.path || '/') + ' · ' + flagText(c)) + '</span>' +
                                '</span></label>';
                        }).join('')
                        : '<div class="lp-empty">该站点当前没有 Cookie。</div>') +
                '</div>' +
                '<div class="lp-toolbar" style="margin-top:12px">' +
                    '<button type="button" class="lp-btn" data-lp-select-all="1">全选</button>' +
                    '<button type="button" class="lp-btn danger" data-lp-delete-selected="1">删除所选</button>' +
                '</div>' +
            '</div>';
    };

    Pages.prototype._renderSource = function () {
        var snap = (this.tab.opts && this.tab.opts.snapshot) || {};
        var note = snap.truncated ? ' · 内容过长，已截断' : '';
        this.root.innerHTML =
            '<div class="lp-wrap">' +
                this._navHeader('') +
                '<div class="lp-title-row"><div><h1>查看源码</h1>' +
                    '<p class="lp-sub">' + esc(snap.title || '') + ' · ' + esc(snap.url || '') + note + '</p></div></div>' +
                '<div class="lp-source-tip">这是打开源码时的页面 HTML 快照；脚本运行后的 DOM 可能与此不同。</div>' +
                '<pre class="lp-source-code">' + esc(snap.source || '') + '</pre>' +
            '</div>';
    };

    /* ------------------------------------------------------------ actions */
    Pages.prototype._taskAction = function (action, id) {
        if (!id) { return; }
        var key = action + ':' + id;
        if (this.actionBusy[key]) { return; }
        if (action === 'remove' && !this.armed[id]) {
            var self = this;
            this.armed[id] = true;
            this._fillTasks();
            this._setNotice('再点一次“删除记录”确认；不会删除 A 端文件。');
            setTimeout(function () {
                if (self.armed[id]) {
                    delete self.armed[id];
                    self._fillTasks();
                }
            }, 4500);
            return;
        }
        this.actionBusy[key] = true;
        try {
            if (action === 'cancel') {
                this.net.send({ t: 'download-cancel', id: id });
                this._setNotice('正在取消任务…');
            } else if (action === 'retry') {
                this.net.send({ t: 'download-retry', id: id });
                this._setNotice('正在重新创建下载任务…');
            } else if (action === 'remove') {
                delete this.armed[id];
                this._pendingRemoves[id] = Date.now();
                this.tasks = this.tasks.filter(function (t) { return t.id !== id; });
                this._scheduleTaskCache();
                this.net.send({ t: 'download-remove', id: id });
                this._setNotice('正在删除记录（A 端文件不受影响）…');
            } else if (action === 'forget') {
                this.tasks = this.tasks.filter(function (t) { return t.id !== id; });
                this._scheduleTaskCache();
                this._setNotice('已删除本机记录。');
            } else if (action === 'prompt') {
                if (this.ui.files) {
                    this.ui.files.requestLocation(id, true);
                } else {
                    this.net.send({ t: 'download-prompt', id: id });
                }
                this._setNotice('请在保存框中选择位置。');
            }
        } finally {
            var self2 = this;
            setTimeout(function () { delete self2.actionBusy[key]; }, 800);
        }
    };

    Pages.prototype._resourceDownload = function (id) {
        if (!id) { return; }
        var key = 'resource:' + id;
        if (this.actionBusy[key]) { return; }
        this.actionBusy[key] = true;
        this.net.send({ t: 'resource-download', id: id });
        this._setNotice('已请求下载，请在保存框中选择位置。');
        var self = this;
        setTimeout(function () { delete self.actionBusy[key]; }, 1200);
    };

    Pages.prototype._openSite = function (index) {
        var group = this.groups[index];
        if (!group) { return; }
        this.goKind('cookies', { site: group.site });
    };

    Pages.prototype._deleteSite = function (index) {
        var group = this.groups[index];
        if (!group) { return; }
        this.net.send({ t: 'cookie-delete', cookies: group.cookies.map(function (c) {
            return { name: c.name, domain: c.domain, path: c.path || '/' };
        }) });
        this._setNotice('已删除站点 Cookie：' + group.site);
    };

    Pages.prototype._toggleAllCookies = function () {
        var boxes = this.root.querySelectorAll('#lpCookieDetail input[type="checkbox"]');
        var all = boxes.length > 0;
        for (var i = 0; i < boxes.length; i++) {
            if (!boxes[i].checked) { all = false; break; }
        }
        for (var j = 0; j < boxes.length; j++) { boxes[j].checked = !all; }
        var btn = this.root.querySelector('[data-lp-select-all]');
        if (btn) { btn.textContent = all ? '全选' : '取消全选'; }
    };

    Pages.prototype._deleteSelectedCookies = function () {
        var boxes = this.root.querySelectorAll('#lpCookieDetail input[type="checkbox"]');
        var site = this.tab.opts && this.tab.opts.site;
        var group = null;
        for (var i = 0; i < this.groups.length; i++) {
            if (this.groups[i].site === site) { group = this.groups[i]; break; }
        }
        if (!group) { return; }
        var targets = [];
        for (var j = 0; j < boxes.length; j++) {
            if (!boxes[j].checked) { continue; }
            var row = group.cookies[Number(boxes[j].getAttribute('data-lp-cookie-index'))];
            if (row) { targets.push({ name: row.name, domain: row.domain, path: row.path || '/' }); }
        }
        if (!targets.length) {
            this._setNotice('请先勾选要删除的 Cookie', true);
            return;
        }
        this.net.send({ t: 'cookie-delete', cookies: targets });
        this._setNotice('已删除所选 ' + targets.length + ' 个 Cookie');
    };

    Pages.prototype._clearCookies = function () {
        if (!this.clearArmed) {
            var self = this;
            this.clearArmed = true;
            this.clearTimer = setTimeout(function () {
                self.clearArmed = false;
                if (self._is('cookies')) { self.render(); }
            }, 4500);
            this._setNotice('再点一次“清除全部”确认；这会清空当前会话全部 Cookie。');
            return;
        }
        this.clearArmed = false;
        clearTimeout(this.clearTimer);
        this.net.send({ t: 'cookie-clear' });
        this._setNotice('正在清除全部 Cookie…');
    };

    Pages.prototype.focusInput = function () {
        if (!this.tab || this.tab.kind !== 'home') { return false; }
        var input = this.root.querySelector('.lp-search input');
        if (!input) { return false; }
        try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
        return true;
    };

    WH.Pages = Pages;
})();
