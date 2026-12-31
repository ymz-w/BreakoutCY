/*
 * AnoVNC floating on-screen keyboard (classic script, file:// safe).
 *
 * A Windows-touch-keyboard style panel:
 *   - all normal keys (incl. F1-F12 behind the Fn key), arrows and nav keys;
 *   - Ctrl / Alt / Shift / Win are sticky: tap once to latch, tap again to
 *     release, or tap a normal key and the latched modifiers are released
 *     together with that key (exactly one key press, never a held repeat);
 *   - Fn switches the number row to F1-F12; it is local to the panel and is
 *     released together with the next normal key (or by tapping Fn again);
 *   - the panel can be dragged by its header and zoomed with - / +;
 *   - opening / closing / Fn state changes are silent (no toast).
 *
 * It sends keys through the public noVNC API (UI.rfb.sendKey), never by
 * synthesising DOM keyboard events, so noVNC's own keyboard grab and the
 * remote modifier state stay consistent.
 */
(function () {
    'use strict';

    var STORE_KEY = 'anosk.state.v1';
    var MIN_SCALE = 0.65;
    var MAX_SCALE = 1.35;

    var panel = null, body = null, head = null, toggle = null;
    var keys = {};              // id -> button element
    var state = { scale: 1, left: null, top: null, open: false };
    var mods = {};              // key id -> true when latched
    var fn = false;
    var drag = null;
    var lastConnected = null;
    var pressedTimer = 0;

    // ---- key table -----------------------------------------------------
    // Character keys store the unshifted/shifted character; named keys store
    // the X11 keysym and the DOM code (used by noVNC for scancodes).
    function ch(base, shifted, code) {
        return { char: base, shift: shifted, code: code };
    }

    var DEFS = {
        Escape: { label: 'Esc', ks: 0xff1b, code: 'Escape' },
        Backquote: ch('`', '~', 'Backquote'),
        Digit1: ch('1', '!', 'Digit1'),
        Digit2: ch('2', '@', 'Digit2'),
        Digit3: ch('3', '#', 'Digit3'),
        Digit4: ch('4', '$', 'Digit4'),
        Digit5: ch('5', '%', 'Digit5'),
        Digit6: ch('6', '^', 'Digit6'),
        Digit7: ch('7', '&', 'Digit7'),
        Digit8: ch('8', '*', 'Digit8'),
        Digit9: ch('9', '(', 'Digit9'),
        Digit0: ch('0', ')', 'Digit0'),
        Minus: ch('-', '_', 'Minus'),
        Equal: ch('=', '+', 'Equal'),
        Backspace: { label: '⌫', ks: 0xff08, code: 'Backspace' },

        Tab: { label: 'Tab', ks: 0xff09, code: 'Tab' },
        KeyQ: ch('q', 'Q', 'KeyQ'),
        KeyW: ch('w', 'W', 'KeyW'),
        KeyE: ch('e', 'E', 'KeyE'),
        KeyR: ch('r', 'R', 'KeyR'),
        KeyT: ch('t', 'T', 'KeyT'),
        KeyY: ch('y', 'Y', 'KeyY'),
        KeyU: ch('u', 'U', 'KeyU'),
        KeyI: ch('i', 'I', 'KeyI'),
        KeyO: ch('o', 'O', 'KeyO'),
        KeyP: ch('p', 'P', 'KeyP'),
        BracketLeft: ch('[', '{', 'BracketLeft'),
        BracketRight: ch(']', '}', 'BracketRight'),
        Backslash: ch('\\', '|', 'Backslash'),

        CapsLock: { label: 'Caps', ks: 0xffe5, code: 'CapsLock' },
        KeyA: ch('a', 'A', 'KeyA'),
        KeyS: ch('s', 'S', 'KeyS'),
        KeyD: ch('d', 'D', 'KeyD'),
        KeyF: ch('f', 'F', 'KeyF'),
        KeyG: ch('g', 'G', 'KeyG'),
        KeyH: ch('h', 'H', 'KeyH'),
        KeyJ: ch('j', 'J', 'KeyJ'),
        KeyK: ch('k', 'K', 'KeyK'),
        KeyL: ch('l', 'L', 'KeyL'),
        Semicolon: ch(';', ':', 'Semicolon'),
        Quote: ch("'", '"', 'Quote'),
        Enter: { label: '⏎', ks: 0xff0d, code: 'Enter' },

        ShiftLeft: { label: 'Shift', ks: 0xffe1, code: 'ShiftLeft', mod: true },
        KeyZ: ch('z', 'Z', 'KeyZ'),
        KeyX: ch('x', 'X', 'KeyX'),
        KeyC: ch('c', 'C', 'KeyC'),
        KeyV: ch('v', 'V', 'KeyV'),
        KeyB: ch('b', 'B', 'KeyB'),
        KeyN: ch('n', 'N', 'KeyN'),
        KeyM: ch('m', 'M', 'KeyM'),
        Comma: ch(',', '<', 'Comma'),
        Period: ch('.', '>', 'Period'),
        Slash: ch('/', '?', 'Slash'),
        ShiftRight: { label: 'Shift', ks: 0xffe2, code: 'ShiftRight', mod: true },

        ControlLeft: { label: 'Ctrl', ks: 0xffe3, code: 'ControlLeft', mod: true },
        MetaLeft: { label: '⊞', ks: 0xffeb, code: 'MetaLeft', mod: true },
        AltLeft: { label: 'Alt', ks: 0xffe9, code: 'AltLeft', mod: true },
        Fn: { label: 'Fn', local: true },
        Space: { label: '空格', ks: 0x0020, code: 'Space' },
        AltRight: { label: 'Alt', ks: 0xffea, code: 'AltRight', mod: true },
        MetaRight: { label: '⊞', ks: 0xffec, code: 'MetaRight', mod: true },
        ControlRight: { label: 'Ctrl', ks: 0xffe4, code: 'ControlRight', mod: true },

        PrintScreen: { label: 'PrtSc', ks: 0xff61, code: 'PrintScreen' },
        ScrollLock: { label: 'ScrLk', ks: 0xff14, code: 'ScrollLock' },
        Pause: { label: 'Pause', ks: 0xff13, code: 'Pause' },
        Insert: { label: 'Ins', ks: 0xff63, code: 'Insert' },
        Home: { label: 'Home', ks: 0xff50, code: 'Home' },
        PageUp: { label: 'PgUp', ks: 0xff55, code: 'PageUp' },
        Delete: { label: 'Del', ks: 0xffff, code: 'Delete' },
        End: { label: 'End', ks: 0xff57, code: 'End' },
        PageDown: { label: 'PgDn', ks: 0xff56, code: 'PageDown' },
        NumLock: { label: 'Num', ks: 0xff7f, code: 'NumLock' },
        ContextMenu: { label: '☰', ks: 0xff67, code: 'ContextMenu' },
        ArrowLeft: { label: '←', ks: 0xff51, code: 'ArrowLeft' },
        ArrowUp: { label: '↑', ks: 0xff52, code: 'ArrowUp' },
        ArrowDown: { label: '↓', ks: 0xff54, code: 'ArrowDown' },
        ArrowRight: { label: '→', ks: 0xff53, code: 'ArrowRight' }
    };

    // Number row -> F1..F12 while Fn is latched.
    var FN_ROW = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6',
                  'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal'];

    var MOD_ORDER = ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
                     'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];

    var LAYOUT = [
        ['Escape', 'Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
         'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0',
         'Minus', 'Equal', 'Backspace'],
        ['Tab', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU',
         'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight', 'Backslash'],
        ['CapsLock', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ',
         'KeyK', 'KeyL', 'Semicolon', 'Quote', ['Enter', 1.7]],
        ['ShiftLeft', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM',
         'Comma', 'Period', 'Slash', ['ShiftRight', 1.7]],
        ['ControlLeft', 'MetaLeft', 'AltLeft', 'Fn', ['Space', 4.2],
         'AltRight', 'MetaRight', 'ControlRight'],
        ['PrintScreen', 'ScrollLock', 'Pause', 'Insert', 'Home', 'PageUp',
         'Delete', 'End', 'PageDown', 'NumLock', 'ContextMenu',
         'ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight']
    ];

    // ---- helpers -------------------------------------------------------
    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
    function connected() {
        return document.documentElement.classList.contains('noVNC_connected');
    }
    function rfb() {
        if (!connected() || !window.UI || !UI.rfb) { return null; }
        return UI.rfb;
    }
    function send(ks, code, down) {
        var r = rfb();
        if (!r || typeof r.sendKey !== 'function') { return; }
        try { r.sendKey(ks, code, down); } catch (e) { /* never break the UI */ }
    }
    function isShift() { return !!(mods.ShiftLeft || mods.ShiftRight); }

    function loadState() {
        try {
            var raw = localStorage.getItem(STORE_KEY);
            if (!raw) { return; }
            var s = JSON.parse(raw);
            if (!s || typeof s !== 'object') { return; }
            if (typeof s.scale === 'number') {
                state.scale = clamp(s.scale, MIN_SCALE, MAX_SCALE);
            }
            state.left = typeof s.left === 'number' ? s.left : null;
            state.top = typeof s.top === 'number' ? s.top : null;
        } catch (e) { /* ignore */ }
    }

    function saveState() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify({
                scale: state.scale,
                left: state.left,
                top: state.top
            }));
        } catch (e) { /* ignore */ }
    }

    // ---- panel construction -------------------------------------------
    function makeKey(id, flex) {
        var def = DEFS[id];
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'anosk-key';
        b.setAttribute('data-key', id);
        b.style.flexGrow = String(flex || 1);
        if (def && def.mod) { b.classList.add('anosk-key--mod'); }
        if (id === 'Fn') { b.classList.add('anosk-key--fn'); }
        b.setAttribute('aria-label', (def && def.label) || id);
        b.textContent = (def && def.label) || id;
        keys[id] = b;
        return b;
    }

    function buildPanel() {
        panel = document.createElement('div');
        panel.id = 'anosk';
        panel.className = 'anosk anosk--hidden';
        panel.setAttribute('role', 'group');
        panel.setAttribute('aria-label', '远端键盘');

        head = document.createElement('div');
        head.className = 'anosk-head';

        var dots = document.createElement('span');
        dots.className = 'anosk-dots';
        for (var i = 0; i < 3; i++) { dots.appendChild(document.createElement('i')); }
        head.appendChild(dots);

        var title = document.createElement('span');
        title.className = 'anosk-title';
        title.textContent = '键盘';
        head.appendChild(title);

        var tools = document.createElement('span');
        tools.className = 'anosk-tools';

        function tool(label, action, aria) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'anosk-tool';
            b.setAttribute('data-act', action);
            b.setAttribute('aria-label', aria);
            b.title = aria;
            b.textContent = label;
            tools.appendChild(b);
        }
        tool('−', 'zoom-out', '缩小键盘');
        tool('+', 'zoom-in', '放大键盘');
        tool('×', 'close', '关闭键盘');
        head.appendChild(tools);
        panel.appendChild(head);

        body = document.createElement('div');
        body.className = 'anosk-body';
        for (var r = 0; r < LAYOUT.length; r++) {
            var row = document.createElement('div');
            row.className = 'anosk-row';
            for (var k = 0; k < LAYOUT[r].length; k++) {
                var item = LAYOUT[r][k];
                if (typeof item === 'string') {
                    row.appendChild(makeKey(item, 1));
                } else {
                    row.appendChild(makeKey(item[0], item[1]));
                }
            }
            body.appendChild(row);
        }
        panel.appendChild(body);
        document.body.appendChild(panel);

        toggle = document.createElement('button');
        toggle.id = 'anoskToggle';
        toggle.type = 'button';
        toggle.className = 'anosk-toggle';
        toggle.setAttribute('aria-label', '打开键盘');
        toggle.title = '键盘';
        toggle.textContent = '⌨';
        document.body.appendChild(toggle);
    }

    // ---- rendering -----------------------------------------------------
    function labelFor(id) {
        var def = DEFS[id];
        if (!def) { return id; }
        if (fn && FN_ROW.indexOf(id) !== -1) {
            return 'F' + (FN_ROW.indexOf(id) + 1);
        }
        if (def.char) {
            var text = isShift() ? def.shift : def.char;
            return text === ' ' ? '空格' : text;
        }
        return def.label || id;
    }

    function refresh() {
        for (var id in keys) {
            if (!Object.prototype.hasOwnProperty.call(keys, id)) { continue; }
            var el = keys[id];
            var text = labelFor(id);
            if (el.textContent !== text) { el.textContent = text; }
            var on = !!(mods[id] || (id === 'Fn' && fn));
            el.classList.toggle('anosk-key--on', on);
            if (DEFS[id] && DEFS[id].mod) {
                el.setAttribute('aria-pressed', on ? 'true' : 'false');
            }
        }
    }

    function applyScale() {
        if (!panel) { return; }
        panel.style.setProperty('--anosk-scale', String(state.scale));
    }

    function applyPosition() {
        if (!panel) { return; }
        if (state.left === null || state.top === null) {
            panel.style.left = '';
            panel.style.top = '';
            panel.style.bottom = '';
            panel.style.transform = '';
            return;
        }
        var r = panel.getBoundingClientRect();
        // While closed the panel has no layout box; use a conservative
        // estimate so a resize cannot push it off-screen for the next open.
        var w = r.width || Math.min(window.innerWidth * 0.96, 1120) * state.scale;
        var h = r.height || Math.min(window.innerHeight * 0.9, 420);
        var maxLeft = Math.max(4, window.innerWidth - w - 4);
        var maxTop = Math.max(4, window.innerHeight - h - 4);
        state.left = clamp(state.left, 4, maxLeft);
        state.top = clamp(state.top, 4, maxTop);
        panel.style.left = state.left + 'px';
        panel.style.top = state.top + 'px';
        panel.style.bottom = 'auto';
        panel.style.transform = 'none';
    }

    function open() {
        if (!panel) { return; }
        state.open = true;
        panel.classList.remove('anosk--hidden');
        if (toggle) { toggle.classList.add('anosk-toggle--hidden'); }
        applyScale();
        applyPosition();
        updateState();
        document.dispatchEvent(new CustomEvent('anokbvisibility',
                                               { detail: { open: true } }));
    }

    function close() {
        if (!panel) { return; }
        releaseAllMods();
        setFn(false);
        state.open = false;
        panel.classList.add('anosk--hidden');
        if (toggle) { toggle.classList.remove('anosk-toggle--hidden'); }
        document.dispatchEvent(new CustomEvent('anokbvisibility',
                                               { detail: { open: false } }));
    }

    function setFn(on) {
        var next = !!on;
        if (fn === next) { return; }
        fn = next;
        refresh();
    }

    function releaseAllMods() {
        for (var i = 0; i < MOD_ORDER.length; i++) {
            var id = MOD_ORDER[i];
            if (!mods[id]) { continue; }
            var def = DEFS[id];
            send(def.ks, def.code, false);
            mods[id] = false;
        }
        refresh();
    }

    function clearModsSilently() {
        for (var i = 0; i < MOD_ORDER.length; i++) { mods[MOD_ORDER[i]] = false; }
        refresh();
    }

    // ---- key actions ---------------------------------------------------
    function tapMod(id) {
        if (!connected()) { return; }
        var def = DEFS[id];
        if (mods[id]) {
            send(def.ks, def.code, false);
            mods[id] = false;
        } else {
            send(def.ks, def.code, true);
            mods[id] = true;
        }
        refresh();
    }

    function tapKey(id) {
        if (id === 'Fn') {
            setFn(!fn);
            return;
        }
        if (DEFS[id] && DEFS[id].mod) {
            tapMod(id);
            return;
        }
        if (!connected()) { return; }

        var def = DEFS[id];
        if (!def) { return; }

        // Fn swaps the number row for the function row.
        if (fn && FN_ROW.indexOf(id) !== -1) {
            var n = FN_ROW.indexOf(id);
            def = { label: 'F' + (n + 1), ks: 0xffbe + n, code: 'F' + (n + 1) };
        }

        var shift = isShift();
        var ks = def.ks || (shift ? def.shift : def.char).charCodeAt(0);

        // Latched modifiers are already down on the remote (tapMod sent the
        // key-down). Press the normal key once, then release the latches --
        // no repeat and no duplicate modifier-down event.
        var active = [];
        for (var i = 0; i < MOD_ORDER.length; i++) {
            if (mods[MOD_ORDER[i]]) { active.push(MOD_ORDER[i]); }
        }
        send(ks, def.code, true);
        send(ks, def.code, false);
        for (var u = active.length - 1; u >= 0; u--) {
            var mu = DEFS[active[u]];
            send(mu.ks, mu.code, false);
            mods[active[u]] = false;
        }

        if (fn) { setFn(false); }
        refresh();
    }

    // ---- events --------------------------------------------------------
    function onKeyPointerDown(ev) {
        var el = ev.target.closest ? ev.target.closest('.anosk-key') : null;
        if (!el || !body.contains(el)) { return; }
        ev.preventDefault();
        ev.stopPropagation();
        el.classList.add('anosk-key--pressed');
        clearTimeout(pressedTimer);
        pressedTimer = setTimeout(function () {
            el.classList.remove('anosk-key--pressed');
        }, 110);
        tapKey(el.getAttribute('data-key'));
    }

    function onHeadDown(ev) {
        var t = ev.target;
        if (t.closest && t.closest('.anosk-tool')) { return; }
        if (ev.button !== undefined && ev.button !== 0) { return; }
        var r = panel.getBoundingClientRect();
        state.left = r.left;
        state.top = r.top;
        drag = {
            x: ev.clientX,
            y: ev.clientY,
            left: r.left,
            top: r.top,
            id: ev.pointerId
        };
        applyPosition();
        ev.preventDefault();
        ev.stopPropagation();
        if (head.setPointerCapture) {
            try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        }
    }

    function onHeadMove(ev) {
        if (!drag) { return; }
        ev.preventDefault();
        ev.stopPropagation();
        state.left = drag.left + (ev.clientX - drag.x);
        state.top = drag.top + (ev.clientY - drag.y);
        applyPosition();
    }

    function onHeadUp(ev) {
        if (!drag) { return; }
        ev.preventDefault();
        ev.stopPropagation();
        drag = null;
        saveState();
    }

    function onToolClick(ev) {
        var b = ev.target.closest ? ev.target.closest('.anosk-tool') : null;
        if (!b) { return; }
        ev.preventDefault();
        ev.stopPropagation();
        var act = b.getAttribute('data-act');
        if (act === 'close') {
            close();
        } else if (act === 'zoom-in') {
            state.scale = clamp(Math.round((state.scale + 0.1) * 100) / 100,
                                MIN_SCALE, MAX_SCALE);
            applyScale();
            applyPosition();
            saveState();
        } else if (act === 'zoom-out') {
            state.scale = clamp(Math.round((state.scale - 0.1) * 100) / 100,
                                MIN_SCALE, MAX_SCALE);
            applyScale();
            applyPosition();
            saveState();
        }
    }

    function updateState() {
        var isConnected = connected();
        // View-only or disconnected: the on-screen keyboard is not
        // operable, so hide its edge tab and close an already-open panel.
        var operable = !window.AnoControl || window.AnoControl.canControl();
        if (!operable && state.open) {
            close();
        }

        // Hide while a native noVNC dialog is open so it can never cover the
        // credentials prompt.
        var overlay = document.querySelector(
            '.noVNC_panel.noVNC_open, #noVNC_connect_dlg.noVNC_open, ' +
            '#noVNC_credentials_dlg.noVNC_open, ' +
            '#noVNC_verify_server_dlg.noVNC_open'
        );
        var hide = !operable || !!overlay;
        if (panel) { panel.classList.toggle('anosk--hidden', hide || !state.open); }
        if (toggle) { toggle.classList.toggle('anosk--hidden', hide); }
        if (panel) { panel.classList.toggle('anosk--idle', !isConnected); }
        if (toggle) { toggle.classList.toggle('anosk--idle', !isConnected); }

        if (lastConnected === null) { lastConnected = isConnected; }
        if (lastConnected !== isConnected) {
            lastConnected = isConnected;
            if (!isConnected) {
                // Do not leave a latched Ctrl/Alt/Shift on a dead connection.
                clearModsSilently();
                setFn(false);
            }
        }
    }

    function init() {
        loadState();
        buildPanel();
        panel.addEventListener('pointerdown', onKeyPointerDown);
        panel.addEventListener('click', onToolClick);
        head.addEventListener('pointerdown', onHeadDown);
        head.addEventListener('pointermove', onHeadMove);
        head.addEventListener('pointerup', onHeadUp);
        head.addEventListener('pointercancel', onHeadUp);

        toggle.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            if (state.open) { close(); } else { open(); }
        });

        // Keep the panel inside the viewport after rotation / resize.
        window.addEventListener('resize', function () {
            applyScale();
            applyPosition();
        });
        window.addEventListener('orientationchange', function () {
            setTimeout(function () { applyScale(); applyPosition(); }, 250);
        });

        refresh();
        applyScale();
        updateState();
        setInterval(updateState, 800);

        window.AnoKeyboard = {
            open: open,
            close: close,
            isOpen: function () { return state.open; },
            state: state
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
