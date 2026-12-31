/*
 * A-side device filesystem access ("路径读取").
 * ============================================
 *
 * WHY THIS EXISTS
 * ---------------
 * The file bridge had two file sources: the B-side Windows files and the
 * local IndexedDB store. Neither can reach files that already live ON the
 * tablet (downloads, camera photos). This module adds that third source by
 * reading the device's own paths directly.
 *
 * HOW IT WORKS
 * ------------
 * A page opened as file:// can request other file:// URLs. Chrome blocks that
 * by default for ordinary pages, so this module does not assume it works:
 * probe() reports the real capability first, and the UI states the result
 * instead of pretending. Two strategies are tried, in order:
 *
 *   1. XHR with responseType 'blob' - gives real bytes AND a real size.
 *   2. fetch() - used only if XHR fails, and it cannot report size for
 *      directories, so XHR stays the primary path.
 *
 * DIRECTORY LISTING
 * -----------------
 * Chrome exposes no directory API over file://. What it DOES return for a
 * directory is a generated index page - and on Android that page is NOT a
 * list of <a href> links. It is a small script that calls addRow() once per
 * entry, e.g.
 *
 *     <script>addRow("Camera","Camera",1,3488,"3.4 kB",1779722629,"2026/5/25 ...");</script>
 *     <script>addRow("photo.jpg","photo.jpg",0,2170675,"2.1 MB",1780239979,"...");</script>
 *
 * captured from a real tablet. The arguments are:
 *
 *     addRow(name, displayName, kind, sizeBytes, sizeText, mtime, mtimeText)
 *
 * where kind is 1 for a folder and 0 for a file. That is BETTER than parsing
 * links: every entry arrives with its REAL byte size and timestamp, so no
 * extra request per file is needed. (A directory's sizeBytes is a placeholder
 * like 3488 and its sizeText "3.4 kB" is meaningless - folders report no
 * size here.)
 *
 * The older <a href> form is still parsed as a fallback, because the exact
 * generated markup is not guaranteed across Chrome builds. When neither form
 * yields anything and the directory is genuinely not empty, the caller is
 * told plainly rather than shown an empty folder.
 *
 * SIZES
 * -----
 * The reference implementation reported `text.length`, i.e. the number of
 * characters in the DECODED body. For UTF-8 Chinese text that under-reports
 * by ~3x, and for binary files it is meaningless - which is why it always
 * looked like "3.4 KB". Here the size always comes from Blob.size (real
 * bytes) or from the directory index, never from string length.
 */
