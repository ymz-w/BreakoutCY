/*
 * AnoVNC-limited bundle entry.
 *
 * Reuses the noVNC 1.7.0 core client from the AnoVNC project.  Only the RFB
 * class is exported; the noVNC UI is deliberately not imported, so there is
 * no sidebar, settings panel or other UI to remove at runtime.
 */
import RFB from '../../noVNC/core/rfb.js';

window.AnoRFB = RFB;

export default RFB;
