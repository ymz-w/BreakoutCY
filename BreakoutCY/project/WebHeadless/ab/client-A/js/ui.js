/*
 * WebHeadless A-side UI: tabs, address bar, favorites, sheets, keyboard,
 * fullscreen and connection state.  Classic script for file:// use.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var FAV_KEY = 'wh.favs.v1';
    var HOST_KEY = 'wh.host';
    var PORT_KEY = 'wh.port';
    var PATH_KEY = 'wh.path';
    var MODE_KEY = 'wh.mode';

    function $(id) { return document.getElementById(id); }

    function storeGet(key, fallback) {
        try {
            var v = localStorage.getItem(key);
            return v === null ? fallback : v;
        } catch (e) {
            return fallback;
        }
    }

    function storeSet(key, value) {
        try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function UI(net, view) {
        this.net = net;
        this.view = view;
        this.tabs = [];
        this.serverTabs = [];
        this.serverActive = '';
        this.serverUrl = '';
        this.localTabs = [];
        this.localSeq = 0;
        this.activeLocal = '';
        this.homeRemoteId = '';
        this.active = '';
        this.url = '';
        this.homepage = 'https://www.baidu.com';
        this.connected = false;
        this.uaMode = 'desktop';
        this.mode = storeGet(MODE_KEY, 'scroll') === 'mouse' ? 'mouse' : 'scroll';
        this.favs = this._loadFavs();
        this.sheet = '';
        this.badgeTimer = 0;
        this.loadingTimer = 0;
        this.onNavigate = null;
        this.onReconnect = null;
        this.onDisconnect = null;
        this.composing = false;
        this.tools = null;
        this.tabLoading = false;
        this.busyTimer = 0;
        this.loadingSafetyTimer = 0;
        this._lastNewTab = 0;

        this.el = {
            chrome: $('chrome'),
            tabstrip: $('tabstrip'),
            addr: $('addr'),
            addrForm: $('addrForm'),
            schemeIcon: $('schemeIcon'),
            starBtn: $('starBtn'),
            backBtn: $('backBtn'),
            fwdBtn: $('fwdBtn'),
            reloadBtn: $('reloadBtn'),
            screen: $('screen'),
            stage: $('stage'),
            loading: $('loading'),
            loadingText: $('loadingText'),
            connBadge: $('connBadge'),
            kbd: $('kbd'),
            backdrop: $('backdrop'),
            tabsSheet: $('tabsSheet'),
            favSheet: $('favSheet'),
            menuSheet: $('menuSheet'),
            tabsList: $('tabsList'),
            favList: $('favList'),
            tabCount: $('tabCount'),
            toast: $('toast'),
            connect: $('connect'),
            connForm: $('connForm'),
            connHost: $('connHost'),
            connPort: $('connPort'),
            connPath: $('connPath'),
            connectBtn: $('connectBtn'),
            connError: $('connError'),
            connInfo: $('connInfo'),
            favCount: $('favCount'),
            uaLabel: $('uaLabel'),
            modeBtn: $('modeBtn'),
            modeLabel: $('modeLabel'),
            progress: $('progress'),
        };

        this._init();
    }

    UI.prototype._init = function () {
        var self = this;

        // Connection form
        this.el.connHost.value = storeGet(HOST_KEY, '');
        this.el.connPort.value = storeGet(PORT_KEY, '8090');
        this.el.connPath.value = storeGet(PATH_KEY, '/');
        this.el.connForm.addEventListener('submit', function (ev) {
            ev.preventDefault();
            self._submitConnect();
        });

        // Address bar
        this.el.addrForm.addEventListener('submit', function (ev) {
            ev.preventDefault();
            var value = self.el.addr.value.trim();
            if (value) { self.navigate(value); }
            self.el.addr.blur();
        });
        this.el.addr.addEventListener('focus', function () {
            try { self.el.addr.select(); } catch (e) { /* ignore */ }
        });
        this.el.addr.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') {
                self.el.addr.value = self.url;
                self.el.addr.blur();
            }
        });

        // Nav buttons
        this.el.backBtn.addEventListener('click', function () { self._nav('back'); });
        this.el.fwdBtn.addEventListener('click', function () { self._nav('forward'); });
        this.el.reloadBtn.addEventListener('click', function () { self.reload(); });
        this.el.starBtn.addEventListener('click', function () { self.toggleFavorite(); });

        // Tabs / menu
        $('newTabBtn').addEventListener('click', function () { self.newTab(); });
        $('menuBtn').addEventListener('click', function () { self.openSheet('menu'); });
        $('sheetNewTab').addEventListener('click', function () {
            self.newTab();
            self.closeSheets();
        });
        $('favAddBtn').addEventListener('click', function () { self.toggleFavorite(); });
        $('homeBtn') && $('homeBtn').addEventListener('click', function () { self.goHome(); });

        // Bottom bar
        var bottom = $('bottom');
        bottom.addEventListener('click', function (ev) {
            var btn = ev.target.closest ? ev.target.closest('button[data-act]') : null;
            if (!btn) { return; }
            var act = btn.getAttribute('data-act');
            if (act === 'back' || act === 'forward') {
                self._nav(act);
            } else if (act === 'tabs') {
                self.openSheet('tabs');
            } else if (act === 'keyboard') {
                self.focusKeyboard();
            } else if (act === 'mode') {
                self.setMode(self.mode === 'scroll' ? 'mouse' : 'scroll');
                self.toast(self.mode === 'scroll' ? '触摸滚动模式：拖动页面，点按点击' : '鼠标模式：拖动移动指针');
            } else if (act === 'copySelection') {
                if (self.tools) { self.tools.copySelection(); }
            } else if (act === 'fullscreen') {
                self.toggleFullscreen();
            }
        });

        // Sheets
        this.el.backdrop.addEventListener('click', function () { self.closeSheets(); });
        var menu = this.el.menuSheet;
        menu.addEventListener('click', function (ev) {
            var btn = ev.target.closest ? ev.target.closest('button[data-menu]') : null;
            if (!btn) { return; }
            var act = btn.getAttribute('data-menu');
            self.closeSheets();
            if (act === 'favorites') {
                self.openSheet('favs');
            } else if (act === 'clipboard' || act === 'settings') {
                if (self.tools) { self.tools.open(act); }
            } else if (act === 'download-current') {
                self.downloadCurrent();
            } else if (act === 'downloads' || act === 'resources' || act === 'cookies') {
                self.openInternal(act);
            } else if (act === 'source') {
                self.viewSource();
            } else if (act === 'fullscreen') {
                self.toggleFullscreen();
            } else if (act === 'ua') {
                var next = self.uaMode === 'mobile' ? 'desktop' : 'mobile';
                self.setBusy(true);
                self.net.send({ t: 'mode', mode: next });
            } else if (act === 'reconnect') {
                if (self.onReconnect) { self.onReconnect(); }
            } else if (act === 'home') {
                self.goHome();
            } else if (act === 'close') {
                if (self.onDisconnect) { self.onDisconnect(); }
            }
        });

        // Keyboard
        this.el.kbd.addEventListener('compositionstart', function () { self.composing = true; });
        this.el.kbd.addEventListener('compositionend', function (ev) {
            self.composing = false;
            if (ev.data) { self.net.send({ t: 'text', text: ev.data }); }
            self.el.kbd.value = '';
        });
        this.el.kbd.addEventListener('input', function () {
            if (self.composing) { return; }
            var value = self.el.kbd.value;
            if (value) {
                self.net.send({ t: 'text', text: value });
                self.el.kbd.value = '';
            }
        });
        this.el.kbd.addEventListener('keydown', function (ev) {
            if (self.composing) { return; }
            var special = ['Enter', 'Backspace', 'Tab', 'Escape', 'Delete',
                'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
                'Home', 'End', 'PageUp', 'PageDown'];
            if (special.indexOf(ev.key) !== -1) {
                ev.preventDefault();
                self.net.send({ t: 'key', key: ev.key });
            }
        });

        // Hardware keyboard
        document.addEventListener('keydown', function (ev) {
            var tag = (ev.target && ev.target.tagName) || '';
            var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
                ev.target === self.el.kbd;
            if (ev.key === 'Escape' && self.sheet) {
                self.closeSheets();
                return;
            }
            if (typing) { return; }
            if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'l') {
                ev.preventDefault();
                self.el.addr.focus();
                return;
            }
            if (ev.ctrlKey || ev.metaKey || ev.altKey) {
                var combo = [];
                if (ev.ctrlKey) { combo.push('Control'); }
                if (ev.metaKey) { combo.push('Meta'); }
                if (ev.altKey) { combo.push('Alt'); }
                combo.push(ev.key.length === 1 ? ev.key.toUpperCase() : ev.key);
                ev.preventDefault();
                self.net.send({ t: 'key', key: combo.join('+') });
                return;
            }
            if (ev.key.length === 1) {
                ev.preventDefault();
                self.net.send({ t: 'text', text: ev.key });
            } else if (['Enter', 'Backspace', 'Tab', 'Delete', 'Escape',
                        'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
                        'Home', 'End', 'PageUp', 'PageDown', 'F5'].indexOf(ev.key) !== -1) {
                ev.preventDefault();
                self.net.send({ t: 'key', key: ev.key });
            }
        });

        // Blur the hidden keyboard when tapping the canvas.
        this.el.stage.addEventListener('pointerdown', function () {
            if (document.activeElement === self.el.kbd) {
                self.el.kbd.blur();
            }
        }, true);

        // Sheets can be dismissed three ways: the header X, the bottom 收起
        // button, or the backdrop. The old build relied on the backdrop only,
        // and its `inset: 0` is ignored by the tablet WebView, so a sheet
        // could get stuck open with no way out.
        var sheetCloses = document.querySelectorAll('.sheet-close, [data-sheet-close]');
        for (var si = 0; si < sheetCloses.length; si++) {
            sheetCloses[si].addEventListener('click', function () { self.closeSheets(); });
        }

        // Fullscreen floating button + floating toolbar. The bottom bar is
        // hidden in fullscreen, so this is the only way to reach the keyboard
        // and the exit control there.
        this.el.fsFab = $('fsFab');
        this.el.fsBar = $('fsBar');
        this.fsBarTimer = 0;
        if (this.el.fsFab) {
            this.el.fsFab.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (self.el.fsBar.hidden) { self._showFsBar(); }
                else { self._hideFsBar(); }
            });
        }
        if (this.el.fsBar) {
            this.el.fsBar.addEventListener('click', function (ev) {
                var btn = ev.target.closest ? ev.target.closest('button[data-fs]') : null;
                if (!btn) { return; }
                var act = btn.getAttribute('data-fs');
                if (act === 'keyboard') {
                    // The "keyboard" here is the TABLET's soft keyboard: focus
                    // the hidden input so the system IME rises. It is not a
                    // custom on-screen keyboard.
                    self.focusKeyboard();
                } else if (act === 'copy') {
                    if (self.tools) { self.tools.copySelection(); }
                } else if (act === 'mode') {
                    self.setMode(self.mode === 'scroll' ? 'mouse' : 'scroll');
                    self.toast(self.mode === 'scroll' ? '已切换为触摸滚动模式' : '已切换为鼠标模式');
                } else if (act === 'back') {
                    self._nav('back');
                } else if (act === 'reload') {
                    self.reload();
                } else if (act === 'tabs') {
                    self.openSheet('tabs');
                } else if (act === 'exit') {
                    self.toggleFullscreen();
                }
                self._hideFsBar();
            });
            // Tapping the page also folds the toolbar away.
            this.el.screen.addEventListener('pointerdown', function () {
                self._hideFsBar();
            }, true);
        }

        document.addEventListener('fullscreenchange', function () { self._onFullscreen(); });
        document.addEventListener('webkitfullscreenchange', function () { self._onFullscreen(); });

        this.view.setMode(this.mode);
        this._updateModeButton();
        this._renderFavs();
        this._updateFavCount();
        this._updateStar();
        this.setConnectBusy(false);
        this.hideBadge();
    };

    // ------------------------------------------------------------ connection
    UI.prototype._submitConnect = function () {
        var host = this.el.connHost.value.trim();
        var port = this.el.connPort.value.trim() || '8090';
        var path = this.el.connPath.value.trim() || '/';
        if (!host) {
            this.setConnectError('请填写 B 端 IP 或主机名');
            return;
        }
        storeSet(HOST_KEY, host);
        storeSet(PORT_KEY, port);
        storeSet(PATH_KEY, path);
        this.setConnectError('');
        this.setConnectBusy(true);
        if (this.onConnect) {
            this.onConnect(WH.buildWsUrl(host, port, path, WH.deviceId()));
        }
    };

    UI.prototype.setConnectBusy = function (busy) {
        this.el.connectBtn.disabled = !!busy;
        this.el.connectBtn.textContent = busy ? '正在连接…' : '连接';
    };

    UI.prototype.setConnectError = function (text) {
        this.el.connError.textContent = text || '';
    };

    UI.prototype.showConnect = function (message) {
        if (this.tools) { this.tools.close(); }
        this.el.connect.classList.remove('hidden');
        this.setConnectBusy(false);
        if (message) { this.setConnectError(message); }
        this.showLoading(false);
        this.hideBadge();
    };

    UI.prototype.hideConnect = function () {
        this.el.connect.classList.add('hidden');
        this.setConnectBusy(false);
        this.setConnectError('');
    };

    UI.prototype.onConnecting = function () {
        this.setConnectBusy(true);
        this.showLoading(true, '正在连接 B 端…');
        this.showBadge('连接中…', '');
    };

    UI.prototype.onOpen = function () {
        this.connected = true;
        this.showLoading(true, '已连接，正在建立会话…');
        this.hideConnect();
        this.showBadge('已连接', 'ok');
    };

    UI.prototype.onHello = function (msg) {
        this.connected = true;
        this.uaMode = msg.ua || this.uaMode;
        if (msg.viewport) {
            this.viewport = { w: Number(msg.viewport.w) || 1280, h: Number(msg.viewport.h) || 800 };
        }
        this._updateUa();
        this.homepage = msg.homepage || this.homepage;
        this.hideConnect();
        this.setConnectBusy(false);
        this.showLoading(true, '正在加载页面…');
        this.showBadge('会话就绪', 'ok');
    };

    UI.prototype.onClose = function (manual) {
        this.connected = false;
        this.setBusy(false);
        if (this.tools) { this.tools.close(); }
        this.localTabs = [];
        this.activeLocal = '';
        this._rebuildTabs();
        this.renderTabs();
        this.renderTabsList();
        this._syncLocalVisibility();
        if (manual) {
            this.showConnect('');
        } else {
            this.showLoading(true, '连接中断，正在重连…');
            this.showBadge('已断开', 'bad', true);
        }
    };

    UI.prototype.onReconnecting = function (attempt) {
        this.connected = false;
        this.showLoading(true, '正在重连（' + attempt + '/6）…');
        this.showBadge('重连中 ' + attempt + '/6', 'bad', true);
    };

    UI.prototype.onExhausted = function () {
        this.setConnectBusy(false);
        this.showConnect('无法连接 B 端，请检查 IP、端口和 setup.bat 是否运行。');
        this.showLoading(false);
        this.showBadge('连接失败', 'bad', true);
    };

    UI.prototype.onNetError = function (message) {
        if (!this.connected) {
            this.setConnectError(message || '连接失败');
            this.setConnectBusy(false);
        } else {
            this.toast(message || '网络错误', true);
        }
    };

    UI.prototype.showLoading = function (show, text) {
        var self = this;
        if (text) { this.el.loadingText.textContent = text; }
        if (show) {
            this.el.loading.classList.remove('hidden');
            clearTimeout(this.loadingTimer);
            // Never let a stale frame/state condition cover the page forever.
            clearTimeout(this.loadingSafetyTimer);
            this.loadingSafetyTimer = setTimeout(function () {
                if (!self.el.loading.classList.contains('hidden')) {
                    self.el.loading.classList.add('hidden');
                    if (self.connected) {
                        self.showBadge('仍在加载', 'bad', true);
                    }
                }
            }, 25000);
        } else {
            this.el.loading.classList.add('hidden');
            clearTimeout(this.loadingSafetyTimer);
        }
    };

    UI.prototype.hideLoadingSoon = function () {
        var self = this;
        clearTimeout(this.loadingTimer);
        this.loadingTimer = setTimeout(function () {
            self.el.loading.classList.add('hidden');
            clearTimeout(self.loadingSafetyTimer);
        }, 180);
    };

    // ----------------------------------------------------------------- state
    UI.prototype.onState = function (msg) {
        if (msg.ua) { this.uaMode = msg.ua; this._updateUa(); }
        this.homepage = msg.homepage || this.homepage;
        if (msg.viewport) {
            this.viewport = { w: Number(msg.viewport.w) || 1280, h: Number(msg.viewport.h) || 800 };
        }
        this.serverTabs = Array.isArray(msg.tabs) ? msg.tabs.filter(function (t) {
            return t && typeof t.id === 'string';
        }) : [];
        this.serverActive = msg.active || '';
        this.serverUrl = msg.url || '';
        if (!this.serverTabs.some(function (t) { return t.id === this.serverActive; }, this)) {
            this.serverActive = this.serverTabs.length ? this.serverTabs[0].id : '';
        }
        if (this.homeRemoteId) {
            var hiddenHome = this._serverById(this.homeRemoteId);
            if (!hiddenHome) {
                this.homeRemoteId = '';
            } else if (hiddenHome.url && hiddenHome.url !== 'http://webheadless.local/' &&
                       hiddenHome.url !== 'about:blank' && !/^http:\/\/webheadless\.local\/?$/.test(hiddenHome.url)) {
                // The hidden tab has been reused/navigated, so it is no
                // longer a duplicate of the native home page.
                this.homeRemoteId = '';
            }
        }
        // The B-side browser needs at least one real page, and it recreates
        // its old start page whenever the last remote tab closes.  Never show
        // that page: replace "no tabs + legacy home" with the native home.
        if (!this.localTabs.length && this.serverTabs.length === 1 &&
                this._isLegacyHomeTab(this.serverTabs[0])) {
            this.homeRemoteId = this.serverActive;
            this.openLocalTab('home', {}, true);
            return;
        }
        if (this.activeLocal && !this._localById(this.activeLocal)) {
            this.activeLocal = '';
        }
        this._rebuildTabs();
        this.tabLoading = this.activeLocal ? false : !!msg.loading;
        this.renderTabs();
        this.renderTabsList();
        this._updateAddress();
        this._updateStar();
        this._updateConnInfo();
        this.el.tabCount.textContent = String(this.tabs.length || 1);
        this._syncLocalVisibility();
        this.setBusy(this.tabLoading);
        if (!this.tabLoading) {
            this.hideLoadingSoon();
        } else if (this.view.hasFrame) {
            // A page can still be fetching subresources after it already
            // renders.  Once a frame exists the overlay must never hide it.
            this.hideLoadingSoon();
        }
    };

    UI.prototype._localById = function (id) {
        for (var i = 0; i < this.localTabs.length; i++) {
            if (this.localTabs[i].id === id) { return this.localTabs[i]; }
        }
        return null;
    };

    UI.prototype._serverById = function (id) {
        for (var i = 0; i < this.serverTabs.length; i++) {
            if (this.serverTabs[i].id === id) { return this.serverTabs[i]; }
        }
        return null;
    };

    UI.prototype._isLegacyHomeTab = function (tab) {
        if (!tab) { return false; }
        var url = String(tab.url || '');
        return /^http:\/\/webheadless\.local\/?$/i.test(url) ||
            /^about:blank$/i.test(url);
    };

    /*
     * A-side native pages live in the same tab strip as remote browser tabs.
     * Their ids are local-only; the server never learns about them.  When a
     * local tab is active we keep showing it even as remote state messages
     * keep arriving (the hidden remote tab may still be loading).
     */
    UI.prototype._rebuildTabs = function () {
        var locals = this.localTabs.map(function (t) {
            return {
                id: t.id,
                title: t.title,
                url: t.url,
                local: true,
                active: t.id === this.activeLocal,
                loading: false,
            };
        }, this);
        var hasLocalHome = this.localTabs.some(function (t) { return t.kind === 'home'; });
        var visibleServer = this.serverTabs.filter(function (t) {
            return !(this.homeRemoteId && t.id === this.homeRemoteId && hasLocalHome);
        }, this);
        this.tabs = visibleServer.concat(locals);
        if (this.el && this.el.tabCount) {
            this.el.tabCount.textContent = String(this.tabs.length || 1);
        }
        if (this.activeLocal && this._localById(this.activeLocal)) {
            this.active = this.activeLocal;
            var local = this._localById(this.activeLocal);
            this.url = local.url;
        } else {
            this.activeLocal = '';
            this.active = this.serverActive;
            if (!this.tabs.some(function (t) { return t.id === this.active; }, this)) {
                this.active = this.tabs.length ? this.tabs[0].id : '';
            }
            if (this.active && this._localById(this.active)) {
                this.activeLocal = this.active;
                this.url = this._localById(this.active).url;
            } else {
                var remote = this._serverById(this.active);
                this.url = this.serverUrl || (remote && remote.url) || '';
            }
        }
    };

    UI.prototype._syncLocalVisibility = function () {
        var local = this.activeLocal ? this._localById(this.activeLocal) : null;
        if (local) {
            this.el.stage.classList.add('local-open');
            if (this.pages) { this.pages.show(local); }
        } else {
            this.el.stage.classList.remove('local-open');
            if (this.pages) { this.pages.hide(); }
            if (this.view && this.view.layout) { this.view.layout(); }
        }
        if (this.audio) {
            this.audio.setContextActive(!local);
        }
    };

    UI.prototype.setBusy = function (busy) {
        var self = this;
        busy = !!busy;
        this.el.chrome.classList.toggle('busy', busy);
        clearTimeout(this.busyTimer);
        if (busy) {
            // If a page/server never answers, the animated bar would stay
            // forever.  Input and navigation remain available; just stop
            // claiming that this particular operation is still in flight.
            this.busyTimer = setTimeout(function () {
                self.el.chrome.classList.remove('busy');
            }, 30000);
        }
    };

    UI.prototype._updateAddress = function () {
        var url = this.url || '';
        if (document.activeElement !== this.el.addr) {
            this.el.addr.value = url;
        }
        var secure = /^https:/i.test(url);
        this.el.schemeIcon.innerHTML = secure
            ? '<svg class="ic"><use href="#i-lock"/></svg>'
            : '<svg class="ic"><use href="#i-globe"/></svg>';
    };

    UI.prototype._updateUa = function () {
        if (this.el.uaLabel) {
            this.el.uaLabel.textContent = this.uaMode === 'desktop' ? '桌面 UA' : '安卓 UA';
        }
    };

    UI.prototype._updateConnInfo = function () {
        if (this.el.connInfo) {
            this.el.connInfo.textContent = this.net.url || '—';
        }
    };

    UI.prototype._updateStar = function () {
        this.el.starBtn.classList.toggle('active', this._isFav(this.url));
    };

    UI.prototype._updateFavCount = function () {
        if (this.el.favCount) {
            this.el.favCount.textContent = this.favs.length ? String(this.favs.length) : '';
        }
    };

    // ------------------------------------------------------------------ tabs
    UI.prototype.renderTabs = function () {
        var self = this;
        var strip = this.el.tabstrip;
        strip.innerHTML = '';
        this.tabs.forEach(function (tab) {
            var el = document.createElement('div');
            el.className = 'tab' + (tab.id === self.active ? ' active' : '');
            el.setAttribute('role', 'tab');
            el.setAttribute('aria-selected', tab.id === self.active ? 'true' : 'false');
            el.title = tab.title + '\n' + tab.url;
            el.innerHTML =
                '<span class="dot"></span>' +
                '<span class="t-title">' + esc(tab.title || '新标签页') + '</span>' +
                '<span class="t-close" role="button" aria-label="关闭标签页">' +
                '<svg class="ic"><use href="#i-close"/></svg></span>';
            el.addEventListener('click', function (ev) {
                if (ev.target.closest('.t-close')) {
                    ev.stopPropagation();
                    self.closeTab(tab.id);
                    return;
                }
                self.activateTab(tab.id);
            });
            strip.appendChild(el);
        });
    };

    UI.prototype.renderTabsList = function () {
        var self = this;
        var list = this.el.tabsList;
        list.innerHTML = '';
        if (!this.tabs.length) {
            list.innerHTML = '<div class="empty">还没有标签页</div>';
            return;
        }
        this.tabs.forEach(function (tab) {
            var item = document.createElement('div');
            item.className = 'list-item' + (tab.id === self.active ? ' active' : '');
            item.innerHTML =
                '<span class="li-icon"><svg class="ic"><use href="#i-globe"/></svg></span>' +
                '<span class="li-main"><span class="li-title">' + esc(tab.title || '新标签页') +
                '</span><span class="li-url">' + esc(tab.url || '') + '</span></span>' +
                '<button class="li-close" type="button" aria-label="关闭"><svg class="ic"><use href="#i-close"/></svg></button>';
            item.addEventListener('click', function (ev) {
                if (ev.target.closest('.li-close')) {
                    self.closeTab(tab.id);
                    return;
                }
                self.activateTab(tab.id);
                self.closeSheets();
            });
            list.appendChild(item);
        });
    };

    UI.prototype.activateTab = function (id) {
        if (!id || id === this.active) { return; }
        var local = this._localById(id);
        if (local) {
            this.activeLocal = id;
            this._rebuildTabs();
            this.renderTabs();
            this.renderTabsList();
            this._updateAddress();
            this._updateStar();
            this._syncLocalVisibility();
            this.setBusy(false);
            this.hideLoadingSoon();
            return;
        }
        if (!this.net.isOpen()) { this.toast('尚未连接 B 端', true); return; }
        this.activeLocal = '';
        this.net.send({ t: 'tab', a: 'activate', id: id });
        this.setBusy(true);
    };

    UI.prototype.closeTab = function (id) {
        var local = this._localById(id);
        if (local) {
            var wasActive = this.activeLocal === id;
            this.localTabs = this.localTabs.filter(function (t) { return t.id !== id; });
            if (wasActive) { this.activeLocal = ''; }
            if (!this.localTabs.length && this.serverTabs.length === 1 &&
                    this._isLegacyHomeTab(this.serverTabs[0])) {
                // Closing the last native home tab must not reveal B's old
                // start page.  A new tab is a native home tab.
                this.homeRemoteId = this.serverActive;
                this.openLocalTab('home', {}, true);
                return;
            }
            this._rebuildTabs();
            this.renderTabs();
            this.renderTabsList();
            this._updateAddress();
            this._updateStar();
            this._syncLocalVisibility();
            this.setBusy(false);
            return;
        }
        if (!this.net.isOpen()) { return; }
        this.setBusy(true);
        this.net.send({ t: 'tab', a: 'close', id: id });
    };

    UI.prototype.newTab = function () {
        if (!this.net.isOpen()) { this.toast('尚未连接 B 端', true); return; }
        var now = Date.now();
        if (now - this._lastNewTab < 400) { return; }
        this._lastNewTab = now;
        this.openLocalTab('home', {}, true);
    };

    UI.prototype._makeLocalTab = function (kind, opts, activate) {
        this.localSeq += 1;
        var id = 'L' + this.localSeq;
        var meta = kind === 'home' ? { title: '主页', url: 'http://webheadless.local/' }
            : kind === 'downloads' ? { title: '下载列表', url: 'http://webheadless.local/downloads' }
            : kind === 'resources' ? { title: '资源嗅探', url: 'http://webheadless.local/downloads?tab=resources' }
            : kind === 'cookies' ? { title: 'Cookie 管理', url: 'http://webheadless.local/cookies' }
            : kind === 'source' ? { title: '查看源码', url: 'http://webheadless.local/source' }
            : { title: '新标签页', url: 'http://webheadless.local/' };
        var entry = { kind: kind, opts: opts || {} };
        var tab = {
            id: id,
            local: true,
            kind: kind,
            opts: opts || {},
            title: meta.title,
            url: meta.url,
            history: [entry],
            index: 0,
        };
        this.localTabs.push(tab);
        if (activate !== false) {
            this.activeLocal = id;
        }
        this._rebuildTabs();
        this.renderTabs();
        this.renderTabsList();
        this._updateAddress();
        this._updateStar();
        this._syncLocalVisibility();
        this.setBusy(false);
        return tab;
    };

    UI.prototype.openLocalTab = function (kind, opts, activate) {
        var tab = this._makeLocalTab(kind, opts, activate);
        if (activate !== false) { this.hideLoadingSoon(); }
        return tab;
    };

    UI.prototype.setLocalPageInTab = function (tab, kind, opts, push) {
        var meta = null;
        if (kind === 'home') { meta = { title: '主页', url: 'http://webheadless.local/' }; }
        else if (kind === 'downloads') { meta = { title: '下载列表', url: 'http://webheadless.local/downloads' }; }
        else if (kind === 'resources') { meta = { title: '资源嗅探', url: 'http://webheadless.local/downloads?tab=resources' }; }
        else if (kind === 'cookies') { meta = { title: 'Cookie 管理', url: 'http://webheadless.local/cookies' }; }
        else if (kind === 'source') { meta = { title: '查看源码', url: 'http://webheadless.local/source' }; }
        if (!meta) { return; }
        tab.kind = kind;
        tab.opts = opts || {};
        tab.title = meta.title;
        tab.url = meta.url;
        if (push !== false) {
            tab.history = tab.history.slice(0, tab.index + 1);
            tab.history.push({ kind: kind, opts: opts || {} });
            tab.index = tab.history.length - 1;
        } else {
            tab.history[tab.index] = { kind: kind, opts: opts || {} };
        }
        this._rebuildTabs();
        this.renderTabs();
        this.renderTabsList();
        this._updateAddress();
        this._updateStar();
    };

    UI.prototype.openSourceTab = function (snapshot) {
        var tab = this.openLocalTab('source', { snapshot: snapshot }, true);
        tab.title = '查看源码 · ' + (snapshot.title || '未命名页面');
        this._rebuildTabs();
        this.renderTabs();
        this.renderTabsList();
        this._updateAddress();
        this._updateStar();
    };

    // ------------------------------------------------------------------- nav
    UI.prototype.navigate = function (input) {
        if (!input) { return; }
        if (!this.connected || !this.net.isOpen()) {
            this.toast('尚未连接 B 端', true);
            return;
        }
        var localKind = this._localKindForUrl(input);
        if (localKind) {
            this.openLocalTab(localKind, {}, true);
            return;
        }
        if (this.activeLocal) {
            // A native page cannot itself become a remote tab.  For the
            // initial native home page, reuse the hidden remote homepage tab
            // so a URL typed on the home page replaces it in place.  Other
            // native pages create a fresh remote tab.
            var localTab = this._localById(this.activeLocal);
            var reuseHome = !!(localTab && localTab.kind === 'home' &&
                this.homeRemoteId && this.serverActive === this.homeRemoteId);
            this.localTabs = this.localTabs.filter(function (t) {
                return t.id !== this.activeLocal;
            }, this);
            this.activeLocal = '';
            // Reveal the remote tabs so the new/current remote tab is the
            // active one; a second local home tab must not steal focus.
            this.homeRemoteId = '';
            this._rebuildTabs();
            this.renderTabs();
            this.renderTabsList();
            this._syncLocalVisibility();
            this.setBusy(true);
            if (reuseHome) {
                this.net.send({ t: 'nav', a: 'goto', url: input });
            } else {
                this.net.send({ t: 'tab', a: 'new', url: input });
            }
            return;
        }
        this.setBusy(true);
        this.net.send({ t: 'nav', a: 'goto', url: input });
        if (this.onNavigate) { this.onNavigate(input); }
    };

    UI.prototype._localKindForUrl = function (input) {
        var value = String(input || '').trim();
        if (!value) { return ''; }
        var parsed;
        try { parsed = new URL(value); } catch (e) { return ''; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { return ''; }
        if (parsed.hostname !== 'webheadless.local') { return ''; }
        if (parsed.pathname === '/' || parsed.pathname === '') { return 'home'; }
        if (parsed.pathname === '/downloads') {
            return (parsed.searchParams.get('tab') === 'resources') ? 'resources' : 'downloads';
        }
        if (parsed.pathname === '/cookies') { return 'cookies'; }
        return '';
    };

    UI.prototype._nav = function (action) {
        if (!this.connected) { return; }
        if (this.activeLocal) {
            var moved = false;
            if (action === 'back' && this.pages) { moved = this.pages.goBack(); }
            else if (action === 'forward' && this.pages) { moved = this.pages.goForward(); }
            if (!moved) {
                this.toast(action === 'back' ? '已经是本页最早的位置' : '没有更后的页面');
            }
            return;
        }
        this.setBusy(true);
        this.net.send({ t: 'nav', a: action });
    };

    UI.prototype.reload = function () {
        if (this.activeLocal) {
            if (this.pages) { this.pages.reload(); }
            return;
        }
        if (!this.connected) { return; }
        this.setBusy(true);
        this.net.send({ t: 'nav', a: 'reload' });
    };

    UI.prototype.goHome = function () {
        if (!this.connected) { return; }
        this.openLocalTab('home', {}, true);
    };

    UI.prototype.openInternal = function (page) {
        if (!this.connected || !this.net.isOpen()) {
            this.toast('尚未连接 B 端', true);
            return;
        }
        this.closeSheets();
        var kind = page === 'cookies' ? 'cookies'
            : page === 'resources' || page === 'sniffer' ? 'resources'
            : 'downloads';
        this.openLocalTab(kind, {}, true);
    };

    UI.prototype.downloadCurrent = function () {
        if (!this.connected || !this.net.isOpen()) {
            this.toast('尚未连接 B 端', true);
            return;
        }
        if (this.activeLocal) {
            this.toast('请先切回远端网页，再下载当前页面', true);
            return;
        }
        this.net.send({ t: 'download-current' });
        this.toast('正在准备下载当前页面…');
    };

    UI.prototype.viewSource = function () {
        if (!this.connected || !this.net.isOpen()) {
            this.toast('尚未连接 B 端', true);
            return;
        }
        if (this.activeLocal) {
            this.toast('请先切回远端网页，再查看源码', true);
            return;
        }
        this.setBusy(true);
        this.net.send({ t: 'source-get' });
    };

    // -------------------------------------------------------------- favorites
    UI.prototype._loadFavs = function () {
        try {
            var raw = localStorage.getItem(FAV_KEY);
            var arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr.filter(function (x) {
                return x && typeof x.url === 'string';
            }).slice(0, 80) : [];
        } catch (e) {
            return [];
        }
    };

    UI.prototype._saveFavs = function () {
        storeSet(FAV_KEY, JSON.stringify(this.favs.slice(0, 80)));
        this._updateFavCount();
    };

    UI.prototype._isFav = function (url) {
        if (!url) { return false; }
        return this.favs.some(function (f) { return f.url === url; });
    };

    UI.prototype.toggleFavorite = function () {
        var url = this.url;
        if (!url || /^about:blank$/i.test(url)) {
            this.toast('当前页面不可收藏', true);
            return;
        }
        var idx = -1;
        for (var i = 0; i < this.favs.length; i++) {
            if (this.favs[i].url === url) { idx = i; break; }
        }
        if (idx >= 0) {
            this.favs.splice(idx, 1);
            this.toast('已取消收藏');
        } else {
            var title = '';
            for (var j = 0; j < this.tabs.length; j++) {
                if (this.tabs[j].id === this.active) { title = this.tabs[j].title; break; }
            }
            this.favs.unshift({ url: url, title: title || url, ts: Date.now() });
            this.toast('已收藏');
        }
        this._saveFavs();
        this._renderFavs();
        this._updateStar();
    };

    UI.prototype._renderFavs = function () {
        var self = this;
        var list = this.el.favList;
        list.innerHTML = '';
        if (!this.favs.length) {
            list.innerHTML = '<div class="empty">还没有收藏。<br>打开喜欢的页面，点地址栏右侧的 ★ 即可收藏。</div>';
            return;
        }
        this.favs.forEach(function (fav, index) {
            var item = document.createElement('div');
            item.className = 'list-item';
            item.innerHTML =
                '<span class="li-icon" style="color:#ffce4d"><svg class="ic"><use href="#i-star"/></svg></span>' +
                '<span class="li-main"><span class="li-title">' + esc(fav.title || fav.url) +
                '</span><span class="li-url">' + esc(fav.url) + '</span></span>' +
                '<button class="li-del" type="button" aria-label="删除收藏"><svg class="ic"><use href="#i-trash-2"/></svg></button>';
            item.addEventListener('click', function (ev) {
                if (ev.target.closest('.li-del')) {
                    self.favs.splice(index, 1);
                    self._saveFavs();
                    self._renderFavs();
                    self._updateStar();
                    return;
                }
                self.closeSheets();
                self.navigate(fav.url);
            });
            list.appendChild(item);
        });
    };

    // ----------------------------------------------------------------- sheets
    UI.prototype.openSheet = function (name) {
        var self = this;
        var target = name === 'tabs' ? this.el.tabsSheet
            : name === 'favs' ? this.el.favSheet : this.el.menuSheet;
        // Tapping the same entry again folds the sheet away.
        if (this.sheet === name && target && target.classList.contains('open')) {
            this.closeSheets();
            return;
        }
        this.closeSheets();
        this.sheet = name;
        var el = target;
        if (name === 'tabs') { this.renderTabsList(); }
        if (name === 'favs') { this._renderFavs(); }
        if (name === 'menu') { this._updateConnInfo(); }
        this.el.backdrop.classList.add('open');
        el.classList.add('open');
        // next frame so the transition runs
        requestAnimationFrame(function () {
            el.classList.add('open');
        });
        this.el.backdrop.onclick = function () { self.closeSheets(); };
    };

    UI.prototype.closeSheets = function () {
        this.sheet = '';
        this.el.backdrop.classList.remove('open');
        this.el.tabsSheet.classList.remove('open');
        this.el.favSheet.classList.remove('open');
        this.el.menuSheet.classList.remove('open');
        if (this.tools) { this.tools.close(); }
    };

    // --------------------------------------------------------------- keyboard
    UI.prototype.focusKeyboard = function () {
        if (this.activeLocal) {
            if (this.pages && this.pages.focusInput()) {
                this.toast('已聚焦页面输入框');
            } else {
                this.toast('请直接点击页面里的输入框');
            }
            return;
        }
        var kbd = this.el.kbd;
        try {
            kbd.focus({ preventScroll: true });
        } catch (e) {
            kbd.focus();
        }
        this.toast('已打开平板键盘');
    };

    // -------------------------------------------------------------- fullscreen
    /*
     * Two mechanisms, because device A is inconsistent:
     *
     * 1. The real Fullscreen API, when the WebView implements it and grants it.
     * 2. A CSS immersive mode (`body.fs-css`) that simply hides the chrome and
     *    stretches the stage to the viewport.
     *
     * The old code only tried (1). On device A requestFullscreen is either
     * missing or silently rejected, so the button did nothing at all. We now
     * always apply the CSS mode first, then upgrade to real fullscreen if the
     * API accepts - and we never end up in a state where nothing happened.
     */
    UI.prototype.toggleFullscreen = function () {
        var self = this;
        var doc = document;
        var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
        var cssOn = document.body.classList.contains('fs-css');

        if (fsEl || cssOn) {
            if (fsEl) {
                var exit = doc.exitFullscreen || doc.webkitExitFullscreen;
                if (exit) {
                    try {
                        var r = exit.call(doc);
                        if (r && r.catch) { r.catch(function () { /* ignore */ }); }
                    } catch (e) { /* ignore */ }
                }
            }
            document.body.classList.remove('fs-css');
            this._afterFullscreen();
            return;
        }

        document.body.classList.add('fs-css');
        this._afterFullscreen();

        var el = doc.documentElement;
        var req = el.requestFullscreen || el.webkitRequestFullscreen ||
            el.mozRequestFullScreen || el.msRequestFullscreen;
        if (!req) { return; }
        try {
            var p = req.call(el);
            if (p && p.catch) {
                // Rejection just means we stay in CSS immersive mode.
                p.catch(function () { /* CSS mode already active */ });
            }
        } catch (e) { /* CSS mode already active */ }
    };

    UI.prototype._onFullscreen = function () {
        var doc = document;
        var fs = doc.fullscreenElement || doc.webkitFullscreenElement;
        // Leaving real fullscreen keeps CSS mode only if it was user-selected;
        // when the API took over, its own change event governs the body class.
        if (fs) { document.body.classList.add('fs-css'); }
        this._afterFullscreen();
    };

    UI.prototype._afterFullscreen = function () {
        var self = this;
        var on = document.body.classList.contains('fs-css');
        if (this.el.fsFab) { this.el.fsFab.hidden = !on; }
        if (!on) { this._hideFsBar(); }
        // The viewport changes after the class lands; relayout a couple of
        // times so the canvas mapping stays correct through the transition.
        setTimeout(function () { self.view.layout(); }, 60);
        setTimeout(function () { self.view.layout(); }, 320);
    };

    UI.prototype._showFsBar = function () {
        if (!this.el.fsBar) { return; }
        this.el.fsBar.hidden = false;
        this.el.fsFab && this.el.fsFab.classList.add('open');
        clearTimeout(this.fsBarTimer);
        var self = this;
        this.fsBarTimer = setTimeout(function () { self._hideFsBar(); }, 6000);
    };

    UI.prototype._hideFsBar = function () {
        if (!this.el.fsBar) { return; }
        this.el.fsBar.hidden = true;
        this.el.fsFab && this.el.fsFab.classList.remove('open');
        clearTimeout(this.fsBarTimer);
    };

    // ------------------------------------------------------------------ misc
    UI.prototype.setMode = function (mode) {
        this.mode = mode === 'mouse' ? 'mouse' : 'scroll';
        this.view.setMode(this.mode);
        storeSet(MODE_KEY, this.mode);
        this._updateModeButton();
    };

    UI.prototype._updateModeButton = function () {
        var scroll = this.mode === 'scroll';
        this.el.modeLabel.textContent = scroll ? '滚动' : '鼠标';
        this.el.modeBtn.classList.toggle('active', scroll);
        this.el.modeBtn.querySelector('svg use').setAttribute(
            'href', scroll ? '#i-scroll' : '#i-mouse');
        var fsLabel = $('fsModeLabel');
        if (fsLabel) {
            fsLabel.textContent = scroll ? '鼠标模式' : '触摸模式';
            var fsBtn = fsLabel.closest ? fsLabel.closest('button') : null;
            var fsUse = fsBtn ? fsBtn.querySelector('svg use') : null;
            if (fsUse) { fsUse.setAttribute('href', scroll ? '#i-mouse' : '#i-scroll'); }
        }
    };

    UI.prototype.showBadge = function (text, cls, sticky) {
        var el = this.el.connBadge;
        el.textContent = text;
        el.className = 'conn-badge show ' + (cls || '');
        clearTimeout(this.badgeTimer);
        if (!sticky) {
            var self = this;
            this.badgeTimer = setTimeout(function () { self.hideBadge(); }, 2600);
        }
    };

    UI.prototype.hideBadge = function () {
        if (this.el.connBadge) {
            this.el.connBadge.classList.remove('show');
        }
    };

    UI.prototype.toast = function (text, bad) {
        var el = this.el.toast;
        el.textContent = text;
        el.className = 'toast show' + (bad ? ' bad' : '');
        clearTimeout(this.toastTimer);
        var self = this;
        this.toastTimer = setTimeout(function () {
            el.classList.remove('show');
        }, 2300);
    };

    WH.UI = UI;
})();
