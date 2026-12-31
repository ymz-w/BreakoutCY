/*
 * AnoVNC floating mouse-mode tab.
 *
 * A compact tab (same size as the keyboard edge tab) docked to the right
 * edge of the screen, just like the keyboard toggle.  Tap it to cycle the
 * three single-finger behaviours:
 *
 *   left  -> tap = left click, drag = left-button drag
 *   right -> tap = right click, drag = right-button drag
 *   move  -> no button is pressed at all; the pointer only moves
 *
 * The tab is anchored to the right edge at all times.  It may be dragged
 * vertically (same interaction as the keyboard edge tab), but its left /
 * right position can never change and is not stored.  The actual
 * press/move/release work happens in noVNC's RFB object; this file only
 * selects rfb.mouseMode and remembers the choice.
 */
(function () {
    'use strict';

    var STORE_KEY = 'anomode.state.v2';
    var OLD_STORE_KEY = 'anomode.state.v1';
    var MODES = ['left', 'right', 'move'];
    var LABEL = { left: '左键', right: '右键', move: '移动' };
    var GLYPH = { left: '左', right: '右', move: '移' };

    var el = null, icon = null;
    // Only the mode and the (right-anchored) vertical position are stored.
    var state = { mode: 'left', top: null };
    var drag = null;
    var moved = false;
    var wasHidden = null;

    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
    function $(id) { return document.getElementById(id); }

    function loadState() {
        try {
            var raw = localStorage.getItem(STORE_KEY);
            if (!raw) {
                // Keep the chosen mode from the previous (larger) bar, but
                // reset its position: the old width/coordinates no longer apply.
                var old = localStorage.getItem(OLD_STORE_KEY);
                if (old) {
                    var prev = JSON.parse(old);
                    if (prev && MODES.indexOf(prev.mode) !== -1) {
                        state.mode = prev.mode;
                    }
                }
                return;
            }
            var s = JSON.parse(raw);
            if (!s || typeof s !== 'object') { return; }
            if (MODES.indexOf(s.mode) !== -1) { state.mode = s.mode; }
            // Old versions also stored `left`; it is intentionally ignored:
            // this tab is always right-docked now.
            state.top = (typeof s.top === 'number' && isFinite(s.top)) ? s.top : null;
        } catch (e) { /* localStorage can be unavailable */ }
    }

    function saveState() {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    // Same dimensions as the keyboard edge tab (.anosk-toggle).
    function barSize() {
        return { w: el.offsetWidth || 34, h: el.offsetHeight || 48 };
    }

    function maxTop() {
        return Math.max(4, window.innerHeight - barSize().h - 4);
    }

    function defaultTop() {
        // Sit just above the keyboard edge tab, which is also docked right.
        var toggle = $('anoskToggle');
        if (toggle) {
            var r = toggle.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
                return r.top - barSize().h - 8;
            }
            // While a noVNC dialog is open the keyboard toggle is hidden,
            // but its CSS bottom offset still tells us where it will dock.
            var bottom = parseFloat(window.getComputedStyle(toggle).bottom);
            if (isFinite(bottom)) {
                var toggleHeight = toggle.offsetHeight || 48;
                return window.innerHeight - bottom - toggleHeight -
                       barSize().h - 8;
            }
        }
        return Math.round(window.innerHeight * 0.55);
    }

    function applyPosition() {
        if (!el) { return; }
        // Compute the visible position without overwriting the stored one:
        // a viewport clamp / automatic layout nudge must not count as a
        // user-chosen position and get persisted later.
        var top = clamp(state.top === null ? defaultTop() : state.top, 4, maxTop());
        el.style.top = top + 'px';
        el.style.right = '0px';
        el.style.left = 'auto';
        el.style.bottom = 'auto';
    }

    // Visual-only placement used by floaters.js.  The saved top (state.top)
    // is left untouched so automatic collision avoidance never rewrites the
    // user's chosen position.
    function placeTop(top) {
        if (!el) { return; }
        el.style.top = clamp(top, 4, maxTop()) + 'px';
        el.style.right = '0px';
        el.style.left = 'auto';
    }

    function setPosition(left, top) {
        // Kept for automation/back-compat: the horizontal coordinate is
        // ignored because the tab is permanently anchored to the right.
        state.top = top;
        applyPosition();
        saveState();
    }

    function render() {
        if (!el) { return; }
        el.classList.remove('anomode--left', 'anomode--right', 'anomode--move');
        el.classList.add('anomode--' + state.mode);
        icon.textContent = GLYPH[state.mode];
        var text = '鼠标模式：' + LABEL[state.mode] + '（点击切换，按住可上下移动）';
        el.title = text;
        el.setAttribute('aria-label', text);
    }

    function applyMode() {
        if (window.UI && UI.rfb && ('mouseMode' in UI.rfb)) {
            try { UI.rfb.mouseMode = state.mode; } catch (e) { /* ignore */ }
        }
    }

    function cycle() {
        var i = MODES.indexOf(state.mode);
        state.mode = MODES[(i + 1) % MODES.length];
        render();
        saveState();
        applyMode();
        if (window.AnoFloaters) { window.AnoFloaters.resolve(); }
    }

    function updateState() {
        if (!el) { return; }
        var overlay = document.querySelector(
            '.noVNC_panel.noVNC_open, #noVNC_connect_dlg.noVNC_open, ' +
            '#noVNC_credentials_dlg.noVNC_open, ' +
            '#noVNC_verify_server_dlg.noVNC_open'
        );
        var kbOpen = !!(window.AnoKeyboard && window.AnoKeyboard.isOpen &&
                        window.AnoKeyboard.isOpen());
        var connected = document.documentElement.classList.contains('noVNC_connected');
        // View-only / disconnected: no custom floating controls at all.
        var operable = !window.AnoControl || window.AnoControl.canControl();
        var hide = !operable || !!overlay || kbOpen;
        el.classList.toggle('anomode--hidden', hide);
        el.classList.toggle('anomode--idle', !connected);
        applyMode();
        if (wasHidden === true && !hide && window.AnoFloaters) {
            setTimeout(window.AnoFloaters.resolve, 260);
        }
        wasHidden = hide;
    }

    // ---- tap cycles, vertical drag only --------------------------------
    function onDown(ev) {
        if (ev.button !== undefined && ev.button !== 0) { return; }
        var r = el.getBoundingClientRect();
        drag = { y: ev.clientY, top: r.top };
        moved = false;
        el.classList.add('anomode--dragging');
        ev.preventDefault();
        ev.stopPropagation();
        if (el.setPointerCapture) {
            try { el.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        }
    }

    function onMove(ev) {
        if (!drag) { return; }
        var dy = ev.clientY - drag.y;
        if (!moved && Math.abs(dy) < 6) { return; }
        moved = true;
        // Horizontal movement is ignored: stay glued to the right edge.
        state.top = clamp(drag.top + dy, 4, maxTop());
        applyPosition();
        ev.preventDefault();
        ev.stopPropagation();
    }

    function onUp(ev) {
        if (!drag) { return; }
        drag = null;
        el.classList.remove('anomode--dragging');
        ev.preventDefault();
        ev.stopPropagation();
        if (moved) {
            saveState();
            if (window.AnoFloaters) { window.AnoFloaters.schedule(); }
        } else {
            cycle();
        }
    }

    function onCancel() {
        if (!drag) { return; }
        drag = null;
        el.classList.remove('anomode--dragging');
        if (moved) {
            saveState();
            if (window.AnoFloaters) { window.AnoFloaters.schedule(); }
        }
    }

    function build() {
        el = document.createElement('div');
        el.id = 'anomode';
        el.className = 'anomode anomode--idle';
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('aria-label', '鼠标点击模式');

        // Keep the historical id for tests/automation; the whole tab is the
        // hit area, so no separate <button> is needed.
        icon = document.createElement('span');
        icon.id = 'anomodeBtn';
        icon.className = 'anomode-icon';
        el.appendChild(icon);

        document.body.appendChild(el);

        el.addEventListener('pointerdown', onDown);
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onCancel);
        el.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
        el.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                cycle();
            }
        });
    }

    function init() {
        build();
        loadState();
        render();
        applyPosition();
        updateState();

        window.addEventListener('resize', function () {
            applyPosition();
            if (window.AnoFloaters) { window.AnoFloaters.resolve(); }
        });
        window.addEventListener('orientationchange', function () {
            setTimeout(function () { applyPosition(); }, 250);
        });
        document.addEventListener('anokbvisibility', function () {
            updateState();
            if (window.AnoFloaters) { setTimeout(window.AnoFloaters.resolve, 60); }
        });

        setInterval(updateState, 700);

        window.AnoMouseMode = {
            state: state,
            cycle: cycle,
            applyMode: applyMode,
            applyPosition: applyPosition,
            placeTop: placeTop,
            setPosition: setPosition
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
