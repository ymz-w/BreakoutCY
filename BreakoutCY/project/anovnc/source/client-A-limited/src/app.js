/*
 * AnoVNC limited build - A-side application.
 *
 * - no noVNC UI / sidebar: only the RFB core client is bundled.
 * - view-only, shared, local scaling, default quality/compression.
 * - startup probe of the saved host, manual probe, and one 1..100 LAN sweep
 *   that tries 6080 / 6081 / 6082 and stops at the first usable IP.
 * - password prompt (full credential layer, never covered) and auto-reconnect.
 */
(function () {
    'use strict';

    var PORTS = [6080, 6081, 6082];
    var WS_PATH = 'websockify';
    var HOST_KEY = 'host';
    var PORT_KEY = 'port';
    var PORTS_KEY = 'anvnc-limited.ports';
    var PASSWORD_KEY = 'anvnc-limited.password.v1';
    var USERNAME_KEY = 'anvnc-limited.username.v1';
    var DEFAULT_PASSWORD = '177404';

    // Optional query overrides for slow links / automated tests, e.g.
    // index.html?probe_timeout=8000&scan_timeout=2000&scan_batch=4
    function queryInt(name, fallback, min, max) {
        var m = new RegExp('[?&]' + name + '=([^&#]+)').exec(window.location.href);
        if (!m) { return fallback; }
        var n = parseInt(decodeURIComponent(m[1]), 10);
        if (!isFinite(n) || n < min || n > max) { return fallback; }
        return n;
    }

    var PROBE_TIMEOUT = queryInt('probe_timeout', 3000, 100, 15000);
    var PROBE_HOLD = 450;       // keep the socket open briefly after handshake
    var SCAN_TIMEOUT = queryInt('scan_timeout', 3000, 100, 15000);
    var SCAN_BATCH = queryInt('scan_batch', 4, 1, 10);
    var SCAN_FIRST = 1;
    var SCAN_LAST = 100;
    var RECONNECT_DELAY = 3000;
    var PRECONNECT_RETRIES = 3;

    var ui = {};
    var savedHost = '';
    var savedPorts = PORTS.slice();
    var probing = false;
    var scanning = false;
    var scanAbort = false;
    var scanPrefix = '';
    var scanPump = null;

    var rfb = null;
    var session = 0;
    var currentHost = '';
    var currentPort = 0;
    var wantConnected = false;
    var everConnected = false;
    var preconnectTries = 0;
    var reconnectAttempt = 0;
    var reconnectTimer = 0;
    var authRetryTimer = 0;
    // Credential flow.  Every new RFB connection first tries the automatic
    // candidates (last working password, default 177404, user-saved
    // password; duplicates removed).  Only after all of them fail does the
    // password dialog appear.
    var autoQueue = [];
    var autoIndex = 0;
    var autoInFlight = null;
    var authMode = 'auto';          // 'auto' | 'manual'
    var authReason = '';
    var manualPromptError = '';
    var manualSubmitted = false;
    var pendingManualPassword = '';
    var pendingManualUsername = '';
    var manualNeedsUsername = false;
    var savedPassword = '';         // entered by the user, persisted
    var lastWorkingPassword = '';
    var username = '';
    var passwordHost = '';

    function $(id) { return document.getElementById(id); }

    function storageGet(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }

    function storageSet(key, value) {
        try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }

    function loadSavedCredentials() {
        var saved = storageGet(PASSWORD_KEY);
        if (typeof saved === 'string') { savedPassword = saved; }
        var user = storageGet(USERNAME_KEY);
        if (typeof user === 'string') { username = user; }
    }

    function saveUserPassword(pwd, uname) {
        if (typeof pwd === 'string' && pwd.length) {
            savedPassword = pwd;
            storageSet(PASSWORD_KEY, pwd);
        }
        if (typeof uname === 'string' && uname.length) {
            username = uname;
            storageSet(USERNAME_KEY, uname);
        }
    }

    // `first` is the password that worked last (used first on a reconnect);
    // the default password and the user-saved password are each tried once.
    function buildAutoQueue(first) {
        var out = [];
        function add(pwd) {
            if (typeof pwd !== 'string' || !pwd.length) { return; }
            if (out.indexOf(pwd) === -1) { out.push(pwd); }
        }
        add(first);
        add(DEFAULT_PASSWORD);
        add(savedPassword);
        return out;
    }

    function isIPv4(text) {
        var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(text || '').trim());
        if (!m) { return false; }
        for (var i = 1; i <= 4; i++) {
            var n = parseInt(m[i], 10);
            if (!(n >= 0 && n <= 255)) { return false; }
        }
        return true;
    }

    function prefixOf(ip) {
        var parts = String(ip).trim().split('.');
        if (parts.length !== 4) { return ''; }
        return parts[0] + '.' + parts[1] + '.' + parts[2];
    }

    function isUsableLocal(ip) {
        if (!isIPv4(ip)) { return false; }
        if (/^127\./.test(ip) || /^0\./.test(ip) || /^169\.254\./.test(ip)) { return false; }
        return true;
    }

    function wsUrl(host, port) {
        var scheme = (window.location.protocol === 'https:') ? 'wss' : 'ws';
        return scheme + '://' + host + ':' + port + '/' + WS_PATH;
    }

    function loadPorts() {
        var raw = storageGet(PORTS_KEY);
        var list = [];
        if (raw) {
            try {
                var parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    for (var i = 0; i < parsed.length; i++) {
                        var n = parseInt(parsed[i], 10);
                        if (n > 0 && n < 65536 && list.indexOf(n) === -1) { list.push(n); }
                    }
                }
            } catch (e) { /* ignore broken storage */ }
        }
        if (!list.length) { list = PORTS.slice(); }
        list.sort(function (a, b) { return a - b; });
        return list;
    }

    function hideNotice() { ui.notice.hidden = true; ui.notice.textContent = ''; }

    function showNotice(text) {
        ui.notice.textContent = text;
        ui.notice.hidden = false;
    }

    function hideResult() {
        ui.result.hidden = true;
        ui.access.innerHTML = '';
        ui.resultHost.textContent = '';
    }

    function showResult(host, ports, message) {
        ui.result.hidden = false;
        ui.resultHost.textContent = host;
        ui.access.innerHTML = '';
        for (var i = 0; i < ports.length; i++) {
            (function (port) {
                var b = document.createElement('button');
                b.type = 'button';
                b.className = 'access-btn';
                b.textContent = '访问 ' + host + ':' + port;
                b.addEventListener('click', function () { connect(host, port); });
                ui.access.appendChild(b);
            })(ports[i]);
        }
        if (message) { showNotice(message); } else { hideNotice(); }
    }

    function updateButtons() {
        var busy = probing || scanning;
        ui.useIp.disabled = busy;
        ui.scan.disabled = busy;
        ui.hostInput.disabled = busy;
        ui.cancelScan.hidden = !scanning;
    }

    function persist(host, ports) {
        savedHost = host;
        savedPorts = ports.slice().sort(function (a, b) { return a - b; });
        storageSet(HOST_KEY, host);
        storageSet(PORT_KEY, String(savedPorts[0] || ''));
        storageSet(PORTS_KEY, JSON.stringify(savedPorts));
        ui.hostInput.value = host;
    }

    // ---- WebSocket probing --------------------------------------------
    // A plain WebSocket handshake is the only channel that works from a
    // file:// page to a private IP (see AB架构说明.md). It also avoids the
    // VNC password dialog: only an explicit "访问" starts RFB.
    function probePort(host, port, timeout, onOpen) {
        return new Promise(function (resolve) {
            var limit = timeout || PROBE_TIMEOUT;
            var ws;
            try {
                ws = new WebSocket(wsUrl(host, port));
            } catch (e) {
                resolve(false);
                return;
            }
            var settled = false;
            var timer = 0;
            var hold = 0;

            function done(ok) {
                if (settled) { return; }
                settled = true;
                clearTimeout(timer);
                clearTimeout(hold);
                try { ws.close(); } catch (e) { /* ignore */ }
                resolve(ok);
            }

            timer = setTimeout(function () { done(false); }, limit);
            ws.onopen = function () {
                if (onOpen) { onOpen(port); }
                hold = setTimeout(function () { done(true); }, PROBE_HOLD);
            };
            ws.onerror = function () { done(false); };
            ws.onclose = function () { done(false); };
        });
    }

    function probeHost(host, ports, timeout, onOpen) {
        return Promise.all(ports.map(function (port) {
            return probePort(host, port, timeout, onOpen)
                .then(function (ok) { return ok ? port : 0; });
        })).then(function (list) {
            return list.filter(function (p) { return p > 0; })
                       .sort(function (a, b) { return a - b; });
        });
    }

    // ---- local network discovery --------------------------------------
    function detectLocalIPv4() {
        return new Promise(function (resolve) {
            var RTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
            if (!RTC) { resolve(''); return; }
            var pc = null;
            var done = false;
            var found = '';

            function finish() {
                if (done) { return; }
                done = true;
                try { if (pc) { pc.close(); } } catch (e) { /* ignore */ }
                resolve(found);
            }

            try {
                pc = new RTC({ iceServers: [] });
            } catch (e) {
                resolve('');
                return;
            }

            pc.onicecandidate = function (ev) {
                if (!ev || !ev.candidate) { finish(); return; }
                var text = ev.candidate.candidate || '';
                var m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text);
                if (m && isUsableLocal(m[1]) && !found) { found = m[1]; }
            };

            try {
                pc.createDataChannel('anvnc');
                pc.createOffer().then(function (offer) {
                    return pc.setLocalDescription(offer);
                }).catch(finish);
            } catch (e) {
                finish();
                return;
            }
            setTimeout(finish, 1000);
        });
    }

    function choosePrefix() {
        var typed = ui.hostInput.value.trim();
        if (isIPv4(typed)) { return Promise.resolve(prefixOf(typed)); }
        return detectLocalIPv4().then(function (local) {
            if (local) { return prefixOf(local); }
            if (isIPv4(savedHost)) { return prefixOf(savedHost); }
            return '192.168.40';
        });
    }

    // ---- saved host startup probe -------------------------------------
    function checkSaved(host, ports) {
        if (probing || scanning) { return; }
        probing = true;
        updateButtons();
        showNotice('正在检查上次使用的地址 ' + host + ' …');
        probeHost(host, ports).then(function (open) {
            probing = false;
            updateButtons();
            if (!open.length) {
                showNotice('上次使用的地址 ' + host + ' 当前没有响应。' +
                           '可以重新输入 IP，或点“尝试自动寻找”。');
                return;
            }
            persist(host, open);
            showResult(host, open);
        }).catch(function () {
            probing = false;
            updateButtons();
            showNotice('检查上次地址时出错，请手动输入 IP 或重新扫描。');
        });
    }

    function manualProbe() {
        if (probing || scanning) { return; }
        var host = ui.hostInput.value.trim();
        if (!isIPv4(host)) {
            showNotice('请输入完整的 IPv4 地址，例如 192.168.40.10。');
            return;
        }
        probing = true;
        updateButtons();
        showNotice('正在检查 ' + host + ' 的 6080 / 6081 / 6082 …');
        probeHost(host, PORTS).then(function (open) {
            probing = false;
            updateButtons();
            if (!open.length) {
                hideResult();
                showNotice(host + ' 的 6080 / 6081 / 6082 都没有响应。');
                return;
            }
            persist(host, open);
            showResult(host, open);
        }).catch(function () {
            probing = false;
            updateButtons();
            showNotice('检查 ' + host + ' 时出错，请稍后重试。');
        });
    }

    // ---- 1..100 scan ---------------------------------------------------
    function updateProgress(done, from, to) {
        var text = '正在扫描 ' + scanPrefix + '.' + from + ' – ' +
                   scanPrefix + '.' + to + '（' + done + ' / 100）';
        ui.progressText.textContent = text;
        ui.bar.style.width = Math.max(0, Math.min(100, done)) + '%';
    }

    function finishScan(found) {
        scanning = false;
        scanPump = null;
        updateButtons();
        ui.progress.hidden = true;
        ui.bar.style.width = '0%';
        if (found) {
            persist(found.host, found.ports);
            ui.hostInput.value = found.host;
            showResult(found.host, found.ports);
        } else if (scanAbort) {
            showNotice('已停止扫描。');
        } else {
            showNotice('在 ' + scanPrefix + '.1 – ' + scanPrefix + '.100 中' +
                       '没有找到可用的 VNC 服务。');
        }
        scanAbort = false;
    }

    function startScan() {
        if (scanning || probing) { return; }
        scanning = true;
        scanAbort = false;
        updateButtons();
        ui.progress.hidden = false;
        ui.progressText.textContent = '正在获取本机网段…';
        ui.bar.style.width = '0%';
        hideNotice();

        choosePrefix().then(function (prefix) {
            if (!scanning) { return; }
            scanPrefix = prefix;

            var next = SCAN_FIRST;
            var active = 0;
            var found = null;
            var holdLaunch = false;

            function octet(host) {
                var parts = host.split('.');
                return parseInt(parts[parts.length - 1], 10) || 0;
            }

            function remember(result) {
                if (!result.ports.length) { return; }
                if (!found || octet(result.host) < octet(found.host)) {
                    found = result;
                }
            }

            function pump() {
                if (!scanning) { return; }

                // Never launch a new IP after a host has been found: only
                // the probes that were already in flight may finish.
                // Likewise stop launching as soon as any port opens, until
                // that candidate is confirmed or rejected.
                if (!found && !scanAbort && !holdLaunch) {
                    while (active < SCAN_BATCH && next <= SCAN_LAST) {
                        var host = prefix + '.' + next;
                        next++;
                        active++;
                        updateProgress(Math.min(next - 1, SCAN_LAST),
                                       Math.max(SCAN_FIRST, next - SCAN_BATCH),
                                       Math.min(next - 1, SCAN_LAST));
                        (function (h) {
                            probeHost(h, PORTS, SCAN_TIMEOUT, function () {
                                holdLaunch = true;
                            }).then(function (ports) {
                                active--;
                                if (!scanning) { return; }
                                remember({ host: h, ports: ports });
                                pump();
                            }).catch(function () {
                                active--;
                                if (!scanning) { return; }
                                pump();
                            });
                        })(host);
                    }
                }

                if (active === 0) {
                    if (found || scanAbort || next > SCAN_LAST) {
                        finishScan(found);
                    } else if (holdLaunch) {
                        // All open candidates were rejected; continue.
                        holdLaunch = false;
                        pump();
                    }
                }
            }

            scanPump = pump;
            pump();
        }).catch(function () {
            if (!scanning) { return; }
            finishScan(null);
        });
    }

    // ---- RFB session ---------------------------------------------------
    function showCred(show) {
        ui.cred.hidden = !show;
        if (!show) {
            ui.password.blur();
            ui.username.blur();
        }
    }

    function showCredError(text) {
        if (!text) {
            ui.credErr.hidden = true;
            ui.credErr.textContent = '';
            return;
        }
        ui.credErr.textContent = text;
        ui.credErr.hidden = false;
    }

    function showReconnect(show, text) {
        ui.reconnect.hidden = !show;
        if (text) { ui.reconnectText.textContent = text; }
    }

    function showViewer() {
        ui.setup.hidden = true;
        ui.viewer.hidden = false;
    }

    function showSetup() {
        ui.viewer.hidden = true;
        ui.setup.hidden = false;
    }

    function cleanupSession() {
        clearTimeout(authRetryTimer);
        authRetryTimer = 0;
        autoInFlight = null;
        manualSubmitted = false;
        if (rfb) {
            try { rfb.disconnect(); } catch (e) { /* ignore */ }
            rfb = null;
        }
        if (ui.screen) { ui.screen.innerHTML = ''; }
    }

    function scheduleAuthRetry(delay) {
        clearTimeout(authRetryTimer);
        authRetryTimer = setTimeout(function () {
            authRetryTimer = 0;
            if (!wantConnected) { return; }
            startSession();
        }, delay);
    }

    function startSession() {
        var token = ++session;
        cleanupSession();
        showCred(false);
        showCredError('');
        showReconnect(false);

        var options = { shared: true };

        try {
            rfb = new window.AnoRFB(ui.screen, wsUrl(currentHost, currentPort), options);
        } catch (e) {
            rfb = null;
            if (!window.AnoRFB) {
                showSetupWithNotice('noVNC 客户端没有加载成功，请确认 app/rfb.bundle.js 存在。');
                return;
            }
            if (wantConnected) {
                preconnectTries++;
                if (everConnected) {
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (preconnectTries <= PRECONNECT_RETRIES) {
                    scheduleReconnect(1200);
                } else {
                    showSetupWithNotice('无法创建 VNC 连接：' + (e && e.message ? e.message : e));
                }
            }
            return;
        }

        // Locked-down profile (no UI to change any of these).
        rfb.viewOnly = true;
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.clipViewport = false;
        rfb.qualityLevel = 6;
        rfb.compressionLevel = 2;
        rfb.background = '#05070a';
        rfb.showDotCursor = false;

        rfb.addEventListener('connect', function () {
            if (token !== session) { return; }
            everConnected = true;
            preconnectTries = 0;
            reconnectAttempt = 0;
            authReason = '';
            if (autoInFlight !== null) {
                lastWorkingPassword = autoInFlight;
                autoInFlight = null;
            }
            if (manualSubmitted) {
                manualSubmitted = false;
                lastWorkingPassword = pendingManualPassword;
                saveUserPassword(pendingManualPassword,
                                 manualNeedsUsername ? pendingManualUsername : '');
            }
            authMode = 'auto';
            autoIndex = autoQueue.length;
            manualPromptError = '';
            showCred(false);
            showCredError('');
            showReconnect(false);
        });

        rfb.addEventListener('credentialsrequired', function (ev) {
            if (token !== session) { return; }
            var types = (ev.detail && ev.detail.types) || [];
            var needsUsername = types.indexOf('username') !== -1;
            ui.userWrap.hidden = !needsUsername;
            ui.username.value = username || '';

            // Automatic login only covers password-only VNC authentication.
            // If a username is also required we cannot guess it, so prompt.
            if (!needsUsername && authMode === 'auto' && autoIndex < autoQueue.length) {
                var candidate = autoQueue[autoIndex++];
                autoInFlight = candidate;
                showCred(false);
                showCredError('');
                try {
                    rfb.sendCredentials({ password: candidate });
                } catch (e) {
                    autoInFlight = null;
                    authMode = 'manual';
                    manualPromptError = '发送密码失败：' +
                        (e && e.message ? e.message : e);
                    showCred(true);
                    showCredError(manualPromptError);
                    manualPromptError = '';
                }
                return;
            }

            // All automatic candidates were rejected (or a username is
            // required): show the normal password dialog.
            authMode = 'manual';
            autoInFlight = null;
            ui.password.value = '';
            showCred(true);
            showCredError(manualPromptError);
            manualPromptError = '';
            setTimeout(function () {
                if (token !== session) { return; }
                try { ui.password.focus(); } catch (e) { /* ignore */ }
            }, 60);
        });

        rfb.addEventListener('securityfailure', function (ev) {
            if (token !== session) { return; }
            authReason = (ev.detail && ev.detail.reason) || '认证失败';
        });

        rfb.addEventListener('disconnect', function () {
            if (token !== session) { return; }
            rfb = null;
            if (!wantConnected) { return; }

            // A wrong password is reported as securityfailure followed by
            // disconnect.  Some servers just close the socket, so an
            // automatic candidate awaiting a result or a submitted manual
            // password that never connected counts as a rejection as well.
            if (autoInFlight !== null) {
                autoInFlight = null;
                authReason = '';
                if (authMode === 'auto' && autoIndex < autoQueue.length) {
                    // Try the next candidate (default -> saved password).
                    scheduleAuthRetry(0);
                    return;
                }
                // Nothing left to try automatically: reconnect once more
                // and let credentialsrequired open the password dialog.
                authMode = 'manual';
                manualPromptError = '';
                scheduleAuthRetry(0);
                return;
            }
            if (authReason || (manualSubmitted && !everConnected)) {
                authReason = '';
                manualPromptError = '密码不正确，请重试。';
                manualSubmitted = false;
                authMode = 'manual';
                scheduleAuthRetry(0);
                return;
            }

            if (!everConnected) {
                preconnectTries++;
                if (preconnectTries <= PRECONNECT_RETRIES) {
                    scheduleReconnect(1200);
                } else {
                    showSetupWithNotice('无法连接 ' + currentHost + ':' + currentPort +
                                        '，请检查 B 端服务和网络。');
                }
                return;
            }

            // Reconnect after a live session: prefer the password that just
            // worked, then fall back to default + saved password.
            autoQueue = buildAutoQueue(lastWorkingPassword);
            autoIndex = 0;
            autoInFlight = null;
            authMode = 'auto';
            manualPromptError = '';
            scheduleReconnect(RECONNECT_DELAY);
        });
    }

    function scheduleReconnect(delay) {
        if (!wantConnected) { return; }
        clearTimeout(reconnectTimer);
        var seconds = Math.max(1, Math.round(delay / 1000));
        showReconnect(true, '连接断开，' + seconds + ' 秒后重连' +
                       '（第 ' + (reconnectAttempt + 1) + ' 次）');
        reconnectTimer = setTimeout(function () {
            reconnectTimer = 0;
            if (!wantConnected) { return; }
            reconnectAttempt++;
            startSession();
        }, delay);
    }

    function showSetupWithNotice(text) {
        wantConnected = false;
        clearTimeout(reconnectTimer);
        reconnectTimer = 0;
        clearTimeout(authRetryTimer);
        authRetryTimer = 0;
        autoInFlight = null;
        manualSubmitted = false;
        session++;
        cleanupSession();
        showCred(false);
        showReconnect(false);
        showSetup();
        showNotice(text);
    }

    function connect(host, port) {
        if (probing || scanning) { return; }
        if (!host || !port) { return; }
        if (passwordHost && passwordHost !== host) {
            lastWorkingPassword = '';
            username = '';
        }
        passwordHost = host;
        wantConnected = true;
        everConnected = false;
        preconnectTries = 0;
        reconnectAttempt = 0;
        clearTimeout(reconnectTimer);
        reconnectTimer = 0;
        clearTimeout(authRetryTimer);
        authRetryTimer = 0;
        autoInFlight = null;
        manualSubmitted = false;
        manualPromptError = '';
        manualNeedsUsername = false;
        authReason = '';
        authMode = 'auto';
        autoQueue = buildAutoQueue(lastWorkingPassword);
        autoIndex = 0;
        currentHost = host;
        currentPort = port;
        if (savedHost !== host) { savedPorts = [port]; }
        if (savedPorts.indexOf(port) === -1) { savedPorts.push(port); }
        persist(host, savedPorts);
        showViewer();
        startSession();
    }

    function submitCredentials() {
        if (!rfb) { return; }
        var pwd = ui.password.value;
        var creds = { password: pwd };
        manualNeedsUsername = !ui.userWrap.hidden;
        if (manualNeedsUsername) { creds.username = ui.username.value; }
        pendingManualPassword = pwd;
        pendingManualUsername = manualNeedsUsername ? ui.username.value : '';
        manualSubmitted = true;
        authMode = 'manual';
        showCred(false);
        showCredError('');
        try {
            rfb.sendCredentials(creds);
        } catch (e) {
            manualSubmitted = false;
            showCred(true);
            showCredError('发送密码失败：' + (e && e.message ? e.message : e));
        }
    }

    // ---- init ----------------------------------------------------------
    function init() {
        ui = {
            setup: $('setup'),
            viewer: $('viewer'),
            screen: $('screen'),
            hostInput: $('hostInput'),
            useIp: $('useIp'),
            scan: $('scan'),
            progress: $('progress'),
            progressText: $('progressText'),
            bar: $('bar'),
            cancelScan: $('cancelScan'),
            result: $('result'),
            resultHost: $('resultHost'),
            access: $('access'),
            notice: $('notice'),
            cred: $('cred'),
            userWrap: $('userWrap'),
            username: $('username'),
            password: $('password'),
            credErr: $('credErr'),
            credOk: $('credOk'),
            credCancel: $('credCancel'),
            reconnect: $('reconnect'),
            reconnectText: $('reconnectText'),
            reconnectStop: $('reconnectStop')
        };

        ui.useIp.addEventListener('click', manualProbe);
        ui.scan.addEventListener('click', startScan);
        ui.cancelScan.addEventListener('click', function () {
            scanAbort = true;
            ui.progressText.textContent = '正在停止…';
            if (scanPump) { scanPump(); }
        });
        ui.hostInput.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                manualProbe();
            }
        });

        ui.credOk.addEventListener('click', submitCredentials);
        ui.credCancel.addEventListener('click', function () {
            wantConnected = false;
            session++;
            clearTimeout(authRetryTimer);
            authRetryTimer = 0;
            autoInFlight = null;
            manualSubmitted = false;
            cleanupSession();
            showCred(false);
            showReconnect(false);
            showSetup();
            showNotice('已取消连接。');
        });
        ui.password.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                submitCredentials();
            }
        });

        // The remote screen is view-only; do not let a long press open the
        // browser context menu over it.
        ui.screen.addEventListener('contextmenu', function (ev) {
            ev.preventDefault();
        });

        ui.reconnectStop.addEventListener('click', function () {
            wantConnected = false;
            clearTimeout(reconnectTimer);
            reconnectTimer = 0;
            clearTimeout(authRetryTimer);
            authRetryTimer = 0;
            autoInFlight = null;
            manualSubmitted = false;
            session++;
            cleanupSession();
            showReconnect(false);
            showSetup();
            showNotice('已停止重连。');
        });

        loadSavedCredentials();
        savedPorts = loadPorts();
        var saved = (storageGet(HOST_KEY) || '').trim();
        if (saved) {
            savedHost = saved;
            ui.hostInput.value = saved;
            // Probe all three ports every startup, so a port that was down
            // last time can come back without a manual rescan.
            checkSaved(saved, PORTS);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // Test / diagnostics hook: the app is otherwise self-contained.
    window.AnoVNC = {
        probePort: probePort,
        probeHost: probeHost,
        detectLocalIPv4: detectLocalIPv4,
        connect: connect
    };
})();
