/*
 * FileBridge A-side UI.
 *
 * Online: browse/download/upload Windows files through the B-side HTTP API.
 * Offline: full virtual filesystem in IndexedDB, with preview + text editor.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};
    var API = WH.Api;
    var DB = WH.DB;
    var Preview = WH.Preview;

    var HOST_KEY = 'fb.host';
    var PORT_KEY = 'fb.port';
    var CLIP_AUTO_KEY = 'fb.clipAuto';
    var LOCAL_PARENT_KEY = 'fb.localParent';
    var DEVICE_KEY = 'fb.device';
    var REMOTE_PATHS_KEY = 'fb.remotePaths';
    var PREVIEW_MAX_KEY = 'fb.previewMaxMB';
    var SEARCH_DEPTH_KEY = 'fb.searchDepth';
    var DEFAULT_SEARCH_DEPTH = 3;
    var MAX_SEARCH_DEPTH = 20;
    var SORT_KEY = 'fb.sortKey';
    var SORT_DIR_KEY = 'fb.sortDir';
    // 最大文件打开限制：用户在设置里自定义，默认 10 MB，0 = 不限制。
    var DEFAULT_PREVIEW_MAX_MB = 10;
    // 文本文档（txt / md / 日志 / 代码等）是另一套规则：无论上面的设置是多少，
    // 都只显示前 1 MB，避免大文本把平板页面撑爆。
    var TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) { n.className = cls; }
        if (text !== undefined) { n.textContent = text; }
        return n;
    }
    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function fmtSize(n) { return WH.fmtSize(n); }
    function extOf(name) { return WH.extOf(name); }

    /*
     * Does this error mean "something with that name is already there"?
     *
     * The B-side server words it "同名文件已存在（未允许覆盖）" / "同名文件夹已存在"
     * and the local store says "同名文件或文件夹已存在", so both are matched here
     * and turned into the overwrite / auto-rename prompt rather than a dead end.
     */
    function isNameConflict(err) {
        var m = String((err && err.message) || err || '');
        return /同名|已存在|重名/.test(m);
    }

    function fmtDate(value) {
        if (!value) { return ''; }
        var d;
        if (typeof value === 'number') { d = new Date(value); }
        else if (/^\d{4}-\d{2}-\d{2} /.test(value)) { return value.slice(0, 16); }
        else { d = new Date(value); }
        if (isNaN(d.getTime())) { return String(value).slice(0, 16); }
        var p = function (x) { return x < 10 ? '0' + x : String(x); };
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    var TYPE_MAP = {        pdf: 'pdf', doc: 'doc', docx: 'doc', rtf: 'doc', odt: 'doc',
        xls: 'xls', xlsx: 'xls', csv: 'xls', ods: 'xls',
        ppt: 'ppt', pptx: 'ppt', odp: 'ppt',
        jpg: 'img', jpeg: 'img', png: 'img', gif: 'img', webp: 'img',
        bmp: 'img', svg: 'img', ico: 'img', avif: 'img',
        mp4: 'vid', webm: 'vid', mov: 'vid', mkv: 'vid', avi: 'vid', m4v: 'vid',
        mp3: 'aud', wav: 'aud', ogg: 'aud', flac: 'aud', m4a: 'aud', aac: 'aud',
        zip: 'zip', rar: 'zip', '7z': 'zip', tar: 'zip', gz: 'zip', bz2: 'zip',
        txt: 'txt', md: 'txt', log: 'txt', json: 'code', js: 'code', ts: 'code',
        css: 'code', html: 'code', htm: 'code', xml: 'code', py: 'code',
        java: 'code', c: 'code', cpp: 'code', h: 'code', sh: 'code', bat: 'code',
        ps1: 'code', sql: 'code', yml: 'code', yaml: 'code', ini: 'code',
    };

    /*
     * 最大文件打开限制：`fb.previewMaxMB`，默认 10 MB，0 = 不限制。
     * 图片 / 视频 / PDF / Office 等超过限制时不打开，并提示可以在设置里调整。
     * 文本文档是固定规则，不受这个设置影响：只显示前 1 MB（见
     * TEXT_PREVIEW_MAX_BYTES）。
     */

    var App = {
        seg: 'b',
        bPath: '',
        bParent: null,
        bData: null,
        // Which remote machine the first tab is showing. `id === ''` is B;
        // anything else is a C machine registered at B.
        device: { id: '', name: 'B 端' },
        devices: [],              // C machines linked at B
        devicesLoaded: false,
        // 设备面板里的就地对反馈：正在测试的 C、每台 C 最近一次测试结果、
        // 以及等待确认移除的 C（不用 window.confirm，平板 WebView 里可能
        // 根本不弹对话框，按钮就显得“点了没反应”）。
        devBusy: '',
        devStatusById: {},
        devConfirm: '',
        remotePaths: {},          // per-device last browsed path
        // Clipboard is per machine: B's Windows clipboard and each C's are
        // different. '' means B.
        clipTarget: '',
        clipLast: {},
        // Active "copy between computers" sheet.
        xf: null,
        xfPoll: 0,
        editorDevice: '',
        editorSeg: '',
        // Third source: files already on THIS device, read via file:// paths.
        devPath: '',
        devParent: null,
        devEntries: [],
        devReady: null,          // result of DevFS.probe(), null until checked
        localParent: 'root',
        localNode: null,
        // Human-readable path of the open IndexedDB folder, for the string
        // path mode (e.g. "/本机文件/照片").
        localPathText: '/本机文件',
        // Open media/document viewer (WH.Pane) and what kind it is showing.
        viewer: null,
        viewerKind: '',
        // Current download cancellation handle + generation counter. Bumping
        // the generation invalidates the queued items so "取消" really stops
        // the transfer instead of letting it run to completion.
        dlAbort: null,
        dlSession: 0,
        entries: [],
        search: '',
        // Deep-search state. searchResults is replaced atomically per query;
        // while it is null the list falls back to filtering the current folder.
        searchResults: null,
        _searchSeq: 0,
        _searching: false,
        _searchKeyDone: '',
        _shownEntries: [],
        _viewerImages: [],
        _viewerImageIndex: -1,
        _viewerNavBusy: false,
        batchDelete: null,
        sortKey: 'name',
        sortDir: 'asc',
        // Per-folder list scroll positions (in memory). Entries are pruned to
        // the current folder's ancestors whenever the list navigates, so only
        // parent positions survive and an exited child starts at the top next
        // time.
        scrollPos: {},
        _listKey: null,
        _pendingScroll: null,
        connected: false,
        configured: false,
        loadToken: 0,
        clipTimer: 0,
        clipOpen: false,
        downloadQueue: [],
        downloadBusy: false,
        downloadTotal: 0,
        downloadDone: 0,
        promptResolve: null,
        confirmResolve: null,
        // Currently open inline row operation: {key, op, entry}
        ops: null,
        selected: null,
        // Multi-select: mode + selected row keys (cleared on navigation and
        // after a batch operation).
        selectMode: false,
        selSet: {},
        // VSCode-style editor pane (本机文件 tab only)
        editorOpen: false,
        editorEntry: null,
        editorSavedText: '',
        editorDirty: false,
        el: {},

        async init() {
            this.cache();
            this.bind();
            this.restoreSettings();
            this.updateDeviceChrome();
            this.restoreLocalParent();
            this.el.clipAuto.checked = localStorage.getItem(CLIP_AUTO_KEY) === '1';

            try {
                await DB.init();
            } catch (err) {
                this.toast('本机数据库初始化失败: ' + err.message, true);
            }
            this.updateStorage();

            if (this.configured) {
                this.autoConnect();
            } else {
                this.setConnected(false);
                this.setSeg('b');
            }
        },

        cache() {
            this.el = {
                connSub: $('connSub'),
                segB: $('segB'), segLocal: $('segLocal'), segPath: $('segPath'),
                banner: $('banner'), bannerText: $('bannerText'), bannerBtn: $('bannerBtn'),
                upBtn: $('upBtn'), breadcrumbs: $('breadcrumbs'),
                searchBtn: $('searchBtn'), refreshBtn: $('refreshBtn'),
                searchRow: $('searchRow'), searchInput: $('searchInput'), searchClose: $('searchClose'),
                list: $('list'), empty: $('empty'),
                fab: $('fab'), fabMenu: $('fabMenu'), fabFolder: $('fabFolder'),
                fabNewFile: $('fabNewFile'), fabUpload: $('fabUpload'),
                fileInput: $('fileInput'),
                sheetBackdrop: $('sheetBackdrop'),
                actionSheet: $('actionSheet'), actionTitle: $('actionTitle'), actionList: $('actionList'),
                actionClose: $('actionClose'),
                settingsSheet: $('settingsSheet'), settingsClose: $('settingsClose'),
                setHost: $('setHost'), setPort: $('setPort'), setPreviewMax: $('setPreviewMax'),
                setSearchDepth: $('setSearchDepth'), selectConfirm: $('selectConfirm'),
                clipboardClose: $('clipboardClose'),
                setStatus: $('setStatus'), testBtn: $('testBtn'), saveConnectBtn: $('saveConnectBtn'),
                infoServer: $('infoServer'), infoVersion: $('infoVersion'), infoStorage: $('infoStorage'),
                // remote device switcher + C machine manager
                deviceBtn: $('deviceBtn'), deviceBadge: $('deviceBadge'), deviceName: $('deviceName'),
                deviceSheet: $('deviceSheet'), deviceList: $('deviceList'),
                devHost: $('devHost'), devPort: $('devPort'), devName: $('devName'),
                devAddBtn: $('devAddBtn'), devStatus: $('devStatus'), deviceClose: $('deviceClose'),
                // B <-> C transfer sheet
                transferSheet: $('transferSheet'), xfFrom: $('xfFrom'), xfTargets: $('xfTargets'),
                xfDir: $('xfDir'), xfMove: $('xfMove'), xfStart: $('xfStart'),
                xfCancelBtn: $('xfCancelBtn'), xfClose: $('xfClose'),
                xfProgress: $('xfProgress'), xfBar: $('xfBar'), xfText: $('xfText'),
                clipboardSheet: $('clipboardSheet'), clipText: $('clipText'),
                clipRead: $('clipRead'), clipSend: $('clipSend'), clipCopy: $('clipCopy'),
                clipPaste: $('clipPaste'), clipAuto: $('clipAuto'),
                clipTargets: $('clipTargets'), clipReadText: $('clipReadText'),
                clipSendText: $('clipSendText'), clipAutoText: $('clipAutoText'),
                clipHint: $('clipHint'),
                inputModal: $('inputModal'), inputTitle: $('inputTitle'), inputValue: $('inputValue'),
                inputCancel: $('inputCancel'), inputOk: $('inputOk'),
                confirmModal: $('confirmModal'), confirmTitle: $('confirmTitle'),
                confirmText: $('confirmText'), confirmCancel: $('confirmCancel'),
                confirmOk: $('confirmOk'),
                previewModal: $('previewModal'),
                progressOverlay: $('progressOverlay'), progressTitle: $('progressTitle'),
                progressBar: $('progressBar'), progressText: $('progressText'),
                downloadPanel: $('downloadPanel'), dlStats: $('dlStats'),
                dlName: $('dlName'), dlBar: $('dlBar'), dlSub: $('dlSub'),
                dlHide: $('dlHide'), dlCancel: $('dlCancel'),
                toast: $('toast'),
                clipboardBtn: $('clipboardBtn'), settingsBtn: $('settingsBtn'),
                // path bar string mode + device favourites
                pathToggle: $('pathToggle'), pathInput: $('pathInput'),
                favs: $('favs'), fabFav: $('fabFav'), fabUnfav: $('fabUnfav'),
                sortBtn: $('sortBtn'), sortBar: $('sortBar'),
                sortKeys: $('sortKeys'), sortDirs: $('sortDirs'),
                selectBtn: $('selectBtn'), selectBar: $('selectBar'),
                selectCount: $('selectCount'), selectAll: $('selectAll'),
                selectClear: $('selectClear'), selectActions: $('selectActions'),
                // VSCode-style workbench
                rail: $('rail'), railClip: $('railClip'),
                workbench: $('workbench'), explorer: $('explorer'),
                editor: $('editor'), tabs: $('tabs'),
                editorWelcome: $('editorWelcome'), editorText: $('editorText'),
                editorPath: $('editorPath'), editorMeta: $('editorMeta'),
                editorBody: $('editorBody'), editorPaper: $('editorPaper'),
                editorArea: $('editorArea'), editorSave: $('editorSave'),
                editorRevert: $('editorRevert'), editorFull: $('editorFull'),
                editorClose: $('editorClose'),
                // media viewer pane
                editorMedia: $('editorMedia'), mediaPath: $('mediaPath'),
                mediaMeta: $('mediaMeta'), mediaBody: $('mediaBody'),
                mediaFull: $('mediaFull'), mediaClose: $('mediaClose'),
                mediaRotate: $('mediaRotate'), dbRepair: $('dbRepair'),
            };
        },

        bind() {
            var self = this;

            // Collapse the header once the list is scrolled, so more rows fit.
            var scrollPending = false;
            this.el.list.addEventListener('scroll', function () {
                if (self._listKey) {
                    self.scrollPos[self._listKey] = self.el.list.scrollTop;
                }
                if (scrollPending) { return; }
                scrollPending = true;
                (window.requestAnimationFrame || function (fn) { fn(); })(function () {
                    scrollPending = false;
                    document.body.classList.toggle('scrolled', self.el.list.scrollTop > 8);
                });
            }, { passive: true });

            this.el.segB.addEventListener('click', function () { self.setSeg('b'); });
            this.el.segLocal.addEventListener('click', function () { self.setSeg('local'); });
            if (this.el.segPath) {
                this.el.segPath.addEventListener('click', function () { self.setSeg('path'); });
            }
            this.el.upBtn.addEventListener('click', function () { self.goUp(); });
            this.el.refreshBtn.addEventListener('click', function () { self.refresh(); });
            this.el.searchBtn.addEventListener('click', function () { self.toggleSearch(); });
            if (this.el.sortBtn) {
                this.el.sortBtn.addEventListener('click', function () { self.toggleSortBar(); });
            }
            if (this.el.sortKeys) {
                this.el.sortKeys.addEventListener('click', function (ev) {
                    var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
                    if (!btn) { return; }
                    self.setSort(btn.getAttribute('data-sort-key'), null);
                });
            }
            if (this.el.sortDirs) {
                this.el.sortDirs.addEventListener('click', function (ev) {
                    var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
                    if (!btn) { return; }
                    self.setSort(null, btn.getAttribute('data-sort-dir'));
                });
            }
            if (this.el.selectBtn) {
                this.el.selectBtn.addEventListener('click', function () { self.toggleSelectMode(); });
            }
            if (this.el.selectAll) {
                this.el.selectAll.addEventListener('click', function () { self.selectAllVisible(); });
            }
            if (this.el.selectClear) {
                this.el.selectClear.addEventListener('click', function () { self.clearSelection(true); });
            }
            this.el.searchClose.addEventListener('click', function () { self.toggleSearch(false); });
            if (this.el.pathToggle) {
                this.el.pathToggle.addEventListener('click', function () { self.togglePathInput(); });
            }
            if (this.el.pathInput) {
                this.el.pathInput.addEventListener('keydown', function (ev) {
                    if (ev.key === 'Enter') { ev.preventDefault(); self.applyPathInput(); }
                    if (ev.key === 'Escape') { ev.preventDefault(); self.togglePathInput(false); }
                });
                this.el.pathInput.addEventListener('blur', function () {
                    // A tap elsewhere cancels editing; the breadcrumbs return.
                    if (!self.el.pathInput.hidden) { self.togglePathInput(false); }
                });
            }
            this.el.searchInput.addEventListener('input', function () {
                self.search = self.el.searchInput.value.trim();
                // A new query invalidates the previous deep result immediately.
                self.searchResults = null;
                self._searchKeyDone = '';
                self._searchSeq += 1;
                self._searching = false;
                // Debounce: filtering re-renders the whole explorer, and a
                // keystroke-triggered full render was a source of jank on big
                // folders.
                if (self._searchTimer) { clearTimeout(self._searchTimer); }
                self._searchTimer = setTimeout(function () {
                    self._searchTimer = 0;
                    self.runDeepSearch();
                }, 160);
            });
            this.el.bannerBtn.addEventListener('click', function () {
                if (!self.connected) { self.openSettings(); }
                else if (self.isC()) { self.openDeviceSheet(); }
                else { self.openSettings(); }
            });
            this.el.settingsBtn.addEventListener('click', function () { self.openSettings(); });
            if (this.el.deviceBtn) {
                this.el.deviceBtn.addEventListener('click', function () { self.openDeviceSheet(); });
            }
            if (this.el.devAddBtn) {
                this.el.devAddBtn.addEventListener('click', function () { self.addDevice(); });
            }
            if (this.el.deviceClose) {
                this.el.deviceClose.addEventListener('click', function () { self.closeSheets(); });
            }
            if (this.el.xfClose) {
                this.el.xfClose.addEventListener('click', function () {
                    self.stopXfPoll();
                    self.xf = null;
                    self.closeSheets();
                });
            }
            if (this.el.xfStart) {
                this.el.xfStart.addEventListener('click', function () { self.startTransfer(); });
            }
            if (this.el.xfCancelBtn) {
                this.el.xfCancelBtn.addEventListener('click', function () { self.cancelTransfer(); });
            }

            this.el.fab.addEventListener('click', function (ev) {
                ev.stopPropagation();
                self.el.fabMenu.hidden = !self.el.fabMenu.hidden;
            });
            this.el.fabFolder.addEventListener('click', function () {
                self.el.fabMenu.hidden = true;
                self.newFolder();
            });
            this.el.fabNewFile.addEventListener('click', function () {
                self.el.fabMenu.hidden = true;
                self.newFile();
            });
            this.el.fabUpload.addEventListener('click', function () {
                self.el.fabMenu.hidden = true;
                self.pickFiles();
            });
            if (this.el.fabFav) {
                this.el.fabFav.addEventListener('click', function () {
                    self.el.fabMenu.hidden = true;
                    self.addCurrentFavorite();
                });
            }
            if (this.el.fabUnfav) {
                this.el.fabUnfav.addEventListener('click', function () {
                    self.el.fabMenu.hidden = true;
                    self.removeCurrentFavorite();
                });
            }
            document.addEventListener('click', function (ev) {
                if (!self.el.fabMenu.hidden && !ev.target.closest('.fab-wrap')) {
                    self.el.fabMenu.hidden = true;
                }
            });
            this.el.dlHide.addEventListener('click', function () {
                self.el.downloadPanel.hidden = true;
            });
            if (this.el.dlCancel) {
                this.el.dlCancel.addEventListener('click', function () { self.cancelDownloads(); });
            }
            this.el.fileInput.addEventListener('change', function () {
                var files = Array.prototype.slice.call(self.el.fileInput.files || []);
                self.el.fileInput.value = '';
                if (files.length) { self.uploadDeviceFiles(files); }
            });

            this.el.sheetBackdrop.addEventListener('click', function () { self.closeSheets(); });
            if (this.el.actionClose) {
                this.el.actionClose.addEventListener('click', function () { self.closeSheets(); });
            }
            if (this.el.settingsClose) {
                this.el.settingsClose.addEventListener('click', function () { self.closeSheets(); });
            }
            if (this.el.clipboardClose) {
                this.el.clipboardClose.addEventListener('click', function () { self.closeSheets(); });
            }
            var closes = document.querySelectorAll('.sheet-close');
            for (var i = 0; i < closes.length; i++) {
                closes[i].addEventListener('click', function () { self.closeSheets(); });
            }

            this.el.testBtn.addEventListener('click', function () { self.testConnection(); });
            this.el.saveConnectBtn.addEventListener('click', function () { self.saveConnection(); });
            if (this.el.setPreviewMax) {
                // Save while typing as well as on blur: on the tablet the
                // soft keyboard's "done" may never fire `change`, and the old
                // limit then silently stayed in force (a large HTML still
                // looked "over the limit" after the user raised it).
                this.el.setPreviewMax.addEventListener('input', function () {
                    self.savePreviewMax(true);
                });
                this.el.setPreviewMax.addEventListener('change', function () {
                    self.savePreviewMax();
                });
            }
            if (this.el.setSearchDepth) {
                this.el.setSearchDepth.addEventListener('input', function () {
                    self.saveSearchDepth(true);
                });
                this.el.setSearchDepth.addEventListener('change', function () {
                    self.saveSearchDepth();
                });
            }

            this.el.clipboardBtn.addEventListener('click', function () { self.openClipboard(); });
            this.el.clipRead.addEventListener('click', function () { self.clipRead(); });
            this.el.clipSend.addEventListener('click', function () { self.clipSend(); });
            this.el.clipCopy.addEventListener('click', function () { self.copyText(self.el.clipText.value); });
            this.el.clipPaste.addEventListener('click', function () { self.clipPaste(); });
            this.el.clipAuto.addEventListener('change', function () {
                localStorage.setItem(CLIP_AUTO_KEY, self.el.clipAuto.checked ? '1' : '0');
                self.startClipPoll();
            });

            this.el.inputCancel.addEventListener('click', function () { self.closePrompt(null); });
            this.el.inputOk.addEventListener('click', function () { self.closePrompt(self.el.inputValue.value); });
            this.el.inputValue.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter') { ev.preventDefault(); self.closePrompt(self.el.inputValue.value); }
                if (ev.key === 'Escape') { ev.preventDefault(); self.closePrompt(null); }
            });
            this.el.confirmCancel.addEventListener('click', function () { self.closeConfirm(false); });
            this.el.confirmOk.addEventListener('click', function () { self.closeConfirm(true); });
            this.el.confirmModal.addEventListener('click', function (ev) {
                if (ev.target === self.el.confirmModal) { self.closeConfirm(false); }
            });

            document.addEventListener('keydown', function (ev) {
                // Ctrl/Cmd+S saves from the editor, as everyone expects.
                if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
                    if (self.editorOpen && self.editorSeg !== 'path') {
                        ev.preventDefault();
                        self.saveEditor();
                    }
                    return;
                }
                if (ev.key === 'Escape') {
                    if (self.el.confirmModal.classList.contains('open')) { self.closeConfirm(false); }
                    else if (self.el.previewModal.classList.contains('open')) { Preview.close(); }
                    else if (self.el.inputModal.classList.contains('open')) { self.closePrompt(null); }
                    else if (self.el.sheetBackdrop.classList.contains('open')) { self.closeSheets(); }
                }
            });

            window.addEventListener('beforeunload', function () { self.stopClipPoll(); });
            window.addEventListener('resize', function () {
                self.syncListTail();
                self.syncEditorPaper();
            });

            // ---- activity bar ----
            // Only the clipboard remains here: the two source buttons
            // (segB / segLocal) are bound separately in bind().
            if (this.el.railClip) {
                this.el.railClip.addEventListener('click', function () { self.openClipboard(); });
            }

            // ---- editor controls ----
            if (this.el.editorSave) {
                this.el.editorSave.addEventListener('click', function () { self.saveEditor(); });
            }
            if (this.el.editorRevert) {
                this.el.editorRevert.addEventListener('click', function () {
                    self.el.editorArea.value = self.editorSavedText;
                    self.editorDirty = false;
                    self.el.editorRevert.hidden = true;
                    self.renderTabs();
                });
            }
            if (this.el.editorFull) {
                this.el.editorFull.addEventListener('click', function () {
                    self.toggleEditorFullscreen();
                });
            }
            if (this.el.editorClose) {
                this.el.editorClose.addEventListener('click', function () {
                    if (self.editorDirty &&
                        !window.confirm('有未保存的修改，仍要关闭吗？')) { return; }
                    self.hideEditor();
                });
            }
            // ---- media viewer controls ----
            if (this.el.mediaClose) {
                this.el.mediaClose.addEventListener('click', function () { self.closeViewer(); });
            }
            if (this.el.mediaFull) {
                this.el.mediaFull.addEventListener('click', function () {
                    self.toggleViewerFullscreen();
                });
            }
            if (this.el.mediaRotate) {
                this.el.mediaRotate.addEventListener('click', function () {
                    if (self.viewer && self.viewer.rotate) {
                        var deg = self.viewer.rotate();
                        if (deg !== undefined) {
                            self.el.mediaRotate.textContent = '旋转 ' + deg + '°';
                        }
                    }
                });
            }
            if (this.el.dbRepair) {
                this.el.dbRepair.addEventListener('click', function () { self.repairDB(); });
            }
            // In fullscreen the toolbar hides; a tap on the media brings it back.
            if (this.el.editorMedia) {
                this.el.editorMedia.addEventListener('click', function (ev) {
                    if (!self.el.editorMedia.classList.contains('media-fs')) { return; }
                    var bar = self.el.editorMedia.querySelector('.editor-bar');
                    if (bar && bar.contains(ev.target)) { return; }
                    self.el.editorMedia.classList.toggle('show-bar');
                });
            }

            if (this.el.editorArea) {
                this.el.editorArea.addEventListener('input', function () {
                    var changed = self.el.editorArea.value !== self.editorSavedText;
                    if (changed !== self.editorDirty) {
                        self.editorDirty = changed;
                        self.el.editorRevert.hidden = !changed;
                        self.renderTabs();
                    }
                    self._syncEditorPaperSoon();
                });
                this.el.editorArea.addEventListener('scroll', function () {
                    self.moveEditorPaper();
                }, { passive: true });
            }
        },

        restoreSettings() {
            var host = localStorage.getItem(HOST_KEY) || '';
            var port = localStorage.getItem(PORT_KEY) || '8070';
            this.el.setHost.value = host;
            this.el.setPort.value = port;
            if (this.el.setPreviewMax) { this.el.setPreviewMax.value = this.previewLimitMB(); }
            if (this.el.setSearchDepth) { this.el.setSearchDepth.value = this.searchDepth(); }
            this.configured = !!host;
            if (host) {
                API.setBase(host, port);
            }
            this.remotePaths = this.loadRemotePaths();
            try {
                var sk = localStorage.getItem(SORT_KEY);
                var sd = localStorage.getItem(SORT_DIR_KEY);
                if (sk === 'type' || sk === 'time' || sk === 'name') { this.sortKey = sk; }
                if (sd === 'asc' || sd === 'desc') { this.sortDir = sd; }
            } catch (e) { /* ignore */ }
            this.updateSortUI();
            this.restoreDevice();
        },

        restoreLocalParent() {
            var saved = localStorage.getItem(LOCAL_PARENT_KEY) || 'root';
            this.localParent = saved;
        },

        // ------------------------------------------------- sort + scroll state
        toggleSortBar(show) {
            if (!this.el.sortBar) { return; }
            if (show === undefined) { show = this.el.sortBar.hidden; }
            this.el.sortBar.hidden = !show;
            this.updateSortUI();
        },

        setSort(key, dir) {
            if (key) { this.sortKey = key; }
            if (dir) { this.sortDir = dir; }
            try {
                localStorage.setItem(SORT_KEY, this.sortKey);
                localStorage.setItem(SORT_DIR_KEY, this.sortDir);
            } catch (e) { /* ignore */ }
            this.updateSortUI();
            // A new order changes what is under the viewport; start from the top.
            this.el.list.scrollTop = 0;
            this._pendingScroll = 0;
            this.renderList();
        },

        updateSortUI() {
            if (this.el.sortKeys) {
                var keys = this.el.sortKeys.querySelectorAll('button');
                for (var i = 0; i < keys.length; i++) {
                    keys[i].classList.toggle('active',
                        keys[i].getAttribute('data-sort-key') === this.sortKey);
                }
            }
            if (this.el.sortDirs) {
                var dirs = this.el.sortDirs.querySelectorAll('button');
                for (var j = 0; j < dirs.length; j++) {
                    dirs[j].classList.toggle('active',
                        dirs[j].getAttribute('data-sort-dir') === this.sortDir);
                }
            }
        },

        folderKeyFor(seg, folder) {
            if (seg === 'b') { return 'b|' + this.devId() + '|' + (folder || ''); }
            if (seg === 'path') { return 'p|' + (folder || ''); }
            return 'l|' + (folder || DB.ROOT);
        },

        folderGroup(key) {
            key = String(key || '');
            if (key.indexOf('b|') === 0) {
                var bits = key.split('|');
                return 'b|' + (bits[1] || '');
            }
            return key.split('|')[0] || '';
        },

        /**
         * Keep scroll positions only for the target folder and its ancestors.
         * Everything below the target (a folder just exited) is dropped, which
         * is the "只保留父文件夹的，子文件夹的随退出删掉" rule.
         */
        pruneScroll(targetKey, ancestorKeys) {
            var keep = {};
            (ancestorKeys || []).forEach(function (k) { keep[k] = true; });
            keep[targetKey] = true;
            var group = this.folderGroup(targetKey);
            var map = this.scrollPos;
            Object.keys(map).forEach(function (k) {
                if (this.folderGroup(k) === group && !keep[k]) { delete map[k]; }
            }, this);
        },

        /**
         * Read the current list scroll and clear the current key before a
         * navigation (the DOM is about to be replaced, which resets scrollTop).
         */
        detachListScroll() {
            var prevKey = this._listKey;
            var prevScroll = this.el.list ? this.el.list.scrollTop : 0;
            if (prevKey) { this.scrollPos[prevKey] = prevScroll; }
            this._listKey = null;
            if (this.selectMode) { this.exitSelectModeQuiet(false); }
            return { key: prevKey, scroll: prevScroll };
        },

        /** Restore a folder's saved scroll once its rows are in the DOM. */
        restoreListScroll(targetKey, ancestorKeys) {
            this.pruneScroll(targetKey, ancestorKeys);
            this._listKey = targetKey;
            this._pendingScroll = this.scrollPos[targetKey] || 0;
        },

        // ---- sorting ------------------------------------------------------
        entryTime(entry) {
            if (!entry) { return 0; }
            var raw;
            if (this.seg === 'local') {
                raw = entry.createdAt || entry.mtime || entry.updatedAt;
            } else {
                raw = entry.mtime || entry.updatedAt || entry.createdAt;
            }
            if (raw === null || raw === undefined || raw === '') { return 0; }
            if (typeof raw === 'number') { return isNaN(raw) ? 0 : raw; }
            var s = String(raw).trim();
            var t = Date.parse(s.indexOf(' ') > 0 ? s.replace(' ', 'T') : s);
            if (!isNaN(t)) { return t; }
            t = new Date(s).getTime();
            return isNaN(t) ? 0 : t;
        },

        entryTypeRank(entry) {
            if (!entry) { return 99; }
            if (entry.type === 'drive') { return -1; }
            if (entry.type === 'folder' || entry.type === 'dir') { return 0; }
            var ext = extOf(entry.name);
            var type = TYPE_MAP[ext] || 'file';
            var order = {
                pdf: 1, doc: 2, xls: 3, ppt: 4, img: 5, vid: 6, aud: 7,
                zip: 8, txt: 9, code: 10, file: 11,
            };
            return order[type] || order.file;
        },

        sortEntries(entries) {
            var self = this;
            var dir = this.sortDir === 'desc' ? -1 : 1;
            var key = this.sortKey;
            function nameCmp(a, b) {
                return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN',
                    { numeric: true, sensitivity: 'base' });
            }
            function isDir(e) {
                return e.type === 'folder' || e.type === 'dir' || e.type === 'drive';
            }
            return entries.slice().sort(function (a, b) {
                var ad = isDir(a), bd = isDir(b);
                if (ad !== bd) { return ad ? -1 : 1; }
                var c = 0;
                if (key === 'type') {
                    c = self.entryTypeRank(a) - self.entryTypeRank(b);
                    if (!c) { c = extOf(a.name).localeCompare(extOf(b.name)); }
                    if (!c) { c = nameCmp(a, b); }
                } else if (key === 'time') {
                    var at = self.entryTime(a), bt = self.entryTime(b);
                    c = at - bt;
                    if (!c) { c = nameCmp(a, b); }
                } else {
                    c = nameCmp(a, b);
                }
                return c * dir;
            });
        },

        /** Text shown under a row name; shared by render and patch paths. */
        metaText(entry) {
            var time = this.entryTime(entry);
            var timeText = time ? '  ·  ' + fmtDate(time) : '';
            // Deep-search hits show where they live, so two same-named files
            // in different subfolders can be told apart before opening.
            var where = entry && (entry.searchParent || entry.searchLocation);
            var whereText = where ? '  ·  ' + where : '';
            if (entry.type === 'file') {
                var sizeText = (entry.size === null || entry.size === undefined)
                    ? '—' : fmtSize(entry.size);
                return sizeText + timeText + whereText;
            }
            if (entry.type === 'drive') { return '本地磁盘'; }
            return '文件夹' + timeText + whereText;
        },

        // -------------------------------------------------------- multi-select
        visibleEntries() {
            var query = this.search.toLowerCase();
            var entries;
            if (!query) {
                entries = this.entries;
            } else if (this.searchResults) {
                // Deep results already contain the current folder's hits as
                // well as descendants; keep a single list to avoid duplicates.
                entries = this.searchResults;
            } else {
                entries = this.entries.filter(function (e) {
                    return String(e.name).toLowerCase().indexOf(query) !== -1;
                });
            }
            return this.sortEntries(entries);
        },

        selectedEntries() {
            var self = this;
            var source = (this._shownEntries && this._shownEntries.length)
                ? this._shownEntries : this.entries;
            return source.filter(function (e) {
                return !!self.selSet[self.rowKey(e)];
            });
        },

        toggleSelectMode(force) {
            var on = force === undefined ? !this.selectMode : !!force;
            if (on === this.selectMode) { return; }
            this.selectMode = on;
            this.selSet = {};
            this.ops = null;
            this.selected = null;
            this.batchDelete = null;
            if (this.el.selectBtn) { this.el.selectBtn.classList.toggle('active', on); }
            this.renderList();
            if (on) { this.toast('多选模式：点击行选择，再使用上方批量操作'); }
        },

        clearSelection(redraw) {
            this.selSet = {};
            this.batchDelete = null;
            if (redraw) {
                this.refreshSelectionRows();
                this.updateSelectBar();
            }
        },

        /** Leave multi-select without rebuilding the list (used after batch ops). */
        exitSelectModeQuiet(redraw) {
            this.selectMode = false;
            this.selSet = {};
            this.batchDelete = null;
            if (this.el.selectBtn) { this.el.selectBtn.classList.remove('active'); }
            this.updateSelectBar();
            // Rows rendered in selection mode have checkboxes and no action
            // buttons, so they must be rebuilt to return to normal browsing.
            if (redraw !== false) { this.renderList(); }
        },

        refreshSelectionRows() {
            var list = this.el.list;
            if (!list) { return; }
            var rows = list.querySelectorAll('.row');
            for (var i = 0; i < rows.length; i++) {
                var key = rows[i].getAttribute('data-key');
                var picked = !!this.selSet[key];
                if (rows[i].classList) {
                    if (picked) { rows[i].classList.add('picked'); }
                    else { rows[i].classList.remove('picked'); }
                }
                var cb = rows[i].querySelector('.row-check');
                if (cb) { cb.textContent = picked ? '✓' : ''; }
            }
        },

        toggleSelect(entry, key, row) {
            if (!this.selectMode) { return; }
            this.batchDelete = null;
            if (this.selSet[key]) { delete this.selSet[key]; }
            else { this.selSet[key] = true; }
            var picked = !!this.selSet[key];
            if (row && row.classList) {
                if (picked) { row.classList.add('picked'); }
                else { row.classList.remove('picked'); }
            }
            var cb = row ? row.querySelector('.row-check') : null;
            if (cb) { cb.textContent = picked ? '✓' : ''; }
            this.updateSelectBar();
        },

        selectAllVisible() {
            if (!this.selectMode) { return; }
            this.batchDelete = null;
            var self = this;
            this.visibleEntries().forEach(function (e) { self.selSet[self.rowKey(e)] = true; });
            this.refreshSelectionRows();
            this.updateSelectBar();
        },

        updateSelectBar() {
            var bar = this.el.selectBar;
            if (!bar) { return; }
            bar.hidden = !this.selectMode;
            if (!this.selectMode) {
                if (this.el.selectActions) { this.el.selectActions.innerHTML = ''; }
                this.renderBatchDeleteConfirm();
                return;
            }
            var self = this;
            var selected = this.selectedEntries();
            var visibleCount = this.visibleEntries().length;
            if (this.el.selectCount) {
                this.el.selectCount.textContent = '已选 ' + selected.length + ' 项';
            }
            if (this.el.selectAll) {
                this.el.selectAll.disabled = !visibleCount || selected.length >= visibleCount;
            }
            var box = this.el.selectActions;
            if (!box) { return; }
            box.innerHTML = '';
            if (!selected.length) {
                this.batchDelete = null;
                this.renderBatchDeleteConfirm();
                return;
            }

            var add = function (label, cls, fn) {
                var b = el('button', cls || '', label);
                b.type = 'button';
                b.addEventListener('click', fn);
                box.appendChild(b);
                return b;
            };

            if (this.seg === 'b') {
                add('导入本机', 'primary', function () { self.batchImportFromB(selected); });
                add('导出', '', function () { self.batchExportFromB(selected); });
                add('移动到…', '', function () { self.startMove(selected); });
            } else if (this.seg === 'local') {
                add('导入到 ' + this.devLabel(), 'primary', function () {
                    self.batchUploadLocal(selected);
                });
                add('导出', '', function () { self.batchExportLocal(selected); });
                add('移动到…', '', function () { self.startMove(selected); });
                if (WH.Archive) {
                    add('压缩为 ZIP', '', function () { self.startCompress(selected, 'zip'); });
                    add('压缩为 7z', '', function () { self.startCompress(selected, '7z'); });
                }
            } else if (this.seg === 'path') {
                add('导入本机', 'primary', function () {
                    self.batchImportDev(selected, 'local');
                });
                add('导入到 ' + this.devLabel(), '', function () {
                    self.batchImportDev(selected, 'b');
                });
            }
            if (this.seg === 'b' || this.seg === 'local') {
                add('删除', 'danger', function () { self.startBatchDelete(selected); });
            }
            this.renderBatchDeleteConfirm();
        },

        /* ------------------------------------------ multi-select batch delete
         *
         * Confirmation lives INSIDE the select bar (normal flow), never in a
         * positioned modal: the tablet WebView does not reliably paint those.
         * Local IndexedDB rows go through DB.removeMany (one atomic
         * transaction); B/C rows use the server's batch /api/delete, chunked
         * so older servers that accepted 100 paths keep working.
         */
        renderBatchDeleteConfirm() {
            var box = this.el.selectConfirm;
            if (!box) { return; }
            var st = this.batchDelete;
            if (!this.selectMode || !st) {
                box.hidden = true;
                box.innerHTML = '';
                return;
            }
            var self = this;
            box.hidden = false;
            box.innerHTML = '';
            var msg = el('span', 'select-confirm-msg',
                st.error
                    ? ('删除失败：' + st.error)
                    : ('确定删除所选 ' + st.entries.length + ' 项？' +
                       (st.entries.some(function (e) { return e.type === 'folder' || e.type === 'dir'; })
                           ? '文件夹会连同其中全部内容一起删除。' : '') + '不可恢复。'));
            if (st.error) { msg.classList.add('bad'); }
            box.appendChild(msg);
            var yes = el('button', 'danger', st.busy ? '正在删除…' : ('确认删除 ' + st.entries.length + ' 项'));
            yes.type = 'button';
            yes.disabled = !!st.busy;
            yes.addEventListener('click', function () { self.doBatchDelete(); });
            box.appendChild(yes);
            var no = el('button', '', '取消');
            no.type = 'button';
            no.disabled = !!st.busy;
            no.addEventListener('click', function () {
                self.batchDelete = null;
                self.renderBatchDeleteConfirm();
            });
            box.appendChild(no);
        },

        startBatchDelete(entries) {
            if (this.seg === 'path') {
                this.toast('设备存储是只读的，不能删除', true);
                return;
            }
            var local = this.seg === 'local';
            var list = (entries || []).filter(function (e) {
                if (!e) { return false; }
                if (e.type === 'drive') { return false; }
                if (local && e.id === DB.ROOT) { return false; }
                if (!local && !e.path) { return false; }
                return true;
            });
            if (!list.length) {
                this.toast('所选项目不能删除', true);
                return;
            }
            this.batchDelete = { entries: list, busy: false, error: '' };
            this.renderBatchDeleteConfirm();
        },

        async doBatchDelete() {
            var st = this.batchDelete;
            if (!st || st.busy) { return; }
            var seg = this.seg;
            var entries = st.entries.slice();
            st.busy = true;
            st.error = '';
            this.renderBatchDeleteConfirm();
            var deleted = 0;
            var failures = [];
            try {
                if (seg === 'b') {
                    if (!this.connected) {
                        throw new Error(this.devLabel() + '未连接');
                    }
                    var dev = this.devId();
                    var paths = entries.map(function (e) { return e.path; });
                    for (var i = 0; i < paths.length; i += 100) {
                        var chunk = paths.slice(i, i + 100);
                        var r = await API.remove(chunk, dev);
                        var results = r && r.results;
                        if (!results) {
                            deleted += chunk.length;
                            continue;
                        }
                        results.forEach(function (x) {
                            if (x && x.ok) { deleted += 1; }
                            else { failures.push(((x && x.path) || '') + '：' + ((x && x.error) || '删除失败')); }
                        });
                    }
                } else {
                    var ids = entries.filter(function (e) {
                        return e.id && e.id !== DB.ROOT;
                    }).map(function (e) { return e.id; });
                    deleted = await DB.removeMany(ids);
                }
            } catch (err) {
                failures.push((err && err.message) ? err.message : String(err));
            }
            st.busy = false;
            if (deleted > 0 || !failures.length) {
                this.batchDelete = null;
                this.toast('已删除 ' + deleted + ' 项' +
                    (failures.length ? '，' + failures.length + ' 项失败：' + failures[0] : ''),
                    failures.length > 0);
                this.exitSelectModeQuiet(false);
                if (seg === 'b') { this.loadB(this.bPath); }
                else {
                    this.loadLocal(this.localParent);
                    this.updateStorage();
                }
            } else {
                st.error = failures[0] || '删除失败';
                this.renderBatchDeleteConfirm();
                this.toast('删除失败：' + st.error, true);
            }
        },

        // ------------------------------------------------- remote devices
        loadRemotePaths() {
            try {
                var raw = localStorage.getItem(REMOTE_PATHS_KEY);
                var obj = raw ? JSON.parse(raw) : {};
                return (obj && typeof obj === 'object') ? obj : {};
            } catch (e) { return {}; }
        },

        saveRemotePaths() {
            try {
                localStorage.setItem(REMOTE_PATHS_KEY, JSON.stringify(this.remotePaths));
            } catch (e) { /* ignore */ }
        },

        restoreDevice() {
            var dev = null;
            try { dev = JSON.parse(localStorage.getItem(DEVICE_KEY) || 'null'); } catch (e) { dev = null; }
            if (!dev || typeof dev.id !== 'string') {
                dev = { id: '', name: 'B 端' };
            }
            this.device = { id: dev.id || '', name: dev.name || (dev.id || 'B 端') };
            API.setDevice(this.device.id);
            this.bPath = this.remotePaths[this.device.id] || '';
            this.clipTarget = this.device.id;
        },

        devId() { return (this.device && this.device.id) || ''; },

        devLabel() { return this.devLabelFor(this.devId()); },

        isC() { return !!this.devId(); },

        /*
         * 界面统一称呼 B 端 / C 端。服务器的默认机器名（server-B / server-C 等）
         * 以及角色名本身都不算自定义名称；用户添加 C 端时填写的名称只在设备
         * 面板里当备注显示，角色名仍按连接顺序编号。这样任何界面都不会出现
         * server-C。
         */
        deviceCustomName(name) {
            var raw = String(name == null ? '' : name).trim();
            if (!raw) { return ''; }
            if (/^PC(?:[-_\s].*)?$/i.test(raw)) { return ''; }
            if (/^[BC]\s*端$/i.test(raw)) { return ''; }
            if (/^server-[BC]$/i.test(raw)) { return ''; }
            return raw;
        },

        /*
         * 界面统一按“连接顺序”给 C 端编号：只有一台时叫“C 端”，多台时依次叫
         * “C 端 1”“C 端 2”…… 顺序来自 B 端 /api/c/list（按 added 时间），
         * 所以旧版本已经登记过的 C 端也会自动得到稳定的编号。
         * 自定义名称只作为设备面板里的备注，不再顶替这个角色名。
         */
        devLabelFor(id) {
            id = String(id || '');
            if (!id) { return 'B 端'; }
            if (!this.devices.length) { return 'C 端'; }
            var index = -1;
            for (var i = 0; i < this.devices.length; i++) {
                if (String(this.devices[i].id) === id) { index = i; break; }
            }
            if (index < 0) { return 'C 端'; }
            return this.devices.length > 1 ? ('C 端 ' + (index + 1)) : 'C 端';
        },

        allRemoteDevices() {
            var list = [{ id: '', name: 'B 端' }];
            this.devices.forEach(function (d) {
                list.push({ id: d.id, name: d.name || d.id });
            });
            return list;
        },

        canTransfer() {
            return this.allRemoteDevices().length > 1;
        },

        setRemotePath(path) {
            this.remotePaths[this.devId()] = path || '';
            this.saveRemotePaths();
        },

        /* Switch the first tab between B and a C machine.
         *
         * The last folder of each machine is remembered, so switching back
         * lands where you left it instead of at the drive list. */
        setDevice(dev, quiet) {
            var id = String((dev && dev.id) || '');
            var name = (dev && dev.name) || (id ? id : 'B 端');
            if (id === this.devId()) {
                if (!quiet) { this.updateDeviceChrome(); }
                return;
            }
            this.remotePaths[this.devId()] = this.bPath || '';
            this.saveRemotePaths();

            this.device = { id: id, name: name };
            API.setDevice(id);
            try { localStorage.setItem(DEVICE_KEY, JSON.stringify(this.device)); } catch (e) { /* ignore */ }
            this.bPath = this.remotePaths[id] || '';
            this.bParent = null;
            this.bData = null;
            this.clipTarget = id;
            this.clipLast = {};
            this.stopXfPoll();
            this.updateDeviceChrome();
            this.renderClipTargets();
            if (!quiet) {
                if (this.seg === 'b') { this.loadB(this.bPath); }
                this.toast('已切换到 ' + this.devLabel());
            }
        },

        updateDeviceChrome() {
            var badge = this.isC() ? 'C' : 'B';
            if (this.el.deviceBadge) {
                this.el.deviceBadge.textContent = badge;
                try {
                    this.el.deviceBadge.classList.toggle('c', this.isC());
                } catch (e) { /* older WebView */ }
            }
            if (this.el.deviceName) { this.el.deviceName.textContent = this.devLabel(); }
            if (this.el.deviceBtn) {
                this.el.deviceBtn.title = '当前：' + this.devLabel() + '（点按切换）';
            }
            if (this.el.segB) {
                this.el.segB.title = this.devLabel() + '文件';
                this.el.segB.setAttribute('aria-label', this.devLabel() + '文件');
            }
            if (this.el.fabUpload && this.seg === 'b') {
                this.el.fabUpload.innerHTML =
                    '<svg class="ic"><use href="#i-upload"/></svg> 上传文件到 ' + this.devLabel();
            }
            this.updateClipLabels();
        },

        updateConnSub() {
            if (!this.el.connSub) { return; }
            if (this.connected) {
                this.el.connSub.textContent = '已连接 · ' + this.devLabel();
            } else if (this.isC()) {
                this.el.connSub.textContent = this.devLabel() + '未连接 · 本机文件可用';
            } else if (this.configured) {
                this.el.connSub.textContent = 'B 端未连接 · 本机文件可用';
            } else {
                this.el.connSub.textContent = '本机文件可用 · 未连接 B 端';
            }
        },

        // ---------------------------------------------------------- connection
        async autoConnect() {
            this.setConnected(false);
            this.el.connSub.textContent = '正在连接 B 端…';
            try {
                // Probe B explicitly: after a reload the remembered device may
                // be C, and B must still be the hop we measure first.
                var probe = await API.probe(8000, '');
                await this.refreshDevices(true);
                if (this.devicesLoaded && this.isC() && !this.devices.some(function (d) {
                    return d.id === App.devId();
                })) {
                    this.toast('上次使用的 C 端已不在列表中，切回 B 端', true);
                    this.setDevice({ id: '', name: 'B 端' }, true);
                }
                this.setConnected(true, probe.info);
                this.updateDeviceChrome();
                if (this.seg === 'b') { this.loadB(this.bPath || ''); }
            } catch (err) {
                this.setConnected(false);
                this.setSeg('b');
            }
        },

        /**
         * Read the C-machine list from B and refresh every device-dependent
         * label. Silent by default: this also runs from a status refresh.
         */
        async refreshDevices(silent) {
            try {
                var res = await API.devices();
                var hadList = this.devicesLoaded;
                this.devices = (res.devices || []).map(function (d) {
                    return {
                        id: d.id,
                        name: d.name || d.id,
                        host: d.host,
                        port: d.port,
                        version: d.version,
                        last_ok: d.last_ok,
                    };
                });
                this.devicesLoaded = true;
                if (hadList && this.isC() && !this.devices.some(function (d) {
                    return d.id === App.devId();
                })) {
                    this.toast('当前 C 端已不在列表中，切回 B 端', true);
                    this.setDevice({ id: '', name: 'B 端' }, true);
                    if (this.seg === 'b') { this.loadB(this.bPath); }
                }
                if (this.el.deviceSheet && this.el.deviceSheet.classList.contains('open')) {
                    this.renderDeviceSheet();
                }
                this.updateDeviceChrome();
                this.renderClipTargets();
                return this.devices;
            } catch (err) {
                if (!silent) { this.toast('读取 C 端列表失败：' + err.message, true); }
                return this.devices;
            }
        },

        setConnected(ok, info) {
            this.connected = !!ok;
            if (ok && info) { API.serverInfo = info; }
            var host = localStorage.getItem(HOST_KEY) || '';
            var port = localStorage.getItem(PORT_KEY) || '8070';
            var label = this.devLabel();
            var where = this.isC() ? this.devId() : (host + ':' + port);
            if (ok) {
                this.el.connSub.textContent = '已连接 · ' + label;
                this.el.banner.hidden = true;
            } else {
                this.el.connSub.textContent = this.configured
                    ? label + ' 未连接 · 本机文件可用'
                    : '本机文件可用 · 未连接 B 端';
                this.el.bannerText.textContent = this.configured
                    ? label + '未连接（' + where + '）'
                    : '还没有连接 B 端';
                this.el.banner.hidden = false;
            }
            if (this.el.infoServer) {
                this.el.infoServer.textContent = ok
                    ? label + ' · ' + ((info && info.version) || '')
                    : '未连接';
            }
            if (this.el.infoVersion) {
                this.el.infoVersion.textContent = ok && info ? 'FileBridge ' + info.version : '—';
            }
        },

        async testConnection() {
            var host = this.el.setHost.value.trim();
            var port = this.el.setPort.value.trim() || '8070';
            if (!host) {
                this.setStatus('请填写 B 端 IP 或主机名', true);
                return null;
            }
            // Testing must not change the live connection: remember the saved
            // address and restore it whatever the outcome.
            var oldHost = localStorage.getItem(HOST_KEY) || '';
            var oldPort = localStorage.getItem(PORT_KEY) || '8070';
            if (window.WH && WH.wsTransport) { WH.wsTransport.close(); }
            API.setBase(host, port);
            this.setStatus('正在测试…', false);
            try {
                var probe = await API.probe(8000, '');
                var info = probe.info;
                this.setStatus('连接成功：' + ((info && info.hostname) || host) +
                    (probe.via !== 'fetch' ? '（兼容模式 ' + probe.via + '）' : ''), false);
                return info || { ok: true, hostname: host, version: '?' };
            } catch (err) {
                this.setStatus(this.connectHint(err), true);
                return null;
            } finally {
                // Put the saved address back; 保存并连接 commits the new one.
                if (oldHost) {
                    API.setBase(oldHost, oldPort);
                } else {
                    API.setBase('', '');
                }
                if (window.WH && WH.wsTransport) { WH.wsTransport.close(); }
            }
        },

        /*
         * Turn a transport error into something actionable.  The old build
         * surfaced the raw message, which for a blocked private-network fetch
         * looks like a missing/404 endpoint even though the server is fine.
         */
        connectHint(err) {
            var msg = (err && err.message) || '未知错误';
            if (err && err.code === 'c-unreachable') {
                return msg + '。请确认 C 端已启动，并且 B 端能访问它的端口；' +
                    '也可以先在设备里切回 B 端。';
            }
            if (/Failed to fetch|NetworkError|Load failed|Network request failed|不可达|超时/i.test(msg)) {
                return '连接失败：无法访问该地址。请确认 B 端已启动、手机与电脑在同一 Wi-Fi，' +
                    '且 Windows 防火墙已放行该端口。';
            }
            if (/HTTP 404/i.test(msg)) {
                return '连接失败：B 端返回 404。通常说明填写的端口不是 FileBridge 服务端口，' +
                    '或 B 端尚未启动。';
            }
            return '连接失败：' + msg;
        },

        async saveConnection() {
            var host = this.el.setHost.value.trim();
            var port = this.el.setPort.value.trim() || '8070';
            if (!host) {
                this.setStatus('请填写 B 端 IP 或主机名', true);
                return;
            }
            if (window.WH && WH.wsTransport) { WH.wsTransport.close(); }
            this.setDevice({ id: '', name: 'B 端' }, true);
            this.devices = [];
            API.setBase(host, port);
            this.setStatus('正在连接…', false);
            try {
                var probe = await API.probe(9000, '');
                localStorage.setItem(HOST_KEY, host);
                localStorage.setItem(PORT_KEY, port);
                this.configured = true;
                await this.refreshDevices(true);
                this.setConnected(true, probe.info);
                this.updateDeviceChrome();
                this.setStatus('连接成功', false);
                this.closeSheets();
                this.setSeg('b');
                this.toast('已连接 B 端');
            } catch (err) {
                this.setConnected(false);
                this.setStatus(this.connectHint(err), true);
                this.toast('连接失败，请检查 B 端和防火墙', true);
            }
        },

        setStatus(text, bad) {
            this.el.setStatus.textContent = text || '';
            this.el.setStatus.className = 'status-line' + (bad ? ' bad' : '');
        },

        // ------------------------------------------------- preview size limit
        previewLimitMB() {
            var raw = null;
            try { raw = localStorage.getItem(PREVIEW_MAX_KEY); } catch (e) { raw = null; }
            if (raw === null || String(raw).trim() === '') { return DEFAULT_PREVIEW_MAX_MB; }
            var n = Number(raw);
            if (isNaN(n) || n < 0 || n === Infinity) { return DEFAULT_PREVIEW_MAX_MB; }
            return n;
        },

        previewLimitBytes() {
            var mb = this.previewLimitMB();
            return mb <= 0 ? 0 : Math.round(mb * 1024 * 1024);
        },

        // ------------------------------------------------- deep search depth
        /** Max folder levels to descend while searching (0 = current folder). */
        searchDepth() {
            var raw = null;
            try { raw = localStorage.getItem(SEARCH_DEPTH_KEY); } catch (e) { raw = null; }
            if (raw === null || String(raw).trim() === '') { return DEFAULT_SEARCH_DEPTH; }
            var n = Number(raw);
            if (isNaN(n) || !isFinite(n)) { return DEFAULT_SEARCH_DEPTH; }
            n = Math.floor(n);
            if (n < 0) { return 0; }
            if (n > MAX_SEARCH_DEPTH) { return MAX_SEARCH_DEPTH; }
            return n;
        },

        saveSearchDepth(silent) {
            if (!this.el.setSearchDepth) { return; }
            var raw = String(this.el.setSearchDepth.value == null ? '' : this.el.setSearchDepth.value).trim();
            var n = raw === '' ? DEFAULT_SEARCH_DEPTH : Number(raw);
            if (isNaN(n) || !isFinite(n)) {
                if (!silent) {
                    this.toast('请输入 0–' + MAX_SEARCH_DEPTH + ' 之间的深度', true);
                    this.el.setSearchDepth.value = this.searchDepth();
                }
                return;
            }
            n = Math.max(0, Math.min(MAX_SEARCH_DEPTH, Math.floor(n)));
            try { localStorage.setItem(SEARCH_DEPTH_KEY, String(n)); } catch (e) { /* ignore */ }
            if (!silent) {
                this.toast('搜索最大深度：' + n + ' 层');
                this.el.setSearchDepth.value = n;
            }
            // The depth is part of the search key; a running search is stale.
            if (this.search) {
                this.searchResults = null;
                this._searchKeyDone = '';
                this._searchSeq += 1;
                this._searching = false;
                if (this.el.searchInput && this.el.searchInput.value.trim() !== this.search) {
                    this.el.searchInput.value = this.search;
                }
                this.runDeepSearch();
            }
        },

        previewLimitText() {
            var mb = this.previewLimitMB();
            return mb <= 0 ? '无限制' : mb + ' MB';
        },

        previewSizeOk(size) {
            var limit = this.previewLimitBytes();
            if (!limit) { return true; }
            if (size === null || size === undefined) { return true; }
            return Number(size) <= limit;
        },

        savePreviewMax(silent) {
            if (!this.el.setPreviewMax) { return; }
            var raw = String(this.el.setPreviewMax.value == null ? '' : this.el.setPreviewMax.value).trim();
            var n = raw === '' ? DEFAULT_PREVIEW_MAX_MB : Number(raw);
            if (isNaN(n) || n < 0 || n === Infinity) {
                if (!silent) {
                    this.toast('请输入不小于 0 的数字（0 表示无限制）', true);
                    this.el.setPreviewMax.value = this.previewLimitMB();
                }
                return;
            }
            try { localStorage.setItem(PREVIEW_MAX_KEY, String(n)); } catch (e) { /* ignore */ }
            if (!silent) {
                this.toast(n <= 0 ? '最大文件打开限制：无限制' : '最大文件打开限制：' + n + ' MB');
            }
        },

        showPreviewLimit(name, size) {
            this.openViewerMessage(
                '文件超过打开限制',
                '「' + (name || '文件') + '」大小 ' + fmtSize(size) +
                '，超过最大文件打开限制（' + this.previewLimitText() + '）。' +
                '可在右上角设置里调整，填 0 表示无限制。' +
                '文本文档不受此限制，固定只显示前 1 MB。'
            );
        },

        openViewerMessage(title, message) {
            if (WH.Pane) { WH.Pane.close(); }
            this.editorOpen = false;
            this.el.editor.hidden = false;
            this.el.editorWelcome.hidden = true;
            this.el.editorText.hidden = true;
            if (this.el.editorMedia) { this.el.editorMedia.hidden = false; }
            document.body.classList.add('editing');
            this.revokeViewerUrl();
            this.el.mediaPath.textContent = title || '提示';
            this.el.mediaMeta.textContent = '';
            this.el.mediaBody.innerHTML = '';
            if (this.el.mediaRotate) { this.el.mediaRotate.hidden = true; }
            var box = el('div', 'media-message');
            box.appendChild(el('b', '', title || '提示'));
            box.appendChild(el('p', '', message || ''));
            this.el.mediaBody.appendChild(box);
            this.renderTabs();
            this.viewer = null;
        },

        // --------------------------------------------------------------- tabs
        setSeg(seg) {
            var changed = this.seg !== seg;
            this.seg = seg;
            this.el.segB.classList.toggle('active', seg === 'b');
            this.el.segLocal.classList.toggle('active', seg === 'local');
            if (this.el.segPath) {
                this.el.segPath.classList.toggle('active', seg === 'path');
            }
            /*
             * The workbench (activity bar + explorer + editor) is now the
             * layout for BOTH sources, so `vscode` is always on; it only
             * controls explorer density. The activity bar itself is always
             * visible - it is how the user switches sources now.
             */
            document.body.classList.add('vscode');
            if (this.el.editor) {
                this.el.editor.hidden = !this.editorOpen;
            }
            // `editing` means "something is open in the right-hand column" - a
            // text editor OR the media viewer - and is true on BOTH tabs. It is
            // deliberately NOT tied to `vscode`, which only marks the local tab.
            var viewerOpen = !!(this.el.editorMedia && !this.el.editorMedia.hidden);
            document.body.classList.toggle('editing', !!this.editorOpen || viewerOpen);
            this.ops = null;
            this.selected = null;
            this.toggleSearch(false);
            this.el.fabMenu.hidden = true;
            this.togglePathInput(false);
            // A file opened from one source must not stay on screen after
            // switching to another - that is what made two viewers overlap.
            if (changed) { this.closeViewer(); }
            this.updateFabForSeg(seg);
            if (this.el.fabUpload) {
                this.el.fabUpload.innerHTML = seg === 'b'
                    ? '<svg class="ic"><use href="#i-upload"/></svg> 上传文件到 ' + this.devLabel()
                    : '<svg class="ic"><use href="#i-upload"/></svg> 从手机导入文件';
            }
            if (seg === 'b') {
                this.loadB(this.bPath || '');
            } else if (seg === 'path') {
                this.renderFavs();
                this.loadPath(this.devPath || '');
            } else {
                this.renderFavs();
                this.loadLocal(this.localParent || 'root');
            }
            this.updateDeviceChrome();
        },

        /*
         * Show only the + menu entries that make sense for the current source.
         *
         * Device storage is READ-ONLY: it has no 新建文件/文件夹 and no
         * "upload from the phone" (there is nowhere to write). Its + holds the
         * favourites actions instead. B side and IndexedDB keep the normal
         * create/upload set and must NOT show the favourites items.
         */
        updateFabForSeg(seg) {
            var isPath = seg === 'path';
            if (this.el.fabFolder) { this.el.fabFolder.hidden = isPath; }
            if (this.el.fabNewFile) { this.el.fabNewFile.hidden = isPath; }
            if (this.el.fabUpload) { this.el.fabUpload.hidden = isPath; }
            if (this.el.fabFav) { this.el.fabFav.hidden = !isPath; }
            if (this.el.fabUnfav) {
                this.el.fabUnfav.hidden = !isPath || this.isFavPath(this.devPath || '');
            }
            if (this.el.fabFav) {
                // At the device root there is no current folder to bookmark, so
                // the same button adds a shortcut by path instead.
                this.el.fabFav.innerHTML = (this.devPath
                    ? '<svg class="ic"><use href="#i-star"/></svg> 收藏当前目录'
                    : '<svg class="ic"><use href="#i-star"/></svg> 添加快捷访问…');
            }
        },

        // ---------------------------------------------- path string mode
        /*
         * Breadcrumbs are great for browsing but poor for jumping straight to
         * a known location, so the leftmost path-bar button swaps them for a
         * text field. It works on all three sources:
         *   B side   -> a Windows path   (C:\\Users\\...)
         *   本机文件  -> /本机文件/照片
         *   设备存储  -> /sdcard/DCIM
         */
        togglePathInput(show) {
            var input = this.el.pathInput;
            var crumbs = this.el.breadcrumbs;
            if (!input) { return; }
            if (show === undefined) { show = input.hidden; }
            if (show) {
                input.value = this.currentPathText();
                crumbs.hidden = true;
                input.hidden = false;
                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                try { input.setSelectionRange(0, input.value.length); } catch (e) { /* ignore */ }
            } else {
                input.hidden = true;
                crumbs.hidden = false;
            }
        },

        currentPathText() {
            if (this.seg === 'b') { return this.bPath || ''; }
            if (this.seg === 'path') { return this.devPath || ''; }
            return this.localPathText || '/本机文件';
        },

        applyPathInput() {
            var raw = String(this.el.pathInput.value || '').trim();
            this.togglePathInput(false);
            if (this.seg === 'b') {
                this.loadB(raw);
                return;
            }
            if (this.seg === 'path') {
                var p = raw;
                if (p && p.charAt(0) !== '/') { p = '/' + p; }
                this.loadPath(p);
                return;
            }
            var self = this;
            DB.resolvePath(raw).then(function (id) {
                self.loadLocal(id);
            }).catch(function (err) {
                self.toast('路径无效：' + err.message, true);
            });
        },

        // ------------------------------------------------ device favourites
        /*
         * The device root is a good place for "open this folder now" chips.
         * They are stored in localStorage (they are UI preferences, not data)
         * and are only drawn on the device source's ROOT screen; the other two
         * sources never show them.
         */
        favsList() {
            try {
                var raw = localStorage.getItem('fb.devFavs');
                var arr = raw ? JSON.parse(raw) : [];
                return Array.isArray(arr) ? arr.filter(function (f) {
                    return f && typeof f.path === 'string';
                }) : [];
            } catch (e) { return []; }
        },

        saveFavs(arr) {
            try { localStorage.setItem('fb.devFavs', JSON.stringify(arr)); } catch (e) { /* ignore */ }
        },

        normFavPath(p) {
            return String(p || '').replace(/\/+$/, '');
        },

        isFavPath(p) {
            var n = this.normFavPath(p);
            return this.favsList().some(function (f) { return this.normFavPath(f.path) === n; }, this);
        },

        renderFavs() {
            var box = this.el.favs;
            if (!box) { return; }
            box.innerHTML = '';
            var show = this.seg === 'path' && !this.devPath;
            var list = this.favsList();
            if (!show || !list.length) { box.hidden = true; return; }
            var self = this;
            list.forEach(function (f) {
                var chip = el('div', 'fav-chip');
                var open = el('button', 'fav-open', f.name || f.path);
                open.type = 'button';
                open.title = f.path;
                open.addEventListener('click', function () { self.loadPath(f.path); });
                chip.appendChild(open);
                var del = el('button', 'fav-del', '×');
                del.type = 'button';
                del.title = '移除收藏';
                del.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    self.saveFavs(self.favsList().filter(function (x) {
                        return self.normFavPath(x.path) !== self.normFavPath(f.path);
                    }));
                    self.renderFavs();
                    self.updateFabForSeg(self.seg);
                });
                chip.appendChild(del);
                box.appendChild(chip);
            });
            box.hidden = false;
        },

        addCurrentFavorite() {
            if (this.seg !== 'path') { return; }
            if (this.devPath) { this._commitFav(this.devPath); return; }
            // At the root there is no "current folder" to save, so ask for a
            // path. Inline (not a modal): the tablet's WebView does not always
            // paint fixed-position dialogs.
            this._showFavPrompt();
        },

        _showFavPrompt() {
            var self = this;
            var old = this.el.list.querySelector('.row-ops.fav-add');
            if (old) { old.remove(); }
            var bar = el('div', 'row-ops create fav-add');
            bar.appendChild(el('span', 'ops-label', '收藏设备路径'));
            var input = document.createElement('input');
            input.type = 'text';
            input.className = 'ops-input';
            input.value = '/sdcard/';
            input.setAttribute('autocapitalize', 'off');
            input.setAttribute('autocomplete', 'off');
            input.setAttribute('spellcheck', 'false');
            bar.appendChild(input);

            var ok = el('button', 'ops-btn primary', '收藏');
            ok.type = 'button';
            bar.appendChild(ok);
            var cancel = el('button', 'ops-btn ops-cancel', '取消');
            cancel.type = 'button';
            bar.appendChild(cancel);

            var commit = function () {
                var p = String(input.value || '').trim();
                if (!p) { self.opsError(bar, '请输入路径'); return; }
                if (p.charAt(0) !== '/') { p = '/' + p; }
                WH.DevFS.list(p).then(function () {
                    bar.remove();
                    self._commitFav(p);
                }).catch(function (err) {
                    self.opsError(bar, '这个路径读不到：' + err.message);
                });
            };
            ok.addEventListener('click', commit);
            cancel.addEventListener('click', function () { bar.remove(); });
            input.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
                if (ev.key === 'Escape') { ev.preventDefault(); bar.remove(); }
            });
            if (this.el.list.firstChild) {
                this.el.list.insertBefore(bar, this.el.list.firstChild);
            } else {
                this.el.list.appendChild(bar);
            }
            this.el.empty.hidden = true;
            requestAnimationFrame(function () {
                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                try { input.select(); } catch (e) { /* ignore */ }
            });
        },

        _commitFav(path) {
            var norm = this.normFavPath(path);
            if (!norm) { return; }
            var list = this.favsList();
            if (list.some(function (f) { return this.normFavPath(f.path) === norm; }, this)) {
                this.toast('已经在收藏里了');
                return;
            }
            var bits = norm.split('/').filter(Boolean);
            var name = bits.length ? bits[bits.length - 1] : norm;
            list.push({ name: name, path: norm });
            this.saveFavs(list);
            this.renderFavs();
            this.updateFabForSeg(this.seg);
            this.toast('已收藏：' + norm);
        },

        removeCurrentFavorite() {
            if (this.seg !== 'path') { return; }
            var norm = this.normFavPath(this.devPath);
            var before = this.favsList();
            var after = before.filter(function (f) { return this.normFavPath(f.path) !== norm; }, this);
            if (after.length === before.length) { return; }
            this.saveFavs(after);
            this.renderFavs();
            this.updateFabForSeg(this.seg);
            this.toast('已取消收藏');
        },

        async repairDB() {
            try {
                var s = await DB.repair();
                this.toast('检查完成：扫描 ' + s.scanned + ' 项，移除损坏 ' + s.removed +
                    ' 项' + (s.orphaned ? '，孤立 ' + s.orphaned + ' 项' : ''));
                this.updateStorage();
                if (this.seg === 'local') { this.loadLocal(this.localParent); }
            } catch (err) {
                this.toast('修复失败：' + err.message, true);
            }
        },

        // ----------------------------------------------------------- B browser
        async loadB(path) {
            this.detachListScroll();
            if (!this.connected) {
                this.entries = [];
                this.renderCrumbs([]);
                this.el.upBtn.disabled = true;
                this.renderEmpty(
                this.configured ? (this.devLabel() + '未连接') : '连接 B 端电脑',
                    this.configured
                        ? (this.isC()
                            ? 'C 端由 B 端中继；请确认 B 端在线、C 端已启动，然后重试或切回 B 端。'
                            : '请确认 B 端服务已启动，然后在设置中重新连接。')
                        : '在电脑上双击 setup.bat，然后填写它的局域网 IP。',
                    '连接 B 端',
                    function () { App.openSettings(); }
                );
                return;
            }
            var token = ++this.loadToken;
            this.ops = null;
            this.selected = null;
            this.showListLoading();
            try {
                var data = await API.list(path === undefined ? this.bPath : path);
                if (token !== this.loadToken) { return; }
                this.bPath = data.path || '';
                this.bParent = data.parent;
                this.bData = data;
                this.setRemotePath(this.bPath);
                this.entries = data.entries || [];
                this.renderCrumbs(this.bCrumbs(this.bPath));
                this.restoreListScroll(
                    this.folderKeyFor('b', this.bPath),
                    this.bCrumbs(this.bPath).map(function (c) {
                        return App.folderKeyFor('b', c.path);
                    })
                );
                this.renderList();
                this._afterEntriesChanged();
                this.renderFavs();
                this.el.upBtn.disabled = !this.bPath;
                this.setConnected(true);
            } catch (err) {
                if (token !== this.loadToken) { return; }
                /*
                 * The folder this device was showing may have been deleted
                 * (or removed from the other PC) while the list sat open.
                 * Staying on the error screen used to leave no way back except
                 * manual navigation, so fall back to the initial device list.
                 */
                var errText = String((err && err.message) || err || '');
                var gone = (err && err.status === 404) ||
                    /路径不存在|目录不存在|不存在|系统找不到|ENOENT|No such file/i.test(errText);
                if (gone && (this.bPath || (path !== undefined && path !== ''))) {
                    this.bPath = '';
                    this.bParent = null;
                    this.bData = null;
                    this.setRemotePath('');
                    this.toast('目录已不存在，已返回初始界面', true);
                    this.loadB('');
                    return;
                }
                var cDown = this.isC();
                if (!cDown && /Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
                    this.setConnected(false);
                } else if (cDown) {
                    this.el.connSub.textContent = this.devLabel() + '不可达 · B 端正常';
                }
                this.entries = [];
                this.renderCrumbs([]);
                var self = this;
                this.renderEmpty(
                    cDown ? 'C 端不可达' : '无法读取 B 端目录',
                    err.message,
                    cDown ? '切回 B 端' : '重试',
                    cDown
                        ? function () { self.setDevice({ id: '', name: 'B 端' }); }
                        : function () { App.loadB(App.bPath || ''); }
                );
                this.toast(err.message, true);
            }
        },

        bCrumbs(path) {
            var out = [{ label: '此电脑', path: '' }];
            if (!path) { return out; }
            var p = String(path).replace(/\//g, '\\');
            if (/^[A-Za-z]:/.test(p)) {
                var drive = p.slice(0, 2) + '\\';
                out.push({ label: p.slice(0, 2), path: drive });
                var rest = p.slice(2).replace(/^\\/, '').split('\\').filter(Boolean);
                var acc = drive.replace(/\\$/, '');
                rest.forEach(function (part) {
                    acc += '\\' + part;
                    out.push({ label: part, path: acc });
                });
                return out;
            }
            if (p.indexOf('\\\\') === 0) {
                var parts = p.slice(2).split('\\').filter(Boolean);
                var unc = '\\\\' + (parts[0] || '');
                out.push({ label: '\\\\' + (parts[0] || ''), path: unc });
                for (var i = 1; i < parts.length; i++) {
                    unc += '\\' + parts[i];
                    out.push({ label: parts[i], path: unc });
                }
                return out;
            }
            out.push({ label: p, path: p });
            return out;
        },

        // ------------------------------------------------------- local browser
        async loadLocal(parentId) {
            this.detachListScroll();
            this.loadToken += 1;
            var token = this.loadToken;
            // Any navigation closes an open inline bar: the row it belonged to
            // is about to disappear.
            this.ops = null;
            this.selected = null;
            this.showListLoading();
            try {
                var node = await DB.get(parentId || 'root');
                if (!node || node.type !== 'folder') {
                    parentId = 'root';
                    node = await DB.get('root');
                }
                if (token !== this.loadToken) { return; }
                this.localParent = parentId || 'root';
                this.localNode = node;
                localStorage.setItem(LOCAL_PARENT_KEY, this.localParent);
                var crumbs = await DB.pathOf(this.localParent);
                this.entries = await DB.list(this.localParent);
                this.localPathText = '/' + crumbs.map(function (n) { return n.name; }).join('/');
                this.renderCrumbs(crumbs.map(function (n) {
                    return { label: n.name, path: n.id };
                }));
                this.restoreListScroll(
                    this.folderKeyFor('local', this.localParent),
                    crumbs.map(function (n) { return 'l|' + n.id; })
                );
                this.renderList();
                this._afterEntriesChanged();
                this.renderFavs();
                this.el.upBtn.disabled = !node.parent;
            } catch (err) {
                this.entries = [];
                this.renderEmpty('本机文件读取失败', err.message, '重试', function () {
                    App.loadLocal(App.localParent);
                });
                this.toast(err.message, true);
            }
        },

        /*
         * Browse files that already live on THIS device, by path.
         *
         * The entries are shaped exactly like the B side's so the same row
         * renderer draws them - that is what keeps the UI consistent rather
         * than being a separate "path viewer" screen.
         *
         * Sizes come back as null from the listing (an index page carries no
         * sizes); they are filled in per row by _fillDevSizes() using the real
         * byte length, never a character count.
         */
        async loadPath(devPath) {
            var self = this;
            this.detachListScroll();
            this.loadToken += 1;
            var token = this.loadToken;
            this.ops = null;
            this.selected = null;

            if (!WH.DevFS) {
                this.entries = [];
                this.renderEmpty('路径读取不可用', '模块未加载', '', null);
                return;
            }

            // Check once whether this browser really allows file:// reads, and
            // say so plainly if it does not.
            if (!this.devReady) {
                this.devReady = await WH.DevFS.probe();
            }
            if (token !== this.loadToken) { return; }
            if (!this.devReady.ok) {
                this.entries = [];
                this.devPath = '';
                this.renderCrumbs([]);
                this.el.upBtn.disabled = true;
                this.renderEmpty(
                    '无法读取设备路径',
                    '这个浏览器不允许页面直接读取设备文件（' +
                        (this.devReady.error || '被拦截') + '）。',
                    '重试', function () { App.devReady = null; App.loadPath(App.devPath); });
                return;
            }

            this.showListLoading();
            try {
                var data = await WH.DevFS.list(devPath || '');
                if (token !== this.loadToken) { return; }
                this.devPath = data.path || '';
                this.devParent = data.parent;
                this.entries = (data.entries || []).map(function (e) {
                    // `size: null` renders as "—", which is honest; a wrong
                    // number would not be.
                    return {
                        name: e.name, path: e.path, url: e.url, type: e.type,
                        size: e.size, mtime: e.mtime, ext: e.ext,
                        isRoot: data.isRoot,
                    };
                });
                /*
                 * The root is NOT an empty folder: it carries a `quick` list
                 * of the well-known Android locations. Those used to be
                 * dropped here, which made the root render as "这个文件夹是空的".
                 * They are plain folders, so they go through the same row
                 * renderer as everything else.
                 */
                if (data.quick && data.quick.length) {
                    this.entries = this.entries.concat(data.quick.map(function (q) {
                        return {
                            name: q.name, path: q.path, url: q.path,
                            type: 'folder', size: null, mtime: '', ext: '',
                            quick: true, isRoot: data.isRoot,
                        };
                    }));
                }
                if (data.isRoot) {
                    this.renderCrumbs([{ label: '设备存储', path: '' }]);
                    this.el.upBtn.disabled = true;
                } else {
                    var crumbs = this._devCrumbs(this.devPath);
                    this.renderCrumbs(crumbs);
                    this.el.upBtn.disabled = !this.devParent;
                }
                var crumbKeys = (data.isRoot
                    ? [{ path: '' }]
                    : this._devCrumbs(this.devPath)).map(function (c) {
                        return self.folderKeyFor('path', c.path);
                    });
                this.restoreListScroll(
                    this.folderKeyFor('path', this.devPath),
                    crumbKeys
                );
                this.renderList();
                this._afterEntriesChanged();
                this.renderFavs();
                this.updateFabForSeg('path');
                this._fillDevSizes(token);
            } catch (err) {
                if (token !== this.loadToken) { return; }
                this.entries = [];
                this.renderEmpty('路径读取失败', err.message, '重试', function () {
                    App.loadPath(App.devPath);
                });
                this.toast(err.message, true);
            }
        },

        /** Breadcrumbs for a device path, e.g. /sdcard/Download/. */
        _devCrumbs(p) {
            var out = [{ label: '设备存储', path: '' }];
            var parts = String(p || '').split('/').filter(Boolean);
            var acc = '/';
            parts.forEach(function (seg) {
                acc += seg + '/';
                out.push({ label: seg, path: acc });
            });
            return out;
        },

        /*
         * Fill in real byte sizes for the rows currently on screen.
         *
         * Runs after the list is drawn and updates only the affected rows, so
         * a folder with many files stays responsive: the list appears at once
         * and the sizes settle a moment later.
         */
        async _fillDevSizes(token) {
            var self = this;
            var pending = this.entries.filter(function (e) {
                return e.type === 'file' && e.size === null && e.url;
            });
            for (var i = 0; i < pending.length; i++) {
                if (token !== this.loadToken || this.seg !== 'path') { return; }
                var entry = pending[i];
                try {
                    var st = await WH.DevFS.stat(entry);
                    if (token !== this.loadToken) { return; }
                    entry.size = st.size;
                    entry.mtime = st.mtime || entry.mtime;
                    this._updateRowMeta(entry);
                } catch (e) { /* leave it as "—" */ }
            }
            void self;
        },

        /** Patch one already-rendered row's size/time text, without a redraw. */
        _updateRowMeta(entry) {
            var list = this.el.list;
            if (!list) { return; }
            var key = this.rowKey(entry);
            var row = this._rowIndex && this._rowIndex[key];
            if (!row) {
                var all = list.querySelectorAll('.row');
                for (var i = 0; i < all.length; i++) {
                    var hit = all[i].getAttribute('data-key') === key ||
                        (entry.path && all[i].getAttribute('data-path') === entry.path);
                    if (hit) { row = all[i]; break; }
                }
            }
            if (!row) { return; }
            var meta = row.querySelector('.row-meta');
            if (meta) { meta.textContent = this.metaText(entry); }
        },

        async goUp() {
            if (this.seg === 'b') {
                if (!this.bPath) { return; }
                this.loadB(this.bParent || '');
            } else if (this.seg === 'path') {
                if (this.devParent === null || this.devParent === undefined) { return; }
                this.loadPath(this.devParent);
            } else {
                var node = this.localNode || await DB.get(this.localParent);
                if (node && node.parent) { this.loadLocal(node.parent); }
            }
        },

        refresh() {
            if (this.seg === 'b') { this.loadB(this.bPath || ''); }
            else if (this.seg === 'path') { this.loadPath(this.devPath || ''); }
            else { this.loadLocal(this.localParent || 'root'); }
        },

        // --------------------------------------------------------- breadcrumbs
        renderCrumbs(items) {
            var self = this;
            var box = this.el.breadcrumbs;
            box.innerHTML = '';
            if (!items.length) {
                box.appendChild(el('span', 'crumb muted', '—'));
                return;
            }
            items.forEach(function (item, index) {
                if (index) {
                    var sep = el('span', 'crumb-sep', '›');
                    box.appendChild(sep);
                }
                var btn = el('button', 'crumb' + (index === items.length - 1 ? ' current' : ''), item.label);
                btn.type = 'button';
                btn.addEventListener('click', function () {
                    /*
                     * One branch per source. The device tab used to fall
                     * into loadLocal(), so tapping a breadcrumb switched
                     * to the IndexedDB store instead of walking up the
                     * device path - and the device root became unreachable
                     * without reloading the page.
                     */
                    if (self.seg === 'b') { self.loadB(item.path); }
                    else if (self.seg === 'path') { self.loadPath(item.path); }
                    else { self.loadLocal(item.path); }
                });
                box.appendChild(btn);
            });
            requestAnimationFrame(function () { box.scrollLeft = box.scrollWidth; });
        },

        // --------------------------------------------------------------- list
        showListLoading() {
            this.el.list.innerHTML = '';
            var box = el('div', 'list-loading');
            box.appendChild(el('div', 'spinner'));
            box.appendChild(el('span', '', '正在读取…'));
            this.el.list.appendChild(box);
            this.el.empty.hidden = true;
        },

        renderList() {
            var self = this;
            var list = this.el.list;
            // Re-rendering the same folder (selecting a row, closing an inline
            // bar, refreshing after a download) must not throw the user back to
            // the top. A navigation sets _pendingScroll explicitly instead.
            var desired = (this._pendingScroll === null || this._pendingScroll === undefined)
                ? list.scrollTop : this._pendingScroll;
            this._pendingScroll = null;
            list.innerHTML = '';
            this._rowIndex = {};
            var entries = this.visibleEntries();
            this._shownEntries = entries;
            if (!entries.length) {
                /*
                 * Device paths are read-only, so the usual "新建文件夹或上传"
                 * advice would be a lie there and the button would fail.
                 * Say what is actually true for each source.
                 */
                if (this.search) {
                    this.renderEmpty('没有匹配项', '换个关键词试试。', '', null);
                } else if (this.seg === 'path') {
                    this.renderEmpty(
                        '这个目录是空的',
                        '设备上的这个目录确实没有文件。' +
                            '设备路径是只读的，不能在这里新建或上传。',
                        '返回上一级',
                        function () { self.goUp(); }
                    );
                } else if (this.seg === 'b') {
                    this.renderEmpty('这个文件夹是空的',
                        '点右下角 + 新建文件夹或上传文件。',
                        '刷新', function () { self.refresh(); });
                } else {
                    this.renderEmpty('这个文件夹是空的',
                        '点右下角 + 新建文件夹或上传文件。',
                        '新建文件夹', function () { self.newFolder(); });
                }
                this.updateSelectBar();
                return;
            }
            this.el.empty.hidden = true;
            // Build the rows in a detached fragment and append them in one
            // operation. Appending every row directly to the live list forced
            // a style/layout step per row on the tablet; large folders were
            // visibly slow to open and to re-render after an action.
            var frag = (document.createDocumentFragment ? document.createDocumentFragment() : null);
            entries.forEach(function (entry) { self.renderRow(entry, frag); });
            if (frag) { list.appendChild(frag); }
            this.syncListTail();
            // Clamp to the new scroll range; this is what restores a folder's
            // remembered position and keeps it after in-place refreshes.
            try { list.scrollTop = desired || 0; } catch (e) { /* ignore */ }
            this.updateSelectBar();
        },

        /*
         * Add empty space after the last row so scrolling to the bottom can
         * put the last file at the TOP of the viewport (instead of leaving it
         * stranded in the lower half behind the FAB). The spacer is empty, so
         * the background there stays plain.
         */
        syncListTail() {
            var list = this.el.list;
            if (!list) { return; }
            var tail = list.querySelector('.list-tail');
            if (!tail) {
                tail = el('div', 'list-tail');
                tail.setAttribute('aria-hidden', 'true');
                list.appendChild(tail);
            }
            var rows = list.querySelectorAll('.row');
            var last = rows.length ? rows[rows.length - 1] : null;
            var h = last ? (list.clientHeight - last.offsetHeight) : 0;
            tail.style.height = Math.max(0, Math.round(h)) + 'px';
        },

        renderEmpty(title, text, actionLabel, action) {
            var self = this;
            this.el.list.innerHTML = '';
            var box = this.el.empty;
            box.innerHTML = '';
            var ico = el('div', 'empty-icon');
            ico.innerHTML = '<svg class="ic"><use href="#i-folder"/></svg>';
            box.appendChild(ico);
            box.appendChild(el('h3', '', title));
            box.appendChild(el('p', '', text || ''));
            if (actionLabel && action) {
                var btn = el('button', 'primary small', actionLabel);
                btn.type = 'button';
                btn.addEventListener('click', action);
                box.appendChild(btn);
            }
            box.hidden = false;
        },

        iconFor(entry) {
            var box = el('div', 'file-ico');
            if (entry.type === 'folder' || entry.type === 'dir') {
                box.classList.add('folder');
                box.innerHTML = '<svg class="ic"><use href="#i-folder"/></svg>';
                return box;
            }
            if (entry.type === 'drive') {
                box.classList.add('drive');
                box.innerHTML = '<svg class="ic"><use href="#i-drive"/></svg>';
                return box;
            }
            var ext = extOf(entry.name);
            var type = TYPE_MAP[ext] || 'file';
            box.classList.add('ft-' + type);
            box.appendChild(el('span', 'file-ext', (ext || 'FILE').slice(0, 4).toUpperCase()));
            return box;
        },

        /** Stable identity for a row across the two sources. */
        rowKey(entry) {
            return this.seg === 'b' ? (entry.path || entry.name)
                : (entry.id || entry.name);
        },

        renderRow(entry, host) {
            var self = this;
            var parent = host || this.el.list;
            var key = this.rowKey(entry);
            var picked = this.selectMode && !!this.selSet[key];
            var row = el('div', 'row' + (entry.type === 'file' ? ' is-file' : ' is-dir') +
                (picked ? ' picked' : '') +
                (!this.selectMode && this.selected === key ? ' selected' : ''));
            if (this.selectMode) {
                row.appendChild(el('span', 'row-check', picked ? '✓' : ''));
            }
            row.appendChild(this.iconFor(entry));

            // Identifies the row so a late-arriving size can patch just this
            // one, without re-rendering the whole list.
            if (entry.path) { row.setAttribute('data-path', entry.path); }
            row.setAttribute('data-key', key);

            var main = el('div', 'row-main');
            main.appendChild(el('div', 'row-name', entry.name || entry.path));
            // A device-path listing has no size until stat() returns, so
            // metaText() shows "—" rather than a made-up number.
            var meta = this.metaText(entry);
            main.appendChild(el('div', 'row-meta', meta));
            row.appendChild(main);

            if (this.selectMode) {
                row.addEventListener('click', function (ev) {
                    if (ev.target.closest('button')) { return; }
                    self.toggleSelect(entry, key, row);
                });
                parent.appendChild(row);
                if (this._rowIndex) { this._rowIndex[key] = row; }
                return;
            }

            var actions = el('div', 'row-actions');
            if (entry.type === 'file') {
                var btn = el('button', 'row-btn');
                btn.type = 'button';
                if (this.seg === 'b') {
                    btn.title = '下载到本机';
                    btn.innerHTML = '<svg class="ic"><use href="#i-download"/></svg>';
                    btn.addEventListener('click', function (ev) {
                        ev.stopPropagation();
                        self.downloadB(entry);
                    });
                } else if (this.seg === 'path') {
                    // Device files are read-only; the useful action is to copy
                    // one into the IndexedDB store.
                    btn.title = '导入本机';
                    btn.innerHTML = '<svg class="ic"><use href="#i-download"/></svg>';
                    btn.addEventListener('click', function (ev) {
                        ev.stopPropagation();
                        self.saveDevToLocal(entry);
                    });
                } else {
                    btn.title = '上传到 ' + self.devLabel();
                    btn.innerHTML = '<svg class="ic"><use href="#i-upload"/></svg>';
                    btn.addEventListener('click', function (ev) {
                        ev.stopPropagation();
                        self.uploadLocal(entry);
                    });
                }
                actions.appendChild(btn);
            }
            var more = el('button', 'row-btn more');
            more.type = 'button';
            more.title = '更多操作';
            more.innerHTML = '<svg class="ic"><use href="#i-more"/></svg>';
            more.addEventListener('click', function (ev) {
                ev.stopPropagation();
                self.showActions(entry);
            });
            actions.appendChild(more);
            row.appendChild(actions);

            /*
             * Interaction model:
             *   single tap  - folders/drives open, files preview (as before)
             *   double tap  - files always open the preview, folders open too
             *   long press  - action sheet
             * A double tap fires click twice, so the first click is deferred by
             * a short window and cancelled when a second one lands. This keeps
             * the gesture usable on a touch screen without a mouse.
             */
            var DOUBLE_MS = 280;
            var clickTimer = 0;

            var openNow = function () {
                if (clickTimer) { clearTimeout(clickTimer); clickTimer = 0; }
                self.openEntry(entry);
            };

            row.addEventListener('click', function (ev) {
                if (ev.target.closest('button')) { return; }
                if (row._longPress) { row._longPress = false; return; }
                if (ev.detail >= 2) {
                    openNow();
                    return;
                }
                if (clickTimer) {
                    openNow();
                    return;
                }
                // A single tap selects the row and reveals its inline actions,
                // which is how rename/delete are reached without a dialog.
                clickTimer = setTimeout(function () {
                    clickTimer = 0;
                    if (!self.ops || self.ops.key !== key) {
                        self.showOpsForEntry(entry, null);
                    }
                }, DOUBLE_MS);
            });

            var timer = 0;
            var startX = 0, startY = 0;
            row.addEventListener('pointerdown', function (ev) {
                if (ev.target.closest('button')) { return; }
                startX = ev.clientX; startY = ev.clientY;
                timer = setTimeout(function () {
                    row._longPress = true;
                    if (clickTimer) { clearTimeout(clickTimer); clickTimer = 0; }
                    self.showOpsForEntry(entry, null);
                }, 560);
            });
            var clear = function () { if (timer) { clearTimeout(timer); timer = 0; } };
            row.addEventListener('pointerup', clear);
            row.addEventListener('pointercancel', clear);
            row.addEventListener('pointermove', function (ev) {
                if (timer && (Math.abs(ev.clientX - startX) > 10 || Math.abs(ev.clientY - startY) > 10)) {
                    clear();
                }
            });

            parent.appendChild(row);
            if (this._rowIndex) { this._rowIndex[key] = row; }

            // The inline operation bar renders immediately below its own row.
            if (this.ops && this.ops.key === key) {
                var bar = this.buildOps(entry);
                bar.setAttribute('data-row-ops', '1');
                parent.appendChild(bar);
            }
        },

        /*
         * Show/update the inline operation bar without rebuilding the whole
         * file list. A single tap on a row used to call renderList(), which on
         * a big folder destroyed and recreated every row - the main source of
         * "A 端有点卡" while tapping rows.
         */
        showOpsForEntry(entry, op) {
            if (this.selectMode) { return; }
            this.selected = this.rowKey(entry);
            this.ops = { key: this.rowKey(entry), op: op || null, entry: entry };
            this.refreshOpsView();
        },

        refreshOpsView() {
            var list = this.el.list;
            if (!list) { return; }
            var old = list.querySelectorAll('[data-row-ops="1"]');
            for (var i = 0; i < old.length; i++) { old[i].remove(); }
            var rows = list.querySelectorAll('.row');
            for (var j = 0; j < rows.length; j++) {
                if (this.selected && rows[j].getAttribute('data-key') === this.selected) {
                    rows[j].classList.add('selected');
                } else {
                    rows[j].classList.remove('selected');
                }
            }
            if (!this.ops) {
                this.syncListTail();
                return;
            }
            var row = this._rowIndex && this._rowIndex[this.ops.key];
            if (!row) {
                var allRows = list.querySelectorAll('.row');
                for (var k = 0; k < allRows.length; k++) {
                    if (allRows[k].getAttribute('data-key') === this.ops.key) {
                        row = allRows[k];
                        break;
                    }
                }
            }
            if (!row) { return; }
            var entry = this.ops.entry || (this.entries.filter(function (e) {
                return App.rowKey(e) === App.ops.key;
            })[0]);
            if (!entry) { return; }
            var bar = this.buildOps(entry);
            bar.setAttribute('data-row-ops', '1');
            if (row.parentNode === list) {
                list.insertBefore(bar, row.nextSibling);
            } else {
                list.appendChild(bar);
            }
            this.syncListTail();
        },

        /*
         * Builds the in-place action bar for a row. Deliberately not a dialog:
         * the controls live under the row, so there is nothing to position or
         * layer and nothing that can fail to display on a restricted WebView.
         */
        buildOps(entry) {
            var self = this;
            var bar = el('div', 'row-ops');
            var ops = this.ops;

            if (ops.op === 'rename') {
                bar.appendChild(el('span', 'ops-label', '重命名'));

                var input = document.createElement('input');
                input.type = 'text';
                input.className = 'ops-input';
                input.value = entry.name || '';
                input.setAttribute('autocapitalize', 'off');
                input.setAttribute('autocomplete', 'off');
                input.setAttribute('spellcheck', 'false');
                bar.appendChild(input);

                var ok = el('button', 'ops-btn primary', '确定');
                ok.type = 'button';
                bar.appendChild(ok);

                var cancel = el('button', 'ops-btn ops-cancel', '取消');
                cancel.type = 'button';
                bar.appendChild(cancel);

                var commit = function () {
                    self.doRename(entry, input.value, bar);
                };
                ok.addEventListener('click', commit);
                cancel.addEventListener('click', function () { self.closeOps(); });
                input.addEventListener('keydown', function (ev) {
                    if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
                    if (ev.key === 'Escape') { ev.preventDefault(); self.closeOps(); }
                });

                // Focus after paint so the on-screen keyboard reliably rises.
                requestAnimationFrame(function () {
                    requestAnimationFrame(function () {
                        try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                        try { input.setSelectionRange(0, input.value.length); } catch (e) { /* ignore */ }
                    });
                });
                return bar;
            }

            if (ops.op === 'delete') {
                var isDir = entry.type === 'folder' || entry.type === 'dir';
                var msg = el('span', 'ops-msg',
                    '确定删除「' + (entry.name || entry.path) + '」？' +
                    (isDir ? '（含其中全部内容）' : '') + ' 不可恢复。');
                bar.appendChild(msg);

                var yes = el('button', 'ops-btn danger ops-confirm', '确认删除');
                yes.type = 'button';
                yes.addEventListener('click', function () { self.doDelete(entry, bar); });
                bar.appendChild(yes);

                var no = el('button', 'ops-btn ops-cancel', '取消');
                no.type = 'button';
                no.addEventListener('click', function () { self.closeOps(); });
                bar.appendChild(no);
                return bar;
            }

            if (ops.op === 'move') {
                bar.className = 'row-ops move';
                var local = this.seg === 'local';
                // The picker is backend-agnostic: `movePath` is a Windows path
                // on the B side and a folder id on the local side.
                var cur = ops.movePath || '';
                var src = local ? (entry.id || '') : (entry.path || '');
                var moveEntries = (ops.entries && ops.entries.length) ? ops.entries : [entry];

                bar.appendChild(el('span', 'ops-label',
                    moveEntries.length > 1
                        ? ('移动 ' + moveEntries.length + ' 项到：')
                        : ('移动「' + (entry.name || src) + '」到：')));

                var curLabel = local
                    ? (ops.moveLabel || '本机文件')
                    : (cur || '此电脑');
                var curEl = el('div', 'ops-path', curLabel);
                bar.appendChild(curEl);

                // Cannot drop an item into its own current folder, nor into
                // itself/its own subtree (the backend refuses that too).
                var blocked = ops.moveBlocked || false;
                if (blocked && ops.moveBlockReason) {
                    bar.appendChild(el('span', 'ops-msg', ops.moveBlockReason));
                }

                var here = el('button', 'ops-btn primary', '移到这里');
                here.type = 'button';
                here.disabled = blocked || !!ops.moveBusy;
                if (blocked || ops.moveBusy) { here.classList.add('is-disabled'); }
                here.addEventListener('click', function () {
                    if (blocked || (self.ops && self.ops.moveBusy)) { return; }
                    self.doMove(entry, cur, bar);
                });
                bar.appendChild(here);

                var up = el('button', 'ops-btn', '上一级');
                up.type = 'button';
                var parent = ops.moveData ? ops.moveData.parent : null;
                up.disabled = !parent;
                up.addEventListener('click', function () {
                    if (parent) { self.loadMoveDir(parent); }
                });
                bar.appendChild(up);

                var cancel = el('button', 'ops-btn ops-cancel', '取消');
                cancel.type = 'button';
                cancel.addEventListener('click', function () { self.closeOps(); });
                bar.appendChild(cancel);

                // Directories to descend into, listed under the path.
                var kids = (ops.moveData && ops.moveData.entries) || [];
                var dirs = kids.filter(function (e) {
                    return e.type === 'folder' || e.type === 'dir';
                });
                var browse = el('div', 'ops-dirs');
                if (!ops.moveData) {
                    browse.appendChild(el('span', 'ops-hint', '载入中…'));
                } else if (!dirs.length) {
                    browse.appendChild(el('span', 'ops-hint', '没有子文件夹'));
                } else {
                    dirs.forEach(function (d) {
                        var b = el('button', 'ops-dir');
                        b.type = 'button';
                        b.textContent = d.name;
                        // Browsing key: a Windows path on the B side, a node
                        // id on the local side.
                        var key = local ? d.id : d.path;
                        b.title = local ? d.name : d.path;
                        b.addEventListener('click', function () {
                            self.loadMoveDir(key);
                        });
                        browse.appendChild(b);
                    });
                }
                bar.appendChild(browse);
                return bar;
            }

            if (ops.op === 'extract') {
                bar.className = 'row-ops extract';
                bar.appendChild(el('span', 'ops-label',
                    '解压「' + (entry.name || '') + '」到：'));
                bar.appendChild(el('div', 'ops-path', ops.exLabel || '本机文件'));

                var exPw = document.createElement('input');
                exPw.type = 'text';
                exPw.className = 'ops-input';
                exPw.placeholder = '解压密码（没有可留空）';
                exPw.value = ops.exPassword || '';
                exPw.setAttribute('autocapitalize', 'off');
                exPw.setAttribute('autocomplete', 'off');
                exPw.setAttribute('spellcheck', 'false');
                exPw.addEventListener('input', function () {
                    if (self.ops === ops) { ops.exPassword = exPw.value; }
                });
                bar.appendChild(exPw);

                var exGo = el('button', 'ops-btn primary',
                    ops.exBusy ? '解压中…' : '解压到这里');
                exGo.type = 'button';
                exGo.disabled = !!ops.exBusy || !ops.exData;
                if (exGo.disabled) { exGo.classList.add('is-disabled'); }
                exGo.addEventListener('click', function () {
                    if (ops.exBusy || !ops.exData) { return; }
                    self.doExtract(entry, bar);
                });
                bar.appendChild(exGo);

                var exUp = el('button', 'ops-btn', '上一级');
                exUp.type = 'button';
                exUp.disabled = !(ops.exData && ops.exData.parent);
                exUp.addEventListener('click', function () {
                    if (ops.exData && ops.exData.parent) { self.loadExtractDir(ops.exData.parent); }
                });
                bar.appendChild(exUp);

                var exCancel = el('button', 'ops-btn ops-cancel', '取消');
                exCancel.type = 'button';
                exCancel.addEventListener('click', function () { self.closeOps(); });
                bar.appendChild(exCancel);

                var exDirs = ((ops.exData && ops.exData.entries) || []).filter(function (e) {
                    return e.type === 'folder' || e.type === 'dir';
                });
                var exBrowse = el('div', 'ops-dirs');
                if (!ops.exData) {
                    exBrowse.appendChild(el('span', 'ops-hint', '载入中…'));
                } else if (!exDirs.length) {
                    exBrowse.appendChild(el('span', 'ops-hint', '没有子文件夹'));
                } else {
                    exDirs.forEach(function (d) {
                        var b = el('button', 'ops-dir');
                        b.type = 'button';
                        b.textContent = d.name;
                        b.title = d.name;
                        b.addEventListener('click', function () {
                            self.loadExtractDir(d.id);
                        });
                        exBrowse.appendChild(b);
                    });
                }
                bar.appendChild(exBrowse);
                return bar;
            }

            if (ops.op === 'compress') {
                bar.className = 'row-ops compress';
                var cEntries = (ops.entries && ops.entries.length) ? ops.entries : [entry];
                bar.appendChild(el('span', 'ops-label',
                    cEntries.length > 1
                        ? ('压缩 ' + cEntries.length + ' 项（不建根目录）为：')
                        : ('压缩「' + (entry.name || '') + '」为：')));

                ['zip', '7z'].forEach(function (fmt) {
                    var fmtBtn = el('button', 'ops-btn' + (ops.fmt === fmt ? ' primary' : ''),
                        fmt.toUpperCase());
                    fmtBtn.type = 'button';
                    fmtBtn.addEventListener('click', function () {
                        if (ops.fmt === fmt) { return; }
                        var old = String(ops.cName || '');
                        var base = old.replace(/\.(zip|7z)$/i, '');
                        ops.fmt = fmt;
                        ops.cName = base + '.' + fmt;
                        self.refreshOpsView();
                    });
                    bar.appendChild(fmtBtn);
                });

                var cName = document.createElement('input');
                cName.type = 'text';
                cName.className = 'ops-input';
                cName.placeholder = '压缩包名称';
                cName.value = ops.cName || '';
                cName.setAttribute('autocapitalize', 'off');
                cName.setAttribute('autocomplete', 'off');
                cName.setAttribute('spellcheck', 'false');
                cName.addEventListener('input', function () {
                    if (self.ops === ops) { ops.cName = cName.value; }
                });
                bar.appendChild(cName);

                var cPw = document.createElement('input');
                cPw.type = 'text';
                cPw.className = 'ops-input';
                cPw.placeholder = '压缩密码（可选）';
                cPw.value = ops.cPassword || '';
                cPw.setAttribute('autocapitalize', 'off');
                cPw.setAttribute('autocomplete', 'off');
                cPw.setAttribute('spellcheck', 'false');
                cPw.addEventListener('input', function () {
                    if (self.ops === ops) { ops.cPassword = cPw.value; }
                });
                bar.appendChild(cPw);

                var cGo = el('button', 'ops-btn primary', ops.cBusy ? '压缩中…' : '开始压缩');
                cGo.type = 'button';
                cGo.disabled = !!ops.cBusy;
                if (cGo.disabled) { cGo.classList.add('is-disabled'); }
                cGo.addEventListener('click', function () {
                    if (ops.cBusy) { return; }
                    self.doCompress(entry, bar);
                });
                bar.appendChild(cGo);

                var cCancel = el('button', 'ops-btn ops-cancel', '取消');
                cCancel.type = 'button';
                cCancel.addEventListener('click', function () { self.closeOps(); });
                bar.appendChild(cCancel);
                return bar;
            }

            // Default: the action set for the selected row.
            var add = function (label, cls, fn) {
                var b = el('button', 'ops-btn' + (cls ? ' ' + cls : ''), label);
                b.type = 'button';
                b.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    fn();
                });
                bar.appendChild(b);
                return b;
            };

            if (entry.type === 'drive') {
                add('打开', '', function () { self.openEntry(entry); });
                add('收起', '', function () { self.closeOps(); });
                return bar;
            }

            var dir = entry.type === 'folder' || entry.type === 'dir';
            add('打开', '', function () { self.openEntry(entry); });
            if (this.seg === 'b') {
                add('在电脑上打开', '', function () { self.openOnPc(entry); });
                if (this.canTransfer()) {
                    add('传到另一台…', '', function () { self.transferEntry(entry); });
                }
            }

            if (this.seg === 'path') {
                /*
                 * Device files are READ-ONLY: the page may read them but there
                 * is no API to rename or delete them, so those actions are not
                 * offered here. What it CAN do is copy them somewhere useful.
                 */
                if (dir) {
                    add('导入本机', '', function () { self.importDevFolder(entry, 'local'); });
                    add('导入到 B', '', function () { self.importDevFolder(entry, 'b'); });
                } else {
                    add('导入本机', '', function () { self.saveDevToLocal(entry); });
                    add('导入到 B', '', function () { self.saveDevToB(entry); });
                }
                add('收起', '', function () { self.closeOps(); });
                return bar;
            }

            if (!dir) {
                if (this.seg === 'b') {
                    add('下载到本机', '', function () { self.downloadB(entry); });
                } else {
                    add('导出', '', function () { self.shareLocal(entry); });
                    add('上传到电脑', '', function () { self.uploadLocal(entry); });
                    if (WH.Archive && WH.Archive.isArchive(entry.name)) {
                        add('解压…', '', function () { self.startExtract(entry); });
                    }
                    add('压缩…', '', function () { self.startCompress(entry); });
                }
            } else {
                /*
                 * Folder transfer, as requested. The local IndexedDB store has
                 * no export (nothing to export it to), so 导出 is B-side only.
                 */
                if (this.seg === 'b') {
                    add('导出文件夹', '', function () { self.exportFolderB(entry); });
                } else {
                    add('新建', '', function () { self.newFolderInLocal(entry.id); });
                    if (entry.id !== DB.ROOT) {
                        add('压缩…', '', function () { self.startCompress(entry); });
                    }
                }
                add('导入文件夹', '', function () { self.importFolderInto(entry); });
            }

            add('重命名', '', function () { self.renameEntry(entry); });
            // Both sides support moving: B-side paths via the server,
            // local IndexedDB nodes by repointing their parent.
            if (!(this.seg === 'local' && entry.id === DB.ROOT)) {
                add('移动到…', '', function () { self.moveEntry(entry); });
            }
            add('删除', 'danger', function () { self.deleteEntry(entry); });
            add('收起', '', function () { self.closeOps(); });
            return bar;
        },

        // ------------------------------------------------------ VSCode editor
        /*
         * Text files open in the editor pane instead of the full-screen
         * preview, so the explorer stays visible and editing feels like an
         * editor. Rich formats still go to Preview, which already handles
         * PDF/DOCX/XLSX/PPTX/images/video.
         */
        isTextEntry(entry) {
            var ext = extOf(entry.name);
            // HTML opens as a rendered page in the viewer, not as source.
            if (ext === 'html' || ext === 'htm') { return false; }
            var type = TYPE_MAP[ext] || 'file';
            return entry.type === 'file' && (type === 'txt' || type === 'code');
        },

        /** 是否按文本文档预览（txt / md / 日志 / 代码等；HTML 是网页）。 */
        isTextDoc(name, mime) {
            return !!(WH.Pane && typeof WH.Pane.kindOf === 'function' &&
                WH.Pane.kindOf(name, mime) === 'text');
        },

        openInEditor(entry) {
            var self = this;
            // Remember which machine this file came from: the user may switch
            // tabs before pressing 保存.
            this.editorSeg = this.seg;
            this.editorDevice = this.devId();
            // 文本文档固定只显示前 1 MB，不跟随“最大文件打开限制”设置。
            var limitBytes = TEXT_PREVIEW_MAX_BYTES;
            // The media viewer and the text editor share one column; opening a
            // text file must replace a previously open image/PDF, not sit under
            // it.
            if (WH.Pane) { WH.Pane.close(); }
            if (this.el.editorMedia) { this.el.editorMedia.hidden = true; }
            this.viewer = null;

            /*
             * Device files open READ-ONLY: the page can read a file:// URL but
             * has no way to write it back, so offering 保存 would be a lie.
             * The text is decoded here and the save controls stay hidden.
             */
            if (this.seg === 'path') {
                this.editorEntry = entry;
                this.editorOpen = true;
                this.showEditor();
                this.el.editorPath.textContent = entry.name;
                this.el.editorMeta.textContent = '载入中…';
                this.el.editorArea.value = '';
                this.el.editorArea.readOnly = true;
                this.el.editorSave.hidden = true;
                this.el.editorRevert.hidden = true;
                WH.DevFS.read(entry).then(function (blob) {
                    var part = limitBytes > 0 ? blob.slice(0, limitBytes) : blob;
                    return new Promise(function (resolve, reject) {
                        var fr = new FileReader();
                        fr.onload = function () { resolve({ buf: fr.result, blob: blob }); };
                        fr.onerror = function () { reject(new Error('读取失败')); };
                        fr.readAsArrayBuffer(part);
                    }).then(function (got) {
                        var decoded = self.decodeTextBuffer(got.buf);
                        self.setEditorContent(entry, decoded.text, false);
                        self.el.editorMeta.textContent =
                            '只读（设备文件） · ' + fmtSize(blob.size) +
                            (limitBytes > 0 && blob.size > limitBytes
                                ? ' · 仅显示前 ' + fmtSize(limitBytes) : '');
                    });
                }).catch(function (err) {
                    self.el.editorMeta.textContent = '';
                    self.toast('无法打开：' + err.message, true);
                });
                return;
            }

            if (this.seg !== 'local') {
                // Remote files are read through the B-side text endpoint.
                this.editorEntry = entry;
                this.editorOpen = true;
                this.showEditor();
                this.el.editorPath.textContent = entry.name;
                this.el.editorMeta.textContent = '载入中…';
                this.el.editorArea.value = '';
                this.el.editorArea.readOnly = true;
                this.el.editorSave.hidden = true;
                this.el.editorRevert.hidden = true;
                var size = Number(entry.size) || 0;
                var partial = limitBytes > 0 && size > limitBytes;
                var want = partial ? limitBytes : size;
                var load;
                if (size === 0) {
                    load = API.readText(entry.path, self.editorDevice);
                } else if (want > 0) {
                    // Read through the download Range endpoint so the server's
                    // small /api/read cap cannot block the user's preview limit.
                    load = API.readHead(entry.path, want, null, self.editorDevice).then(function (buf) {
                        var d = self.decodeTextBuffer(buf);
                        return { text: d.text, encoding: d.encoding, partial: partial };
                    });
                } else {
                    load = API.download(entry.path, null, { device: self.editorDevice })
                        .then(function (blob) { return blob.arrayBuffer(); })
                        .then(function (buf) {
                            var d = self.decodeTextBuffer(buf);
                            return { text: d.text, encoding: d.encoding, partial: false };
                        });
                }
                load.then(function (data) {
                    self.setEditorContent(entry, data.text, false);
                    self.el.editorMeta.textContent = '只读 · ' + (data.encoding || 'utf-8') +
                        (data.partial ? ' · 仅显示前 ' + fmtSize(limitBytes) : '');
                }).catch(function (err) {
                    self.el.editorMeta.textContent = '';
                    self.toast('无法打开：' + err.message, true);
                });
                return;
            }

            DB.get(entry.id).then(function (node) {
                var blob = DB.blobOf(node);
                if (!blob) { throw new Error('文件内容不存在'); }
                var part = limitBytes > 0 ? blob.slice(0, limitBytes) : blob;
                return new Promise(function (resolve, reject) {
                    var fr = new FileReader();
                    fr.onload = function () { resolve({ node: node, buf: fr.result, blob: blob }); };
                    fr.onerror = function () { reject(new Error('读取失败')); };
                    fr.readAsArrayBuffer(part);
                });
            }).then(function (got) {
                var decoded = self.decodeTextBuffer(got.buf);
                self.editorEntry = got.node;
                self.editorOpen = true;
                self.showEditor();
                self.setEditorContent(got.node, decoded.text, true);
                self.el.editorMeta.textContent = '可编辑 · ' + decoded.encoding +
                    ' · ' + fmtSize((got.node.size || 0)) +
                    (limitBytes > 0 && got.blob.size > limitBytes
                        ? ' · 仅显示前 ' + fmtSize(limitBytes) : '');
            }).catch(function (err) {
                self.toast('无法打开：' + err.message, true);
            });
        },

        /*
         * Decode a text file: UTF-8 first (strict, so we know it really was
         * UTF-8), then GBK for legacy Chinese files, then a lenient UTF-8 pass
         * so nothing is ever unopenable.
         */
        decodeTextBuffer(buf) {
            var bytes = new Uint8Array(buf);
            try {
                return {
                    text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
                    encoding: 'utf-8'
                };
            } catch (e) { /* not valid UTF-8 */ }
            try {
                return { text: new TextDecoder('gbk').decode(bytes), encoding: 'gbk' };
            } catch (e) { /* gbk unavailable */ }
            return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8?' };
        },

        setEditorContent(node, text, editable) {
            this.el.editorPath.textContent = node.name;
            this.el.editorArea.value = text;
            this.el.editorArea.readOnly = !editable;
            this.el.editorSave.hidden = !editable;
            this.el.editorRevert.hidden = true;
            this.editorSavedText = text;
            this.editorDirty = false;
            if (editable) {
                this.el.editorMeta.textContent = '可编辑 · ' +
                    fmtSize(new Blob([text]).size);
            }
            this.renderTabs();
            this._syncEditorPaperSoon();
        },

        /*
         * The textarea keeps the text and its own scrolling, but its background
         * is transparent: #editorPaper behind it paints the editor background
         * only where there are actual text lines. The empty area revealed by
         * scrolling past the last line stays pure black (the wrapper's
         * background), so blank lines inside the document still use the normal
         * editor colour while "no character at all" filler is black.
         */
        _syncEditorPaperSoon() {
            var self = this;
            if (this._paperRaf) { return; }
            this._paperRaf = (window.requestAnimationFrame || function (fn) { fn(); })(function () {
                self._paperRaf = 0;
                self.syncEditorPaper();
            });
        },

        syncEditorPaper() {
            var area = this.el.editorArea;
            var paper = this.el.editorPaper;
            if (!area || !paper) { return; }
            if (this.el.editorText && this.el.editorText.hidden) { return; }
            var h = area.clientHeight || 0;
            if (!h) { return; }
            var cs = null;
            try { cs = window.getComputedStyle ? window.getComputedStyle(area) : null; } catch (e) { cs = null; }
            var line = cs ? parseFloat(cs.lineHeight) : 0;
            if (!line || isNaN(line)) { line = 21.6; }
            // Enough bottom padding that the last line can scroll to the top
            // of the editor viewport.
            var pad = Math.max(0, h - line);
            var oldPad = parseFloat(area.style.paddingBottom) || 0;
            if (Math.abs(oldPad - pad) > 0.5) {
                area.style.paddingBottom = pad + 'px';
            }
            // scrollHeight includes top padding + lines + our bottom padding.
            var contentHeight = Math.max(0, (area.scrollHeight || h) - pad);
            paper.style.height = contentHeight + 'px';
            paper.style.transform = 'translateY(' + (-(area.scrollTop || 0)) + 'px)';
        },

        /** Scroll-only path: no layout reads, just move the already-sized paper. */
        moveEditorPaper() {
            var area = this.el.editorArea;
            var paper = this.el.editorPaper;
            if (!area || !paper) { return; }
            paper.style.transform = 'translateY(' + (-(area.scrollTop || 0)) + 'px)';
        },

        showEditor() {
            this.el.editor.hidden = false;
            this.el.editorWelcome.hidden = true;
            // Only one thing may occupy the right-hand column at a time.
            if (this.el.editorMedia) { this.el.editorMedia.hidden = true; }
            if (WH.Pane) { WH.Pane.close(); }
            this.viewer = null;
            this.el.editorText.hidden = false;
            // `editing` means "a file is open in the right-hand column", which
            // is true on BOTH tabs. It used to be set only in the local tab, so
            // the B-side layout rules never matched and the explorer collapsed
            // to ~27px beside the open file.
            document.body.classList.add('editing');
            this._syncEditorPaperSoon();
        },

        hideEditor() {
            this.editorOpen = false;
            this.editorEntry = null;
            this.editorDirty = false;
            this.el.editorText.hidden = true;
            // The media pane lives in the same column, so it has to go too.
            if (this.el.editorMedia) {
                if (this.el.editorMedia.classList.contains('media-fs')) {
                    this.toggleViewerFullscreen(true);
                }
                this.el.editorMedia.hidden = true;
                if (this.el.mediaBody) { this.el.mediaBody.innerHTML = ''; }
            }
            this.revokeViewerUrl();
            this.el.editorWelcome.hidden = false;
            // On the phone layout the editor column folds away entirely; on a
            // tablet it stays as an empty welcome pane.
            if (this.seg === 'local' || window.innerWidth <= 700) {
                this.el.editor.hidden = true;
            }
            document.body.classList.remove('editing');
            this.renderTabs();
        },

        renderTabs() {
            var box = this.el.tabs;
            if (!box) { return; }
            box.innerHTML = '';
            if (!this.editorOpen || !this.editorEntry) { return; }
            var self = this;
            var t = el('button', 'tab-item active');
            t.type = 'button';
            t.appendChild(el('span', '', this.editorEntry.name || '未命名'));
            if (this.editorDirty) { t.appendChild(el('span', 'dirty', '●')); }
            var x = el('span', 'x', '×');
            x.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (self.editorDirty &&
                    !window.confirm('有未保存的修改，仍要关闭吗？')) { return; }
                self.hideEditor();
            });
            t.appendChild(x);
            box.appendChild(t);
        },

        async saveEditor() {
            if (!this.editorEntry) { return; }
            // Saves are cheap now, but a burst of Ctrl+S should not stack
            // overlapping writes. Coalesce them and save once more if another
            // request arrived while the first write was in flight.
            if (this._editorSaving) { this._editorSaveQueued = true; return; }
            this._editorSaving = true;
            var entry = this.editorEntry;
            var text = this.el.editorArea.value;
            var blob = new Blob([text], { type: entry.mime || 'text/plain;charset=utf-8' });
            var mime = entry.mime || 'text/plain;charset=utf-8';
            try {
                if (this.editorSeg === 'local') {
                    // Overwrite in place: the node keeps its id and parent.
                    var saved = await DB.writeFile(entry.id, blob, mime);
                    entry.size = blob.size;
                    entry.updatedAt = (saved && saved.updatedAt) || Date.now();
                } else {
                    await API.writeText(entry.path, text, this.editorDevice);
                    entry.size = blob.size;
                }
                this.editorSavedText = text;
                this.editorDirty = this.el.editorArea.value !== text;
                this.el.editorRevert.hidden = !this.editorDirty;
                this.el.editorMeta.textContent = '已保存 · ' + fmtSize(blob.size);
                this._updateSavedRowMeta(entry, blob.size);
                this.renderTabs();
                this.toast('已保存');
                // Debounced; touching the info line must not re-scan all of
                // IndexedDB on every save.
                this.updateStorage();
            } catch (err) {
                this.toast('保存失败：' + err.message, true);
            } finally {
                this._editorSaving = false;
                if (this._editorSaveQueued) {
                    this._editorSaveQueued = false;
                    this.saveEditor();
                }
            }
        },

        /** Patch the row metadata for a file whose content was just saved. */
        _updateSavedRowMeta(entry, size) {
            entry.size = size;
            if (this.seg === this.editorSeg && this.entries) {
                for (var i = 0; i < this.entries.length; i++) {
                    var e = this.entries[i];
                    var same = (entry.id && e.id === entry.id) ||
                        (entry.path && e.path === entry.path);
                    if (!same) { continue; }
                    e.size = size;
                    if (entry.updatedAt) { e.updatedAt = entry.updatedAt; }
                    this._updateRowMeta(e);
                    break;
                }
            }
            this._updateRowMeta(entry);
        },

        openEntry(entry) {
            if (entry.type === 'folder' || entry.type === 'dir') {
                if (this.seg === 'b') { this.loadB(entry.path); }
                else if (this.seg === 'path') { this.loadPath(entry.path); }
                else { this.loadLocal(entry.id); }
                return;
            }
            if (entry.type === 'drive') {
                this.loadB(entry.path);
                return;
            }
            /*
             * Text opens in the workbench editor so the explorer stays
             * visible and edits feel like an editor. Everything else (PDF,
             * Office, images, media) still goes to the full-screen Preview,
             * which already renders those well.
             */
            if (this.isTextEntry(entry)) { this.openInEditor(entry); return; }
            if (this.seg === 'b') { this.previewB(entry); }
            else if (this.seg === 'path') { this.previewDev(entry); }
            else { this.previewLocal(entry); }
        },

        // ----------------------------------------------------------- actions
        /*
         * The "..." menu is built PER SOURCE. It used to be a two-way branch
         * (B side vs. everything else), so on the device-storage tab it showed
         * IndexedDB actions: 重命名 / 删除 / 移动到 there cannot work because
         * device paths are read-only. That is exactly the "三个点只适配
         * IndexedDB，本地储存按键失灵" report.
         */
        showActions(entry) {
            var self = this;
            var actions = [];
            var src = this.seg;
            var dir = entry.type === 'folder' || entry.type === 'dir';

            /*
             * Tapping the same "..." again collapses the sheet. Relying only
             * on the backdrop was not enough on the tablet: the backdrop used
             * the `inset` shorthand, which that WebView ignores, so it had no
             * size and could not be tapped - the sheet stayed stuck open.
             */
            var key = this.rowKey(entry);
            if (this.el.actionSheet.classList.contains('open') && this._actionKey === key) {
                this.closeSheets();
                return;
            }

            if (src === 'path') {
                if (entry.type === 'file') {
                    actions.push({
                        label: '预览', icon: 'i-file',
                        fn: function () { self.previewDev(entry); }
                    });
                    actions.push({
                        label: '导入本机', icon: 'i-download',
                        fn: function () { self.saveDevToLocal(entry); }
                    });
                    actions.push({
                        label: '导入到 ' + this.devLabel(), icon: 'i-upload',
                        fn: function () { self.saveDevToB(entry); }
                    });
                } else {
                    actions.push({
                        label: '打开', icon: 'i-folder',
                        fn: function () { self.openEntry(entry); }
                    });
                    actions.push({
                        label: '导入本机', icon: 'i-download',
                        fn: function () { self.importDevFolder(entry, 'local'); }
                    });
                    actions.push({
                        label: '导入到 ' + this.devLabel(), icon: 'i-upload',
                        fn: function () { self.importDevFolder(entry, 'b'); }
                    });
                    actions.push({
                        label: '收藏此目录', icon: 'i-star',
                        fn: function () { self._commitFav(entry.path); }
                    });
                }
            } else if (src === 'b') {
                if (entry.type === 'file') {
                    actions.push({
                        label: '预览', icon: 'i-file',
                        fn: function () { self.previewB(entry); }
                    });
                    actions.push({
                        label: '在 ' + this.devLabel() + '上打开', icon: 'i-open',
                        fn: function () { self.openOnPc(entry); }
                    });
                    actions.push({
                        label: '下载到本机', icon: 'i-download',
                        fn: function () { self.downloadB(entry); }
                    });
                    actions.push({
                        label: '复制 ' + this.devLabel() + '路径', icon: 'i-clipboard',
                        fn: function () { self.copyText(entry.path); }
                    });
                    if (this.canTransfer()) {
                        actions.push({
                            label: '复制到另一台电脑…', icon: 'i-swap',
                            fn: function () { self.transferEntry(entry); }
                        });
                    }
                } else {
                    actions.push({
                        label: '打开', icon: 'i-folder',
                        fn: function () { self.openEntry(entry); }
                    });
                    actions.push({
                        label: '在 ' + this.devLabel() + '上打开', icon: 'i-open',
                        fn: function () { self.openOnPc(entry); }
                    });
                    if (entry.type !== 'drive') {
                        actions.push({
                            label: '新建子文件夹', icon: 'i-plus',
                            fn: function () { self.newFolderIn(entry.path); }
                        });
                        actions.push({
                            label: '导出文件夹', icon: 'i-download',
                            fn: function () { self.exportFolderB(entry); }
                        });
                        if (this.canTransfer()) {
                            actions.push({
                                label: '复制到另一台电脑…', icon: 'i-swap',
                                fn: function () { self.transferEntry(entry); }
                            });
                        }
                    }
                }
                if (entry.type !== 'drive') {
                    actions.push({
                        label: '重命名', icon: 'i-rename',
                        fn: function () { self.renameEntry(entry); }
                    });
                    actions.push({
                        label: '移动到…', icon: 'i-folder',
                        fn: function () { self.moveEntry(entry); }
                    });
                    actions.push({
                        label: '删除', icon: 'i-trash', danger: true,
                        fn: function () { self.deleteEntry(entry); }
                    });
                }
            } else {
                // IndexedDB (本机文件): full read/write, plus upload/export.
                if (entry.type === 'file') {
                    actions.push({
                        label: '预览', icon: 'i-file',
                        fn: function () { self.previewLocal(entry); }
                    });
                    actions.push({
                        label: '上传到 ' + this.devLabel(), icon: 'i-upload',
                        fn: function () { self.uploadLocal(entry); }
                    });
                    actions.push({
                        label: '导出 / 分享', icon: 'i-share',
                        fn: function () { self.shareLocal(entry); }
                    });
                    if (WH.Archive && WH.Archive.isArchive(entry.name)) {
                        actions.push({
                            label: '解压…', icon: 'i-folder',
                            fn: function () { self.startExtract(entry); }
                        });
                    }
                    actions.push({
                        label: '压缩为 ZIP / 7z…', icon: 'i-save',
                        fn: function () { self.startCompress(entry); }
                    });
                } else {
                    actions.push({
                        label: '打开', icon: 'i-folder',
                        fn: function () { self.openEntry(entry); }
                    });
                    actions.push({
                        label: '新建子文件夹', icon: 'i-plus',
                        fn: function () { self.newFolderInLocal(entry.id); }
                    });
                    actions.push({
                        label: '导入文件夹', icon: 'i-upload',
                        fn: function () { self.importFolderInto(entry); }
                    });
                    if (entry.id !== DB.ROOT) {
                        actions.push({
                            label: '压缩为 ZIP / 7z…', icon: 'i-save',
                            fn: function () { self.startCompress(entry); }
                        });
                    }
                }
                if (entry.id !== DB.ROOT) {
                    actions.push({
                        label: '重命名', icon: 'i-rename',
                        fn: function () { self.renameEntry(entry); }
                    });
                    actions.push({
                        label: '移动到…', icon: 'i-folder',
                        fn: function () { self.moveEntry(entry); }
                    });
                    actions.push({
                        label: '删除', icon: 'i-trash', danger: true,
                        fn: function () { self.deleteEntry(entry); }
                    });
                }
            }
            void dir;

            this.el.actionTitle.textContent = entry.name || entry.path || '操作';
            var list = this.el.actionList;
            list.innerHTML = '';
            actions.forEach(function (a) {
                var btn = el('button', 'action-item' + (a.danger ? ' danger' : ''));
                btn.type = 'button';
                btn.innerHTML = '<svg class="ic"><use href="#' + a.icon + '"/></svg><span>' + esc(a.label) + '</span>';
                btn.addEventListener('click', function () {
                    self.closeSheets();
                    a.fn();
                });
                list.appendChild(btn);
            });
            this.openSheet('action');
            // Set AFTER openSheet(), because openSheet() starts by closing any
            // open sheet and that clears _actionKey.
            this._actionKey = key;
        },

        /*
         * Creation is inline too, so the whole file manager works without a
         * single popup. A synthetic row appears at the top of the list with an
         * embedded name field.
         */
        startCreate(kind) {
            if (this.seg === 'path') {
                this.toast('设备存储是只读的，不能在这里新建文件', true);
                return;
            }
            if (this.seg === 'b' && !this.bPath) {
                this.toast('请先进入一个磁盘或文件夹', true);
                return;
            }
            this.ops = { key: '__new__', op: 'create', kind: kind, entry: null };
            this.selected = '__new__';
            this.renderCreateRow(kind);
        },

        renderCreateRow(kind) {
            var self = this;
            // Remove any previous create bar so only one is ever on screen.
            var old = this.el.list.querySelector('.row-ops.create');
            if (old) { old.remove(); }

            var bar = this.buildCreateBar(kind);
            if (this.el.list.firstChild) {
                this.el.list.insertBefore(bar, this.el.list.firstChild);
            } else {
                this.el.list.appendChild(bar);
            }
            this.el.empty.hidden = true;
            this.el.list.scrollTop = 0;
        },

        buildCreateBar(kind) {
            var self = this;
            var bar = el('div', 'row-ops create');
            bar.appendChild(el('span', 'ops-label', kind === 'folder' ? '新建文件夹' : '新建文件'));

            var input = document.createElement('input');
            input.type = 'text';
            input.className = 'ops-input';
            input.value = kind === 'file' ? '新建文本.txt' : '新建文件夹';
            input.setAttribute('autocapitalize', 'off');
            input.setAttribute('autocomplete', 'off');
            input.setAttribute('spellcheck', 'false');
            bar.appendChild(input);

            var ok = el('button', 'ops-btn primary', '创建');
            ok.type = 'button';
            bar.appendChild(ok);

            var cancel = el('button', 'ops-btn ops-cancel', '取消');
            cancel.type = 'button';
            cancel.addEventListener('click', function () { self.closeOps(); });
            bar.appendChild(cancel);

            var commit = function () { self.doCreate(kind, input.value, bar); };
            ok.addEventListener('click', commit);
            input.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
                if (ev.key === 'Escape') { ev.preventDefault(); self.closeOps(); }
            });

            requestAnimationFrame(function () {
                requestAnimationFrame(function () {
                    try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                    try { input.select(); } catch (e) { /* ignore */ }
                });
            });
            return bar;
        },

        async doCreate(kind, rawName, bar) {
            if (this.seg === 'path') { this.opsError(bar, '设备存储是只读的'); return; }
            var name = String(rawName || '').trim();
            if (!name) { this.opsError(bar, '名称不能为空'); return; }
            try {
                if (this.seg === 'b') {
                    if (kind === 'folder') { await API.mkdir(this.bPath, name); }
                    else { await API.newfile(this.bPath, name, ''); }
                    this.toast(kind === 'folder' ? '已新建文件夹' : '已新建文件');
                    this.closeOps();
                    this.loadB(this.bPath);
                } else {
                    if (kind === 'folder') {
                        await DB.createFolder(this.localParent, name);
                        this.toast('已新建文件夹');
                        this.closeOps();
                        this.loadLocal(this.localParent);
                    } else {
                        var node = await DB.addFile(
                            this.localParent, name,
                            new Blob([''], { type: 'text/plain;charset=utf-8' }),
                            'text/plain;charset=utf-8');
                        this.toast('已新建文件');
                        this.closeOps();
                        this.loadLocal(this.localParent);
                        var self = this;
                        setTimeout(function () { self.previewLocal(node); }, 250);
                    }
                }
            } catch (err) {
                this.opsError(bar, err.message);
            }
        },

        newFolderIn(path) { this.startCreate('folder'); },

        newFolderInLocal(parentId) { this.startCreate('folder'); },

        newFile() { this.startCreate('file'); },

        newFolder() { this.startCreate('folder'); },

        /*
         * Rename and delete happen INLINE, on the row itself. Popup dialogs
         * proved unreliable in the restricted WebView on device A, so the
         * controls are rendered under the row that was acted on: nothing to
         * position, nothing to layer, nothing that can fail to paint.
         */
        renameEntry(entry) {
            this.showOpsForEntry(entry, 'rename');
        },

        deleteEntry(entry) {
            this.showOpsForEntry(entry, 'delete');
        },

        closeOps() {
            this.ops = null;
            this.selected = null;
            this.refreshOpsView();
        },

        /*
         * "Move to..." opens a destination PICKER inside the inline bar
         * instead of asking for a typed path: on a tablet, navigating
         * folders is far easier than typing D:\... . The picker browses
         * B-side directories with the same list API the explorer uses.
         */
        /*
         * Works on BOTH sides:
         *   seg 'b'     -> Windows paths, moved by the server (/api/move)
         *   seg 'local' -> IndexedDB nodes, moved by repointing `parent`
         * The picker UI is shared; only the browsing key and the commit
         * differ (`movePath` is a path on B, a node id locally).
         */
        moveEntry(entry) {
            this.startMove([entry]);
        },

        startMove(entries) {
            entries = (entries || []).filter(function (e) { return e; });
            if (!entries.length) { return; }
            if (this.seg === 'path') { this.toast('设备存储是只读的，不能移动', true); return; }
            var local = this.seg === 'local';
            entries = entries.filter(function (e) {
                if (e.type === 'drive') { return false; }
                if (local && e.id === DB.ROOT) { return false; }
                return true;
            });
            if (!entries.length) {
                this.toast('所选项目不能移动', true);
                return;
            }
            var first = entries[0];

            this.ops = {
                key: this.rowKey(first), op: 'move', entry: first, entries: entries,
                movePath: local ? (this.localParent || DB.ROOT) : (this.bPath || ''),
                moveLabel: '',
                moveBlocked: false, moveBlockReason: '',
                moveData: null, moveBusy: false,
            };
            this.selected = this.rowKey(first);
            this.refreshOpsView();
            this.loadMoveDir(this.ops.movePath);
        },

        /** Load a folder into the inline move picker (path on B, id locally). */
        async loadMoveDir(key) {
            var ops = this.ops;
            if (!ops || ops.op !== 'move') { return; }
            var local = this.seg === 'local';
            try {
                var data;
                if (local) {
                    var id = key || DB.ROOT;
                    var items = await DB.list(id);
                    var node = await DB.get(id);
                    var chain = await DB.pathOf(id);
                    data = {
                        path: id,
                        parent: (node && node.parent) ? node.parent : null,
                        entries: items,
                        label: chain.map(function (n) { return n.name; }).join(' / '),
                        // Ids of this folder and all its ancestors, so the
                        // picker can refuse dropping a folder into itself.
                        chainIds: chain.map(function (n) { return n.id; }),
                    };
                } else {
                    data = await API.list(key);
                }
                // The row may have been closed while this was in flight.
                if (this.ops !== ops) { return; }
                ops.movePath = local ? data.path : (data.path || key || '');
                ops.moveLabel = local ? (data.label || '本机文件') : '';
                ops.moveData = data;
                this.updateMoveBlock(ops);
                this.refreshOpsView();
            } catch (err) {
                if (this.ops !== ops) { return; }
                this.opsError(this.el.list.querySelector('.row-ops.move'), err.message);
            }
        },

        /*
         * Decide whether "move here" is allowed, and say why not. Doing this
         * up front gives immediate feedback instead of a failed round trip,
         * and the backend checks the same rules again before committing.
         */
        updateMoveBlock(ops) {
            ops.moveBlocked = false;
            ops.moveBlockReason = '';
            if (!ops || !ops.entry) { return; }
            var entries = (ops.entries && ops.entries.length) ? ops.entries : [ops.entry];
            var local = this.seg === 'local';

            if (local) {
                var destId = ops.movePath;
                var allHere = entries.every(function (e) { return e.parent === destId; });
                if (allHere) {
                    ops.moveBlocked = true;
                    ops.moveBlockReason = '已经在这个文件夹里';
                    return;
                }
                for (var i = 0; i < entries.length; i++) {
                    var entry = entries[i];
                    if (destId === entry.id) {
                        ops.moveBlocked = true;
                        ops.moveBlockReason = '不能移动到它自己里面';
                        return;
                    }
                    // A folder must not be dropped inside its own subtree; the
                    // picker knows the ancestor chain of the folder it is
                    // showing, so this is checkable without another lookup.
                    if (entry.type === 'folder' &&
                        (ops.moveChainIds || []).indexOf(entry.id) !== -1) {
                        ops.moveBlocked = true;
                        ops.moveBlockReason = '不能把文件夹移动到它自己里面';
                        return;
                    }
                }
                return;
            }

            var cur = ops.movePath || '';
            var allAtDest = entries.every(function (e) {
                return String(e.path || '').toLowerCase() === cur.toLowerCase();
            });
            if (allAtDest) {
                ops.moveBlocked = true;
                ops.moveBlockReason = '已经在这个文件夹里';
                return;
            }
            for (var j = 0; j < entries.length; j++) {
                var src = String(entries[j].path || '');
                if (cur && src &&
                    cur.toLowerCase().indexOf((src + '\\').toLowerCase()) === 0) {
                    ops.moveBlocked = true;
                    ops.moveBlockReason = '不能把文件夹移动到它自己里面';
                    return;
                }
            }
        },

        async doMove(entry, dest, bar) {
            if (this.seg === 'path') { this.opsError(bar, '设备存储是只读的'); return; }
            if (!dest) { this.opsError(bar, '请先选择目标文件夹'); return; }
            var local = this.seg === 'local';
            var ops = this.ops;
            var entries = (ops && ops.entries && ops.entries.length) ? ops.entries : [entry];
            if (ops) { ops.moveBusy = true; }
            try {
                if (local) {
                    var moved = 0;
                    var failures = [];
                    for (var i = 0; i < entries.length; i++) {
                        var e = entries[i];
                        if (e.parent === dest) { continue; }
                        try {
                            await DB.move(e.id, dest);
                            moved += 1;
                        } catch (err) {
                            failures.push((e.name || '') + '：' + err.message);
                        }
                    }
                    if (!moved && failures.length) { throw new Error(failures[0]); }
                    if (!moved) { throw new Error('已经在这个文件夹里'); }
                    this.toast(moved > 1 ? ('已移动 ' + moved + ' 项') : ('已移动「' + entry.name + '」'));
                    this.closeOps();
                    if (this.selectMode) { this.exitSelectModeQuiet(false); }
                    this.loadLocal(this.localParent);
                } else {
                    var paths = entries.filter(function (e) {
                        var p = String(e.path || '');
                        var parent = p.replace(/[\\/][^\\/]*$/, '');
                        return parent.toLowerCase() !==
                            String(dest || '').replace(/[\\/]+$/, '').toLowerCase();
                    }).map(function (e) { return e.path; });
                    if (!paths.length) { throw new Error('已经在这个文件夹里'); }
                    var r = await API.move(paths, dest);
                    var bad = (r.results || []).filter(function (x) { return !x.ok; });
                    if (bad.length) { throw new Error(bad[0].error || '移动失败'); }
                    this.toast(paths.length > 1
                        ? ('已移动 ' + paths.length + ' 项到 ' + dest)
                        : ('已移动到 ' + dest));
                    this.closeOps();
                    if (this.selectMode) { this.exitSelectModeQuiet(false); }
                    this.loadB(this.bPath);
                }
            } catch (err) {
                if (ops) { ops.moveBusy = false; }
                this.opsError(bar, err.message);
            }
        },

        // ------------------------------------------------ zip / 7z (local)
        startExtract(entry) {
            if (this.seg !== 'local') {
                this.toast('只能解压“本机文件”里的压缩包', true);
                return;
            }
            if (!WH.Archive) { this.toast('压缩组件未加载', true); return; }
            if (!WH.Archive.isArchive(entry.name)) {
                this.toast('这个文件不是 zip / 7z', true);
                return;
            }
            this.ops = {
                key: this.rowKey(entry), op: 'extract', entry: entry,
                exPath: this.localParent || DB.ROOT,
                exLabel: this.localPathText || '/本机文件',
                exData: null, exBusy: false, exPassword: '',
            };
            this.selected = this.rowKey(entry);
            this.refreshOpsView();
            this.loadExtractDir(this.ops.exPath);
        },

        async loadExtractDir(id) {
            var ops = this.ops;
            if (!ops || ops.op !== 'extract') { return; }
            var key = id || DB.ROOT;
            try {
                var items = await DB.list(key);
                var node = await DB.get(key);
                var chain = await DB.pathOf(key);
                if (this.ops !== ops) { return; }
                ops.exPath = key;
                ops.exLabel = '/' + chain.map(function (n) { return n.name; }).join('/');
                ops.exData = {
                    path: key,
                    parent: (node && node.parent) ? node.parent : null,
                    entries: items,
                    label: ops.exLabel,
                };
                this.refreshOpsView();
            } catch (err) {
                if (this.ops !== ops) { return; }
                this.opsError(this.el.list.querySelector('.row-ops.extract'), err.message);
            }
        },

        async doExtract(entry, bar) {
            var ops = this.ops;
            if (!ops || ops.op !== 'extract' || ops.exBusy) { return; }
            if (!WH.Archive) { this.opsError(bar, '压缩组件未加载'); return; }
            ops.exBusy = true;
            this.refreshOpsView();
            // Let the "解压中…" state paint before the synchronous WASM work.
            await new Promise(function (resolve) { setTimeout(resolve, 30); });
            try {
                var counts = await WH.Archive.extractLocal(entry, {
                    targetId: ops.exPath,
                    password: ops.exPassword || '',
                });
                this.toast('已解压 ' + counts.files + ' 个文件' +
                    (counts.folders ? '、' + counts.folders + ' 个文件夹' : '') +
                    (counts.skipped ? '（跳过 ' + counts.skipped + ' 项）' : ''));
                this.closeOps();
                if (this.seg === 'local') { this.loadLocal(this.localParent); }
                this.updateStorage();
            } catch (err) {
                ops.exBusy = false;
                this.refreshOpsView();
                this.opsError(this.el.list.querySelector('.row-ops.extract'), err.message);
            }
        },

        startCompress(entryOrEntries, preferFormat) {
            if (this.seg !== 'local') {
                this.toast('目前只支持压缩“本机文件”里的内容', true);
                return;
            }
            if (!WH.Archive) { this.toast('压缩组件未加载', true); return; }
            var entries = Array.isArray(entryOrEntries) ? entryOrEntries.slice() : [entryOrEntries];
            entries = entries.filter(function (e) { return e && e.id !== DB.ROOT; });
            if (!entries.length) {
                this.toast('不能压缩根目录', true);
                return;
            }
            var fmt = preferFormat === '7z' ? '7z' : 'zip';
            var first = entries[0];
            var name = entries.length > 1
                ? ('压缩包.' + fmt)
                : (String(first.name || 'archive') + '.' + fmt);
            this.ops = {
                key: this.rowKey(first), op: 'compress', entry: first,
                entries: entries, fmt: fmt, cName: name, cPassword: '', cBusy: false,
            };
            this.selected = this.rowKey(first);
            this.refreshOpsView();
        },

        async doCompress(entry, bar) {
            var ops = this.ops;
            if (!ops || ops.op !== 'compress' || ops.cBusy) { return; }
            if (!WH.Archive) { this.opsError(bar, '压缩组件未加载'); return; }
            var name = String(ops.cName || '').trim();
            if (!name) { this.opsError(bar, '请输入压缩包名称'); return; }
            var fmt = ops.fmt === '7z' ? '7z' : 'zip';
            var entries = (ops.entries && ops.entries.length) ? ops.entries : [entry];
            ops.cBusy = true;
            this.refreshOpsView();
            await new Promise(function (resolve) { setTimeout(resolve, 30); });
            try {
                var res = await WH.Archive.compressLocal(entries, {
                    format: fmt,
                    name: name,
                    password: ops.cPassword || '',
                });
                this.toast('已压缩为 ' + res.name + '（' + fmtSize(res.bytes) + '）');
                this.closeOps();
                if (this.selectMode) { this.exitSelectModeQuiet(false); }
                if (this.seg === 'local') { this.loadLocal(this.localParent); }
                this.updateStorage();
            } catch (err) {
                ops.cBusy = false;
                this.refreshOpsView();
                this.opsError(this.el.list.querySelector('.row-ops.compress'), err.message);
            }
        },

        async doRename(entry, name, bar) {
            if (this.seg === 'path') { this.opsError(bar, '设备存储是只读的，不能重命名'); return; }
            name = String(name || '').trim();
            if (!name || name === entry.name) { this.closeOps(); return; }

            // Check the destination name BEFORE calling the backend, so the
            // clash is reported instantly and in the user's own words rather
            // than as a server error string. The backend still checks again.
            var clash = await this.siblingNameClash(entry, name);
            if (clash) {
                this.opsError(bar, '重命名失败：当前文件夹里已经有「' + clash + '」了');
                return;
            }

            try {
                if (this.seg === 'b') {
                    await API.rename(entry.path, name);
                    this.toast('已重命名为 ' + name);
                    this.closeOps();
                    this.loadB(this.bPath);
                } else {
                    await DB.rename(entry.id, name);
                    this.toast('已重命名为 ' + name);
                    this.closeOps();
                    this.loadLocal(this.localParent);
                }
            } catch (err) {
                // A backend refusal (e.g. the file appeared since our check)
                // is still shown in place, with the reason.
                this.opsError(bar, isNameConflict(err)
                    ? '重命名失败：当前文件夹里已经有同名的项目了'
                    : err.message);
            }
        },

        /*
         * Return the existing sibling's name if `name` is already taken in the
         * entry's folder (case-insensitive, matching Windows), else null.
         *
         * Returns the OTHER item's real name so the message can quote it, which
         * is far more useful than a bare "已存在".
         */
        async siblingNameClash(entry, name) {
            var lower = String(name).toLowerCase();
            try {
                if (this.seg === 'b') {
                    var dir = entry.path.replace(/[\\/][^\\/]*$/, '');
                    var data = await API.list(dir || this.bPath || '');
                    var hit = (data.entries || []).filter(function (e) {
                        return String(e.name).toLowerCase() === lower &&
                            e.path !== entry.path;
                    })[0];
                    return hit ? hit.name : null;
                }
                var items = await DB.list(entry.parent || this.localParent);
                var found = items.filter(function (n) {
                    return n.id !== entry.id &&
                        String(n.name).toLowerCase() === lower;
                })[0];
                return found ? found.name : null;
            } catch (e) {
                // If the check itself fails, let the backend decide.
                return null;
            }
        },

        async doDelete(entry, bar) {
            if (this.seg === 'path') { this.opsError(bar, '设备存储是只读的，不能删除'); return; }
            try {
                if (this.seg === 'b') {
                    var r = await API.remove([entry.path]);
                    var bad = (r.results || []).filter(function (x) { return !x.ok; });
                    if (bad.length) { throw new Error(bad[0].error || '删除失败'); }
                } else {
                    await DB.remove(entry.id);
                }
                this.toast('已删除 ' + (entry.name || ''));
                this.closeOps();
                if (this.seg === 'b') { this.loadB(this.bPath); }
                else { this.loadLocal(this.localParent); }
            } catch (err) {
                this.opsError(bar, err.message);
            }
        },

        /** Show a failure inside the inline bar rather than in a dialog. */
        opsError(bar, message) {
            if (!bar) { this.toast(message, true); return; }
            var old = bar.querySelector('.ops-msg');
            if (old) { old.remove(); }
            var m = el('span', 'ops-msg', message);
            bar.insertBefore(m, bar.firstChild);
            if (!bar.querySelector('.ops-cancel')) {
                var self = this;
                var c = el('button', 'ops-btn ops-cancel', '取消');
                c.type = 'button';
                c.addEventListener('click', function () { self.closeOps(); });
                bar.appendChild(c);
            }
        },

        // ------------------------------------------------------ batch operations
        async _collectRemoteFilesB(entries, out, dev, depth) {
            if (depth > 16) { return out; }
            for (var i = 0; i < entries.length; i++) {
                var e = entries[i];
                if (e.type === 'folder' || e.type === 'dir') {
                    var data = await API.list(e.path, dev);
                    await this._collectRemoteFilesB(data.entries || [], out, dev, depth + 1);
                } else if (e.type === 'file') {
                    out.push(e);
                }
            }
            return out;
        },

        async _collectLocalFiles(entries, out, depth) {
            if (depth > 16) { return out; }
            for (var i = 0; i < entries.length; i++) {
                var e = entries[i];
                if (e.type === 'folder') {
                    var kids = await DB.list(e.id);
                    await this._collectLocalFiles(kids, out, depth + 1);
                } else if (e.type === 'file') {
                    out.push(e);
                }
            }
            return out;
        },

        async batchImportFromB(entries) {
            if (!this.connected) { this.toast(this.devLabel() + '未连接', true); return; }
            var dev = this.devId();
            var files = [];
            this.showProgress('正在收集文件', '');
            try {
                await this._collectRemoteFilesB(entries, files, dev, 0);
            } catch (err) {
                this.hideProgress();
                this.toast('收集文件失败：' + err.message, true);
                return;
            }
            this.hideProgress();
            if (!files.length) { this.toast('所选项目里没有文件'); return; }
            for (var i = 0; i < files.length; i++) { this.downloadB(files[i]); }
            this.toast('已把 ' + files.length + ' 个文件加入下载队列');
            if (this.selectMode) { this.exitSelectModeQuiet(); }
        },

        async batchExportFromB(entries) {
            if (!this.connected) { this.toast(this.devLabel() + '未连接', true); return; }
            var dev = this.devId();
            var files = [];
            this.showProgress('正在收集文件', '');
            try {
                await this._collectRemoteFilesB(entries, files, dev, 0);
            } catch (err) {
                this.hideProgress();
                this.toast('收集文件失败：' + err.message, true);
                return;
            }
            this.hideProgress();
            if (!files.length) { this.toast('所选项目里没有文件'); return; }
            var ok = 0;
            for (var i = 0; i < files.length; i++) {
                this.showProgress('正在导出 ' + (i + 1) + '/' + files.length, files[i].name);
                try {
                    var blob = await API.download(files[i].path, function (loaded, total) {
                        App.updateProgress(loaded, total);
                    }, { device: dev });
                    this._offerDownload(blob, files[i].name);
                    ok += 1;
                } catch (e) { /* keep going */ }
            }
            this.hideProgress();
            this.toast('已导出 ' + ok + '/' + files.length + ' 个文件');
            if (this.selectMode) { this.exitSelectModeQuiet(); }
        },

        async batchExportLocal(entries) {
            var files = await this._collectLocalFiles(entries, [], 0);
            if (!files.length) { this.toast('所选项目里没有文件'); return; }
            var ok = 0;
            for (var i = 0; i < files.length; i++) {
                this.showProgress('正在导出 ' + (i + 1) + '/' + files.length, files[i].name);
                try {
                    var file = await DB.asFile(files[i].id);
                    if (file) {
                        this._offerDownload(file, file.name);
                        ok += 1;
                    }
                } catch (e) { /* keep going */ }
            }
            this.hideProgress();
            this.toast('已导出 ' + ok + '/' + files.length + ' 个文件');
            if (this.selectMode) { this.exitSelectModeQuiet(); }
        },

        async batchUploadLocal(entries) {
            if (!this.connected) {
                this.toast('请先连接 ' + this.devLabel(), true);
                return;
            }
            if (!this.bPath) {
                this.toast('请先进入 ' + this.devLabel() + '的一个磁盘或文件夹', true);
                return;
            }
            var self = this;
            var dev = this.devId();
            var base = this.bPath;
            var counts = { files: 0, failed: 0 };
            this.showProgress('正在导入到 ' + this.devLabelFor(dev), '');

            async function upload(node, remoteDir) {
                if (node.type === 'folder') {
                    try { await API.mkdir(remoteDir, node.name, dev); } catch (e) { /* may exist */ }
                    var next = String(remoteDir).replace(/[\\/]+$/, '') + '\\' + node.name;
                    var kids = await DB.list(node.id);
                    for (var i = 0; i < kids.length; i++) {
                        await upload(kids[i], next);
                    }
                    return;
                }
                try {
                    var full = await DB.get(node.id);
                    var blob = DB.blobOf(full);
                    if (!blob) { throw new Error('文件内容不可读'); }
                    var free = await self.freeNameOnB(remoteDir, node.name, dev);
                    await API.upload(remoteDir, blob, free, function (loaded, total) {
                        App.updateProgress(loaded, total);
                    }, false, dev);
                    counts.files += 1;
                } catch (e) {
                    counts.failed += 1;
                }
            }

            try {
                for (var i = 0; i < entries.length; i++) {
                    await upload(entries[i], base);
                }
                this.toast('已导入 ' + counts.files + ' 个文件到 ' + this.devLabelFor(dev) +
                    (counts.failed ? '（' + counts.failed + ' 个失败）' : ''));
            } catch (err) {
                this.toast('批量导入失败：' + err.message, true);
            } finally {
                this.hideProgress();
                if (this.selectMode) { this.exitSelectModeQuiet(); }
            }
        },

        async batchImportDev(entries, dest) {
            if (dest === 'b' && (!this.connected || !this.bPath)) {
                this.toast('请先连接 ' + this.devLabel() + '并进入一个文件夹', true);
                return;
            }
            var self = this;
            var dev = this.devId();
            var base = this.bPath;
            var counts = { files: 0, folders: 0, failed: 0 };
            for (var i = 0; i < entries.length; i++) {
                var e = entries[i];
                if (e.type === 'folder') {
                    await self.importDevFolder(e, dest);
                    counts.folders += 1;
                    continue;
                }
                if (e.type !== 'file') { continue; }
                try {
                    var blob = await WH.DevFS.read(e);
                    if (dest === 'local') {
                        var free = await DB.uniqueName(self.localParent, e.name, false);
                        await DB.addFile(self.localParent, free, blob, blob.type || '');
                    } else {
                        var freeB = await self.freeNameOnB(base, e.name, dev);
                        await API.upload(base, blob, freeB, null, false, dev);
                    }
                    counts.files += 1;
                } catch (err) {
                    counts.failed += 1;
                }
            }
            if (counts.files || counts.folders) {
                if (dest === 'local') { self.updateStorage(); }
                self.toast('已导入 ' + counts.files + ' 个文件' +
                    (counts.folders ? '、' + counts.folders + ' 个文件夹' : '') +
                    (counts.failed ? '（' + counts.failed + ' 个失败）' : ''));
            }
            if (self.selectMode) { self.exitSelectModeQuiet(); }
        },

        // ---------------------------------------------------------- downloads
        downloadB(entry) {
            if (!this.connected) { this.toast(this.devLabel() + '未连接', true); return; }
            // Capture the device NOW: the queue may run after the user
            // switches tabs, and a B-side download must not be re-routed to C.
            this.downloadQueue.push({
                entry: entry,
                device: this.devId(),
                deviceLabel: this.devLabel(),
                session: this.dlSession,
            });
            this.downloadTotal += 1;
            this._updateDownloadPanel();
            this.el.downloadPanel.hidden = false;
            this._pumpDownloads();
        },

        _updateDownloadPanel() {
            var done = this.downloadDone;
            var total = this.downloadDone + this.downloadQueue.length + (this.downloadBusy ? 1 : 0);
            this.el.dlStats.textContent = done + ' / ' + total;
            if (this.el.dlCancel) {
                this.el.dlCancel.hidden = !(this.downloadBusy || this.downloadQueue.length);
            }
        },

        /*
         * Really cancel: bump the generation so queued jobs are dropped, and
         * abort the in-flight transfer. Previously "取消" only hid the panel;
         * the current file kept downloading and the next one queued behind it,
         * so the file the user cancelled still ended up in 本机文件.
         */
        cancelDownloads() {
            this.dlSession += 1;
            this.downloadQueue = [];
            this.downloadDone = 0;
            if (this.dlAbort && this.dlAbort.abort) {
                try { this.dlAbort.abort(); } catch (e) { /* ignore */ }
            }
            if (this.el.dlSub) { this.el.dlSub.textContent = '正在取消…'; }
            this._updateDownloadPanel();
        },

        _isAbort(err) {
            return !!err && (err.name === 'AbortError' || /已取消/.test(String(err.message || '')));
        },

        async _pumpDownloads() {
            if (this.downloadBusy) { return; }
            var job = this.downloadQueue.shift();
            if (!job) {
                this._updateDownloadPanel();
                var self = this;
                setTimeout(function () {
                    if (!self.downloadBusy && !self.downloadQueue.length) {
                        self.el.downloadPanel.hidden = true;
                        self.downloadDone = 0;
                        self.downloadTotal = 0;
                        self._updateDownloadPanel();
                    }
                }, 1600);
                return;
            }
            var entry = job.entry;
            var jobDevice = job.device || '';
            var jobLabel = job.deviceLabel || this.devLabelFor(jobDevice);
            if (job.session !== this.dlSession) { this._pumpDownloads(); return; }

            this.downloadBusy = true;
            var session = this.dlSession;
            var ctrl = window.AbortController ? new AbortController() : null;
            this.dlAbort = ctrl;
            this.el.downloadPanel.hidden = false;
            this.el.dlName.textContent = (this.allRemoteDevices().length > 1
                ? jobLabel + ' · ' : '') + entry.name;
            this.el.dlSub.textContent = '正在下载…';
            this.el.dlBar.style.width = '0%';
            this._updateDownloadPanel();

            // Chunks are turned into Blobs as they arrive and the raw buffers
            // are dropped. Nothing joins the whole file in memory, so a large
            // download no longer dies at 100%.
            var parts = [];
            var mime = entry.mime || '';
            var app = this;
            try {
                var meta = await API.downloadStream(entry.path, function (loaded, total) {
                    var pct = total ? Math.min(100, Math.round(loaded / total * 100)) : 0;
                    App.el.dlBar.style.width = pct + '%';
                    App.el.dlSub.textContent = fmtSize(loaded) + (total ? ' / ' + fmtSize(total) + ' · ' + pct + '%' : '');
                }, function (buf) {
                    if (session !== app.dlSession) { return false; }
                    parts.push(new Blob([buf]));
                }, ctrl ? ctrl.signal : null, jobDevice);

                if (session !== this.dlSession) { throw this._abortError(); }
                if (!meta) { throw new Error('下载失败：空响应'); }
                if (!mime) { mime = meta.type || ''; }

                var node;
                try {
                    node = await DB.addFileParts(this.localParent, entry.name, parts, meta.size, mime);
                } catch (e) {
                    node = await DB.addFileParts('root', entry.name, parts, meta.size, mime);
                }
                this.downloadDone += 1;
                this.toast('已保存到本机：' + node.name +
                    (this.allRemoteDevices().length > 1 ? '（来自 ' + jobLabel + '）' : ''));
                this._afterLocalWrite();
            } catch (err) {
                if (session !== this.dlSession || this._isAbort(err)) {
                    this.toast('已取消下载：' + entry.name);
                } else {
                    this.toast(entry.name + '（' + jobLabel + '）下载失败：' + err.message, true);
                }
            } finally {
                this.downloadBusy = false;
                this.dlAbort = null;
                this._updateDownloadPanel();
                this._pumpDownloads();
            }
        },

        _abortError() {
            var e = new Error('已取消');
            e.name = 'AbortError';
            return e;
        },

        async shareLocal(entry) {
            try {
                var file = await DB.asFile(entry.id);
                if (!file) { throw new Error('文件不存在'); }
                if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
                    await navigator.share({ files: [file], title: file.name });
                    return;
                }
                var url = URL.createObjectURL(file);
                var a = document.createElement('a');
                a.href = url;
                a.download = file.name;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
            } catch (err) {
                this.toast('导出失败：' + err.message, true);
            }
        },

        /* ------------------------------------------------ media viewer pane
         *
         * Images / video / audio / PDF open in a pane INSIDE the workbench
         * rather than in the floating preview overlay.
         *
         * The overlay is `position: fixed` over the whole viewport, and the
         * tablet's WebView does not lay that out correctly - the same problem
         * that made the delete dialog invisible. Text never hit it because
         * text already opened in this pane, which is exactly why the report was
         * "images and video show nothing, text is fine".
         *
         * This pane is in normal flow, so it always has real dimensions, and it
         * can be expanded to true fullscreen on request.
         */
        viewerKind(name, mime) {
            var ext = extOf(name);
            var m = String(mime || '');
            if (m.indexOf('video/') === 0 ||
                ['mp4', 'webm', 'ogv', 'mov', 'm4v', 'mkv'].indexOf(ext) !== -1) {
                return 'video';
            }
            if (m.indexOf('audio/') === 0 ||
                ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac'].indexOf(ext) !== -1) {
                return 'audio';
            }
            if (m.indexOf('image/') === 0 ||
                ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].indexOf(ext) !== -1) {
                return 'image';
            }
            if (ext === 'pdf' || m === 'application/pdf') { return 'pdf'; }
            return 'other';
        },

        openInViewer(opts) {
            var self = this;
            var kind = WH.Pane.kindOf(opts.name, opts.mime || (opts.blob && opts.blob.type));
            if (kind === 'image') {
                // The arrows page through this snapshot in the current sort
                // order. _prepareViewerImages() filled it for the entry that
                // was just opened; an image opened from outside the list has
                // a single-item sequence (both arrows disabled).
                opts.onImageNav = function (delta) { self.stepViewerImage(delta); };
                opts.imageHasPrev = this._viewerImageIndex > 0;
                opts.imageHasNext = this._viewerImageIndex >= 0 &&
                    this._viewerImageIndex < this._viewerImages.length - 1;
            }
            // 文本文档固定只显示前 1 MB，不走“最大文件打开限制”的拦截。
            if (opts && opts.blob && kind !== 'text' && !this.previewSizeOk(opts.blob.size)) {
                this.showPreviewLimit(opts.name, opts.blob.size);
                return;
            }
            /*
             * ONE viewer, in normal layout flow.
             *
             * The old path sent PDF/Office to the fixed #previewModal, which on
             * the tablet could lay out without painting (the same bug that hit
             * the delete dialog) - that is why "docx/pptx/图片有时打不开".
             * Opening a second file also left the old modal on top of the new
             * pane, which is the "几个文件叠在一起" report. Everything now
             * renders into .media-body and replaces whatever was there.
             */
            this.editorOpen = false;
            this.el.editor.hidden = false;
            this.el.editorWelcome.hidden = true;
            this.el.editorText.hidden = true;
            this.el.editorMedia.hidden = false;
            document.body.classList.add('editing');

            this.revokeViewerUrl();
            this.el.mediaPath.textContent = opts.name || '预览';
            this.viewerKind = kind;
            var labels = {
                image: '图片', video: '视频', audio: '音频', pdf: 'PDF',
                docx: 'Word 文档', sheet: '表格', pptx: '演示文稿',
                html: '网页', legacy: '旧版 Office', text: '文本', other: '文件',
            };
            var shownSize = (opts.originalSize != null)
                ? opts.originalSize : ((opts.blob && opts.blob.size) || 0);
            var metaParts = [
                fmtSize(shownSize),
                (kind === 'other' && WH.Archive && WH.Archive.isArchive(opts.name))
                    ? '压缩包' : (labels[kind] || String(kind).toUpperCase()),
            ];
            if (kind === 'text' && opts.partial) {
                metaParts.push('仅显示前 ' + fmtSize(TEXT_PREVIEW_MAX_BYTES));
            }
            this.el.mediaMeta.textContent = metaParts.filter(Boolean).join('  ·  ');

            if (this.el.mediaRotate) {
                this.el.mediaRotate.hidden = kind !== 'image';
                this.el.mediaRotate.textContent = '旋转';
            }
            this.el.mediaBody.innerHTML = '';
            this.viewer = WH.Pane;
            WH.Pane.open(this.el.mediaBody, opts);
            this.renderTabs();
            void self;
        },

        _isImageEntry(entry) {
            return !!(entry && entry.type === 'file' && WH.Pane &&
                typeof WH.Pane.kindOf === 'function' &&
                WH.Pane.kindOf(entry.name, entry.mime) === 'image');
        },

        /** Snapshot the images currently listed, in the list's sort order. */
        _prepareViewerImages(entry) {
            if (!this._isImageEntry(entry)) {
                this._viewerImages = [];
                this._viewerImageIndex = -1;
                return;
            }
            var self = this;
            var key = this.rowKey(entry);
            var list = this.visibleEntries().filter(function (e) {
                return self._isImageEntry(e);
            });
            var idx = -1;
            for (var i = 0; i < list.length; i++) {
                if (this.rowKey(list[i]) === key) { idx = i; break; }
            }
            if (idx < 0) {
                list = [entry];
                idx = 0;
            }
            this._viewerImages = list;
            this._viewerImageIndex = idx;
        },

        /** Open the previous/next image of the current viewer sequence. */
        async stepViewerImage(delta) {
            if (this._viewerNavBusy) { return; }
            var list = this._viewerImages || [];
            var idx = this._viewerImageIndex + delta;
            if (idx < 0 || idx >= list.length) { return; }
            this._viewerImageIndex = idx;
            this._viewerNavBusy = true;
            var entry = list[idx];
            try {
                if (this.seg === 'b') { await this.previewB(entry); }
                else if (this.seg === 'path') { await this.previewDev(entry); }
                else { await this.previewLocal(entry); }
            } finally {
                this._viewerNavBusy = false;
            }
        },

        /** 文本文档的预览：无论设置多大，都只截取前 1 MB。 */
        _docPreview(blob) {
            var size = (blob && blob.size) || 0;
            if (size <= TEXT_PREVIEW_MAX_BYTES) {
                return { blob: blob, partial: false, originalSize: size };
            }
            return {
                blob: blob.slice(0, TEXT_PREVIEW_MAX_BYTES),
                partial: true,
                originalSize: size,
            };
        },

        renderViewerPdf(body, opts) {
            var self = this;
            var url = this.viewerUrl;
            var host = el('div', 'pdf-host');
            body.appendChild(host);
            host.appendChild(el('div', 'pdf-tools', '正在渲染 PDF…'));

            var load = window.pdfjsLib
                ? Promise.resolve()
                : new Promise(function (resolve, reject) {
                    var s = document.createElement('script');
                    s.src = 'vendor/pdf.min.js';
                    s.onload = resolve;
                    s.onerror = function () { reject(new Error('无法加载 PDF 组件')); };
                    document.head.appendChild(s);
                });

            load.then(function () {
                if (window.pdfjsLib && pdfjsLib.GlobalWorkerOptions) {
                    pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
                }
                return pdfjsLib.getDocument({ url: url }).promise;
            }).then(function (pdf) {
                host.innerHTML = '';
                host.appendChild(el('div', 'pdf-tools', pdf.numPages + ' 页'));
                var chain = Promise.resolve();
                var maxPages = Math.min(pdf.numPages, 30);
                for (var i = 1; i <= maxPages; i++) {
                    (function (n) {
                        chain = chain.then(function () {
                            return pdf.getPage(n).then(function (page) {
                                var viewport = page.getViewport({ scale: 1.5 });
                                var canvas = document.createElement('canvas');
                                canvas.className = 'pdf-page';
                                canvas.width = viewport.width;
                                canvas.height = viewport.height;
                                host.appendChild(canvas);
                                return page.render({
                                    canvasContext: canvas.getContext('2d'),
                                    viewport: viewport,
                                }).promise;
                            });
                        });
                    })(i);
                }
                return chain;
            }).catch(function (err) {
                host.innerHTML = '';
                var box = el('div', 'media-message');
                box.appendChild(el('b', '', '无法显示这个 PDF'));
                box.appendChild(el('p', '', err.message || String(err)));
                host.appendChild(box);
            });
        },

        closeViewer() {
            if (this.el.editorMedia.classList.contains('media-fs')) {
                this.toggleViewerFullscreen(true);
            }
            if (WH.Pane) { WH.Pane.close(); }
            this.viewer = null;
            this.viewerKind = '';
            this.el.editorMedia.hidden = true;
            this.el.mediaBody.innerHTML = '';
            if (this.el.mediaRotate) { this.el.mediaRotate.hidden = true; }
            this.revokeViewerUrl();
            this.hideEditor();
        },

        revokeViewerUrl() {
            if (this.viewerUrl) {
                try { URL.revokeObjectURL(this.viewerUrl); } catch (e) { /* ignore */ }
                this.viewerUrl = null;
            }
        },

        toggleViewerFullscreen(forceOff) {
            var pane = this.el.editorMedia;
            var doc = document;
            var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
            var on = pane.classList.contains('media-fs');
            var wantOff = forceOff === true;

            if (on || wantOff) {
                if (fsEl) {
                    var exit = doc.exitFullscreen || doc.webkitExitFullscreen;
                    if (exit) {
                        try {
                            var r = exit.call(doc);
                            if (r && r.catch) { r.catch(function () {}); }
                        } catch (e) { /* ignore */ }
                    }
                }
                pane.classList.remove('media-fs');
                pane.classList.remove('show-bar');
                if (this.el.mediaFull) { this.el.mediaFull.textContent = '全屏'; }
                return;
            }

            pane.classList.add('media-fs');
            pane.classList.add('show-bar');
            if (this.el.mediaFull) { this.el.mediaFull.textContent = '退出全屏'; }
            // Reveal briefly, then let it fade so the media is unobstructed.
            var self = this;
            setTimeout(function () {
                if (pane.classList.contains('media-fs')) {
                    pane.classList.remove('show-bar');
                    void self;
                }
            }, 2200);

            var root = doc.documentElement;
            var req = root.requestFullscreen || root.webkitRequestFullscreen ||
                root.mozRequestFullScreen;
            if (!req) { return; }
            try {
                var p = req.call(root);
                if (p && p.catch) { p.catch(function () {}); }
            } catch (e) { /* CSS fullscreen is already active */ }
        },

        /*
         * Fullscreen for the TEXT editor. Same two-path approach as the media
         * viewer above: the CSS class does the real work (the tablet WebView
         * does not always grant the Fullscreen API), and the API is requested
         * on top when it exists so the address bar also goes away.
         */
        toggleEditorFullscreen() {
            var pane = this.el.editorText;
            if (!pane) { return; }
            var doc = document;
            var fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
            var on = pane.classList.contains('editor-fs');

            if (on) {
                if (fsEl) {
                    var exit = doc.exitFullscreen || doc.webkitExitFullscreen;
                    if (exit) {
                        try {
                            var r = exit.call(doc);
                            if (r && r.catch) { r.catch(function () {}); }
                        } catch (e) { /* ignore */ }
                    }
                }
                pane.classList.remove('editor-fs');
                if (this.el.editorFull) { this.el.editorFull.textContent = '全屏'; }
                this._syncEditorPaperSoon();
                return;
            }

            pane.classList.add('editor-fs');
            if (this.el.editorFull) { this.el.editorFull.textContent = '退出全屏'; }
            this._syncEditorPaperSoon();

            var root = doc.documentElement;
            var req = root.requestFullscreen || root.webkitRequestFullscreen ||
                root.mozRequestFullScreen;
            if (!req) { return; }
            try {
                var p = req.call(root);
                if (p && p.catch) { p.catch(function () {}); }
            } catch (e) { /* CSS fullscreen is already active */ }
        },

        async previewB(entry) {
            if (!this.connected) { this.toast(this.devLabel() + '未连接', true); return; }
            var dev = this.devId();
            var isDoc = this.isTextDoc(entry.name, entry.mime);
            if (!isDoc && !this.previewSizeOk(entry.size)) {
                this.showPreviewLimit(entry.name, entry.size);
                return;
            }
            this.showProgress('正在加载文件', entry.name);
            if (isDoc) {
                // 文本文档固定只读前 1 MB，不下载整个大文件，也不受设置拦截。
                try {
                    var size = Number(entry.size) || 0;
                    var type = entry.mime || 'text/plain';
                    if (size === 0) {
                        // 空文件（或列表没给大小）：走小文本接口，避免 Range 416。
                        var res = await API.readText(entry.path, dev);
                        this.hideProgress();
                        var smallText = (res && res.text) || '';
                        this.openInViewer({
                            name: entry.name, mime: type,
                            blob: new Blob([smallText], { type: type }),
                            partial: false, originalSize: smallText.length,
                            loadAsset: this._assetLoaderB(entry, dev),
                        });
                        return;
                    }
                    var want = Math.min(size, TEXT_PREVIEW_MAX_BYTES);
                    var buf = await API.readHead(entry.path, want, null, dev);
                    this.hideProgress();
                    var bytes = new Uint8Array(buf);
                    this.openInViewer({
                        name: entry.name, mime: type,
                        blob: new Blob([bytes], { type: type }),
                        partial: size > TEXT_PREVIEW_MAX_BYTES,
                        originalSize: size,
                        loadAsset: this._assetLoaderB(entry, dev),
                    });
                } catch (err) {
                    this.hideProgress();
                    this.toast('无法预览：' + err.message, true);
                }
                return;
            }
            var parts = [];
            try {
                var meta = await API.downloadStream(entry.path, function (loaded, total) {
                    App.updateProgress(loaded, total);
                }, function (buf) { parts.push(new Blob([buf])); }, null, dev);
                this.hideProgress();
                var type = entry.mime || (meta && meta.type) || '';
                var blob = new Blob(parts, { type: type });
                this._prepareViewerImages(entry);
                this.openInViewer({
                    name: entry.name, mime: type, blob: blob,
                    loadAsset: this._assetLoaderB(entry, dev),
                });
            } catch (err) {
                this.hideProgress();
                this.toast('无法预览：' + err.message, true);
            }
        },

        async previewLocal(entry) {
            var self = this;
            try {
                var node = await DB.get(entry.id);
                var blob = DB.blobOf(node);
                if (!blob) { throw new Error('文件内容不存在'); }
                var isDoc = this.isTextDoc(node.name || entry.name, node.mime || entry.mime);
                var opts = {
                    name: node.name, mime: node.mime, blob: blob,
                    loadAsset: this._assetLoaderLocal(node.parent || entry.parent || DB.ROOT),
                };
                if (WH.Archive && WH.Archive.isArchive(node.name || entry.name)) {
                    opts.onExtract = function () {
                        self.closeViewer();
                        self.startExtract(entry);
                    };
                }
                if (isDoc) {
                    var doc = this._docPreview(blob);
                    opts.blob = doc.blob;
                    opts.partial = doc.partial;
                    opts.originalSize = doc.originalSize;
                } else if (!this.previewSizeOk(blob.size)) {
                    this.showPreviewLimit(node.name || entry.name, blob.size);
                    return;
                }
                this._prepareViewerImages(entry);
                this.openInViewer(opts);
            } catch (err) { this.toast('无法预览：' + err.message, true); }
        },

        /*
         * Preview a file that lives on THIS device.
         *
         * The bytes come straight from the file:// URL, so this also gives the
         * real size shown in the viewer header.
         */
        async previewDev(entry) {
            var isDoc = this.isTextDoc(entry.name, entry.mime);
            if (!isDoc && !this.previewSizeOk(entry.size)) {
                this.showPreviewLimit(entry.name, entry.size);
                return;
            }
            this.showProgress('正在读取文件', entry.name);
            try {
                var blob = await WH.DevFS.read(entry);
                this.hideProgress();
                var opts = {
                    name: entry.name,
                    mime: (blob && blob.type) || '',
                    blob: blob,
                    loadAsset: this._assetLoaderDev(entry),
                };
                if (isDoc) {
                    var doc = this._docPreview(blob);
                    opts.blob = doc.blob;
                    opts.partial = doc.partial;
                    opts.originalSize = doc.originalSize;
                } else if (!this.previewSizeOk(blob.size)) {
                    this.showPreviewLimit(entry.name, blob.size);
                    return;
                }
                this._prepareViewerImages(entry);
                this.openInViewer(opts);
            } catch (err) {
                this.hideProgress();
                this.toast('无法预览：' + err.message, true);
            }
        },

        // ------------------------------------------- relative asset loading
        /*
         * A downloaded .html that references ./app.js or ./style.css cannot
         * resolve those against a blob:/file: URL. The viewer inlines the
         * sibling files; these three loaders find them for each source.
         */
        _assetLoaderLocal(baseId) {
            var self = this;
            return function (rel) { return self._readLocalAsset(baseId, rel); };
        },

        async _readLocalAsset(baseId, rel) {
            var raw = String(rel || '').split('#')[0].split('?')[0];
            try { raw = decodeURIComponent(raw); } catch (e) { /* keep raw */ }
            var parts = raw.replace(/\\/g, '/').split('/').filter(function (p) { return p && p !== '.'; });
            var cur = baseId || DB.ROOT;
            for (var i = 0; i < parts.length; i++) {
                if (parts[i] === '..') {
                    var up = await DB.get(cur);
                    cur = (up && up.parent) || DB.ROOT;
                    continue;
                }
                var kids = await DB.list(cur);
                var lower = parts[i].toLowerCase();
                var hit = null;
                for (var j = 0; j < kids.length; j++) {
                    if (String(kids[j].name).toLowerCase() === lower) { hit = kids[j]; break; }
                }
                if (!hit) { return null; }
                if (hit.type === 'file') {
                    return DB.blobOf(await DB.get(hit.id));
                }
                cur = hit.id;
            }
            return null;
        },

        _assetLoaderDev(entry) {
            var self = this;
            var base = String(entry.path || '').replace(/[^/]*$/, '');
            return function (rel) {
                var p = self._joinDevPath(base, rel);
                return WH.DevFS.read({ path: p, url: WH.DevFS.normalizePath(p) });
            };
        },

        _joinDevPath(base, rel) {
            var stack = String(base || '').split('/').filter(Boolean);
            String(rel || '').replace(/\\/g, '/').split('/').forEach(function (p) {
                if (!p || p === '.') { return; }
                if (p === '..') { stack.pop(); return; }
                stack.push(p);
            });
            return '/' + stack.join('/');
        },

        _assetLoaderB(entry, device) {
            var dir = String(entry.path || '').replace(/[\\/][^\\/]*$/, '');
            return function (rel) {
                var p = dir + '\\' + String(rel || '').replace(/\//g, '\\');
                return API.download(p, null, { device: device });
            };
        },

        // ------------------------------------------------------------ uploads
        async uploadLocal(entry) {
            if (!this.connected) {
                this.toast('请先连接 ' + this.devLabel(), true);
                this.openSettings();
                return;
            }
            if (!this.bPath) {
                this.toast('请先进入 ' + this.devLabel() + '的一个磁盘或文件夹', true);
                this.setSeg('b');
                return;
            }
            var dev = this.devId();
            try {
                var node = await DB.get(entry.id);
                var blob = DB.blobOf(node);
                if (!blob) { throw new Error('文件内容不存在'); }
                await this._uploadBlob(this.bPath, blob, node.name, false, dev);
                this.toast('已上传到 ' + this.devLabelFor(dev));
                if (this.seg === 'b' && this.devId() === dev) { this.loadB(this.bPath); }
            } catch (err) {
                this.hideProgress();
                if (isNameConflict(err)) {
                    var node2 = await DB.get(entry.id);
                    var blob2 = DB.blobOf(node2);
                    await this.resolveUploadConflict(this.bPath, blob2, node2.name, dev);
                    if (this.seg === 'b' && this.devId() === dev) { this.loadB(this.bPath); }
                    return;
                }
                this.toast('上传失败：' + err.message, true);
            }
        },

        // ------------------------------------------------ device file source
        /*
         * Copy a file that lives on the device into the local IndexedDB store,
         * or up to the B side. This is the "完全发挥可读的权限" the user asked
         * for: the page can only READ device paths, so every useful action is
         * a copy out of them.
         */
        async saveDevToLocal(entry) {
            try {
                var blob = await WH.DevFS.read(entry);
                var existing = await this.findLocalByName(entry.name);
                if (existing) {
                    await this.resolveLocalImportConflict(
                        new File([blob], entry.name, { type: blob.type || '' }));
                    this._afterLocalWrite();
                    return;
                }
                await DB.addFile(this.localParent, entry.name, blob, blob.type || '');
                this.toast('已导入本机：' + entry.name);
                this._afterLocalWrite();
            } catch (err) {
                this.toast('导入失败：' + err.message, true);
            }
        },

        /*
         * Repaint after writing into IndexedDB WITHOUT hijacking the screen.
         *
         * The old code called loadLocal() unconditionally. When the user was
         * on the device-storage tab and imported a file, the list silently
         * became the IndexedDB listing while `seg` stayed 'path' - so rows
         * looked like device rows but every action used the wrong backend and
         * failed with "没有这个 indexeddb 键". Only repaint when that source is
         * actually the one on screen.
         */
        _afterLocalWrite() {
            this.updateStorage();
            if (this.seg === 'local') { this.loadLocal(this.localParent); }
        },

        async saveDevToB(entry) {
            if (!this.connected) { this.toast('请先连接 ' + this.devLabel(), true); return; }
            if (!this.bPath) { this.toast('请先进入 ' + this.devLabel() + '的一个文件夹', true); return; }
            var dev = this.devId();
            try {
                var blob = await WH.DevFS.read(entry);
                await this._uploadBlob(this.bPath, blob, entry.name, false, dev);
                this.toast('已导入到 ' + this.devLabelFor(dev) + '：' + entry.name);
            } catch (err) {
                this.hideProgress();
                if (isNameConflict(err)) {
                    var blob2 = await WH.DevFS.read(entry);
                    await this.resolveUploadConflict(this.bPath, blob2, entry.name, dev);
                } else {
                    this.toast('导入失败：' + err.message, true);
                }
            }
        },

        /*
         * Recursively copy a device folder into the local store or the B side.
         *
         * Walks the directory tree depth-first. Every file is copied
         * individually; a per-file failure is reported and does not abort the
         * whole run, because a partial import is far more useful than none.
         */
        async importDevFolder(entry, dest) {
            if (dest === 'b' && (!this.connected || !this.bPath)) {
                this.toast('请先连接 ' + this.devLabel() + '并进入一个文件夹', true);
                return;
            }
            var self = this;
            var dev = this.devId();
            var base = this.bPath;
            var counts = { files: 0, failed: 0 };
            this.showProgress('正在导入文件夹', entry.name);

            async function walk(dirEntry, parentLocalId, parentBPath, depth) {
                if (depth > 12) { return; }
                var listing;
                try {
                    listing = await WH.DevFS.list(dirEntry.path);
                } catch (e) {
                    counts.failed += 1;
                    return;
                }
                for (var i = 0; i < listing.entries.length; i++) {
                    var kid = listing.entries[i];
                    if (kid.type === 'folder') {
                        var nextLocal = parentLocalId;
                        var nextB = parentBPath;
                        if (dest === 'local') {
                            var made = await self.childFolderLocal(parentLocalId, kid.name);
                            nextLocal = made.id;
                        } else {
                            try {
                                await API.mkdir(parentBPath, kid.name, dev);
                            } catch (e) { /* may already exist */ }
                            nextB = parentBPath.replace(/[\\/]$/, '') + '\\' + kid.name;
                        }
                        await walk(kid, nextLocal, nextB, depth + 1);
                    } else {
                        try {
                            var blob = await WH.DevFS.read(kid);
                            if (dest === 'local') {
                                var free = await DB.uniqueName(parentLocalId, kid.name, false);
                                await DB.addFile(parentLocalId, free, blob, blob.type || '');
                            } else {
                                var freeB = await self.freeNameOnB(parentBPath, kid.name, dev);
                                await API.upload(parentBPath, blob, freeB, null, false, dev);
                            }
                            counts.files += 1;
                        } catch (e) {
                            counts.failed += 1;
                        }
                    }
                }
            }

            try {
                if (dest === 'local') {
                    var root = await this.childFolderLocal(this.localParent, entry.name);
                    await walk(entry, root.id, null, 0);
                    this.toast('已导入 ' + counts.files + ' 个文件' +
                        (counts.failed ? '（' + counts.failed + ' 个失败）' : ''));
                    if (this.seg === 'local') { this.loadLocal(this.localParent); }
                    this.updateStorage();
                } else {
                    try { await API.mkdir(base, entry.name, dev); } catch (e) { /* exists */ }
                    var bRoot = base.replace(/[\\/]$/, '') + '\\' + entry.name;
                    await walk(entry, null, bRoot, 0);
                    this.toast('已导入 ' + counts.files + ' 个文件' +
                        (counts.failed ? '（' + counts.failed + ' 个失败）' : ''));
                    if (this.seg === 'b' && this.devId() === dev) { this.loadB(base); }
                }
            } catch (err) {
                this.toast('导入失败：' + err.message, true);
            } finally {
                this.hideProgress();
            }
        },

        /** Get or create a child folder in the local store. */
        async childFolderLocal(parentId, name) {
            var items = await DB.list(parentId);
            var lower = String(name).toLowerCase();
            for (var i = 0; i < items.length; i++) {
                if (items[i].type === 'folder' &&
                    String(items[i].name).toLowerCase() === lower) {
                    return items[i];
                }
            }
            return DB.createFolder(parentId, name);
        },

        /*
         * Export a B-side folder by downloading every file in it.
         *
         * Requested as "递归导出为多个文件（逐个下载）", so each file is offered
         * to the browser in turn. The local IndexedDB store deliberately has no
         * export: there is nowhere on this device to export it to that the user
         * could reach.
         */
        async exportFolderB(entry) {
            if (!this.connected) { this.toast(this.devLabel() + '未连接', true); return; }
            var self = this;
            var dev = this.devId();
            var files = [];
            this.showProgress('正在收集文件', entry.name);

            async function collect(path, depth) {
                if (depth > 12) { return; }
                var data = await API.list(path, dev);
                var kids = data.entries || [];
                for (var i = 0; i < kids.length; i++) {
                    var k = kids[i];
                    if (k.type === 'folder' || k.type === 'dir') {
                        await collect(k.path, depth + 1);
                    } else if (k.type === 'file') {
                        files.push(k);
                    }
                }
            }

            try {
                await collect(entry.path, 0);
            } catch (err) {
                this.hideProgress();
                this.toast('收集文件失败：' + err.message, true);
                return;
            }
            this.hideProgress();

            if (!files.length) { this.toast('这个文件夹里没有文件'); return; }

            var okCount = 0;
            for (var j = 0; j < files.length; j++) {
                this.showProgress('正在导出 ' + (j + 1) + '/' + files.length, files[j].name);
                try {
                    var blob = await API.download(files[j].path, function (loaded, total) {
                        App.updateProgress(loaded, total);
                    }, { device: dev });
                    this._offerDownload(blob, files[j].name);
                    okCount += 1;
                } catch (e) { /* keep going */ }
            }
            this.hideProgress();
            this.toast('已导出 ' + okCount + '/' + files.length + ' 个文件');
            void self;
        },

        /** Hand a blob to the browser as a download. */
        _offerDownload(blob, name) {
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = name || 'download';
            document.body.appendChild(a);
            a.click();
            setTimeout(function () {
                a.remove();
                URL.revokeObjectURL(url);
            }, 4000);
        },

        /*
         * Import a folder FROM THIS DEVICE into the folder currently shown.
         *
         * Uses the file picker with `webkitdirectory`, which is the only way a
         * file:// page can be handed a whole directory tree; the paths arrive
         * relative to the chosen root, so the structure can be rebuilt on the
         * other side.
         */
        importFolderInto(targetEntry) {
            var self = this;
            var input = document.createElement('input');
            input.type = 'file';
            input.webkitdirectory = true;
            input.multiple = true;
            input.style.display = 'none';
            input.addEventListener('change', async function () {
                var list = Array.prototype.slice.call(input.files || []);
                input.remove();
                if (!list.length) { return; }
                await self._importFileList(list, targetEntry);
            });
            document.body.appendChild(input);
            input.click();
        },

        /** Rebuild the picked directory structure under targetEntry. */
        async _importFileList(files, targetEntry) {
            var isB = this.seg === 'b';
            if (isB && (!this.connected || !this.bPath)) {
                this.toast('请先连接 ' + this.devLabel() + '并进入一个文件夹', true);
                return;
            }
            var dev = this.devId();
            var base = this.bPath;
            var counts = { files: 0, failed: 0 };
            this.showProgress('正在导入文件夹', String(files.length) + ' 个文件');

            // Map of "a/b" -> created container (local id, or B path).
            var dirs = { '': isB ? base : (targetEntry && targetEntry.id) || this.localParent };

            async function ensureDir(relDir) {
                if (dirs[relDir] !== undefined) { return dirs[relDir]; }
                var parts = relDir.split('/').filter(Boolean);
                var soFar = '';
                var cur = dirs[''];
                for (var i = 0; i < parts.length; i++) {
                    soFar = soFar ? soFar + '/' + parts[i] : parts[i];
                    if (dirs[soFar] !== undefined) { cur = dirs[soFar]; continue; }
                    if (isB) {
                        try { await API.mkdir(cur, parts[i], dev); } catch (e) { /* exists */ }
                        cur = String(cur).replace(/[\\/]$/, '') + '\\' + parts[i];
                    } else {
                        cur = (await App.childFolderLocal(cur, parts[i])).id;
                    }
                    dirs[soFar] = cur;
                }
                return cur;
            }

            try {
                for (var i = 0; i < files.length; i++) {
                    var f = files[i];
                    var rel = f.webkitRelativePath || f.name;
                    var bits = rel.split('/');
                    bits.pop();
                    var parentKey = bits.join('/');
                    try {
                        var parent = await ensureDir(parentKey);
                        if (isB) {
                            var freeB = await this.freeNameOnB(parent, f.name, dev);
                            await API.upload(parent, f, freeB, null, false, dev);
                        } else {
                            var free = await DB.uniqueName(parent, f.name, false);
                            await DB.addFile(parent, free, f, f.type);
                        }
                        counts.files += 1;
                    } catch (e) { counts.failed += 1; }
                }
                this.toast('已导入 ' + counts.files + ' 个文件' +
                    (counts.failed ? '（' + counts.failed + ' 个失败）' : ''));
                if (isB) {
                    if (this.seg === 'b' && this.devId() === dev) { this.loadB(base); }
                } else {
                    this.loadLocal(this.localParent);
                }
                this.updateStorage();
            } catch (err) {
                this.toast('导入失败：' + err.message, true);
            } finally {
                this.hideProgress();
            }
        },

        async _uploadBlob(dir, blob, name, overwrite, device) {
            this.showProgress(overwrite ? '正在覆盖上传' : '正在上传', name);
            try {
                var res = await API.upload(dir, blob, name, function (loaded, total) {
                    App.updateProgress(loaded, total);
                }, overwrite, device);
                this.hideProgress();
                return res;
            } catch (err) {
                this.hideProgress();
                throw err;
            }
        },

        pickFiles() {
            if (this.seg === 'path') {
                this.toast('设备存储是只读的；请用文件的「导入本机」', true);
                return;
            }
            if (this.seg === 'b') {
                if (!this.connected) { this.toast('请先连接 ' + this.devLabel(), true); this.openSettings(); return; }
            if (!this.bPath) { this.toast('请先进入 ' + this.devLabel() + '的一个磁盘或文件夹', true); return; }
            }
            this.el.fileInput.click();
        },

        async uploadDeviceFiles(files) {
            if (this.seg === 'path') {
                // The + menu no longer offers upload on the read-only device
                // source; never silently write into IndexedDB and then repaint
                // the wrong list (that was the "页面跳来跳去" bug).
                this.toast('设备存储是只读的；请用文件的「导入本机」', true);
                return;
            }
            if (this.seg === 'b') {
                if (!this.connected || !this.bPath) {
                this.toast('请先连接 ' + this.devLabel() + '并进入一个文件夹', true);
                    return;
                }
                var dev = this.devId();
                for (var i = 0; i < files.length; i++) {
                    var file = files[i];
                    try {
                        await this._uploadBlob(this.bPath, file, file.name, false, dev);
                        this.toast('已上传 ' + file.name + '（' + (i + 1) + '/' + files.length + '）');
                    } catch (err) {
                        // Same-name clash: ask what to do instead of just
                        // failing. Done in place - modals do not paint
                        // reliably on the tablet.
                        if (isNameConflict(err)) {
                            await this.resolveUploadConflict(this.bPath, file, file.name, dev);
                        } else {
                            this.toast(file.name + ' 上传失败：' + err.message, true);
                        }
                    }
                }
                if (this.devId() === dev) { this.loadB(this.bPath); }
            } else {
                for (var j = 0; j < files.length; j++) {
                    try {
                        await DB.addFile(this.localParent, files[j].name, files[j], files[j].type);
                    } catch (err) {
                        if (isNameConflict(err)) {
                            await this.resolveLocalImportConflict(files[j]);
                        } else {
                            this.toast(files[j].name + ' 导入失败：' + err.message, true);
                        }
                    }
                }
                this.toast('已导入 ' + files.length + ' 个文件');
                this.loadLocal(this.localParent);
                this.updateStorage();
            }
        },

        /*
         * Ask how to handle a name clash when importing INTO THE B SIDE.
         *
         * Rendered as an inline bar at the top of the list, mirroring the
         * delete confirmation. The old path used confirmDialog(), a
         * `position: fixed` modal - exactly the construct that fails to paint
         * on the tablet, so the user only ever saw the upload "fail".
         */
        resolveUploadConflict(dir, blob, name, device) {
            var self = this;
            return new Promise(function (resolve) {
                self.showConflictBar({
                    message: '「' + name + '」已存在，如何处理？',
                    onOverwrite: async function () {
                        await self._uploadBlob(dir, blob, name, true, device);
                        self.toast('已覆盖 ' + name);
                        resolve(true);
                    },
                    onRename: async function () {
                        var free = await self.freeNameOnB(dir, name, device);
                        await self._uploadBlob(dir, blob, free, false, device);
                        self.toast('已另存为 ' + free);
                        resolve(true);
                    },
                    onCancel: function () { resolve(false); },
                });
            });
        },

        /** Same question when importing into the LOCAL IndexedDB store. */
        resolveLocalImportConflict(file) {
            var self = this;
            return new Promise(function (resolve) {
                self.showConflictBar({
                    message: '「' + file.name + '」已存在，如何处理？',
                    onOverwrite: async function () {
                        // Replace the bytes of the existing node, keeping its id
                        // so anything referencing it stays valid.
                        var existing = await self.findLocalByName(file.name);
                        if (existing) {
                            await DB.updateBlob(existing.id, file, file.type);
                            self.toast('已覆盖 ' + file.name);
                        } else {
                            await DB.addFile(self.localParent, file.name, file, file.type);
                        }
                        resolve(true);
                    },
                    onRename: async function () {
                        var free = await DB.uniqueName(self.localParent, file.name, false);
                        await DB.addFile(self.localParent, free, file, file.type);
                        self.toast('已另存为 ' + free);
                        resolve(true);
                    },
                    onCancel: function () { resolve(false); },
                });
            });
        },

        /** The existing local node with this name in the current folder. */
        async findLocalByName(name) {
            var items = await DB.list(this.localParent);
            var lower = String(name).toLowerCase();
            for (var i = 0; i < items.length; i++) {
                if (String(items[i].name).toLowerCase() === lower) { return items[i]; }
            }
            return null;
        },

        /** First "name (n).ext" that is free in a B-side directory. */
        async freeNameOnB(dir, name, device) {
            var data = await API.list(dir, device);
            var taken = {};
            (data.entries || []).forEach(function (e) {
                taken[String(e.name).toLowerCase()] = true;
            });
            if (!taken[String(name).toLowerCase()]) { return name; }
            var dot = name.lastIndexOf('.');
            var stem = dot > 0 ? name.slice(0, dot) : name;
            var ext = dot > 0 ? name.slice(dot) : '';
            for (var i = 1; i < 9999; i++) {
                var candidate = stem + ' (' + i + ')' + ext;
                if (!taken[candidate.toLowerCase()]) { return candidate; }
            }
            return stem + ' (' + Date.now() + ')' + ext;
        },

        /*
         * Inline conflict bar, at the top of the file list so it sits in normal
         * flow: no positioning, no layering, nothing that can fail to render on
         * the tablet WebView.
         */
        showConflictBar(opts) {
            var self = this;
            var old = this.el.list.querySelector('.row-ops.conflict');
            if (old) { old.remove(); }

            var bar = el('div', 'row-ops conflict');
            bar.appendChild(el('span', 'ops-msg', opts.message || '已存在同名文件'));

            var mk = function (label, cls, fn) {
                var b = el('button', 'ops-btn' + (cls ? ' ' + cls : ''), label);
                b.type = 'button';
                b.addEventListener('click', function () {
                    bar.remove();
                    Promise.resolve()
                        .then(fn)
                        .catch(function (e) { self.toast('失败：' + e.message, true); });
                });
                bar.appendChild(b);
                return b;
            };

            mk('覆盖', 'danger ops-confirm', opts.onOverwrite);
            mk('自动重命名', 'primary', opts.onRename);
            mk('取消', 'ops-cancel', function () {
                if (opts.onCancel) { opts.onCancel(); }
            });

            if (this.el.list.firstChild) {
                this.el.list.insertBefore(bar, this.el.list.firstChild);
            } else {
                this.el.list.appendChild(bar);
            }
            this.el.empty.hidden = true;
            this.el.list.scrollTop = 0;
            return bar;
        },

        // ----------------------------------------------------------- clipboard
        /** Human label for a clipboard target id ('' = B). */
        clipLabel(id) {
            var dev = id === undefined ? this.clipTarget : id;
            return this.devLabelFor(dev);
        },

        updateClipLabels() {
            var label = this.clipLabel();
            if (this.el.clipReadText) { this.el.clipReadText.textContent = '读取 ' + label; }
            if (this.el.clipSendText) { this.el.clipSendText.textContent = '发送到 ' + label; }
            if (this.el.clipAutoText) {
                this.el.clipAutoText.textContent = '自动读取 ' + label + ' 剪贴板（每 3 秒）';
            }
            if (this.el.clipHint) {
                this.el.clipHint.textContent = label + ' 复制 → 点“读取 ' + label +
                    '”即可看到；A 端输入后点“发送到 ' + label +
                    '”，那台电脑上即可直接粘贴。每台电脑的剪贴板互相独立，不会串。';
            }
        },

        renderClipTargets() {
            var box = this.el.clipTargets;
            if (!box) { return; }
            var self = this;
            box.innerHTML = '';
            var list = this.allRemoteDevices();
            box.hidden = list.length < 2;
            list.forEach(function (d) {
                var b = el('button', 'clip-chip' + (d.id === self.clipTarget ? ' active' : ''), '');
                b.type = 'button';
                b.textContent = self.devLabelFor(d.id);
                b.title = d.id ? d.id : 'B 端';
                b.addEventListener('click', function () { self.setClipTarget(d.id); });
                box.appendChild(b);
            });
        },

        setClipTarget(id) {
            id = String(id || '');
            if (id === this.clipTarget) { return; }
            this.clipTarget = id;
            this.el.clipText.value = this.clipLast[id] || '';
            this.renderClipTargets();
            this.updateClipLabels();
            if (this.connected) { this.clipRead(true); }
        },

        openClipboard() {
            if (this.el.clipboardSheet.classList.contains('open')) {
                this.closeSheets();
                return;
            }
            // Default to the machine currently being browsed.
            this.clipTarget = this.isC() ? this.devId() : '';
            if (this.clipTarget && !this.devices.some(function (d) {
                return d.id === App.clipTarget;
            })) {
                this.clipTarget = '';
            }
            this.renderClipTargets();
            this.updateClipLabels();
            this.el.clipText.value = this.clipLast[this.clipTarget] || '';
            this.openSheet('clipboard');
            this.clipOpen = true;
            if (this.connected) {
                this.clipRead(true);
                this.startClipPoll();
            } else {
                this.toast('B 端未连接，仍可编辑文本', true);
            }
        },

        async clipRead(silent) {
            if (!this.connected) { this.toast('B 端未连接', true); return; }
            var target = this.clipTarget;
            try {
                var res = await API.clipboardGet(target);
                this.clipLast[target] = res.text || '';
                if (target === this.clipTarget && document.activeElement !== this.el.clipText) {
                    this.el.clipText.value = res.text || '';
                }
                if (!silent) { this.toast('已读取 ' + this.clipLabel(target) + ' 剪贴板'); }
            } catch (err) {
                if (!silent) { this.toast('读取失败：' + err.message, true); }
            }
        },

        async clipSend() {
            if (!this.connected) { this.toast('B 端未连接', true); return; }
            var target = this.clipTarget;
            var text = this.el.clipText.value;
            try {
                await API.clipboardSet(text, target);
                this.clipLast[target] = text;
                this.toast('已发送到 ' + this.clipLabel(target) + ' 剪贴板');
            } catch (err) { this.toast('发送失败：' + err.message, true); }
        },

        async clipPaste() {
            try {
                if (navigator.clipboard && navigator.clipboard.readText) {
                    var text = await navigator.clipboard.readText();
                    this.el.clipText.value = text;
                    this.toast('已读取手机剪贴板');
                } else {
                    this.el.clipText.focus();
                    this.toast('请长按输入框选择“粘贴”');
                }
            } catch (err) {
                this.el.clipText.focus();
                this.toast('无权限读取，请长按输入框粘贴');
            }
        },

        startClipPoll() {
            var self = this;
            this.stopClipPoll();
            if (!this.el.clipAuto.checked) { return; }
            this.clipTimer = setInterval(function () {
                if (!self.clipOpen || !self.connected) { return; }
                var target = self.clipTarget;
                API.clipboardGet(target).then(function (res) {
                    var text = res.text || '';
                    if (text === self.clipLast[target]) { return; }
                    self.clipLast[target] = text;
                    if (target === self.clipTarget && document.activeElement !== self.el.clipText) {
                        self.el.clipText.value = text;
                    }
                }).catch(function () { /* silent */ });
            }, 3000);
        },

        stopClipPoll() {
            if (this.clipTimer) { clearInterval(this.clipTimer); this.clipTimer = 0; }
        },

        async copyText(text) {
            text = String(text == null ? '' : text);
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(text);
                } else {
                    throw new Error('no clipboard');
                }
                this.toast('已复制到手机剪贴板');
            } catch (err) {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.left = '-9999px';
                document.body.appendChild(ta);
                ta.select();
                var ok = false;
                try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
                ta.remove();
                this.toast(ok ? '已复制' : '复制失败', !ok);
            }
        },

        // ------------------------------------------------- remote devices UI
        setDevStatus(text, bad) {
            if (!this.el.devStatus) { return; }
            this.el.devStatus.textContent = text || '';
            this.el.devStatus.className = 'status-line' + (bad ? ' bad' : '');
        },

        async openDeviceSheet() {
            if (this.el.deviceSheet.classList.contains('open')) {
                this.closeSheets();
                return;
            }
            this.openSheet('device');
            this.devConfirm = '';
            this.renderDeviceSheet();
            this.setDevStatus('', false);
            if (this.connected) {
                this.setDevStatus('正在读取 C 端列表…', false);
                await this.refreshDevices(true);
                this.setDevStatus('', false);
                this.renderDeviceSheet();
            } else {
                this.setDevStatus('B 端未连接，暂时无法读取 C 端列表', true);
            }
        },

        renderDeviceSheet() {
            var box = this.el.deviceList;
            if (!box) { return; }
            var self = this;
            box.innerHTML = '';

            var mkBtn = function (label, cls, fn) {
                var b = el('button', 'mini device-act' + (cls ? ' ' + cls : ''), label);
                b.type = 'button';
                b.addEventListener('click', fn);
                return b;
            };

            // B row
            var bRow = el('div', 'device-row' + (this.isC() ? '' : ' active'));
            bRow.appendChild(el('span', 'device-badge', 'B'));
            var bMain = el('div', 'device-row-main');
            bMain.appendChild(el('b', '', 'B 端'));
            var host = localStorage.getItem(HOST_KEY) || '';
            var port = localStorage.getItem(PORT_KEY) || '8070';
            bMain.appendChild(el('small', '', (host ? host + ':' + port : '尚未配置') +
                (this.connected ? ' · 已连接' : ' · 未连接')));
            var bState = this.devStatusById[''];
            if (this.devBusy === 'b') {
                bMain.appendChild(el('small', 'device-state busy', '正在测试…'));
            } else if (bState) {
                bMain.appendChild(el('small', 'device-state' + (bState.bad ? ' bad' : ''),
                    bState.text || ''));
            }
            bRow.appendChild(bMain);
            var bActs = el('div', 'device-actions');
            var bUse = mkBtn(this.isC() ? '使用' : '当前', this.isC() ? '' : 'active', function () {
                if (!self.isC()) { return; }
                self.setDevice({ id: '', name: 'B 端' });
                self.closeSheets();
            });
            if (!this.isC()) { bUse.disabled = true; }
            bActs.appendChild(bUse);
            var bTest = mkBtn(this.devBusy === 'b' ? '测试中…' : '测试', '', function () {
                self.testBFromSheet();
            });
            bTest.disabled = this.devBusy === 'b';
            bActs.appendChild(bTest);
            bRow.appendChild(bActs);
            box.appendChild(bRow);
            if (this.isC()) {
                // 点整张卡片 = 点“使用”，切到 B 端。
                bRow.classList.add('pick');
                bRow.addEventListener('click', function (ev) {
                    if (ev && ev.target && ev.target.closest &&
                        ev.target.closest('button')) { return; }
                    self.setDevice({ id: '', name: 'B 端' });
                    self.closeSheets();
                });
            }

            // C rows
            this.devices.forEach(function (d) {
                var current = self.devId() === d.id;
                var row = el('div', 'device-row' + (current ? ' active' : ''));
                row.appendChild(el('span', 'device-badge c', 'C'));
                var main = el('div', 'device-row-main');
                main.appendChild(el('b', '', self.devLabelFor(d.id)));
                var custom = self.deviceCustomName(d.name);
                main.appendChild(el('small', '',
                    (custom ? custom + ' · ' : '') +
                    d.id + (d.version ? ' · v' + d.version : '') +
                    (d.last_ok ? ' · 上次 ' + d.last_ok : '')));
                var state = self.devStatusById[d.id];
                if (self.devBusy === d.id) {
                    main.appendChild(el('small', 'device-state busy', '正在测试…'));
                } else if (state) {
                    main.appendChild(el('small', 'device-state' + (state.bad ? ' bad' : ''),
                        state.text || ''));
                }
                row.appendChild(main);
                var acts = el('div', 'device-actions');
                var cUse = mkBtn(current ? '当前' : '使用', current ? 'active' : '', function () {
                    if (current) { return; }
                    self.setDevice({ id: d.id, name: d.name || d.id });
                    self.closeSheets();
                });
                if (current) { cUse.disabled = true; }
                acts.appendChild(cUse);
                var testBtn = mkBtn(self.devBusy === d.id ? '测试中…' : '测试', '',
                    function () { self.pingDevice(d.id); });
                testBtn.disabled = self.devBusy === d.id;
                acts.appendChild(testBtn);
                acts.appendChild(mkBtn('移除', 'danger', function () {
                    self.devConfirm = d.id;
                    self.renderDeviceSheet();
                }));
                row.appendChild(acts);
                if (self.devConfirm === d.id) {
                    // 行内确认，替代 window.confirm：老平板上 confirm()
                    // 可能直接返回 false，表现出来就是“移除点了没反应”。
                    var confirmRow = el('div', 'device-confirm');
                    confirmRow.appendChild(el('span', 'ops-msg',
                        '从列表移除「' + self.devLabelFor(d.id) + '」？只取消登记，不影响那台电脑。'));
                    var yes = mkBtn('确认移除', 'danger', function () {
                        self.devConfirm = '';
                        self.removeDevice(d.id);
                    });
                    var no = mkBtn('取消', '', function () {
                        self.devConfirm = '';
                        self.renderDeviceSheet();
                    });
                    confirmRow.appendChild(yes);
                    confirmRow.appendChild(no);
                    row.appendChild(confirmRow);
                }
                box.appendChild(row);
                if (!current) {
                    // 点整张卡片 = 点“使用”。测试 / 移除按钮自己处理点击，
                    // 不触发切换；当前所在的这一行整行都没有反应。
                    row.classList.add('pick');
                    row.addEventListener('click', function (ev) {
                        if (ev && ev.target && ev.target.closest &&
                            ev.target.closest('button')) { return; }
                        if (self.devConfirm === d.id) { return; }
                        self.setDevice({ id: d.id, name: d.name || d.id });
                        self.closeSheets();
                    });
                }
            });

            if (!this.devices.length) {
                box.appendChild(el('p', 'hint',
                    '还没有添加 C 端。在下面填写另一台电脑的 IP 和端口即可。'));
            }
        },

        async testBFromSheet() {
            if (this.devBusy) { return; }
            this.devBusy = 'b';
            this.devConfirm = '';
            this.renderDeviceSheet();
            this.setDevStatus('正在测试 B 端…', false);
            try {
                var probe = await API.probe(6000, '');
                this.devBusy = '';
                this.devStatusById[''] = {
                    text: 'B 端正常' + ((probe.info && probe.info.version)
                        ? ' · v' + probe.info.version : ''),
                    bad: false,
                };
                this.setConnected(true, probe.info);
                this.setDevStatus('B 端正常' +
                    ((probe.info && probe.info.version) ? ' · v' + probe.info.version : ''), false);
            } catch (err) {
                this.devBusy = '';
                this.devStatusById[''] = { text: 'B 端不可用：' + err.message, bad: true };
                this.setConnected(false);
                this.setDevStatus('B 端不可用：' + err.message, true);
            }
            this.renderDeviceSheet();
        },

        async addDevice() {
            if (!this.el.devHost) { return; }
            var host = this.el.devHost.value.trim();
            var port = Number(this.el.devPort.value.trim() || 8071);
            var name = this.el.devName.value.trim();
            if (!host) {
                this.setDevStatus('请填写 C 端 IP 或主机名', true);
                return;
            }
            if (!this.connected) {
                this.setDevStatus('请先连接 B 端（设置里填写 B 的地址）', true);
                return;
            }
            this.el.devAddBtn.disabled = true;
            this.setDevStatus('正在通过 B 端连接 C 端…', false);
            try {
                var res = await API.addDevice(host, port, name);
                var dev = res.device;
                this.el.devHost.value = '';
                this.el.devName.value = '';
                this.devices = this.devices.filter(function (d) { return d.id !== dev.id; });
                this.devices.push({ id: dev.id, name: dev.name, host: dev.host, port: dev.port });
                await this.refreshDevices(true);
                this.setDevStatus('已添加 ' + this.devLabelFor(dev.id) + '（' + dev.id + '）', false);
                this.toast('已添加 ' + this.devLabelFor(dev.id));
                // Adding is a "connect this machine" action: switch to it now.
                this.setDevice({ id: dev.id, name: dev.name });
                this.closeSheets();
            } catch (err) {
                this.setDevStatus('添加失败：' + err.message, true);
            } finally {
                this.el.devAddBtn.disabled = false;
            }
        },

        async pingDevice(id) {
            if (this.devBusy) { return; }
            this.devBusy = id;
            this.devConfirm = '';
            var label = this.devLabelFor(id);
            this.setDevStatus('正在测试 ' + this.devLabelFor(id) + '…', false);
            this.renderDeviceSheet();
            try {
                var res = await API.pingDevice(id);
                var dev = res.device || {};
                this.devStatusById[id] = {
                    text: '测试正常' + (dev.version ? ' · v' + dev.version : ''),
                    bad: false,
                };
                this.setDevStatus('连接正常：' + this.devLabelFor(id) +
                    (dev.version ? ' · v' + dev.version : ''), false);
                this.devBusy = '';
                await this.refreshDevices(true);
                this.renderDeviceSheet();
            } catch (err) {
                this.devBusy = '';
                this.devStatusById[id] = { text: '测试失败：' + err.message, bad: true };
                this.setDevStatus('测试失败：' + err.message, true);
                this.renderDeviceSheet();
            }
        },

        async removeDevice(id) {
            var name = this.devLabelFor(id);
            try {
                this.setDevStatus('正在移除 ' + name + '…', false);
                await API.removeDevice(id);
                if (window.WH && WH.wsTransport) { WH.wsTransport.close(id); }
                if (this.devId() === id) {
                    this.setDevice({ id: '', name: 'B 端' }, true);
                    if (this.seg === 'b') { this.loadB(this.bPath); }
                }
                delete this.devStatusById[id];
                this.devConfirm = '';
                await this.refreshDevices(true);
                this.renderDeviceSheet();
                this.toast('已移除 ' + name);
            } catch (err) {
                this.devConfirm = '';
                this.renderDeviceSheet();
                this.setDevStatus('移除失败：' + err.message, true);
            }
        },

        // ------------------------------------------- open on the remote PC
        async openOnPc(entry) {
            if (this.seg !== 'b') {
                this.toast('只有远程电脑上的文件才能“在电脑上打开”', true);
                return;
            }
            var dev = this.devId();
            try {
                await API.openPath(entry.path, dev);
                this.toast('已在 ' + this.devLabelFor(dev) + '上打开：' + (entry.name || entry.path));
            } catch (err) {
                this.toast('打开失败：' + err.message, true);
            }
        },

        // ------------------------------------------ B <-> C transfer sheet
        transferEntry(entry) {
            var others = this.allRemoteDevices().filter(function (d) {
                return d.id !== App.devId();
            });
            if (!others.length) {
                this.toast('没有其他电脑可传；请先在设备里添加 C 端', true);
                return;
            }
            this.openSheet('transfer');
            this.xf = { entry: entry, fromId: this.devId(), toId: others[0].id, job: null, busy: false };
            this.stopXfPoll();
            this.el.xfFrom.textContent = '源：' + this.devLabel() + ' · ' + entry.path;
            this.el.xfMove.checked = false;
            this.el.xfDir.value = this.remotePaths[others[0].id] || '';
            if (!this.el.xfDir.value) {
                // No remembered folder: ask the target for its home directory.
                var self = this;
                var targetId = others[0].id;
                API.info(targetId).then(function (info) {
                    if (self.xf && self.xf.toId === targetId && !self.el.xfDir.value) {
                        self.el.xfDir.value = info.home || '';
                    }
                }).catch(function () { /* user can type a path */ });
            }
            this.el.xfProgress.hidden = true;
            this.el.xfBar.style.width = '0%';
            this.el.xfText.textContent = '';
            this.el.xfCancelBtn.hidden = true;
            this.el.xfStart.disabled = false;
            this.renderXfTargets();
        },

        renderXfTargets() {
            var box = this.el.xfTargets;
            if (!box || !this.xf) { return; }
            var self = this;
            box.innerHTML = '';
            var others = this.allRemoteDevices().filter(function (d) {
                return d.id !== self.xf.fromId;
            });
            others.forEach(function (d) {
                var b = el('button', 'device-row pick' + (d.id === self.xf.toId ? ' active' : ''), '');
                b.type = 'button';
                b.appendChild(el('span', 'device-badge' + (d.id ? ' c' : ''), d.id ? 'C' : 'B'));
                var main = el('div', 'device-row-main');
                main.appendChild(el('b', '', self.devLabelFor(d.id)));
                main.appendChild(el('small', '', d.id || 'B 端'));
                b.appendChild(main);
                b.addEventListener('click', function () {
                    self.xf.toId = d.id;
                    self.el.xfDir.value = self.remotePaths[d.id] || '';
                    self.renderXfTargets();
                });
                box.appendChild(b);
            });
        },

        async startTransfer() {
            var xf = this.xf;
            if (!xf || xf.busy) { return; }
            var dir = this.el.xfDir.value.trim();
            if (!dir) {
                this.toast('请填写目标电脑上的目标文件夹', true);
                return;
            }
            xf.busy = true;
            this.el.xfStart.disabled = true;
            this.el.xfProgress.hidden = false;
            this.el.xfBar.style.width = '0%';
            this.el.xfText.textContent = '正在提交…';
            try {
                var payload = {
                    from: xf.fromId ? 'c' : 'b',
                    fromId: xf.fromId,
                    to: xf.toId ? 'c' : 'b',
                    toId: xf.toId,
                    paths: [xf.entry.path],
                    toDir: dir,
                    move: !!this.el.xfMove.checked,
                };
                var res = await API.transfer(payload);
                xf.job = res.job;
                this.el.xfCancelBtn.hidden = false;
                this.pollTransfer();
            } catch (err) {
                xf.busy = false;
                this.el.xfStart.disabled = false;
                this.el.xfText.textContent = '提交失败：' + err.message;
                this.toast('传输失败：' + err.message, true);
            }
        },

        pollTransfer() {
            var xf = this.xf;
            if (!xf || !xf.job) { return; }
            var self = this;
            var jid = xf.job.id;
            this.stopXfPoll();
            this.xfPoll = setInterval(async function () {
                try {
                    var res = await API.transferStatus(jid);
                    var job = res.job || {};
                    if (self.xf !== xf) { self.stopXfPoll(); return; }
                    var total = job.totalFiles || 0;
                    var done = job.doneFiles || 0;
                    var pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
                    self.el.xfBar.style.width = pct + '%';
                    self.el.xfText.textContent = (job.current ? job.current + ' · ' : '') +
                        done + ' / ' + (total || '?') + ' 个文件 · ' + fmtSize(job.bytes || 0) +
                        (job.failed ? ' · ' + job.failed + ' 个失败' : '');
                    if (job.state !== 'queued' && job.state !== 'running') {
                        self.stopXfPoll();
                        xf.busy = false;
                        self.el.xfStart.disabled = false;
                        self.el.xfCancelBtn.hidden = true;
                        var targetName = xf.toId ? self.devLabelFor(xf.toId) : 'B 端';
                        if (job.state === 'done') {
                            var msg = '已传输 ' + done + ' 个文件到 ' + targetName;
                            if (job.failed) { msg += '（' + job.failed + ' 个失败）'; }
                            self.el.xfText.textContent = msg;
                            self.toast(msg, !!job.failed);
                        } else if (job.state === 'cancelled') {
                            self.el.xfText.textContent = '已取消';
                            self.toast('已取消传输');
                        } else {
                            self.el.xfText.textContent = '传输失败：' + (job.error || '未知错误');
                            self.toast('传输失败：' + (job.error || '未知错误'), true);
                        }
                        self.refresh();
                    }
                } catch (err) {
                    self.el.xfText.textContent = '读取进度失败：' + err.message;
                }
            }, 700);
        },

        stopXfPoll() {
            if (this.xfPoll) { clearInterval(this.xfPoll); this.xfPoll = 0; }
        },

        cancelTransfer() {
            var xf = this.xf;
            if (!xf || !xf.job) { return; }
            var self = this;
            API.transferCancel(xf.job.id).then(function () {
                self.el.xfText.textContent = '正在取消…';
            }).catch(function (err) {
                self.toast('取消失败：' + err.message, true);
            });
        },

        // -------------------------------------------------------------- sheets
        openSheet(name) {
            var self = this;
            this.closeSheets();
            this.el.sheetBackdrop.classList.add('open');
            document.body.classList.add('sheet-open');
            var sheet = name === 'action' ? this.el.actionSheet
                : name === 'settings' ? this.el.settingsSheet
                : name === 'clipboard' ? this.el.clipboardSheet
                : name === 'device' ? this.el.deviceSheet
                : name === 'transfer' ? this.el.transferSheet : null;
            if (!sheet) { return; }
            sheet.classList.add('open');
            this._sheet = name;
            this.el.sheetBackdrop.onclick = function () { self.closeSheets(); };
        },

        closeSheets() {
            this.el.sheetBackdrop.classList.remove('open');
            document.body.classList.remove('sheet-open');
            this.el.actionSheet.classList.remove('open');
            this.el.settingsSheet.classList.remove('open');
            this.el.clipboardSheet.classList.remove('open');
            if (this.el.deviceSheet) { this.el.deviceSheet.classList.remove('open'); }
            if (this.el.transferSheet) { this.el.transferSheet.classList.remove('open'); }
            this._actionKey = '';
            if (this._sheet === 'clipboard') { this.clipOpen = false; this.stopClipPoll(); }
            if (this._sheet === 'transfer') { this.stopXfPoll(); this.xf = null; }
            this._sheet = '';
        },

        openSettings() {
            // The gear toggles: tapping it again collapses the sheet, which is
            // the explicit "收起" the user asked for.
            if (this.el.settingsSheet.classList.contains('open')) {
                this.closeSheets();
                return;
            }
            this.el.setHost.value = localStorage.getItem(HOST_KEY) || '';
            this.el.setPort.value = localStorage.getItem(PORT_KEY) || '8070';
            if (this.el.setPreviewMax) { this.el.setPreviewMax.value = this.previewLimitMB(); }
            if (this.el.setSearchDepth) { this.el.setSearchDepth.value = this.searchDepth(); }
            this.setStatus(this.connected ? '已连接' : '未连接', false);
            this.el.infoServer.textContent = this.connected && API.serverInfo
                ? (API.serverInfo.hostname + ' · ' + API.serverInfo.version) : '未连接';
            this.el.infoVersion.textContent = API.serverInfo ? 'FileBridge ' + API.serverInfo.version : '—';
            this.updateStorage();
            this.openSheet('settings');
        },

        // -------------------------------------------------------------- prompt
        promptInput(title, value) {
            var self = this;
            this.el.inputTitle.textContent = title;
            this.el.inputValue.value = value || '';
            // Resolve any dialog left over from a previous gesture; otherwise
            // its promise never settles and the awaiting caller hangs forever.
            this.closePrompt(null);
            this.el.inputModal.classList.add('open');
            this.el.inputModal.setAttribute('aria-hidden', 'false');
            document.body.classList.add('modal-open');
            return new Promise(function (resolve) {
                self.promptResolve = resolve;
                // Focus after the dialog is actually painted. On device A the
                // keyboard only rises if focus happens in a later frame.
                self._focusInput();
            });
        },

        _focusInput() {
            var self = this;
            var tryFocus = function () {
                if (!self.el.inputModal.classList.contains('open')) { return; }
                var input = self.el.inputValue;
                try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
                try { input.setSelectionRange(0, input.value.length); } catch (e) { /* ignore */ }
            };
            if (window.requestAnimationFrame) {
                requestAnimationFrame(function () { requestAnimationFrame(tryFocus); });
            } else {
                setTimeout(tryFocus, 60);
            }
            setTimeout(tryFocus, 220);
        },

        closePrompt(value) {
            this.el.inputModal.classList.remove('open');
            this.el.inputModal.setAttribute('aria-hidden', 'true');
            document.body.classList.remove('modal-open');
            try { this.el.inputValue.blur(); } catch (e) { /* ignore */ }
            var resolve = this.promptResolve;
            this.promptResolve = null;
            if (resolve) { resolve(value); }
        },

        confirmDialog(title, text, okLabel) {
            var self = this;
            this.el.confirmTitle.textContent = title || '确认操作';
            this.el.confirmText.textContent = text || '';
            this.el.confirmOk.textContent = okLabel || '确定';
            this.closeConfirm(false);
            this.el.confirmModal.classList.add('open');
            this.el.confirmModal.setAttribute('aria-hidden', 'false');
            document.body.classList.add('modal-open');
            return new Promise(function (resolve) {
                self.confirmResolve = resolve;
            });
        },

        closeConfirm(value) {
            this.el.confirmModal.classList.remove('open');
            this.el.confirmModal.setAttribute('aria-hidden', 'true');
            document.body.classList.remove('modal-open');
            var resolve = this.confirmResolve;
            this.confirmResolve = null;
            if (resolve) { resolve(!!value); }
        },

        // ------------------------------------------------------------- search
        _searchBaseKey() {
            var base = '';
            if (this.seg === 'b') { base = this.bPath || ''; }
            else if (this.seg === 'local') { base = this.localParent || DB.ROOT; }
            else if (this.seg === 'path') { base = this.devPath || ''; }
            return this.seg + '|' + base + '|' + this.search + '|' + this.searchDepth();
        },

        /** Called after a folder load: keep an open search in sync with it. */
        _afterEntriesChanged() {
            if (!this.search) { return; }
            this.searchResults = null;
            this._searchKeyDone = '';
            this._searchSeq += 1;
            this._searching = false;
            this.runDeepSearch();
        },

        /**
         * Run the query from the current folder down to the configured depth.
         * Local files are scanned in one IndexedDB read (DB.searchDeep); B/C
         * use the server's /api/search endpoint, with a recursive /api/list
         * fallback for an older server. The device-path tab falls back to
         * walking the directory index through DevFS.list.
         */
        async runDeepSearch() {
            var q = this.search;
            this._searchSeq += 1;
            var seq = this._searchSeq;
            var depth = this.searchDepth();
            var key = this._searchBaseKey();
            if (!q || depth <= 0) {
                this.searchResults = null;
                this._searching = false;
                this._searchKeyDone = key;
                this.renderList();
                return;
            }
            this._searching = true;
            this.searchResults = null;
            // Instant feedback: matching rows of the current folder first.
            this.renderList();
            var results = null;
            try {
                if (this.seg === 'local') {
                    results = await DB.searchDeep(q, this.localParent || DB.ROOT, depth);
                } else if (this.seg === 'b') {
                    if (!this.connected) {
                        results = [];
                    } else {
                        var dev = this.devId();
                        try {
                            var res = await API.search(this.bPath || '', q, depth, dev);
                            results = (res && res.entries) || [];
                        } catch (e) {
                            if (e && e.status === 404) {
                                results = await this._deepSearchRemote(q, depth, dev);
                            } else { throw e; }
                        }
                    }
                } else {
                    results = await this._deepSearchPath(q, depth);
                }
            } catch (err) {
                if (seq !== this._searchSeq) { return; }
                this.searchResults = null;
                this._searching = false;
                this._searchKeyDone = key;
                this.renderList();
                this.toast('深层搜索失败：' + ((err && err.message) || String(err)), true);
                return;
            }
            if (seq !== this._searchSeq || q !== this.search) { return; }
            this.searchResults = results || [];
            this._searching = false;
            this._searchKeyDone = key;
            this.renderList();
            if (this.selectMode && this.el.selectBar) { this.updateSelectBar(); }
        },

        /** Fallback for older B/C servers: breadth-first /api/list walk. */
        async _deepSearchRemote(q, depth, dev) {
            var ql = q.toLowerCase();
            var out = [];
            var self = this;
            var base = this.bPath || '';
            var scanned = 0;
            async function walk(dir, level, label) {
                var data = await API.list(dir, dev);
                var kids = (data && data.entries) || [];
                for (var i = 0; i < kids.length; i++) {
                    var e = kids[i];
                    if (String(e.name || '').toLowerCase().indexOf(ql) !== -1) {
                        var hit = {};
                        for (var k in e) { if (Object.prototype.hasOwnProperty.call(e, k)) { hit[k] = e[k]; } }
                        hit.searchParent = label || (dir || '');
                        out.push(hit);
                        if (out.length >= 500) { return true; }
                    }
                    // Never descend from the drive list (would scan a whole
                    // disk); at a real folder walk child folders only.
                    if ((e.type === 'folder' || e.type === 'dir') && level < depth && dir) {
                        scanned += 1;
                        if (scanned % 20 === 0) {
                            await new Promise(function (r) { setTimeout(r, 0); });
                        }
                        var stop = await walk(e.path, level + 1,
                            label ? (label.replace(/[\\/]+$/, '') + '\\' + e.name) : e.name);
                        if (stop) { return true; }
                    }
                }
                return false;
            }
            await walk(base, 0, '');
            void self;
            return out;
        },

        /** Deep search on the read-only device-path tab (Chrome directory index). */
        async _deepSearchPath(q, depth) {
            var ql = q.toLowerCase();
            var out = [];
            var base = this.devPath || '';
            var scanned = 0;
            async function walk(dir, level, label) {
                var data = await WH.DevFS.list(dir);
                var kids = (data && data.entries) || [];
                if (data && data.isRoot) { kids = (data.quick || []).slice(); }
                for (var i = 0; i < kids.length; i++) {
                    var e = kids[i];
                    if (String(e.name || '').toLowerCase().indexOf(ql) !== -1) {
                        var hit = {};
                        for (var k in e) { if (Object.prototype.hasOwnProperty.call(e, k)) { hit[k] = e[k]; } }
                        hit.searchParent = label || (dir || '');
                        out.push(hit);
                        if (out.length >= 500) { return true; }
                    }
                    if (e.type === 'folder' && level < depth && dir) {
                        scanned += 1;
                        if (scanned % 10 === 0) {
                            await new Promise(function (r) { setTimeout(r, 0); });
                        }
                        var stop = await walk(e.path, level + 1,
                            label ? (label + '/' + e.name) : e.name);
                        if (stop) { return true; }
                    }
                }
                return false;
            }
            await walk(base, 0, '');
            return out;
        },

        _resetSearchState() {
            this.searchResults = null;
            this._searching = false;
            this._searchKeyDone = '';
            this._searchSeq += 1;
            if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = 0; }
        },

        toggleSearch(show) {
            if (show === undefined) { show = this.el.searchRow.hidden; }
            this.el.searchRow.hidden = !show;
            if (show) {
                this.el.searchInput.focus();
            } else {
                this.el.searchInput.value = '';
                this.search = '';
                this._resetSearchState();
                this.renderList();
            }
        },

        // ------------------------------------------------------------ progress
        showProgress(title, name) {
            this.el.progressOverlay.hidden = false;
            this.el.progressTitle.textContent = title || '正在传输…';
            this.el.progressBar.style.width = '0%';
            this.el.progressText.textContent = name || '';
        },

        updateProgress(loaded, total) {
            var pct = total ? Math.min(100, Math.round(loaded / total * 100)) : 0;
            this.el.progressBar.style.width = pct + '%';
            this.el.progressText.textContent = fmtSize(loaded) + (total ? ' / ' + fmtSize(total) + '  ·  ' + pct + '%' : '');
        },

        hideProgress() {
            this.el.progressOverlay.hidden = true;
        },

        updateStorage() {
            // Scanning every IndexedDB node + navigator.storage.estimate() on
            // each save/import was a visible hiccup. Coalesce bursts and update
            // the info line shortly after the UI work settles.
            var self = this;
            if (this._storageTimer) { clearTimeout(this._storageTimer); }
            this._storageTimer = setTimeout(function () {
                self._storageTimer = 0;
                self._updateStorageNow();
            }, 350);
        },

        async _updateStorageNow() {
            try {
                var usage = await DB.usage();
                var text = fmtSize(usage.bytes) + ' · ' + usage.files + ' 个文件';
                if (navigator.storage && navigator.storage.estimate) {
                    var est = await navigator.storage.estimate();
                    if (est && est.quota) {
                        text += ' / 配额 ' + fmtSize(est.quota);
                    }
                }
                this.el.infoStorage.textContent = text;
            } catch (err) {
                this.el.infoStorage.textContent = '—';
            }
        },

        toast(text, bad) {
            var el = this.el.toast;
            el.textContent = text;
            el.className = 'toast show' + (bad ? ' bad' : '');
            clearTimeout(this._toastTimer);
            var self = this;
            this._toastTimer = setTimeout(function () {
                el.classList.remove('show');
            }, 2400);
        },
    };

    WH.UI = App;
    document.addEventListener('DOMContentLoaded', function () {
        App.init();
    });
})();
