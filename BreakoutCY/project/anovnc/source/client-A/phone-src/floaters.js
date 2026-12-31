/*
 * AnoVNC floating-widget layout helper.
 *
 * The custom floating widgets (scroll pad, mouse-mode tab, keyboard toggle
 * and the scroll pad's restore tab) must never overlap each other.
 *
 * Layout rules:
 *   - the keyboard toggle and mouse-mode tab are anchored to the right edge
 *     and can only move vertically;
 *   - the scroll pad is freely positioned by the user;
 *   - collision avoidance is VISUAL-ONLY.  It never writes a nudge into
 *     localStorage, so an automatic bump can never replace the position the
 *     user saved (the old code could persist a fallback position on the left
 *     side and make a widget "jump left" after a restart);
 *   - when the scroll pad has to step aside it prefers moving vertically and
 *     keeps its horizontal (right-edge) position whenever possible.
 */
(function () {
    'use strict';

    var GAP = 8;
    var TOGGLE_TOP_KEY = 'anotoggle.top.v1';
    var timer = 0;
    var pointerDown = false;
    var toggleDrag = null;
    var toggleMoved = false;
    var toggleResetTimer = 0;
    var restoreDrag = null;
    var restoreMoved = false;
    var restoreResetTimer = 0;

    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
    function $(id) { return document.getElementById(id); }

    function visible(el) {
        if (!el || el.hidden) { return false; }
        var cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') { return false; }
        if (parseFloat(cs.opacity) === 0) { return false; }
        return el.offsetWidth > 0 && el.offsetHeight > 0;
    }

    function rect(el) {
        var r = el.getBoundingClientRect();
        return {
            left: r.left, top: r.top, right: r.right, bottom: r.bottom,
            width: r.width, height: r.height
        };
    }

    function overlap(a, b) {
        return (a.left < b.right + GAP) && (a.right + GAP > b.left) &&
               (a.top < b.bottom + GAP) && (a.bottom + GAP > b.top);
    }

    function placeModeTop(top) {
        if (window.AnoMouseMode && window.AnoMouseMode.placeTop) {
            window.AnoMouseMode.placeTop(top);
        }
    }

    function placePad(left, top) {
        if (window.AnoScrollPad && window.AnoScrollPad.place) {
            window.AnoScrollPad.place(left, top);
        }
    }

    // Nearest free vertical position for a right-docked tab.  All
    // obstacles are considered at once, so the result can never bounce
    // between two neighbours (which the old pairwise nudge could do).
    function freeTop(el, obstacles) {
        var a = rect(el);
        var h = a.height;
        var maxT = Math.max(4, window.innerHeight - h - 4);
        var tops = [];
        function add(t) {
            t = clamp(t, 4, maxT);
            if (tops.indexOf(t) === -1) { tops.push(t); }
        }
        add(a.top);
        add(4);
        add(maxT);
        for (var i = 0; i < obstacles.length; i++) {
            add(obstacles[i].top - h - GAP);
            add(obstacles[i].bottom + GAP);
        }
        tops.sort(function (x, y) {
            return Math.abs(x - a.top) - Math.abs(y - a.top);
        });
        for (var t = 0; t < tops.length; t++) {
            var candidate = {
                left: a.left, top: tops[t], right: a.left + a.width,
                bottom: tops[t] + h, width: a.width, height: h
            };
            var ok = true;
            for (var j = 0; j < obstacles.length; j++) {
                if (overlap(candidate, obstacles[j])) { ok = false; break; }
            }
            if (ok) { return tops[t]; }
        }
        return null;
    }

    // Nearest free 2D position for the scroll pad.  Vertical moves (which
    // preserve the pad's right-edge alignment) are always preferred; a
    // horizontal move is only a last resort.
    function freePosition(el, obstacles) {
        var a = rect(el);
        var w = a.width, h = a.height;
        var maxL = Math.max(4, window.innerWidth - w - 4);
        var maxT = Math.max(4, window.innerHeight - h - 4);
        var candidates = [];
        function add(left, top, vertical) {
            left = clamp(left, 4, maxL);
            top = clamp(top, 4, maxT);
            for (var i = 0; i < candidates.length; i++) {
                if (Math.abs(candidates[i].left - left) < 0.5 &&
                    Math.abs(candidates[i].top - top) < 0.5) {
                    if (vertical) { candidates[i].vertical = true; }
                    return;
                }
            }
            candidates.push({ left: left, top: top, vertical: !!vertical });
        }
        add(a.left, a.top, true);
        add(a.left, 4, true);
        add(a.left, maxT, true);
        for (var i = 0; i < obstacles.length; i++) {
            var b = obstacles[i];
            add(a.left, b.top - h - GAP, true);
            add(a.left, b.bottom + GAP, true);
        }
        // Horizontal fallback only.
        for (var k = 0; k < obstacles.length; k++) {
            var o = obstacles[k];
            add(o.left - w - GAP, a.top, false);
            add(o.right + GAP, a.top, false);
        }
        candidates.sort(function (p, q) {
            if (p.vertical !== q.vertical) { return p.vertical ? -1 : 1; }
            var dp = Math.pow(p.left - a.left, 2) + Math.pow(p.top - a.top, 2);
            var dq = Math.pow(q.left - a.left, 2) + Math.pow(q.top - a.top, 2);
            return dp - dq;
        });
        for (var c = 0; c < candidates.length; c++) {
            var pos = candidates[c];
            var r = {
                left: pos.left, top: pos.top, right: pos.left + w,
                bottom: pos.top + h, width: w, height: h
            };
            var ok = true;
            for (var j = 0; j < obstacles.length; j++) {
                if (overlap(r, obstacles[j])) { ok = false; break; }
            }
            if (ok) { return { left: pos.left, top: pos.top }; }
        }
        return null;
    }

    function resolve() {
        var mode = $('anomode');
        var pad = $('anosp');
        var toggle = $('anoskToggle');
        var restore = $('anospRestore');
        var keyboard = $('anosk');

        if (mode && mode.classList.contains('anomode--dragging')) { return; }
        if (toggleDrag || restoreDrag) { return; }
        // While the keyboard is open the other widgets hide themselves, so
        // there is nothing to arrange.
        if (visible(keyboard)) { return; }

        // 1. The two right-docked edge tabs must not cover each other.  The
        //    keyboard tab gives way (visual only).
        if (visible(toggle) && visible(restore)) {
            var tr = rect(toggle);
            var rr = rect(restore);
            if (overlap(tr, rr)) {
                var newToggleTop = freeTop(toggle, [rr]);
                if (newToggleTop !== null) { applyToggleTop(newToggleTop); }
            }
        }

        // 2. Mouse-mode tab: vertical only, avoids every other widget.
        if (visible(mode)) {
            var modeObstacles = [];
            if (visible(toggle)) { modeObstacles.push(rect(toggle)); }
            if (visible(restore)) { modeObstacles.push(rect(restore)); }
            if (visible(pad)) { modeObstacles.push(rect(pad)); }
            var modeTop = freeTop(mode, modeObstacles);
            if (modeTop !== null) { placeModeTop(modeTop); }
        }

        // 3. Scroll pad: free position, avoids all tabs and the mode bar.
        if (visible(pad)) {
            var padObstacles = [];
            if (visible(toggle)) { padObstacles.push(rect(toggle)); }
            if (visible(restore)) { padObstacles.push(rect(restore)); }
            if (visible(mode)) { padObstacles.push(rect(mode)); }
            var padPos = freePosition(pad, padObstacles);
            if (padPos !== null) { placePad(padPos.left, padPos.top); }
        }
    }

    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(resolve, 60);
    }

    // ---- keyboard edge tab: vertical drag ------------------------------
    function applyToggleTop(top) {
        var toggle = $('anoskToggle');
        if (!toggle) { return; }
        var h = toggle.offsetHeight || 48;
        top = clamp(top, 4, Math.max(4, window.innerHeight - h - 4));
        toggle.style.top = top + 'px';
        toggle.style.bottom = 'auto';
        return top;
    }

    function saveToggleTop() {
        var toggle = $('anoskToggle');
        if (!toggle) { return; }
        try {
            localStorage.setItem(TOGGLE_TOP_KEY, String(toggle.getBoundingClientRect().top));
        } catch (e) { /* ignore */ }
    }

    function initToggleDrag() {
        var toggle = $('anoskToggle');
        if (!toggle) { return; }

        var saved = NaN;
        try { saved = parseFloat(localStorage.getItem(TOGGLE_TOP_KEY)); } catch (e) { saved = NaN; }
        if (isFinite(saved)) { applyToggleTop(saved); }

        toggle.addEventListener('pointerdown', function (ev) {
            if (ev.button !== undefined && ev.button !== 0) { return; }
            var r = toggle.getBoundingClientRect();
            toggleDrag = { y: ev.clientY, top: r.top };
            toggleMoved = false;
            clearTimeout(toggleResetTimer);
            if (toggle.setPointerCapture) {
                try { toggle.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
            }
        });

        toggle.addEventListener('pointermove', function (ev) {
            if (!toggleDrag) { return; }
            var dy = ev.clientY - toggleDrag.y;
            if (!toggleMoved && Math.abs(dy) < 6) { return; }
            toggleMoved = true;
            applyToggleTop(toggleDrag.top + dy);
            ev.preventDefault();
            ev.stopPropagation();
        });

        function end(ev) {
            if (!toggleDrag) { return; }
            toggleDrag = null;
            if (toggleMoved) {
                saveToggleTop();
                schedule();
                ev.preventDefault();
                ev.stopPropagation();
                // The click event comes right after pointerup; keep the flag
                // set long enough to swallow it, then reset for next time.
                clearTimeout(toggleResetTimer);
                toggleResetTimer = setTimeout(function () { toggleMoved = false; }, 400);
            }
        }
        toggle.addEventListener('pointerup', end);
        toggle.addEventListener('pointercancel', end);

        // Capture phase: runs before keyboard.js's bubble-phase click handler.
        toggle.addEventListener('click', function (ev) {
            if (!toggleMoved) { return; }
            ev.preventDefault();
            ev.stopImmediatePropagation();
        }, true);
    }

    // ---- scroll-pad restore tab: vertical drag ------------------------
    function initRestoreDrag() {
        var restore = $('anospRestore');
        if (!restore) { return; }

        restore.addEventListener('pointerdown', function (ev) {
            if (ev.button !== undefined && ev.button !== 0) { return; }
            var r = restore.getBoundingClientRect();
            restoreDrag = { y: ev.clientY, top: r.top };
            restoreMoved = false;
            clearTimeout(restoreResetTimer);
            if (restore.setPointerCapture) {
                try { restore.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
            }
        });

        restore.addEventListener('pointermove', function (ev) {
            if (!restoreDrag) { return; }
            var dy = ev.clientY - restoreDrag.y;
            if (!restoreMoved && Math.abs(dy) < 6) { return; }
            restoreMoved = true;
            var top = restoreDrag.top + dy;
            if (window.AnoScrollPad && window.AnoScrollPad.placeRestoreTop) {
                window.AnoScrollPad.placeRestoreTop(top);
            } else {
                restore.style.top = clamp(top, 8, window.innerHeight - 70) + 'px';
            }
            ev.preventDefault();
            ev.stopPropagation();
        });

        function end(ev) {
            if (!restoreDrag) { return; }
            restoreDrag = null;
            if (restoreMoved) {
                // Persist only what the user actually dragged to.
                if (window.AnoScrollPad && window.AnoScrollPad.setRestoreTop) {
                    var top = parseFloat(restore.style.top);
                    if (isFinite(top)) { window.AnoScrollPad.setRestoreTop(top); }
                }
                schedule();
                ev.preventDefault();
                ev.stopPropagation();
                clearTimeout(restoreResetTimer);
                restoreResetTimer = setTimeout(function () {
                    restoreMoved = false;
                }, 400);
            }
        }
        restore.addEventListener('pointerup', end);
        restore.addEventListener('pointercancel', end);
        restore.addEventListener('click', function (ev) {
            if (!restoreMoved) { return; }
            ev.preventDefault();
            ev.stopImmediatePropagation();
        }, true);
    }

    function init() {
        initToggleDrag();
        initRestoreDrag();

        window.addEventListener('pointerdown', function () { pointerDown = true; }, true);
        window.addEventListener('pointerup', function () {
            pointerDown = false;
            schedule();
        }, true);
        window.addEventListener('pointercancel', function () {
            pointerDown = false;
            schedule();
        }, true);
        window.addEventListener('resize', function () {
            var toggle = $('anoskToggle');
            if (toggle && toggle.style.top) {
                applyToggleTop(parseFloat(toggle.style.top));
            }
            schedule();
        });
        window.addEventListener('orientationchange', function () {
            setTimeout(function () {
                var toggle = $('anoskToggle');
                if (toggle && toggle.style.top) {
                    applyToggleTop(parseFloat(toggle.style.top));
                }
                resolve();
            }, 300);
        });
        document.addEventListener('anokbvisibility', schedule);

        setTimeout(resolve, 200);
        setInterval(function () {
            if (!document.hidden && !pointerDown) { resolve(); }
        }, 1500);

        window.AnoFloaters = { resolve: resolve, schedule: schedule };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
