/*
 * WebHeadless canvas renderer + touch/mouse input.
 *
 * Touch mode: drag = scroll the remote page, tap = click, long press = right
 * click. Mouse mode: drag moves the remote cursor, tap clicks.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};

    function View(canvas, net) {
        this.canvas = canvas;
        this.stage = canvas.parentElement;
        this.net = net;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.imgW = 480;
        this.imgH = 900;
        this.pending = null;
        this.decoding = false;
        this.hasFrame = false;
        this.mode = 'scroll';
        this.onFrame = null;

        this.pointers = new Map();
        this.gesture = null;
        this.multi = false;
        this.wheelAcc = { x: 0, y: 0, nx: 0.5, ny: 0.5 };
        this.wheelTimer = 0;
        this.moveAcc = null;
        this.moveRaf = 0;
        this.inertiaRaf = 0;

        this._bind();
        this.layout();

        var self = this;
        // Never leave a synthetic mouse button held down if the page loses
        // focus or the socket drops mid-gesture.
        window.addEventListener('blur', function () { self._releaseAll(true); });
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) { self._releaseAll(true); }
        });
        if (net && typeof net.on === 'function') {
            net.on('close', function () { self._releaseAll(true); });
        }
        if (window.ResizeObserver) {
            this.ro = new ResizeObserver(function () { self.layout(); });
            this.ro.observe(this.stage);
        }
        window.addEventListener('resize', function () { self.layout(); });
        window.addEventListener('orientationchange', function () {
            setTimeout(function () { self.layout(); }, 220);
        });
        canvas.style.visibility = 'hidden';
    }

    View.prototype.setMode = function (mode) {
        this.mode = mode === 'mouse' ? 'mouse' : 'scroll';
        this.canvas.style.cursor = this.mode === 'mouse' ? 'crosshair' : 'default';
    };

    View.prototype.layout = function () {
        if (!this.stage || !this.imgW || !this.imgH) { return; }
        var availW = this.stage.clientWidth;
        var availH = this.stage.clientHeight;
        if (availW < 10 || availH < 10) { return; }
        var pad = window.innerWidth >= 640 ? 32 : 0;
        var scale = Math.min((availW - pad) / this.imgW, (availH - pad) / this.imgH);
        if (!isFinite(scale) || scale <= 0) { return; }
        var w = Math.max(1, Math.floor(this.imgW * scale));
        var h = Math.max(1, Math.floor(this.imgH * scale));
        this.canvas.style.width = w + 'px';
        this.canvas.style.height = h + 'px';
    };

    View.prototype.setFrame = function (buffer) {
        var blob;
        try {
            blob = new Blob([buffer], { type: 'image/jpeg' });
        } catch (e) {
            return;
        }
        this.pending = blob;
        if (!this.decoding) {
            this._decodeLoop();
        }
    };

    View.prototype._decodeLoop = function () {
        var self = this;
        this.decoding = true;

        function done() {
            if (self.pending) {
                self._decodeLoop();
            } else {
                self.decoding = false;
            }
        }

        if (!this.pending) {
            this.decoding = false;
            return;
        }
        var blob = this.pending;
        this.pending = null;

        if (window.createImageBitmap) {
            createImageBitmap(blob).then(function (bitmap) {
                self._drawBitmap(bitmap);
                try { bitmap.close(); } catch (e) { /* ignore */ }
                done();
            }).catch(function () {
                self._decodeWithImage(blob, done);
            });
        } else {
            this._decodeWithImage(blob, done);
        }
    };

    View.prototype._decodeWithImage = function (blob, done) {
        var self = this;
        var url = URL.createObjectURL(blob);
        var img = new Image();
        img.onload = function () {
            self._drawBitmap(img);
            URL.revokeObjectURL(url);
            done();
        };
        img.onerror = function () {
            URL.revokeObjectURL(url);
            done();
        };
        img.src = url;
    };

    View.prototype._drawBitmap = function (bitmap) {
        var w = bitmap.width || bitmap.naturalWidth;
        var h = bitmap.height || bitmap.naturalHeight;
        if (!w || !h) { return; }
        if (this.canvas.width !== w || this.canvas.height !== h) {
            this.canvas.width = w;
            this.canvas.height = h;
        }
        try {
            this.ctx.drawImage(bitmap, 0, 0, w, h);
        } catch (e) {
            return;
        }
        this.imgW = w;
        this.imgH = h;
        this.canvas.style.visibility = 'visible';
        if (!this.hasFrame) {
            this.hasFrame = true;
        }
        this.layout();
        if (this.onFrame) {
            this.onFrame();
        }
    };

    View.prototype._norm = function (ev) {
        var r = this.canvas.getBoundingClientRect();
        if (!r.width || !r.height) { return null; }
        var x = (ev.clientX - r.left) / r.width;
        var y = (ev.clientY - r.top) / r.height;
        if (x < -0.02 || x > 1.02 || y < -0.02 || y > 1.02) { return null; }
        return {
            x: Math.max(0, Math.min(1, x)),
            y: Math.max(0, Math.min(1, y)),
            rect: r,
        };
    };

    View.prototype._scale = function (rect) {
        return rect.width ? this.imgW / rect.width : 1;
    };

    View.prototype._send = function (obj) {
        return this.net.send(obj);
    };

    View.prototype._bind = function () {
        var self = this;
        var c = this.canvas;

        c.addEventListener('pointerdown', function (e) { self._down(e); });
        c.addEventListener('pointermove', function (e) { self._move(e); });
        c.addEventListener('pointerup', function (e) { self._up(e); });
        c.addEventListener('pointercancel', function (e) { self._cancel(e); });
        c.addEventListener('lostpointercapture', function (e) { self._cancel(e); });
        c.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        // If a tap starts on the canvas but the finger lifts elsewhere (a sheet
        // opened over it, the finger slid off, etc.), the canvas never sees
        // pointerup. Release that pointer globally so it cannot wedge the
        // "multi-touch" state.
        window.addEventListener('pointerup', function (e) {
            if (self.pointers.has(e.pointerId)) { self._up(e); }
        }, true);
        window.addEventListener('pointercancel', function (e) {
            if (self.pointers.has(e.pointerId)) { self._cancel(e); }
        }, true);

        c.addEventListener('wheel', function (e) {
            var p = self._norm(e);
            if (!p) { return; }
            e.preventDefault();
            var scale = self._scale(p.rect);
            self._queueWheel(p, e.deltaX * scale, e.deltaY * scale);
        }, { passive: false });
    };

    View.prototype._down = function (ev) {
        var self = this;
        if (ev.pointerType === 'mouse' && ev.button === 2) {
            var pr = this._norm(ev);
            if (pr) { this._send({ t: 'mouse', a: 'click', x: pr.x, y: pr.y, button: 'right' }); }
            ev.preventDefault();
            return;
        }
        var p = this._norm(ev);
        if (!p) { return; }
        ev.preventDefault();
        try { this.canvas.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        this._stopInertia();

        // Track EVERY pointer, not just the gesture pointer.  The old code
        // ignored the second finger without adding it to `pointers`, and the
        // first finger's `_up` also bailed out because the gesture had been
        // cleared.  `pointers` therefore stayed non-empty forever, and every
        // later touch was treated as "still multi-touch" and ignored.
        this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (this.pointers.size > 1) {
            this.multi = true;
            this._cancelGesture(true);
            return;
        }

        var g = {
            id: ev.pointerId,
            startX: ev.clientX,
            startY: ev.clientY,
            lastX: ev.clientX,
            lastY: ev.clientY,
            startT: performance.now(),
            lastT: performance.now(),
            nx: p.x,
            ny: p.y,
            moved: false,
            longFired: false,
            timer: 0,
            velocity: 0,
        };
        this.gesture = g;
        this.multi = false;

        if (this.mode === 'mouse') {
            this._send({ t: 'mouse', a: 'move', x: p.x, y: p.y });
            this._send({ t: 'mouse', a: 'down', x: p.x, y: p.y, button: 'left' });
        } else {
            g.timer = setTimeout(function () {
                if (!g.moved && self.gesture === g) {
                    g.longFired = true;
                    self._send({ t: 'mouse', a: 'click', x: g.nx, y: g.ny, button: 'right' });
                    if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) { /* ignore */ } }
                }
            }, 560);
        }
    };

    View.prototype._cancelGesture = function (sendUp) {
        var g = this.gesture;
        if (!g) { return; }
        clearTimeout(g.timer);
        this.gesture = null;
        if (sendUp && this.mode === 'mouse') {
            this._send({ t: 'mouse', a: 'up', x: g.nx, y: g.ny, button: 'left' });
        }
    };

    View.prototype._releaseAll = function (sendUp) {
        this._cancelGesture(sendUp);
        this.pointers.clear();
        this.multi = false;
    };

    View.prototype._move = function (ev) {
        if (this.pointers.has(ev.pointerId)) {
            this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        }
        var g = this.gesture;
        if (!g || g.id !== ev.pointerId) { return; }
        var p = this._norm(ev);
        if (!p) { return; }
        ev.preventDefault();

        var total = Math.abs(ev.clientX - g.startX) + Math.abs(ev.clientY - g.startY);
        if (total > 8 && !g.moved) {
            g.moved = true;
            clearTimeout(g.timer);
        }

        if (this.mode === 'mouse') {
            this._queueMove(p);
        } else if (g.moved) {
            var scale = this._scale(p.rect);
            var dx = (g.lastX - ev.clientX) * scale;
            var dy = (g.lastY - ev.clientY) * scale;
            this._queueWheel(p, dx, dy);
        }

        var now = performance.now();
        var dt = Math.max(1, now - g.lastT);
        if (this.mode === 'scroll' && g.moved) {
            g.velocity = (g.lastY - ev.clientY) / dt;
        }
        g.lastX = ev.clientX;
        g.lastY = ev.clientY;
        g.lastT = now;
    };

    View.prototype._up = function (ev) {
        // Always drop the pointer, even when it was the second finger and no
        // gesture belongs to it.
        this.pointers.delete(ev.pointerId);
        var g = this.gesture;
        if (!g || g.id !== ev.pointerId) {
            if (this.pointers.size === 0) { this.multi = false; }
            return;
        }
        ev.preventDefault();
        clearTimeout(g.timer);
        this.gesture = null;

        var p = this._norm(ev);
        if (!p) { p = { x: g.nx, y: g.ny }; }

        if (this.mode === 'mouse') {
            this._send({ t: 'mouse', a: 'up', x: p.x, y: p.y, button: 'left' });
        } else if (!this.multi) {
            var duration = performance.now() - g.startT;
            if (!g.moved && !g.longFired && duration < 700) {
                this._send({ t: 'mouse', a: 'click', x: p.x, y: p.y, button: 'left' });
            } else if (g.moved && Math.abs(g.velocity) > 0.08) {
                this._inertia(p, g.velocity);
            }
        }

        if (this.pointers.size === 0) { this.multi = false; }
    };

    View.prototype._cancel = function (ev) {
        this.pointers.delete(ev.pointerId);
        var g = this.gesture;
        if (g && g.id === ev.pointerId) {
            this._cancelGesture(true);
        }
        if (this.pointers.size === 0) { this.multi = false; }
    };

    View.prototype._queueMove = function (p) {
        var self = this;
        this.moveAcc = { x: p.x, y: p.y };
        if (this.moveRaf) { return; }
        this.moveRaf = requestAnimationFrame(function () {
            self.moveRaf = 0;
            if (!self.moveAcc) { return; }
            var a = self.moveAcc;
            self.moveAcc = null;
            self._send({ t: 'mouse', a: 'move', x: a.x, y: a.y });
        });
    };

    View.prototype._queueWheel = function (p, dx, dy) {
        var self = this;
        this.wheelAcc.nx = p.x;
        this.wheelAcc.ny = p.y;
        this.wheelAcc.x += dx;
        this.wheelAcc.y += dy;
        if (this.wheelTimer) { return; }
        this.wheelTimer = setTimeout(function () {
            self.wheelTimer = 0;
            var a = self.wheelAcc;
            self.wheelAcc = { x: 0, y: 0, nx: a.nx, ny: a.ny };
            if (!a.x && !a.y) { return; }
            self._send({
                t: 'mouse', a: 'wheel',
                x: a.nx, y: a.ny,
                dx: Math.round(a.x), dy: Math.round(a.y),
            });
        }, 30);
    };

    View.prototype._stopInertia = function () {
        if (this.inertiaRaf) {
            cancelAnimationFrame(this.inertiaRaf);
            this.inertiaRaf = 0;
        }
    };

    View.prototype._inertia = function (p, velocity) {
        var self = this;
        this._stopInertia();
        var v = velocity;
        var last = performance.now();
        var nx = p.x;
        var ny = p.y;
        function step(now) {
            var dt = Math.max(8, Math.min(40, now - last));
            last = now;
            v *= 0.94;
            if (Math.abs(v) < 0.012) {
                self.inertiaRaf = 0;
                return;
            }
            // velocity is px/ms in CSS pixels; convert to remote pixels.
            var rect = self.canvas.getBoundingClientRect();
            var scale = self._scale(rect);
            self._queueWheel({ x: nx, y: ny }, 0, v * dt * scale);
            self.inertiaRaf = requestAnimationFrame(step);
        }
        this.inertiaRaf = requestAnimationFrame(step);
    };

    WH.View = View;
})();
