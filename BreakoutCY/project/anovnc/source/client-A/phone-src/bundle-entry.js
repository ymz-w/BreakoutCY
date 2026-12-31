/*
 * AnoVNC bundle entry point.
 *
 * noVNC 1.7 is written as ES modules.  A page opened through file://
 * cannot load module scripts (the browser applies CORS to them), so the
 * whole module graph is pre-bundled into a classic IIFE by build.py.
 * The UI object is exported on window for boot.js and scrollpad.js.
 */

import '../../noVNC/app/error-handler.js';
import UI from '../../noVNC/app/ui.js';
import RFB from '../../noVNC/core/rfb.js';

window.UI = UI;
// Exposed for the floating mouse-mode bar and for the gesture tests.
// (The bar uses UI.rfb, but tests construct an RFB without a real server.)
window.AnoRFB = RFB;

export default UI;
