/*
 * Regression-check the VSCode shell rework in index.html + app.js.
 *
 * The browser cannot be launched in this sandbox (named-pipe restriction), so
 * this parses the real index.html and loads the real app.js against a DOM
 * stub, then asserts the structural contract the UI depends on:
 *
 *   - the activity bar holds the two source buttons as ICONS (no text labels)
 *   - the old full-width segmented bar is gone
 *   - the editor exposes a fullscreen control wired to a real method
 *   - the media viewer's fullscreen path is untouched
 *   - every element app.js caches actually exists in the HTML
 *
 * Run:  node test_ui_shell.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'client-A');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

let pass = 0, fail = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; failed.push(name); console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}

// ------------------------------------------------------------ markup shape
check('activity bar (#rail) exists', /id="rail"/.test(html));
check('segB lives inside the rail',
    /id="rail"[\s\S]*?id="segB"[\s\S]*?<\/nav>/.test(html));
check('segLocal lives inside the rail',
    /id="rail"[\s\S]*?id="segLocal"[\s\S]*?<\/nav>/.test(html));
check('segPath (路径读取) lives inside the rail',
    /id="rail"[\s\S]*?id="segPath"[\s\S]*?<\/nav>/.test(html));
check('the third source has its own icon', /id="i-device"/.test(html));
check('devfs.js is loaded before app.js',
    html.indexOf('js/devfs.js') !== -1 &&
    html.indexOf('js/devfs.js') < html.indexOf('js/app.js'));

// The rail must be icons only - no visible text labels.
const railBlock = (html.match(/<nav id="rail"[\s\S]*?<\/nav>/) || [''])[0];
check('rail has no text labels ("B 端文件" is only a title/aria)',
    !/>\s*B\s*端\s*文件\s*</.test(railBlock) && !/>\s*本机文件\s*</.test(railBlock),
    railBlock.replace(/\s+/g, ' ').slice(0, 140));
check('rail buttons carry title + aria-label',
    /title="B 端文件"/.test(railBlock) && /aria-label="B 端文件"/.test(railBlock));

check('old segmented bar (.segbar) is gone', !/class="segbar"/.test(html));
check('old railExplorer/railEditor buttons are gone',
    !/id="railExplorer"/.test(html) && !/id="railEditor"/.test(html));

check('editor has a fullscreen button', /id="editorFull"/.test(html));
check('media viewer keeps its fullscreen button', /id="mediaFull"/.test(html));
check('tab strip exists', /id="tabs"/.test(html));
check('editor pane exists', /id="editorText"/.test(html));

// The bulky two-line brand block must be gone.
check('brand no longer uses .brand-text h1/p', !/class="brand-text"/.test(html));
check('connection state is a single compact line', /id="connSub"/.test(html));

// ------------------------------------------------- app.js <-> html contract
// Load the real app.js against a stub document that records every getElementById.
const wanted = new Set();
global.document = {
    createElement: () => ({
        style: {}, className: '', children: [],
        appendChild() {}, setAttribute() {}, addEventListener() {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    }),
    getElementById: (id) => {
        wanted.add(id);
        // Return a permissive stub so cache()/bind() do not throw.
        return {
            id, style: {}, className: '', innerHTML: '', textContent: '', value: '',
            hidden: false, checked: false, children: [],
            appendChild() {}, insertBefore() {}, remove() {}, querySelector: () => null,
            setAttribute() {}, getAttribute: () => null,
            addEventListener() {}, closest: () => null,
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        };
    },
    querySelector: () => null,
    addEventListener() {},
    head: { appendChild() {} },
    body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } },
};
global.window = {
    addEventListener() {}, AbortController: null, innerWidth: 412,
    WH: { Api: {}, DB: { ROOT: 'root' }, Preview: {}, fmtSize: () => '', extOf: () => '' },
    localStorage: { getItem: () => null, setItem() {} },
    indexedDB: null,
};
global.requestAnimationFrame = (f) => setTimeout(f, 0);
// NOTE: `navigator` is a read-only global in modern Node and is left alone.

const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
let bootError = null;
try {
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'requestAnimationFrame', appSrc)
        .call(global, global.window, global.document, global.requestAnimationFrame);
} catch (e) {
    bootError = e;
}
// The IIFE only defines App; init() runs on DOMContentLoaded, so a boot error
// here means the file itself is broken.
check('app.js evaluates without throwing', !bootError, bootError && bootError.message);

const App = global.window.WH && global.window.WH.UI;
check('WH.UI is exported', !!App);
check('editor fullscreen method exists',
    !!(App && typeof App.toggleEditorFullscreen === 'function'));
check('media viewer fullscreen method still exists',
    !!(App && typeof App.toggleViewerFullscreen === 'function'));

// cache()/bind() normally run from init() on DOMContentLoaded. Call cache()
// explicitly so the cached-element assertions below inspect the real map
// rather than an empty one.
if (App && typeof App.cache === 'function') {
    try { App.cache(); } catch (e) {
        check('App.cache() runs', false, e && e.message);
    }
}

// Every id app.js asked for must exist in the HTML (catches stale cache refs
// left behind by this rework).
const idSet = new Set((html.match(/id="[^"]+"/g) || []).map((s) => s.slice(4, -1)));
const missing = [...wanted].filter((id) => !idSet.has(id));
check('every cached element id exists in index.html',
    missing.length === 0, missing.length ? 'missing: ' + missing.join(', ') : '');

// And the elements this rework removed must no longer be requested.
check('app.js no longer caches railExplorer/railEditor',
    !wanted.has('railExplorer') && !wanted.has('railEditor'));
check('app.js caches editorFull', wanted.has('editorFull'));

// ------------------------------------------------------------- CSS contract
const css = fs.readFileSync(path.join(ROOT, 'css', 'app.css'), 'utf8');
check('CSS defines a vertical .rail', /\.rail\s*\{[\s\S]*?flex-direction:\s*column/.test(css));
check('CSS defines .editor-text.editor-fs', /\.editor-text\.editor-fs/.test(css));
check('fullscreen CSS avoids the inset shorthand (tablet)',
    !/\.editor-text\.editor-fs[^}]*inset\s*:/.test(css));
check('media fullscreen CSS still present', /\.editor-media\.media-fs/.test(css));
check('CSS no longer styles .segbar', !/^\.segbar\s*\{/m.test(css));
check('CSS defines .conn-sub', /\.conn-sub\s*\{/.test(css));

// Image viewer: no leftover zoom hint / − 1:1 ＋ toolbar, gestures remain.
const previewSrc = fs.readFileSync(path.join(ROOT, 'js', 'preview.js'), 'utf8');
check('image viewer renders no zoom hint or toolbar UI',
    !/image-tools/.test(previewSrc) && !/image-hint/.test(previewSrc) &&
    !/两指缩放/.test(previewSrc));
check('image viewer still supports pinch / pan / double-tap gestures',
    /pointers\.size === 2/.test(previewSrc) && /pointermove/.test(previewSrc) &&
    /lastTap/.test(previewSrc));
check('CSS no longer styles the removed image-tools / image-hint',
    !/\.image-tools\s*\{/.test(css) && !/\.image-hint\s*\{/.test(css));

console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
if (failed.length) { console.log('failed: ' + failed.join(' | ')); }
process.exit(fail ? 1 : 0);
