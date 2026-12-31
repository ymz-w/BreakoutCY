/*
 * WebHeadless A-side bootstrap: wire WebSocket <-> canvas <-> UI.
 */
(function () {
    'use strict';

    var WH = window.WH;
    var net = WH.Net;
    var view = new WH.View(document.getElementById('screen'), net);
    var ui = new WH.UI(net, view);
    var pages = new WH.Pages(net, ui);
    ui.pages = pages;
    var audio = new WH.AudioPlayer(net, ui);
    ui.audio = audio;
    // Browser downloads/uploads are saved to / picked from the same
    // IndexedDB ("filebridge") that FileBridge uses.
    var files = new WH.Files(net, WH.DB, ui);
    var tools = new WH.Tools(net, ui);
    ui.tools = tools;

    // Expose the live instances so tooling (and console poking during
    // development) can drive the UI without reaching into closures.
    WH.app = {
        net: net, view: view, ui: ui, files: files, tools: tools,
        pages: pages, audio: audio,
    };

    ui.onConnect = function (url) {
        net.connect(url);
    };

    ui.onReconnect = function () {
        if (!net.url) {
            ui.showConnect('');
            return;
        }
        ui.closeSheets();
        ui.showLoading(true, '正在重新连接…');
        var url = net.url;
        net.disconnect(true);
        net.connect(url);
    };

    ui.onDisconnect = function () {
        ui.closeSheets();
        net.disconnect();
        ui.showConnect('');
    };

    ui.onNavigate = function () {
        ui.closeSheets();
    };

    net.on('connecting', function () {
        ui.onConnecting();
    });

    net.on('open', function () {
        ui.onOpen();
    });

    net.on('json', function (msg) {
        if (!msg || !msg.t) { return; }
        if (msg.t === 'hello') {
            ui.onHello(msg);
        } else if (msg.t === 'state') {
            ui.onState(msg);
        } else if (msg.t === 'toast') {
            ui.toast(msg.message || '');
            ui.hideLoadingSoon();
        } else if (msg.t === 'error') {
            ui.onNetError(msg.message || '操作失败');
            ui.hideLoadingSoon();
            ui.setBusy(false);
        }
        // pong is intentionally ignored
    });

    net.on('frame', function (buffer) {
        view.setFrame(buffer);
    });

    net.on('close', function () {
        ui.onClose(!!net.manual);
    });

    net.on('reconnecting', function (attempt) {
        ui.onReconnecting(attempt);
    });

    net.on('exhausted', function () {
        ui.onExhausted();
    });

    net.on('error', function (message) {
        ui.onNetError(message);
    });

    view.onFrame = function () {
        ui.hideLoadingSoon();
    };

    function query(name) {
        try {
            var params = new URLSearchParams(location.search);
            return params.get(name) || '';
        } catch (e) {
            return '';
        }
    }

    function boot() {
        var host = query('host');
        var port = query('port');
        var path = query('path');
        if (host) {
            try {
                localStorage.setItem('wh.host', host);
                if (port) { localStorage.setItem('wh.port', port); }
                if (path) { localStorage.setItem('wh.path', path); }
            } catch (e) { /* ignore */ }
            ui.el.connHost.value = host;
            if (port) { ui.el.connPort.value = port; }
            if (path) { ui.el.connPath.value = path; }
        }

        var savedHost = '';
        try { savedHost = localStorage.getItem('wh.host') || ''; } catch (e) { /* ignore */ }
        if (host) { savedHost = host; }

        if (savedHost) {
            var savedPort = ui.el.connPort.value || '8090';
            var savedPath = ui.el.connPath.value || '/';
            ui.hideConnect();
            ui.onConnecting();
            net.connect(WH.buildWsUrl(savedHost, savedPort, savedPath, WH.deviceId()));
        } else {
            ui.showConnect('');
            ui.showLoading(false);
        }
    }

    // Let the first paint happen before connecting.
    setTimeout(boot, 60);
})();
