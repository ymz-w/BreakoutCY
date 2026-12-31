/* core.js —— PyEdit 纯逻辑层（无 DOM / 无 IDB，可在 Node 里单测）
 *
 * 依赖：无
 * 导出：window.PyEditCore（浏览器） / module.exports（Node）
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.PyEditCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 名称 ---------- */

  function splitExt(name) {
    name = String(name == null ? '' : name);
    var i = name.lastIndexOf('.');
    if (i <= 0) return [name, ''];
    return [name.slice(0, i), name.slice(i)];
  }

  function extOf(name) {
    var m = /\.([^.\\/]+)$/.exec(String(name == null ? '' : name));
    return m ? m[1].toLowerCase() : '';
  }

  function isDotName(name) {
    return String(name || '').charAt(0) === '.';
  }

  /** 校验文件 / 文件夹名，与文件桥规则一致（字符串、无路径分隔符、非空）。 */
  function validateName(name) {
    var s = String(name == null ? '' : name).trim();
    if (!s) return { ok: false, msg: '名称不能为空' };
    if (/[\\/:*?"<>|]/.test(s)) return { ok: false, msg: '名称不能包含 \\ / : * ? " < > |' };
    if (s === '.' || s === '..') return { ok: false, msg: '名称不能是 . 或 ..' };
    if (s.length > 120) return { ok: false, msg: '名称太长（最多 120 字）' };
    return { ok: true, name: s };
  }

  /** 迁移用：把不合法字符换成下划线，保证能写进文件桥。 */
  function sanitizeName(name, fallback) {
    var s = String(name == null ? '' : name).trim();
    s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    if (!s || s === '.' || s === '..') s = fallback || 'untitled';
    if (s.length > 120) {
      var p = splitExt(s);
      s = p[0].slice(0, 110) + p[1];
    }
    return s;
  }

  /** 同目录重名时生成 "name (1).ext"；siblings 是 [{name,type}]。 */
  function uniqueName(name, siblings) {
    siblings = siblings || [];
    var taken = Object.create(null);
    for (var i = 0; i < siblings.length; i++) {
      taken[String(siblings[i].name).toLowerCase()] = true;
    }
    if (!taken[String(name).toLowerCase()]) return name;
    var p = splitExt(name);
    for (var n = 1; n < 9999; n++) {
      var candidate = p[0] + ' (' + n + ')' + p[1];
      if (!taken[candidate.toLowerCase()]) return candidate;
    }
    return p[0] + ' (' + Date.now() + ')' + p[1];
  }

  /* ---------- 路径 ---------- */

  function joinPath() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) {
      var p = arguments[i];
      if (p == null || p === '') continue;
      String(p).split('/').forEach(function (seg) {
        if (!seg || seg === '.') return;
        if (seg === '..') { parts.pop(); return; }
        parts.push(seg);
      });
    }
    return parts.join('/');
  }

  function basename(path) {
    var p = String(path == null ? '' : path).replace(/\/+$/, '');
    var i = p.lastIndexOf('/');
    return i < 0 ? p : p.slice(i + 1);
  }

  function dirname(path) {
    var p = String(path == null ? '' : path).replace(/\/+$/, '');
    var i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
  }

  /* ---------- 树 ---------- */

  function sortNodes(a, b) {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true });
  }

  /** 扁平 nodes（parent 字段）→ 嵌套树。rootId 的直接子项作为顶层。 */
  function buildTree(nodes, rootId) {
    var byParent = Object.create(null);
    (nodes || []).forEach(function (n) {
      if (!n || !n.id) return;
      var p = n.parent == null ? '' : String(n.parent);
      (byParent[p] = byParent[p] || []).push(n);
    });
    function walk(pid) {
      var kids = (byParent[pid] || []).slice().sort(sortNodes);
      return kids.map(function (n) {
        var copy = {
          id: n.id, parent: n.parent, name: n.name, type: n.type,
          size: n.size, mime: n.mime, updatedAt: n.updatedAt,
        };
        if (n.type === 'folder') copy.children = walk(n.id);
        return copy;
      });
    }
    return walk(rootId);
  }

  /** 树 → { id: 相对路径 }，base 为项目内相对前缀（通常为空）。 */
  function pathsFromTree(tree, base) {
    var out = Object.create(null);
    (function walk(list, prefix) {
      (list || []).forEach(function (n) {
        var p = joinPath(prefix, n.name);
        out[n.id] = p;
        if (n.children && n.children.length) walk(n.children, p);
      });
    })(tree || [], base || '');
    return out;
  }

  /** 找入口文件：main.py > __main__.py > app.py > 根目录第一个 .py > 任意 .py */
  function guessEntry(paths) {
    var list = (paths || []).filter(function (p) { return /\.py$/i.test(p); });
    if (!list.length) return null;
    var order = ['main.py', '__main__.py', 'app.py'];
    for (var i = 0; i < order.length; i++) {
      for (var j = 0; j < list.length; j++) {
        if (list[j].toLowerCase() === order[i]) return list[j];
      }
    }
    var rootPy = list.filter(function (p) { return p.indexOf('/') < 0; });
    if (rootPy.length) return rootPy.sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); })[0];
    return list.sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); })[0];
  }

  /* ---------- 类型 / 大小 ---------- */

  var TEXT_EXT = {
    py: 1, pyw: 1, txt: 1, md: 1, markdown: 1, json: 1, js: 1, mjs: 1, ts: 1,
    html: 1, htm: 1, css: 1, csv: 1, tsv: 1, xml: 1, yaml: 1, yml: 1, toml: 1,
    ini: 1, cfg: 1, conf: 1, log: 1, sh: 1, bat: 1, ps1: 1, sql: 1, tex: 1,
    c: 1, h: 1, cpp: 1, hpp: 1, java: 1, rb: 1, go: 1, rs: 1, php: 1, lua: 1,
    svg: 1, gitignore: 1, env: 1,
  };

  function isTextName(name) {
    var e = extOf(name);
    if (!e) return true;   // LICENSE / Makefile 这类无扩展名的一般是文本
    return !!TEXT_EXT[e];
  }

  var MIME = {
    py: 'text/x-python;charset=utf-8',
    pyw: 'text/x-python;charset=utf-8',
    txt: 'text/plain;charset=utf-8',
    md: 'text/markdown;charset=utf-8',
    markdown: 'text/markdown;charset=utf-8',
    json: 'application/json',
    js: 'text/javascript;charset=utf-8',
    mjs: 'text/javascript;charset=utf-8',
    ts: 'text/plain;charset=utf-8',
    html: 'text/html;charset=utf-8',
    htm: 'text/html;charset=utf-8',
    css: 'text/css;charset=utf-8',
    csv: 'text/csv;charset=utf-8',
    tsv: 'text/tab-separated-values;charset=utf-8',
    xml: 'application/xml',
    yaml: 'text/yaml;charset=utf-8',
    yml: 'text/yaml;charset=utf-8',
    toml: 'text/plain;charset=utf-8',
    ini: 'text/plain;charset=utf-8',
    cfg: 'text/plain;charset=utf-8',
    log: 'text/plain;charset=utf-8',
    sh: 'text/x-shellscript;charset=utf-8',
    sql: 'text/plain;charset=utf-8',
    svg: 'image/svg+xml',
  };

  function mimeOf(name) {
    var e = extOf(name);
    return MIME[e] || 'application/octet-stream';
  }

  /** 新建文件的初始内容。 */
  function templateFor(name) {
    var e = extOf(name);
    if (e === 'py' || e === 'pyw') return '# ' + name + '\n';
    if (e === 'json') return '{}\n';
    if (e === 'md') return '# ' + splitExt(name)[0] + '\n';
    if (e === 'csv') return '';
    return '';
  }

  function formatSize(n) {
    if (n == null || isNaN(n)) return '';
    n = Number(n);
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  }

  /** 文档里用得很广的 uid，保持和文件桥同款前缀。 */
  function uid() {
    return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  return {
    splitExt: splitExt,
    extOf: extOf,
    validateName: validateName,
    sanitizeName: sanitizeName,
    uniqueName: uniqueName,
    joinPath: joinPath,
    basename: basename,
    dirname: dirname,
    sortNodes: sortNodes,
    buildTree: buildTree,
    pathsFromTree: pathsFromTree,
    guessEntry: guessEntry,
    isTextName: isTextName,
    mimeOf: mimeOf,
    templateFor: templateFor,
    formatSize: formatSize,
    uid: uid,
    TEXT_EXT: TEXT_EXT,
  };
});
