/*
 * Verify the "路径读取" (device filesystem) module.
 *
 * Two of the user's complaints are pinned down here:
 *   1. size used to show a constant ~3.4 KB - because the reference reported
 *      `text.length` (decoded character count) instead of real bytes
 *   2. the page must list a directory with the SAME shape the B side returns,
 *      so the existing row renderer can draw it (that is what "UI 与文件桥一致"
 *      means in practice)
 *
 * Run:  node test_devfs.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'client-A', 'js', 'devfs.js');

let pass = 0, fail = 0;
const failed = [];
function check(name, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + name + (detail ? '  -- ' + detail : '')); }
    else { fail++; failed.push(name); console.log('FAIL  ' + name + '  -- ' + (detail || '')); }
}

// ------------------------------------------------------ fake XHR that serves
// a virtual filesystem, so listing and sizing can be tested deterministically.
function makeXHR(files) {
    return class FakeXHR {
        constructor() {
            this.status = 0;
            this.responseText = '';
            this.response = null;
            this.timeout = 0;
            this.readyState = 0;
        }
        open(method, url) { this._url = url; }
        send() {
            setTimeout(() => {
                const u = this._url;
                const hit = files[u];
                if (hit === undefined) {
                    this.status = 404;
                    if (this.onerror) { this.onerror(); }
                    return;
                }
                this.status = 0;                      // file:// success
                if (this.responseType === 'blob') {
                    const buf = Buffer.isBuffer(hit) ? hit : Buffer.from(String(hit));
                    this.response = {
                        size: buf.length,                 // REAL byte length
                        lastModified: 1700000000000,
                    };
                } else {
                    this.responseText = String(hit);
                }
                if (this.onload) { this.onload(); }
            }, 0);
        }
        abort() {}
    };
}

const VFS = {
    'file:///sdcard/': [
        '<!DOCTYPE HTML><html><head><title>Index of /sdcard/</title></head><body>',
        '<h1>Index of /sdcard/</h1><ul>',
        '<li><a href="..">..</a></li>',
        '<li><a href="Download/">Download/</a></li>',
        '<li><a href="DCIM/">DCIM/</a></li>',
        '<li><a href="note.txt">note.txt</a></li>',
        '<li><a href="photo.jpg">photo.jpg</a></li>',
        '<li><a href="https://example.com/x">external</a></li>',
        '<li><a href="/absolute/x">absolute</a></li>',
        '</ul></body></html>',
    ].join('\n'),
    'file:///sdcard/Download/': [
        '<html><body><ul>',
        '<li><a href="../">../</a></li>',
        '<li><a href="report.pdf">report.pdf</a></li>',
        '<li><a href="sub/">sub/</a></li>',
        '</ul></body></html>',
    ].join('\n'),
    'file:///sdcard/note.txt': 'hello',
    // A file whose CONTENT is much larger in bytes than in characters: this is
    // what made the old code show a wrong size.
    'file:///sdcard/photo.jpg': Buffer.from('中'.repeat(1200), 'utf8'),   // 3600 bytes
};

global.XMLHttpRequest = makeXHR(VFS);
global.location = { href: 'file:///android_asset/index.html', protocol: 'file:' };
global.window = {};

eval(fs.readFileSync(SRC, 'utf8'));
const Dev = global.window.WH.DevFS;

(async function main() {
    check('DevFS is exported', !!Dev);

    // --------------------------------------------------------- normalising
    check('normalize: bare absolute path becomes file://',
        Dev.normalizePath('/sdcard/Download/') === 'file:///sdcard/Download/',
        Dev.normalizePath('/sdcard/Download/'));
    check('normalize: already a file URL is untouched',
        Dev.normalizePath('file:///sdcard/x') === 'file:///sdcard/x');
    check('normalize: empty stays empty', Dev.normalizePath('') === '');
    check('displayPath strips the scheme',
        Dev.displayPath('file:///sdcard/Download/a.txt') === '/sdcard/Download/a.txt',
        Dev.displayPath('file:///sdcard/Download/a.txt'));

    check('parentPath of a file', Dev.parentPath('/sdcard/Download/a.txt') === '/sdcard/Download/',
        Dev.parentPath('/sdcard/Download/a.txt'));
    check('parentPath of a folder', Dev.parentPath('/sdcard/Download/') === '/sdcard/',
        Dev.parentPath('/sdcard/Download/'));
    // A storage root's parent is the DEVICE ROOT, which list() represents as
    // ''. Returning '/' pointed at the real filesystem root and made the
    // device root unreachable from 内部存储 (reported from the tablet).
    check('parentPath of a storage root is the device root',
        Dev.parentPath('/sdcard/') === '', JSON.stringify(Dev.parentPath('/sdcard/')));
    check('the device root itself has no parent',
        Dev.parentPath('') === null, String(Dev.parentPath('')));
    check('a shortcut that is a real subfolder keeps its folder as parent',
        Dev.parentPath('/sdcard/DCIM/') === '/sdcard/',
        String(Dev.parentPath('/sdcard/DCIM/')));

    // ------------------------------------------------- parsing an index page
    const entries = Dev.parseDirIndex(VFS['file:///sdcard/'], 'file:///sdcard/');
    const names = entries.map((e) => e.name);
    check('index parse: finds the entries', entries.length === 4, names.join(','));
    check('index parse: folders come first',
        entries[0].type === 'folder' && entries[1].type === 'folder', names.join(','));
    check('index parse: drops ".."', !names.includes('..'));
    check('index parse: drops absolute URLs', !names.includes('absolute'));
    check('index parse: drops external URLs', !names.includes('external'));
    check('index parse: keeps the trailing slash URL for folders',
        entries[0].url.endsWith('/'), entries[0].url);

    // ------------------------------------------------ listing shape == /api/list
    const listing = await Dev.list('/sdcard/');
    check('list: returns path', listing.path === '/sdcard/', listing.path);
    check('list: returns parent', listing.parent === '', JSON.stringify(listing.parent));
    check('list: entries is an array', Array.isArray(listing.entries));
    check('list: shape matches the B side (/api/list)',
        listing.entries.every((e) => 'name' in e && 'path' in e && 'type' in e && 'size' in e),
        JSON.stringify(listing.entries[0]));
    check('list: size is null until stat() (not invented)',
        listing.entries.every((e) => e.size === null));
    const folder = listing.entries.find((e) => e.name === 'Download');
    check('list: folder path is usable', folder && folder.path === '/sdcard/Download/',
        folder && folder.path);

    // --------------------------------------------- the 3.4 KB size complaint
    const noteEntry = listing.entries.find((e) => e.name === 'note.txt');
    const noteStat = await Dev.stat(noteEntry);
    check('stat: ascii file reports real bytes', noteStat.size === 5, String(noteStat.size));

    const photoEntry = { name: 'photo.jpg', url: 'file:///sdcard/photo.jpg', type: 'file' };
    const photoStat = await Dev.stat(photoEntry);
    // 1200 Chinese chars (3 bytes each in UTF-8) = 3600 bytes.
    // The OLD code would have reported 1200 -> "1.2 KB" (or a bogus 3.4 KB).
    check('stat: multi-byte file reports BYTES, not characters',
        photoStat.size === 3600, String(photoStat.size));
    check('stat: size differs from the character count (the old bug)',
        photoStat.size !== 1200, 'bytes=' + photoStat.size);
    check('stat: provides an mtime', !!photoStat.mtime, photoStat.mtime);

    const folderStat = await Dev.stat(folder);
    check('stat: folders report no size', folderStat.size === null);

    // ---------------------------------------------------------- reading
    const blob = await Dev.read(noteEntry);
    check('read: returns a blob-like with real size', blob && blob.size === 5, String(blob && blob.size));

    // ------------------------------------------------------- root listing
    const root = await Dev.list('');
    check('list: empty path returns shortcuts', root.isRoot === true && root.quick.length > 0,
        'quick=' + root.quick.length);
    check('list: shortcuts are folders', root.quick.every((q) => q.type === 'folder'));

    // --------------------------------------------------------- subdirectory
    const dl = await Dev.list('/sdcard/Download/');
    check('list: subdirectory resolves', dl.path === '/sdcard/Download/', dl.path);
    check('list: subdirectory parent', dl.parent === '/sdcard/', String(dl.parent));
    check('list: subdirectory entries',
        dl.entries.map((e) => e.name).join(',') === 'sub,report.pdf',
        dl.entries.map((e) => e.name).join(','));

    // ----------------------------------------------------------- probe
    const pr = await Dev.probe();
    check('probe reports the capability', typeof pr.ok === 'boolean', JSON.stringify(pr));

    // --------------------------------------- a missing path must not lie
    let threw = null;
    try { await Dev.list('/sdcard/Nope/'); } catch (e) { threw = e; }
    check('list: unknown path raises instead of showing an empty folder',
        !!threw, threw && threw.message);

    console.log('\n' + pass + '/' + (pass + fail) + ' checks passed');
    if (failed.length) { console.log('failed: ' + failed.join(' | ')); }
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.log('FATAL: ' + (e && e.stack || e));
    process.exit(1);
});
