/*
 * Verify that the A-side can actually render .docx / .pptx / .xlsx / .doc / .ppt.
 *
 * The user reported "ppt, docx 等格式还是不能打开观看". This loads the REAL
 * vendor libraries and the REAL kindOf() mapping, then runs the same
 * conversion each renderer performs, so a failure is a real failure rather
 * than a guess.
 *
 * Run:  node test_office.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'client-A');
const VENDOR = path.join(ROOT, 'vendor');
const FIX = path.join(__dirname, 'test-office');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else {
        fail++; failures.push(name);
        console.log('FAIL  ' + name + '  -- ' + (detail || ''));
    }
}

// ------------------------------------------------- minimal browser surface
global.window = global;
global.self = global;
// NOTE: `navigator` is a read-only global in modern Node, so it is not stubbed.
global.document = {
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
    head: { appendChild() {} },
    getElementsByTagName: () => [],
};
global.DOMParser = class {
    parseFromString(str) {
        return {
            _s: str,
            querySelector: () => null,
            getElementsByTagName: (tag) => {
                // Enough XML parsing for the pptx text extraction under test.
                const out = [];
                const re = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>', 'g');
                let m;
                while ((m = re.exec(str))) { out.push({ textContent: m[1] }); }
                return out;
            },
        };
    }
};

// ------------------------------------------------------- the real kindOf()
// Extracted from preview.js so this test tracks the shipping mapping.
const previewSrc = fs.readFileSync(path.join(ROOT, 'js', 'preview.js'), 'utf8');
const kindFn = previewSrc.match(/function kindOf\(name, mime\)\s*\{[\s\S]*?\n    \}/);
check('kindOf() found in preview.js', !!kindFn);

// Rebuild it standalone (it only depends on extOf).
function extOf(name) {
    const s = String(name || '');
    const i = s.lastIndexOf('.');
    return i < 0 ? '' : s.slice(i + 1).toLowerCase();
}
let kindOf = null;
if (kindFn) {
    // eslint-disable-next-line no-new-func
    kindOf = new Function('extOf', 'return ' + kindFn[0].replace(/^function kindOf/, 'function') + ';')(extOf);
}

check('kindOf exists', typeof kindOf === 'function');

if (typeof kindOf === 'function') {
    check('kindOf .docx -> docx', kindOf('a.docx', '') === 'docx', kindOf('a.docx', ''));
    check('kindOf .pptx -> pptx', kindOf('a.pptx', '') === 'pptx', kindOf('a.pptx', ''));
    check('kindOf .xlsx -> sheet', kindOf('a.xlsx', '') === 'sheet', kindOf('a.xlsx', ''));
    check('kindOf .pdf -> pdf', kindOf('a.pdf', '') === 'pdf', kindOf('a.pdf', ''));

    // These are the ones the user is complaining about.
    console.log('       .doc -> ' + kindOf('a.doc', ''));
    console.log('       .ppt -> ' + kindOf('a.ppt', ''));
    console.log('       .xls -> ' + kindOf('a.xls', ''));
    check('kindOf .doc is NOT silently "other"', kindOf('a.doc', '') !== 'other',
        'got ' + kindOf('a.doc', ''));
    check('kindOf .ppt is NOT silently "other"', kindOf('a.ppt', '') !== 'other',
        'got ' + kindOf('a.ppt', ''));
    check('kindOf .xls is NOT silently "other"', kindOf('a.xls', '') !== 'other',
        'got ' + kindOf('a.xls', ''));
}

// ------------------------------------------------------- real conversions
// mammoth (docx)
try {
    const mammothSrc = fs.readFileSync(path.join(VENDOR, 'mammoth.browser.min.js'), 'utf8');
    const mod = { exports: {} };
    // The browser build attaches to `window`; give it one.
    const sandbox = { window: {}, self: {}, module: mod, exports: mod.exports };
    // eslint-disable-next-line no-new-func
    new Function('window', 'self', 'module', 'exports', mammothSrc)
        .call(sandbox, sandbox.window, sandbox.self, mod, mod.exports);
    const mammoth = sandbox.window.mammoth || mod.exports;
    check('mammoth library loads', !!(mammoth && mammoth.convertToHtml));

    if (mammoth && mammoth.convertToHtml) {
        const buf = fs.readFileSync(path.join(FIX, 'sample.docx'));
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        mammoth.convertToHtml({ arrayBuffer: ab }).then((r) => {
            check('docx converts to HTML', /Hello DOCX/.test(r.value || ''),
                JSON.stringify((r.value || '').slice(0, 80)));
            finishDocx();
        }).catch((e) => {
            check('docx converts to HTML', false, String(e && e.message || e));
            finishDocx();
        });
    } else {
        finishDocx();
    }
} catch (e) {
    check('mammoth library loads', false, String(e && e.message || e));
    finishDocx();
}

function finishDocx() {
    // JSZip (pptx)
    try {
        const jsSrc = fs.readFileSync(path.join(VENDOR, 'jszip.min.js'), 'utf8');
        const mod = { exports: {} };
        const sandbox = { window: {}, self: {} };
        // eslint-disable-next-line no-new-func
        new Function('window', 'self', 'module', 'exports', jsSrc)
            .call(sandbox, sandbox.window, sandbox.self, mod, mod.exports);
        const JSZip = sandbox.window.JSZip || mod.exports;
        check('JSZip library loads', !!JSZip);

        if (JSZip) {
            const buf = fs.readFileSync(path.join(FIX, 'sample.pptx'));
            JSZip.loadAsync(buf).then(async (zip) => {
                const slides = Object.keys(zip.files).filter((n) =>
                    /^ppt\/slides\/slide\d+\.xml$/.test(n));
                check('pptx: slides discovered', slides.length === 2, slides.join(','));
                const xml = await zip.file(slides[0]).async('string');
                check('pptx: slide xml reads and contains text',
                    /Slide One/.test(xml), xml.slice(0, 60));
                finishPptx();
            }).catch((e) => {
                check('pptx: slides discovered', false, String(e && e.message || e));
                finishPptx();
            });
        } else {
            finishPptx();
        }
    } catch (e) {
        check('JSZip library loads', false, String(e && e.message || e));
        finishPptx();
    }
}

function finishPptx() {
    // SheetJS (xlsx)
    try {
        const xSrc = fs.readFileSync(path.join(VENDOR, 'xlsx.full.min.js'), 'utf8');
        // Its UMD wrapper tests `typeof exports !== "undefined"` FIRST and only
        // then falls through to `window.XLSX`. In a real browser neither
        // `exports` nor `module` exists, so preview.js gets window.XLSX. Pass
        // only `window` here to exercise that same browser branch, otherwise
        // this harness fails for a reason the product never hits.
        const sandbox = { window: {}, self: {} };
        // eslint-disable-next-line no-new-func
        new Function('window', 'self', xSrc)
            .call(sandbox, sandbox.window, sandbox.self);
        const XLSX = sandbox.window.XLSX;
        check('SheetJS library loads', !!(XLSX && XLSX.read));

        if (XLSX && XLSX.read) {
            const buf = fs.readFileSync(path.join(FIX, 'sample.xlsx'));
            const wb = XLSX.read(new Uint8Array(buf), { type: 'array' });
            check('xlsx: workbook parsed', !!(wb && wb.SheetNames && wb.SheetNames.length),
                wb && wb.SheetNames && wb.SheetNames.join(','));
            let html = '';
            try {
                html = XLSX.utils.sheet_to_html(wb.Sheets[wb.SheetNames[0]]);
            } catch (e) { /* reported below */ }
            check('xlsx: sheet_to_html produces a table',
                /<table/i.test(html), JSON.stringify(html.slice(0, 60)));
        }
    } catch (e) {
        check('SheetJS library loads', false, String(e && e.message || e));
    }

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    if (failures.length) { console.log('failed: ' + failures.join(' | ')); }
    process.exit(fail ? 1 : 0);
}
