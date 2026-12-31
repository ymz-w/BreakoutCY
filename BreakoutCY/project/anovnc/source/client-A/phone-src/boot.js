/*
 * AnoVNC boot script (classic script, works under file://).
 *
 * Everything noVNC needs at runtime is loaded before this file:
 *   app/config.js         defaults + version
 *   app/locale/locales.js translations
 *   app/ui.bundle.js      noVNC UI (bundled ES modules)
 */
(function () {
    'use strict';

    var VERSION = window.NOVNC_VERSION || '1.9.0-AnoVNC';
    window.NOVNC_VERSION = VERSION;

    var root = document.documentElement;
    if (/Android/i.test(navigator.userAgent)) {
        root.classList.add('novnc-android');
    }
    if (location.protocol === 'file:') {
        root.classList.add('novnc-file-protocol');
    }

    function expand(el) {
        if (el && !el.classList.contains('noVNC_open')) {
            el.click();
        }
    }

    function openServerSettings() {
        try {
            UI.openSettingsPanel();
            var exps = document.querySelectorAll('.noVNC_expander');
            for (var i = 0; i < exps.length; i++) {
                var text = (exps[i].textContent || '').trim();
                if (text === 'Advanced' || text === '高级' ||
                    text === 'WebSocket') {
                    expand(exps[i]);
                }
            }
            setTimeout(function () {
                var host = document.getElementById('noVNC_setting_host');
                if (host) {
                    try { host.focus({ preventScroll: true }); } catch (e) { host.focus(); }
                }
            }, 380);
        } catch (e) {
            // A failure here must never stop the client from working.
            console.warn('AnoVNC openServerSettings:', e);
        }
    }

    function showFirstRunHint() {
        var dlg = document.getElementById('noVNC_connect_dlg');
        if (!dlg || dlg.querySelector('.anosp-firstrun')) {
            return;
        }
        var tip = document.createElement('div');
        tip.className = 'anosp-firstrun';
        tip.innerHTML =
            '<b>首次连接</b>' +
            '<div class="anosp-firstrun-text">' +
            '先填写 B 端电脑的局域网 IP 和端口（6080），' +
            '然后关闭设置并点“连接”。VNC 密码由 noVNC 原生弹窗询问。' +
            '</div>';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'anosp-config-btn';
        btn.textContent = '填写 B 端地址';
        btn.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            openServerSettings();
        });
        tip.appendChild(btn);
        dlg.appendChild(tip);
    }

    function watchSettingsPanel() {
        var settings = document.getElementById('noVNC_settings');
        if (!settings) {
            return;
        }
        function update() {
            root.classList.toggle(
                'anosp-settings-open',
                settings.classList.contains('noVNC_open'));
        }
        new MutationObserver(update).observe(settings, {
            attributes: true,
            attributeFilter: ['class'],
        });
        update();
    }

    function addSettingsCloseButton() {
        var heading = document.querySelector('#noVNC_settings .noVNC_heading');
        if (!heading || heading.querySelector('.anosp-panel-close')) {
            return;
        }
        var close = document.createElement('button');
        close.type = 'button';
        close.className = 'anosp-panel-close';
        close.setAttribute('aria-label', '关闭设置');
        close.textContent = '×';
        close.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            try { UI.closeSettingsPanel(); } catch (e) { /* ignore */ }
        });
        heading.appendChild(close);
    }

    function afterStart() {
        var host = '';
        try { host = localStorage.getItem('host') || ''; } catch (e) { /* ignore */ }

        // Also honour ?host= / #host= without touching noVNC's logic.
        var m = location.href.match(/[?#&]host=([^&#]+)/);
        if (m) {
            try { host = decodeURIComponent(m[1]); } catch (e) { host = m[1]; }
        }

        addSettingsCloseButton();
        watchSettingsPanel();
        if (!host) {
            showFirstRunHint();
        }
        if (location.search.indexOf('setup=1') !== -1) {
            setTimeout(openServerSettings, 300);
        }

        window.AnoVNC = {
            version: VERSION,
            openServerSettings: openServerSettings,
        };
    }

    function start() {
        var defaults = window.NOVNC_DEFAULTS || {};
        var mandatory = window.NOVNC_MANDATORY || {};
        var p = UI.start({
            settings: {
                defaults: defaults,
                mandatory: mandatory,
            },
        });
        if (p && typeof p.then === 'function') {
            p.then(afterStart).catch(function (err) {
                console.error('AnoVNC UI.start failed:', err);
            });
        } else {
            setTimeout(afterStart, 0);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
