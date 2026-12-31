/*
 * AnoVNC shared control-state probe for the custom floating widgets.
 *
 * The scroll pad, mouse-mode tab and on-screen keyboard are only useful
 * while the remote desktop can actually be controlled.  They must stay out
 * of the way when noVNC is in "View only" mode or when there is no live
 * connection.  The native noVNC UI remains the single source of truth:
 *   - connected: <html class="noVNC_connected"> (set by UI.updateVisualState)
 *   - view-only: UI.rfb.viewOnly / the noVNC_setting_view_only checkbox
 * (The file lives in phone-src and is copied to app/controlstate.js.)
 */
(function () {
    'use strict';

    function viewOnly() {
        try {
            if (window.UI && UI.rfb && typeof UI.rfb.viewOnly === 'boolean') {
                return UI.rfb.viewOnly;
            }
        } catch (e) { /* ignore */ }
        var box = document.getElementById('noVNC_setting_view_only');
        if (box) { return !!box.checked; }
        try {
            return localStorage.getItem('noVNC_setting_view_only') === 'true';
        } catch (e) {
            return false;
        }
    }

    function connected() {
        return document.documentElement.classList.contains('noVNC_connected');
    }

    function canControl() {
        return connected() && !viewOnly();
    }

    window.AnoControl = {
        viewOnly: viewOnly,
        connected: connected,
        canControl: canControl
    };
})();
