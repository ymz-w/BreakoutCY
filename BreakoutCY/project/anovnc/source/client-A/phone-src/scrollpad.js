/*
 * AnoVNC floating scroll pad.
 *
 * A small, draggable and collapsible pad on the right edge of the screen.
 * Dragging its thumb (or tapping the track / arrow buttons) converts the
 * gesture into real VNC wheel events, which is much more precise on Android
 * than trying to drag the remote desktop with a finger.
 *
 * Only a DOM WheelEvent is dispatched on the noVNC canvas, so no private
 * noVNC API is used and the native mouse/touch handling keeps working.
 *
 * Important behaviour (v1.8):
 *   - one tap = exactly one wheel click, never an endless repeat;
 *   - the track sends one step per tap, it does not auto-repeat while held;
 *   - the thumb emits one step for every DRAG_STEP px of finger travel and
 *     stops immediately on pointerup/cancel (no momentum, no timer queue);
 *   - collapsing/expanding is silent (no toast).
 */
(function () {
    'use strict';

    var WHEEL_STEP = 50;      // noVNC accumulates 50px per wheel click
    var DRAG_SENS = 1.4;      // wheel pixels per dragged pixel
    var DRAG_STEP = 16;       // finger px needed for one wheel click
    var MAX_STEPS_PER_MOVE = 3; // never flood the connection from one event
    var THUMB_RANGE = 54;     // max visual thumb travel, px
    var STORE_KEY = 'anosp.state.v1';

    var el = null, head = null, track = null, thumb = null;
    var upBtn = null, downBtn = null, collapseBtn = null, restoreBtn = null;

    var state = { left: null, top: null, collapsed: false, restoreTop: null };
    var wasHidden = null;
    var mode = null;            // move | thumb | track
    var startX = 0, startY = 0, startLeft = 0, startTop = 0;
    var thumbStart = 0, thumbOffset = 0;
    var lastY = 0;
    var thumbAccum = 0;

    function $(id) { return document.getElementById(id); }
    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

    function loadState() {
        try {
            var raw = localStorage.getItem(STORE_KEY);
            if (raw) {
                var s = JSON.parse(raw);
                if (s && typeof s === 'object') {
                    state.left = typeof s.left === 'number' ? s.left : null;
                    state.top = typeof s.top === 'number' ? s.top : null;
                    state.collapsed = !!s.collapsed;
                    state.restoreTop = typeof s.restoreTop === 'number'
                        ? s.restoreTop : null;
                }
            }
        } catch (e) { /* localStorage can be unavailable */ }
    }

    function saveState() {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    function padSize() {
        return { w: el.offsetWidth || 48, h: el.offsetHeight || 240 };
    }

    // Visible position for the current viewport.  Values the user saved are
    // not rewritten here: clamping / rotation is only a view concern and
    // must not silently change the stored position.
    function computePosition() {
        var s = padSize();
        var maxLeft = Math.max(4, window.innerWidth - s.w - 4);
        var maxTop = Math.max(4, window.innerHeight - s.h - 4);
        if (state.left === null) {
            state.left = maxLeft - 4;
        }
        if (state.top === null) {
            state.top = clamp(window.innerHeight * 0.30, 54, maxTop);
        }
        return {
            left: clamp(state.left, 4, maxLeft),
            top: clamp(state.top, 4, maxTop)
        };
    }

    function applyPosition() {
        if (!el) { return; }
        var pos = computePosition();
        el.style.left = pos.left + 'px';
        el.style.top = pos.top + 'px';
        el.style.right = 'auto';
        if (restoreBtn) {
            var rt = (typeof state.restoreTop === 'number')
                ? state.restoreTop : (pos.top + 40);
            restoreBtn.style.top = clamp(rt, 8, window.innerHeight - 70) + 'px';
        }
    }

    // Visual-only placement used by floaters.js for automatic collision
    // avoidance.  It deliberately does NOT touch `state` or localStorage:
    // a temporary nudge must never overwrite the position the user saved.
    function place(left, top) {
        if (!el) { return; }
        var s = padSize();
        var maxLeft = Math.max(4, window.innerWidth - s.w - 4);
        var maxTop = Math.max(4, window.innerHeight - s.h - 4);
        el.style.left = clamp(left, 4, maxLeft) + 'px';
        el.style.top = clamp(top, 4, maxTop) + 'px';
        el.style.right = 'auto';
    }

    function placeRestoreTop(top) {
        if (!restoreBtn) { return; }
        restoreBtn.style.top = clamp(top, 8, window.innerHeight - 70) + 'px';
    }

    // Silent: switching the pad between expanded/collapsed must not show a
    // hint on top of the remote screen.
    function setCollapsed(collapsed, persist) {
        state.collapsed = !!collapsed;
        if (el) {
            el.classList.toggle('anosp--collapsed', state.collapsed);
        }
        if (restoreBtn) {
            restoreBtn.classList.toggle('anosp-restore--visible', state.collapsed);
        }
        if (persist !== false) { saveState(); }
    }

    function canvas() {
        var c = document.querySelector('#noVNC_container canvas');
        if (!c && window.UI && UI.rfb && UI.rfb._canvas) {
            c = UI.rfb._canvas;
        }
        return c;
    }

    function dispatchWheel(deltaY) {
        if (!deltaY) { return; }
        var c = canvas();
        if (!c) { return; }
        var r = c.getBoundingClientRect();
        var x = r.left + r.width / 2;
        var y = r.top + r.height / 2;
        var ev;
        try {
            ev = new WheelEvent('wheel', {
                deltaY: deltaY,
                deltaMode: 0,
                clientX: x,
                clientY: y,
                bubbles: true,
                cancelable: true,
                view: window,
            });
        } catch (e) {
            ev = document.createEvent('WheelEvent');
            ev.initWheelEvent('wheel', true, true, window, 0, 0, 0, 0, 0,
                              false, false, false, false, 0, null,
                              deltaY, 0, 0, 0);
        }
        c.dispatchEvent(ev);
    }

    // One wheel click. There is deliberately no queue and no timer: every
    // emitted event belongs to the tap/drag that is happening right now.
    function emitStep(direction) {
        dispatchWheel(direction < 0 ? -WHEEL_STEP : WHEEL_STEP);
    }

    function moveThumb(px) {
        thumbOffset = clamp(px, -THUMB_RANGE, THUMB_RANGE);
        thumb.style.transform = 'translateY(' + thumbOffset + 'px)';
    }

    function resetThumb() {
        thumb.classList.add('anosp-thumb--return');
        thumb.style.transform = 'translateY(0px)';
        setTimeout(function () {
            thumb.classList.remove('anosp-thumb--return');
        }, 220);
        thumbOffset = 0;
        thumbAccum = 0;
    }

    function onDown(ev) {
        if (ev.button !== undefined && ev.button !== 0) { return; }
        var t = ev.target;

        // Buttons must keep their native click behaviour: swallowing the
        // pointerdown would also cancel the click event.
        if (t === collapseBtn || t === upBtn || t === downBtn || t === restoreBtn) {
            return;
        }

        startX = ev.clientX;
        startY = ev.clientY;
        lastY = ev.clientY;
        thumbAccum = 0;

        if (t === head || head.contains(t)) {
            mode = 'move';
            // Start from the element actually on screen: floaters.js may
            // have nudged it visually away from its saved position.
            var r = el.getBoundingClientRect();
            startLeft = r.left;
            startTop = r.top;
        } else if (t === thumb || thumb.contains(t)) {
            mode = 'thumb';
            thumbStart = thumbOffset;
        } else if (t === track || track.contains(t)) {
            mode = 'track';
            var r = track.getBoundingClientRect();
            emitStep(ev.clientY < r.top + r.height / 2 ? -1 : 1);
        } else {
            return;
        }

        ev.preventDefault();
        ev.stopPropagation();
        if (ev.pointerId !== undefined && el.setPointerCapture) {
            try { el.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        }
    }

    function onMove(ev) {
        if (!mode) { return; }
        ev.preventDefault();
        ev.stopPropagation();

        if (mode === 'move') {
            var s = padSize();
            state.left = clamp(startLeft + (ev.clientX - startX), 4,
                               window.innerWidth - s.w - 4);
            state.top = clamp(startTop + (ev.clientY - startY), 4,
                              window.innerHeight - s.h - 4);
            applyPosition();
        } else if (mode === 'thumb') {
            var dy = ev.clientY - lastY;
            lastY = ev.clientY;

            // The thumb is a visual spring, it does not represent absolute
            // scroll position; keep it near the finger and return it on up.
            moveThumb(thumbStart + (ev.clientY - startY));

            // A direction change starts a fresh accumulator so leftover
            // pixels from the previous direction cannot fire a click later.
            if ((thumbAccum > 0 && dy < 0) || (thumbAccum < 0 && dy > 0)) {
                thumbAccum = 0;
            }
            thumbAccum += dy * DRAG_SENS;

            var steps = Math.floor(Math.abs(thumbAccum) / DRAG_STEP);
            if (steps > 0) {
                var dir = thumbAccum > 0 ? 1 : -1;
                steps = Math.min(steps, MAX_STEPS_PER_MOVE);
                for (var s = 0; s < steps; s++) {
                    emitStep(dir);
                }
                thumbAccum -= dir * DRAG_STEP * steps;
            }
        }
        // 'track' intentionally does nothing on move: holding the track does
        // not scroll. A new tap is required for another step.
    }

    function onUp(ev) {
        if (!mode) { return; }
        ev.preventDefault();
        ev.stopPropagation();
        if (mode === 'move') {
            saveState();
        } else if (mode === 'thumb') {
            resetThumb();
        }
        thumbAccum = 0;
        mode = null;
    }

    function onCancel() {
        if (!mode) { return; }
        if (mode === 'move') { saveState(); }
        resetThumb();
        thumbAccum = 0;
        mode = null;
    }

    function onResize() {
        applyPosition();
    }

    function updateConnectionState() {
        if (!el) { return; }
        var connected = document.documentElement.classList.contains('noVNC_connected');
        el.classList.toggle('anosp--idle', !connected);
        el.title = connected ? '拖动滑块滚动远端屏幕' : '尚未连接 VNC';

        // Do not sit on top of a native panel (settings, clipboard,
        // credentials, ...). The pad is only useful on the desktop.
        var overlay = document.querySelector(
            '.noVNC_panel.noVNC_open, #noVNC_connect_dlg.noVNC_open, ' +
            '#noVNC_credentials_dlg.noVNC_open, ' +
            '#noVNC_verify_server_dlg.noVNC_open'
        );
        // The on-screen keyboard is large enough to cover the pad; treat it
        // as an overlay so the two custom widgets never overlap.
        var kbOpen = !!(window.AnoKeyboard && window.AnoKeyboard.isOpen &&
                        window.AnoKeyboard.isOpen());
        // Only show the custom controls while the desktop is controllable.
        // In "View only" mode (or while not connected) the three non-native
        // floating widgets must be completely out of the way.
        var operable = !window.AnoControl || window.AnoControl.canControl();
        var hide = !operable || !!overlay || kbOpen;
        el.classList.toggle('anosp--hidden', hide);
        if (restoreBtn) {
            restoreBtn.classList.toggle('anosp--hidden', hide);
        }
        if (wasHidden === true && !hide && window.AnoFloaters) {
            setTimeout(window.AnoFloaters.resolve, 260);
        }
        wasHidden = hide;
    }

    function init() {
        el = $('anosp');
        if (!el) { return; }
        head = $('anospHead');
        track = $('anospTrack');
        thumb = $('anospThumb');
        upBtn = $('anospUp');
        downBtn = $('anospDown');
        collapseBtn = $('anospCollapse');
        restoreBtn = $('anospRestore');

        loadState();
        applyPosition();
        setCollapsed(state.collapsed, false);

        el.addEventListener('pointerdown', onDown);
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onCancel);
        el.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });

        upBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            emitStep(-1);
        });
        downBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            emitStep(1);
        });
        collapseBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            setCollapsed(true);
        });
        restoreBtn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            setCollapsed(false);
        });

        window.addEventListener('resize', onResize);
        window.addEventListener('orientationchange', function () {
            setTimeout(applyPosition, 250);
        });

        // 500 ms keeps the pad from staying invisible for up to a second
        // after a native dialog closes (before that it looked like a missed
        // drag on a fast first interaction).
        setInterval(updateConnectionState, 500);
        updateConnectionState();

        // React immediately when the keyboard opens/closes instead of waiting
        // for the 1 s poll.
        document.addEventListener('anokbvisibility', updateConnectionState);

        window.AnoScrollPad = {
            state: state,
            applyPosition: applyPosition,
            place: place,
            placeRestoreTop: placeRestoreTop,
            setPosition: function (left, top) {
                state.left = left;
                state.top = top;
                applyPosition();
                saveState();
            },
            setRestoreTop: function (top) {
                state.restoreTop = clamp(top, 8, window.innerHeight - 70);
                applyPosition();
                saveState();
            }
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