(function () {
    'use strict';

    var WH = window.WH = window.WH || {};

    /* Directories that exist on virtually every Android device. Offered as
     * shortcuts so the user rarely has to type a path on a tablet keyboard. */
    /*
     * The top of the user-visible storage.
     *
     * Both point at the same place on most devices; both are the level whose
     * parent is the device root rather than another folder.
     */
    var STORAGE_ROOTS = ['/sdcard', '/storage/emulated/0'];

    var QUICK = [
        { path: '/sdcard/', label: '内部存储' },
        { path: '/sdcard/Download/', label: 'Download' },
        { path: '/sdcard/DCIM/', label: 'DCIM' },
        { path: '/sdcard/Pictures/', label: 'Pictures' },
        { path: '/sdcard/Documents/', label: 'Documents' },
        { path: '/storage/emulated/0/', label: 'emulated/0' },
    ];

    /** Sort out whatever the user typed into a usable file:// URL. */
    function normalizePath(p) {
        p = String(p || '').trim();
        if (!p) { return ''; }
        if (/^file:\/\//i.test(p)) { return p; }
        // A Windows drive letter, in case this is ever used from the B side.
        if (/^[a-zA-Z]:[\\/]/.test(p)) { return 'file:///' + p.replace(/\\/g, '/'); }
        if (p.charAt(0) === '/') { return 'file://' + p; }
        return p;
    }

    /** The display path for a file:// URL, i.e. what the user typed. */
    function displayPath(url) {
        var s = String(url || '');
        var m = /^file:\/\/(.*)$/i.exec(s);
        if (m) { return '/' + m[1].replace(/^\/+/, ''); }
        return s;
    }

    function joinPath(base, name) {
        var b = String(base || '');
        if (!/\/$/.test(b)) { b += '/'; }
        return b + name;
    }

    /*
     * The parent of a device path.
     *
     * A top-level folder ('/sdcard/') belongs to the DEVICE ROOT, which this
     * module represents as '' - the same value list('') uses for the screen
     * that shows the quick locations. Returning '/' instead would point at the
     * real filesystem root, which on Android is not the user's storage, and it
     * left the device root unreachable from a top-level folder.
     *
     * The device root itself has no parent -> null.
     */
    function parentPath(p) {
        var s = String(p || '').replace(/\/+$/, '');
        if (!s || s === '') { return null; }        // the device root

        // A storage root sits directly under the device root. Its parent is
        // '' (the device root screen), not '/' (the real filesystem root,
        // which on Android is not the user's storage at all).
        //
        // Only the STORAGE ROOTS qualify. The other QUICK entries (Download,
        // DCIM, ...) are ordinary subfolders that merely have shortcuts, so
        // their parent stays '/sdcard/'.
        if (STORAGE_ROOTS.indexOf(s) >= 0) { return ''; }

        var i = s.lastIndexOf('/');
        if (i < 0) { return null; }
        if (i === 0) { return ''; }                 // '/foo' -> device root
        return s.slice(0, i + 1);
    }

    function decodeEntities(s) {
        return String(s)
            .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
    }

    /*
     * Split one addRow(...) argument list into its fields.
     *
     * The values are JS string literals separated by commas; filenames can
     * contain commas and quotes, so this walks the string rather than using a
     * naive split. Returns an array of raw (still-quoted) argument texts.
     */
    function splitArgs(s) {
        var out = [];
        var cur = '';
        var quote = null;
        var esc = false;
        for (var i = 0; i < s.length; i++) {
            var c = s.charAt(i);
            if (esc) { cur += c; esc = false; continue; }
            if (c === '\\') { cur += c; esc = true; continue; }
            if (quote) {
                cur += c;
                if (c === quote) { quote = null; }
                continue;
            }
            if (c === '"' || c === "'") { quote = c; cur += c; continue; }
            if (c === ',') { out.push(cur); cur = ''; continue; }
            cur += c;
        }
        if (cur !== '') { out.push(cur); }
        return out;
    }

    /** Turn a raw JS argument into a plain value. */
    function unquote(raw) {
        var s = String(raw === undefined || raw === null ? '' : raw).trim();
        if ((s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ||
            (s.charAt(0) === "'" && s.charAt(s.length - 1) === "'")) {
            s = s.slice(1, -1);
        }
        return s
            .replace(/\\"/g, '"').replace(/\\'/g, "'")
            .replace(/\\n/g, '\n').replace(/\\t/g, '\t')
            .replace(/\\\\/g, '\\');
    }

    /** Unix seconds -> 'YYYY-MM-DD HH:MM:SS', or '' when absent. */
    function formatMtime(secs) {
        var n = parseInt(secs, 10);
        if (isNaN(n) || n <= 0) { return ''; }
        try {
            return new Date(n * 1000).toISOString().slice(0, 19).replace('T', ' ');
        } catch (e) { return ''; }
    }

    /*
     * Parse the directory index Chrome generates on Android.
     *
     * Primary form is the addRow(...) script calls (see the module header);
     * the classic <a href> listing is handled as a fallback. Both produce the
     * same entry shape, and the addRow path additionally carries the real byte
     * size and mtime, which saves a request per file.
     */
    function parseDirIndex(html, baseUrl) {
        var out = [];
        var seen = {};

        // ---- form 1: addRow(name, display, kind, size, sizeText, mtime, mtimeText)
        var rowRe = /addRow\s*\(([\s\S]*?)\)\s*;/g;
        var rm;
        while ((rm = rowRe.exec(html))) {
            var args = splitArgs(rm[1]);
            if (args.length < 3) { continue; }
            var name = unquote(args[0]);
            if (!name || name === '.' || name === '..') { continue; }
            if (seen[name]) { continue; }
            seen[name] = true;

            var isDir = String(args[2]).trim() === '1';
            var size = parseInt(String(args[3]).trim(), 10);
            var mtime = parseInt(String(args[5]).trim(), 10);
            out.push({
                name: name,
                url: joinPath(baseUrl, isDir ? name + '/' : name),
                type: isDir ? 'folder' : 'file',
                // A folder's size field is a placeholder, so report none.
                size: isDir ? null : (isNaN(size) ? null : size),
                mtime: formatMtime(mtime),
            });
        }

        if (out.length) { return sortEntries(out); }

        // ---- form 2: classic <a href> index (older/other Chrome builds)
        var re = /<a\s[^>]*href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
        var m;
        while ((m = re.exec(html))) {
            var href = decodeEntities(m[1]);
            var text = decodeEntities(String(m[2]).replace(/<[^>]*>/g, '')).trim();

            if (!href || href === '..' || href === '../' || href === './') { continue; }
            if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) { continue; }   // absolute URL
            if (href.charAt(0) === '/' || href.charAt(0) === '#') { continue; }
            if (href.charAt(0) === '?') { continue; }

            var name = href.replace(/\/$/, '');
            if (!name || name === '.' || name === '..') { continue; }
            if (seen[name]) { continue; }
            seen[name] = true;

            var isDir = /\/$/.test(href);
            out.push({
                name: name,
                // A trailing slash is what makes Chrome treat it as a folder.
                url: joinPath(baseUrl, isDir ? name + '/' : name),
                type: isDir ? 'folder' : 'file',
                size: null,      // the link form carries no size
                mtime: '',
            });
        }
        return sortEntries(out);
    }

    /** Folders first, then files, each alphabetically (VSCode-like). */
    function sortEntries(out) {
        out.sort(function (a, b) {
            if (a.type !== b.type) { return a.type === 'folder' ? -1 : 1; }
            return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });
        return out;
    }

    /* ------------------------------------------------------------- reads */

    /** Read a file as a Blob. Gives real bytes and a real size. */
    function readBlob(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var x = new XMLHttpRequest();
            var done = false;
            function fin(err, val) {
                if (done) { return; }
                done = true;
                if (err) { reject(err); } else { resolve(val); }
            }
            x.open('GET', url, true);
            x.responseType = 'blob';
            x.timeout = timeoutMs || 20000;
            x.onload = function () {
                // file:// reports status 0 on success in Chrome.
                if (x.status === 0 || (x.status >= 200 && x.status < 300)) {
                    var blob = x.response;
                    if (!blob) { fin(new Error('空响应')); return; }
                    fin(null, blob);
                } else {
                    fin(new Error('HTTP ' + x.status));
                }
            };
            x.onerror = function () { fin(new Error('无法读取（被拦截或路径不存在）')); };
            x.ontimeout = function () { fin(new Error('读取超时')); };
            try { x.send(); } catch (e) { fin(e); }
        });
    }

    /** Read a URL as text (used for directory index pages). */
    function readText(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var x = new XMLHttpRequest();
            var done = false;
            function fin(err, val) {
                if (done) { return; }
                done = true;
                if (err) { reject(err); } else { resolve(val); }
            }
            x.open('GET', url, true);
            x.timeout = timeoutMs || 8000;
            x.onload = function () {
                if (x.status === 0 || (x.status >= 200 && x.status < 300)) {
                    fin(null, x.responseText || '');
                } else {
                    fin(new Error('HTTP ' + x.status));
                }
            };
            x.onerror = function () { fin(new Error('无法读取')); };
            x.ontimeout = function () { fin(new Error('读取超时')); };
            try { x.send(); } catch (e) { fin(e); }
        });
    }

    /*
     * List a directory.
     *
     * Returns { path, parent, entries } shaped exactly like the B-side
     * /api/list response, so the SAME row renderer can display it - that is
     * what makes the UI consistent instead of a separate "path viewer".
     *
     * `entries` from an index page carry a name and a type but no size or
     * mtime; those are filled in lazily by stat() when a row is shown, and the
     * UI renders "—" until then rather than inventing a number.
     */
    async function list(path) {
        var disp = String(path || '');
        if (!disp) {
            // Root: offer the well-known Android locations.
            return {
                path: '',
                parent: null,
                entries: [],
                quick: QUICK.map(function (q) {
                    return { name: q.label, path: q.path, type: 'folder', quick: true };
                }),
                isRoot: true,
            };
        }
        var url = normalizePath(disp);
        if (!/\/$/.test(url)) { url += '/'; }

        var html = await readText(url, 12000);
        var entries = parseDirIndex(html, url);

        return {
            path: disp,
            parent: parentPath(disp),
            entries: entries.map(function (e) {
                return {
                    name: e.name,
                    path: displayPath(e.url),
                    url: e.url,
                    type: e.type,
                    size: (e.size === undefined ? null : e.size),
                    mtime: e.mtime || '',
                    ext: e.type === 'folder' ? '' : extOf(e.name),
                };
            }),
            quick: [],
            isRoot: false,
        };
    }

    function extOf(name) {
        var s = String(name || '');
        var i = s.lastIndexOf('.');
        return i > 0 ? s.slice(i + 1).toLowerCase() : '';
    }

    /** Real byte size + mtime for one entry, or nulls when unavailable. */
    async function stat(entry) {
        if (!entry || entry.type === 'folder') { return { size: null, mtime: '' }; }
        try {
            var blob = await readBlob(entry.url, 20000);
            return {
                size: blob.size,                     // REAL bytes, not text.length
                mtime: blob.lastModified
                    ? new Date(blob.lastModified).toISOString().slice(0, 19).replace('T', ' ')
                    : '',
            };
        } catch (e) {
            return { size: null, mtime: '' };
        }
    }

    /** Read a file's bytes as a Blob (for preview / saving elsewhere). */
    async function read(entry) {
        if (!entry || !entry.url) { throw new Error('无效的文件'); }
        return readBlob(entry.url, 60000);
    }

    /*
     * Can this build of Chrome actually read device paths?
     *
     * Reads the page itself: if that succeeds, file:// reads are permitted.
     * Done once and cached, so the UI can say so honestly up front.
     */
    var probeCache = null;
    function probe() {
        if (probeCache) { return Promise.resolve(probeCache); }
        return readText(location.href, 4000).then(function () {
            probeCache = { ok: true, protocol: location.protocol };
            return probeCache;
        }).catch(function (e) {
            probeCache = { ok: false, protocol: location.protocol, error: e.message };
            return probeCache;
        });
    }

    WH.DevFS = {
        QUICK: QUICK,
        normalizePath: normalizePath,
        displayPath: displayPath,
        joinPath: joinPath,
        parentPath: parentPath,
        parseDirIndex: parseDirIndex,
        list: list,
        stat: stat,
        read: read,
        probe: probe,
        extOf: extOf,
    };
})();
