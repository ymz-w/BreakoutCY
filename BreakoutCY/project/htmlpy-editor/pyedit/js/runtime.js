/* runtime.js —— Python 运行时（Skulpt 1.2.0，纯 JS，无 wasm）
 *
 * 为什么换回 Skulpt：
 *   这台平板（Android 9 / Chrome 80 WebView）跑不了 Pyodide 0.26.4：
 *   它的 wasm 里有 56 个 externref 函数签名（WebAssembly 引用类型，Chrome 96+ 才支持），
 *   Chrome 80 连模块校验都过不了；JS 层还用了 ES2021 的 ||= / &&= / ??=。
 *   Skulpt 是纯 JS 实现的 Python 3 子集，1MB 脚本、秒开、任何浏览器都能跑。
 *
 * 对外接口（app.js 只认这些）：
 *   RT.ready / RT.load() / RT.loadMs / RT.versionLabel()
 *   RT.configure({onOut,onErr,onStatus})
 *   RT.runFile(files, entryPath)      ← files: [{path,type,blob|text}]
 *   RT.setProject(files)               ← 终端里 import 项目模块用
 *   RT.feed(line) -> Promise<bool more>
 *   RT.resetRepl()
 *   RT.execLimitMs
 */
(function (global) {
  'use strict';

  var RT = {
    ready: false,
    loading: null,
    statusText: '',
    handlers: { onOut: null, onErr: null, onStatus: null, onFilesFlush: null },
    files: Object.create(null),   // 项目内 .py：'main.py' -> 源码
    vfs: Object.create(null),     // 项目内文本文件：'data/x.txt' -> { text }
    vfsOther: Object.create(null), // 整个文件桥里的二进制文件（只做元信息/列目录）
    vfsDirs: Object.create(null), // 项目内目录路径
    vfsDirty: Object.create(null),    // 待写回 IndexedDB 的文件
    vfsDeleted: Object.create(null),  // 待从 IndexedDB 删除的文件
    vfsNewDirs: Object.create(null),  // Python 新建的目录
    vfsDeletedDirs: Object.create(null), // Python 删除的空目录
    projectLoaded: false,
    // Current working directory INSIDE the filebridge IndexedDB tree, stored
    // as a canonical key without a leading slash: 'PyEditor/示例项目'.
    // '' is the filebridge root (本机文件).
    cwd: '',
    entry: '',
    loadMs: 0,
    execLimitMs: 30000,
    version: '1.2.0',
    replBuf: '',
    replMode: '',
    _consoleGlobals: null,
    error: null,
  };

  var SKULPT_FILES = ['vendor/skulpt/skulpt.min.js', 'vendor/skulpt/skulpt-stdlib.js'];

  /* 与 core.js 的 isTextName 保持一致：这些扩展名会作为文本放进虚拟文件系统，
   * Python 的 open() 才能读取 / 修改。二进制文件不参与（避免把图片当文本解码）。 */
  var TEXT_EXT = {
    py: 1, pyw: 1, txt: 1, md: 1, markdown: 1, json: 1, js: 1, mjs: 1, ts: 1,
    html: 1, htm: 1, css: 1, csv: 1, tsv: 1, xml: 1, yaml: 1, yml: 1, toml: 1,
    ini: 1, cfg: 1, conf: 1, log: 1, sh: 1, bat: 1, ps1: 1, sql: 1, tex: 1,
    c: 1, h: 1, cpp: 1, hpp: 1, java: 1, rb: 1, go: 1, rs: 1, php: 1, lua: 1,
    svg: 1, gitignore: 1, env: 1,
  };

  function extOfPath(p) {
    var m = /\.([^.\\/]+)$/.exec(String(p == null ? '' : p));
    return m ? m[1].toLowerCase() : '';
  }

  function isTextPath(p) {
    var e = extOfPath(p);
    if (!e) return true;
    return !!TEXT_EXT[e];
  }

  function normalizeKey(s) {
    s = String(s == null ? '' : s).replace(/\\/g, '/');
    var parts = s.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!out.length) throw new Error('路径超出文件桥根目录：' + s);
        out.pop();
        continue;
      }
      out.push(seg);
    }
    return out.join('/');
  }

  /**
   * Resolve a Python path against the current project folder, but rooted at
   * the filebridge IndexedDB root:
   *   '/a/b'  -> filebridge root / a / b
   *   'x.py'  -> <cwd>/x.py      (cwd is the current PyEdit project)
   *   '..'    -> parent of cwd, stopping at the filebridge root
   * Returns a canonical key WITHOUT a leading slash ('' = filebridge root).
   */
  function vfsPath(raw) {
    var s = String(raw == null ? '' : raw).replace(/\\/g, '/');
    var absolute = s.charAt(0) === '/';
    var base = absolute ? '' : (RT.cwd || '');
    if (absolute) { s = s.replace(/^\/+/, ''); }
    if (!s) { return absolute ? '' : base; }
    var joined = base ? (base + '/' + s) : s;
    return normalizeKey(joined);
  }

  function vfsHasFile(p) {
    return Object.prototype.hasOwnProperty.call(RT.vfs, p) ||
      Object.prototype.hasOwnProperty.call(RT.vfsOther, p);
  }

  function vfsIsDir(p) {
    if (!p) return true;
    if (RT.vfsDirs[p]) return true;
    var prefix = p + '/';
    for (var k in RT.vfs) {
      if (Object.prototype.hasOwnProperty.call(RT.vfs, k) && k.indexOf(prefix) === 0) return true;
    }
    for (var o in RT.vfsOther) {
      if (Object.prototype.hasOwnProperty.call(RT.vfsOther, o) && o.indexOf(prefix) === 0) return true;
    }
    for (var d in RT.vfsDirs) {
      if (Object.prototype.hasOwnProperty.call(RT.vfsDirs, d) && d.indexOf(prefix) === 0) return true;
    }
    return false;
  }

  function vfsAddDir(p) {
    if (!p) return;
    var parts = p.split('/');
    var cur = '';
    for (var i = 0; i < parts.length; i++) {
      cur = cur ? cur + '/' + parts[i] : parts[i];
      RT.vfsDirs[cur] = true;
    }
  }

  function vfsEnsureParents(p) {
    var parts = p.split('/');
    parts.pop();
    var cur = '';
    for (var i = 0; i < parts.length; i++) {
      cur = cur ? cur + '/' + parts[i] : parts[i];
      if (!RT.vfsDirs[cur]) {
        RT.vfsDirs[cur] = true;
        RT.vfsNewDirs[cur] = true;
      }
    }
  }

  function vfsSetText(p, text) {
    delete RT.vfsOther[p];
    RT.vfs[p] = { text: String(text == null ? '' : text) };
  }

  function vfsMarkDirty(p) {
    RT.vfsDirty[p] = true;
    delete RT.vfsDeleted[p];
  }

  function vfsMarkDeleted(p) {
    delete RT.vfs[p];
    delete RT.vfsOther[p];
    RT.vfsDeleted[p] = true;
    delete RT.vfsDirty[p];
  }

  function clearVfsChanges() {
    RT.vfsDirty = Object.create(null);
    RT.vfsDeleted = Object.create(null);
    RT.vfsNewDirs = Object.create(null);
    RT.vfsDeletedDirs = Object.create(null);
  }

  /* ---------------- 输出 / 状态 ---------------- */

  function setStatus(text, kind) {
    RT.statusText = text;
    if (RT.handlers.onStatus) {
      try { RT.handlers.onStatus(text, kind || 'info'); } catch (e) { /* ignore */ }
    }
  }

  function out(text, kind) {
    if (!text) return;
    if (RT.handlers.onOut) {
      try { RT.handlers.onOut(text, kind || 'out'); } catch (e) { /* ignore */ }
    }
  }

  function errOut(text) {
    if (!text) return;
    if (RT.handlers.onErr) {
      try { RT.handlers.onErr(text); } catch (e) { /* ignore */ }
    }
  }

  /* ---------------- 加载 Skulpt ---------------- */

  RT.configure = function (handlers) {
    if (handlers) Object.assign(RT.handlers, handlers);
    return RT;
  };

  function execLimitLabel(ms) {
    if (ms == null) return '不限制';
    return (Math.round((ms / 1000) * 10) / 10) + ' 秒';
  }

  /**
   * 设置疑似死循环检查的时长（毫秒）；传 null / 0 / Infinity = 不限制。
   * Skulpt 的 execLimit 会在编译时决定是否插入检查（null 时不插入），
   * 每次运行都会重新编译，所以改完对下一次运行 / 终端输入生效。
   */
  RT.setExecLimit = function (ms) {
    var n = (ms === null || ms === undefined || ms === '' || ms === 0) ? null : Number(ms);
    RT.execLimitMs = (n === null || !isFinite(n) || n <= 0) ? null : n;
    if (global.Sk) {
      try { global.Sk.execLimit = RT.execLimitMs; } catch (e) { /* ignore */ }
    }
    return RT.execLimitMs;
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.onload = function () { resolve(src); };
      s.onerror = function () { reject(new Error('无法加载脚本：' + src)); };
      document.head.appendChild(s);
    });
  }

  function configure() {
    global.Sk.configure({
      output: function (text) { out(text, 'out'); },
      read: readHook,
      inputfun: stdinFn,
      inputfunTakesPrompt: true,
      __future__: global.Sk.python3,
      execLimit: RT.execLimitMs,
      // 让 open() 走下面的虚拟文件系统，而不是去 DOM 里找同名元素。
      nonreadopen: true,
      filewrite: pyFileWrite,
    });
    installPyOpen();
  }

  /* ---------------- open() / 虚拟文件系统 ---------------- */

  function syncLineList(fileObj) {
    var lines = String(fileObj.data$ == null ? '' : fileObj.data$).split('\n');
    lines = lines.slice(0, -1);
    for (var i = 0; i < lines.length; i++) lines[i] += '\n';
    fileObj.lineList = lines;
  }

  /**
   * 自定义 open()：把 Python 的文件读写接在项目虚拟文件系统上。
   * 支持 r / w / a / x 及带 b、+ 的组合（+ 允许同一文件对象读写）。
   * 执行结束后由 flushFiles() 统一写回 IndexedDB。
   */
  function pyOpen(nameObj, modeObj, buffering) {
    var Sk = global.Sk;
    var rawName = (nameObj && nameObj.v !== undefined) ? String(nameObj.v) : String(nameObj == null ? '' : nameObj);
    var modeStr = (modeObj && modeObj.v !== undefined) ? String(modeObj.v)
      : (modeObj == null ? 'r' : String(modeObj));
    if (!/^[rwax](?:[bt]\+?|\+[bt]?)?$/.test(modeStr)) {
      throw new Sk.builtin.ValueError("invalid mode: '" + modeStr + "'");
    }
    var base = modeStr.charAt(0);
    var plus = modeStr.indexOf('+') >= 0;
    var path;
    try { path = vfsPath(rawName); } catch (e) { throw new Sk.builtin.IOError(e.message); }
    if (!path) throw new Sk.builtin.IOError("[Errno 21] Is a directory: '" + rawName + "'");
    if (vfsIsDir(path)) throw new Sk.builtin.IOError("[Errno 21] Is a directory: '" + rawName + "'");
    if (RT.vfsOther[path] && base !== 'w') {
      throw new Sk.builtin.IOError("二进制文件不能通过 Python 文本模式打开: '" + rawName + "'");
    }
    var exists = vfsHasFile(path);
    if (base === 'r' && !exists) {
      throw new Sk.builtin.IOError("[Errno 2] No such file or directory: '" + rawName + "'");
    }
    if (base === 'x' && (exists || vfsIsDir(path))) {
      throw new Sk.builtin.IOError("[Errno 17] File exists: '" + rawName + "'");
    }
    if (base === 'w' || base === 'x') {
      vfsSetText(path, '');
      vfsEnsureParents(path);
      vfsMarkDirty(path);
    } else if (base === 'a' && !exists) {
      vfsSetText(path, '');
      vfsEnsureParents(path);
      vfsMarkDirty(path);
    }
    var content = vfsHasFile(path) ? RT.vfs[path].text : '';

    // 自己构造 file 对象，避免 Skulpt 原实现去 document.getElementById(name)。
    var f = Object.create(Sk.builtin.file.prototype);
    f.name = rawName;
    f.closed = false;
    f.fileno = 10;
    f.data$ = content;
    f.pos$ = (base === 'a') ? content.length : 0;
    f.currentLine = 0;
    f.__pyedit_mode = modeStr;
    f.__pyedit_path = path;
    // Skulpt 的 file.write 只认 w/wb/a/ab；带 + 的模式用可写的基础模式放行。
    f.mode = new Sk.builtin.str(base === 'a' ? 'a' : (base === 'w' || base === 'x' || plus ? 'w' : 'r'));
    f.$r = function () {
      return new Sk.builtin.str('<' + (f.closed ? 'closed' : 'open') + " file '" + f.name +
        "', mode '" + modeStr + "'>");
    };
    syncLineList(f);
    return f;
  }

  function installPyOpen() {
    var Sk = global.Sk;
    if (!Sk || !Sk.builtin) return;
    Sk.builtin.open = pyOpen;
    if (Sk.builtins && Sk.builtins.open) {
      Sk.builtins.open.$meth = pyOpen;
      // 原版 open 的内置包装会直接拒绝关键字参数；这里补上 file=/mode= 支持。
      Sk.builtins.open.tp$call = function (args, kwargs) {
        var a = args ? Array.prototype.slice.call(args) : [];
        if (kwargs && kwargs.length) {
          for (var i = 0; i < kwargs.length; i += 2) {
            var key = kwargs[i];
            var val = kwargs[i + 1];
            if (key === 'file' || key === 'name') {
              if (a[0] !== undefined) throw new Sk.builtin.TypeError("open() got multiple values for argument 'file'");
              a[0] = val;
            } else if (key === 'mode') {
              if (a[1] !== undefined) throw new Sk.builtin.TypeError("open() got multiple values for argument 'mode'");
              a[1] = val;
            } else if (key === 'buffering') {
              if (a[2] !== undefined) throw new Sk.builtin.TypeError("open() got multiple values for argument 'buffering'");
              a[2] = val;
            } else if (key === 'encoding' || key === 'errors' || key === 'newline' ||
                       key === 'closefd' || key === 'opener') {
              // 虚拟文件系统统一按 UTF-8 文本处理，这些参数忽略。
            } else {
              throw new Sk.builtin.TypeError("open() got an unexpected keyword argument '" + key + "'");
            }
          }
        }
        if (a.length < 1) throw new Sk.builtin.TypeError('open() takes at least 1 argument (0 given)');
        if (a.length > 3) throw new Sk.builtin.TypeError('open() takes at most 3 arguments (' + a.length + ' given)');
        return pyOpen(a[0], a[1], a[2]);
      };
    }
  }

  function pyFileWrite(fileObj, data) {
    var Sk = global.Sk;
    var m = fileObj.__pyedit_mode || (fileObj.mode && fileObj.mode.v) || 'w';
    var path = fileObj.__pyedit_path;
    try {
      if (!path) path = vfsPath(fileObj.name);
      var value = Sk.ffi.remapToJs(data);
      if (value == null) value = '';
      var text = (typeof value === 'string') ? value : String(value);
      var cur = vfsHasFile(path) ? RT.vfs[path].text : '';
      var pos;
      if (m.charAt(0) === 'a') {
        pos = cur.length;
      } else {
        pos = Math.max(0, Number(fileObj.pos$) || 0);
        if (pos > cur.length) {
          // 与 Python 一致：越过文件尾写入时补空字节/空格不可能表示，这里补空格。
          cur = cur + new Array(pos - cur.length + 1).join(' ');
        }
      }
      var next = cur.slice(0, pos) + text + cur.slice(pos + text.length);
      vfsSetText(path, next);
      vfsEnsureParents(path);
      vfsMarkDirty(path);
      fileObj.data$ = next;
      fileObj.pos$ = pos + text.length;
      syncLineList(fileObj);
    } catch (e) {
      throw new Sk.builtin.IOError(String(e && e.message ? e.message : e));
    }
  }

  /* 供注入的 os / os.path 模块调用的小型文件操作。 */
  RT._fsListDir = function (raw) {
    var p = vfsPath(raw == null ? '.' : raw);
    if (p && !vfsIsDir(p)) throw new Error("Not a directory: '" + raw + "'");
    var names = Object.create(null);
    function addFrom(k) {
      var i = k.indexOf('/');
      if (i < 0) {
        if (p === '') names[k] = true;
        return;
      }
      var head = k.slice(0, i);
      var rest = k.slice(i + 1);
      if (p === '') { names[head] = true; return; }
      if (k.indexOf(p + '/') === 0) {
        var tail = k.slice(p.length + 1);
        var j = tail.indexOf('/');
        names[j < 0 ? tail : tail.slice(0, j)] = true;
      }
    }
    var maps = [RT.vfs, RT.vfsOther, RT.vfsDirs];
    for (var m = 0; m < maps.length; m++) {
      for (var f in maps[m]) if (Object.prototype.hasOwnProperty.call(maps[m], f)) addFrom(f);
    }
    return Object.keys(names).sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); });
  };
  RT._fsExists = function (raw) {
    var p = vfsPath(raw);
    return vfsHasFile(p) || vfsIsDir(p);
  };
  RT._fsIsFile = function (raw) { return vfsHasFile(vfsPath(raw)); };
  RT._fsIsDir = function (raw) { return vfsIsDir(vfsPath(raw)); };
  RT._fsMkdir = function (raw) {
    var p = vfsPath(raw);
    if (!p) throw new Error("File exists: '" + raw + "'");
    if (vfsHasFile(p) || vfsIsDir(p)) throw new Error("File exists: '" + raw + "'");
    var parent = p.indexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/')) : '';
    if (parent && !vfsIsDir(parent)) throw new Error("No such file or directory: '" + raw + "'");
    RT.vfsDirs[p] = true;
    RT.vfsNewDirs[p] = true;
  };
  RT._fsRemove = function (raw) {
    var p = vfsPath(raw);
    if (vfsIsDir(p)) throw new Error("Is a directory: '" + raw + "'");
    if (!vfsHasFile(p)) throw new Error("No such file or directory: '" + raw + "'");
    vfsMarkDeleted(p);
  };
  RT._fsRmdir = function (raw) {
    var p = vfsPath(raw);
    if (!p || !vfsIsDir(p)) throw new Error("No such file or directory: '" + raw + "'");
    // p is already an absolute canonical key; hand it back to the public
    // listdir helper as an absolute '/...' path so it is not resolved
    // relative to cwd a second time.
    if ((RT._fsListDir('/' + p) || []).length) throw new Error("Directory not empty: '" + raw + "'");
    delete RT.vfsDirs[p];
    RT.vfsDeletedDirs[p] = true;
  };
  RT._fsRename = function (srcRaw, dstRaw) {
    var src = vfsPath(srcRaw);
    var dst = vfsPath(dstRaw);
    if (vfsIsDir(src)) throw new Error("Is a directory: '" + srcRaw + "'");
    if (!vfsHasFile(src)) throw new Error("No such file or directory: '" + srcRaw + "'");
    if (RT.vfsOther[src]) throw new Error("二进制文件不能通过 Python 重命名: '" + srcRaw + "'");
    if (!dst) throw new Error("Is a directory: '" + dstRaw + "'");
    if (vfsIsDir(dst)) throw new Error("Is a directory: '" + dstRaw + "'");
    var parent = dst.indexOf('/') >= 0 ? dst.slice(0, dst.lastIndexOf('/')) : '';
    if (parent && !vfsIsDir(parent)) throw new Error("No such file or directory: '" + dstRaw + "'");
    if (src === dst) return;
    var text = RT.vfs[src].text;
    vfsMarkDeleted(src);
    vfsSetText(dst, text);
    vfsEnsureParents(dst);
    vfsMarkDirty(dst);
  };
  RT._fsGetcwd = function () { return '/' + (RT.cwd || ''); };
  RT._fsAbspath = function (raw) { return '/' + vfsPath(raw); };

  /**
   * 把 Python 在本次运行中改过的文件同步回 IndexedDB。
   * 真正的落库由 app.js 通过 RT.configure({ onFilesFlush }) 提供；这里只负责
   * 收集变更、调用回调、成功后清除脏标记。
   */
  RT.flushFiles = function () {
    var writes = Object.keys(RT.vfsDirty);
    var deletes = Object.keys(RT.vfsDeleted);
    var mkdirs = Object.keys(RT.vfsNewDirs);
    var rmdirs = Object.keys(RT.vfsDeletedDirs);
    if (!writes.length && !deletes.length && !mkdirs.length && !rmdirs.length) {
      return Promise.resolve(0);
    }
    var changes = { writes: Object.create(null), deletes: deletes, mkdirs: mkdirs, rmdirs: rmdirs };
    writes.forEach(function (p) {
      changes.writes[p] = vfsHasFile(p) ? RT.vfs[p].text : '';
    });
    if (!RT.handlers.onFilesFlush) {
      clearVfsChanges();
      return Promise.resolve(0);
    }
    return Promise.resolve()
      .then(function () { return RT.handlers.onFilesFlush(changes); })
      .then(function () {
        clearVfsChanges();
        return writes.length + deletes.length + mkdirs.length + rmdirs.length;
      }, function (e) {
        errOut('保存 Python 生成的文件失败：' + ((e && e.message) ? e.message : String(e)) + '\n');
        return 0;
      });
  };

  /* 注入 Skulpt 标准库：把占位的 os 模块换成基于项目虚拟文件系统的可用版本。
   * 标准库模块会被 eval，所以这里返回的是 JS 源码字符串。 */
  var PYEDIT_PATH_FUNCS = [
    'function S(v){return new Sk.builtin.str(v);}',
    'function P(v){return Sk.ffi.remapToJs(v);}',
    'function rtn(v){return new Sk.builtin.bool(!!v);}',
    'function join(){',
    '  var parts=[];',
    '  for(var i=0;i<arguments.length;i++){',
    '    var s=String(P(arguments[i])).replace(/\\\\/g,"/");',
    '    if(s.charAt(0)==="/"){parts=[];}',
    '    if(s){parts.push(s.replace(/\\/+$/,""));}',
    '  }',
    '  return S(parts.join("/").replace(/\\/{2,}/g,"/")||"/");',
    '}',
    'function dirname(p){p=String(P(p)).replace(/\\/+$/,"");var i=p.lastIndexOf("/");return i<0?S(""):S(i===0?"/":p.slice(0,i));}',
    'function basename(p){p=String(P(p)).replace(/\\/+$/,"");var i=p.lastIndexOf("/");return S(i<0?p:p.slice(i+1));}',
    'function splitext(p){p=String(P(p));var b=basename(p).v;var i=b.lastIndexOf(".");if(i<=0)return new Sk.builtin.tuple([S(p),S("")]);return new Sk.builtin.tuple([S(p.slice(0,p.length-(b.length-i))),S(b.slice(i))]);}',
  ].join('\n');

  var PYEDIT_PATH_ATTRS = [
    'exists: new Sk.builtin.func(function(p){return rtn(PyRuntime._fsExists(P(p)));})',
    'isfile: new Sk.builtin.func(function(p){return rtn(PyRuntime._fsIsFile(P(p)));})',
    'isdir: new Sk.builtin.func(function(p){return rtn(PyRuntime._fsIsDir(P(p)));})',
    'join: new Sk.builtin.func(function(){return join.apply(null,Array.prototype.slice.call(arguments));})',
    'dirname: new Sk.builtin.func(function(p){return dirname(p);})',
    'basename: new Sk.builtin.func(function(p){return basename(p);})',
    'splitext: new Sk.builtin.func(function(p){return splitext(p);})',
    'abspath: new Sk.builtin.func(function(p){return S(PyRuntime._fsAbspath(P(p)));})',
  ].join(',');

  var PYEDIT_OS_JS = [
    'var $builtinmodule = function(){',
    PYEDIT_PATH_FUNCS,
    'function ioerr(e){return new Sk.builtin.IOError(String(e&&e.message?e.message:e));}',
    'var m={};',
    'm.sep=S("/");m.pathsep=S(":");m.linesep=S("\\n");',
    'm.listdir=new Sk.builtin.func(function(path){',
    '  var p=(path===undefined||path===Sk.builtin.none.none$)? "." : P(path);',
    '  try{return new Sk.builtin.list(PyRuntime._fsListDir(p).map(function(x){return S(x);}));}',
    '  catch(e){throw ioerr(e);}',
    '});',
    'm.mkdir=new Sk.builtin.func(function(path){try{PyRuntime._fsMkdir(P(path));}catch(e){throw ioerr(e);}return Sk.builtin.none.none$;});',
    'm.remove=new Sk.builtin.func(function(path){try{PyRuntime._fsRemove(P(path));}catch(e){throw ioerr(e);}return Sk.builtin.none.none$;});',
    'm.unlink=m.remove;',
    'm.rmdir=new Sk.builtin.func(function(path){try{PyRuntime._fsRmdir(P(path));}catch(e){throw ioerr(e);}return Sk.builtin.none.none$;});',
    'm.rename=new Sk.builtin.func(function(a,b){try{PyRuntime._fsRename(P(a),P(b));}catch(e){throw ioerr(e);}return Sk.builtin.none.none$;});',
    'm.getcwd=new Sk.builtin.func(function(){return S(PyRuntime._fsGetcwd());});',
    'var pm=new Sk.builtin.module();pm.$d={' + PYEDIT_PATH_ATTRS + '};',
    'm.path=pm;',
    'm.name=S("posix");',
    'return m;',
    '};',
  ].join('\n');

  RT.load = function () {
    if (RT.ready) return Promise.resolve(RT);
    if (RT.loading) return RT.loading;

    RT.loading = (function () {
      var t0 = Date.now();
      setStatus('加载 Python 运行时（Skulpt）…', 'loading');
      return Promise.resolve()
        .then(function () {
          if (typeof global.Sk !== 'undefined') return; // 已经有人加载过
          return loadScript(SKULPT_FILES[0]).then(function () {
            if (typeof global.Sk === 'undefined') {
              throw new Error('skulpt.min.js 已加载但没有 Sk 对象：vendor/skulpt/ 文件可能不完整。');
            }
          });
        })
        .then(function () {
          if (typeof global.Sk === 'undefined') {
            throw new Error('Skulpt 未加载：找不到 vendor/skulpt/skulpt.min.js。');
          }
          if (!global.Sk.builtinFiles) {
            setStatus('加载 Python 标准库（Skulpt）…', 'loading');
            return loadScript(SKULPT_FILES[1]).then(function () {
              if (!global.Sk.builtinFiles) {
                throw new Error('skulpt-stdlib.js 已加载但标准库为空：文件可能不完整。');
              }
            });
          }
        })
        .then(function () {
          configure();
          RT.ready = true;
          RT.loadMs = Date.now() - t0;
          setStatus('Python 就绪（Skulpt ' + RT.version + '）', 'ok');
          return RT;
        })
        .catch(function (e) {
          RT.loading = null;
          RT.error = e;
          setStatus('运行时加载失败', 'err');
          throw e;
        });
    })();

    return RT.loading;
  };

  RT.versionLabel = function () {
    if (!RT.ready) return 'Python 未加载';
    return 'Python 3（Skulpt ' + RT.version + '）';
  };

  /* ---------------- 项目文件 → 虚拟文件系统 ---------------- */

  function cleanPath(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^\/+/, '');
  }

  function blobText(blob) {
    if (blob && typeof blob.text === 'function') return blob.text();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result || '')); };
      r.onerror = function () { reject(r.error || new Error('读取文件失败')); };
      r.readAsText(blob);
    });
  }

  /** Path relative to the current project folder, or null when outside it. */
  function projectRelative(p) {
    if (!RT.cwd) return p;
    if (p === RT.cwd) return '';
    if (p.indexOf(RT.cwd + '/') === 0) return p.slice(RT.cwd.length + 1);
    return null;
  }

  /**
   * Load the whole filebridge tree snapshot into the virtual filesystem.
   *
   * The filesystem root is the filebridge IndexedDB root (本机文件), so
   * os.listdir('/') sees every root folder and absolute os paths work across
   * the library. `projectPath` (e.g. '/PyEditor/示例项目') is the current
   * working directory: relative open()/os paths still resolve inside the
   * current PyEdit project, while '..' and '/...' can reach the rest of the
   * shared library. Without projectPath the old behaviour (cwd = root) is
   * kept, which also keeps the pure-JS tests useful.
   */
  RT.setProject = function (files, projectPath) {
    RT.files = Object.create(null);
    RT.vfs = Object.create(null);
    RT.vfsOther = Object.create(null);
    RT.vfsDirs = Object.create(null);
    RT.cwd = normalizeKey(String(projectPath == null ? '' : projectPath).replace(/^\/+/, ''));
    clearVfsChanges();
    var chain = Promise.resolve();
    (files || []).forEach(function (f) {
      if (!f) return;
      var raw = String(f.path == null ? '' : f.path).replace(/\\/g, '/');
      var p;
      try {
        if (raw.charAt(0) === '/') p = normalizeKey(raw.replace(/^\/+/, ''));
        else p = normalizeKey(RT.cwd ? (RT.cwd + '/' + raw) : raw);
      } catch (e) { return; }
      if (!p && f.type !== 'folder') return;
      if (f.type === 'folder') {
        if (p) vfsAddDir(p);
        return;
      }
      vfsAddDir(p.indexOf('/') >= 0 ? p.slice(0, p.lastIndexOf('/')) : '');
      var isPy = /\.pyw?$/i.test(p);
      if (f.metaOnly || (!isPy && !isTextPath(p))) {
        RT.vfsOther[p] = true;
        return;
      }
      if (f.text != null) {
        vfsSetText(p, f.text);
        var relText = projectRelative(p);
        if (isPy && relText !== null) RT.files[relText] = String(f.text);
        return;
      }
      if (f.blob) {
        chain = chain.then(function () {
          return blobText(f.blob).then(function (t) {
            vfsSetText(p, t);
            var rel = projectRelative(p);
            if (isPy && rel !== null) RT.files[rel] = t;
          });
        });
      }
    });
    return chain.then(function () {
      RT.projectLoaded = true;
      return RT.files;
    });
  };

  function readHook(file) {
    var raw = String(file == null ? '' : file);
    var p = raw.replace(/\\/g, '/');
    // Skulpt 标准库里的 os 只是占位实现；替换成基于项目虚拟文件系统的版本。
    if (p === 'src/lib/os.js') return PYEDIT_OS_JS;
    if (p.indexOf('src/builtin/') === 0 || p.indexOf('src/lib/') === 0) {
      var builtinRaw = global.Sk.builtinFiles && global.Sk.builtinFiles.files;
      if (builtinRaw && builtinRaw[raw] !== undefined) return builtinRaw[raw];
      throw new Error("File not found: '" + raw + "'");
    }
    // 项目文件（import 与 open 共用同一份虚拟文件系统）。
    try {
      var np = vfsPath(p);
      if (Object.prototype.hasOwnProperty.call(RT.vfs, np)) return RT.vfs[np].text;
    } catch (e) { /* ignore */ }
    if (Object.prototype.hasOwnProperty.call(RT.files, p)) {
      return RT.files[p];
    }
    var builtin = global.Sk.builtinFiles && global.Sk.builtinFiles.files;
    if (builtin && builtin[raw] !== undefined) return builtin[raw];
    throw new Error("File not found: '" + raw + "'");
  }

  /* ---------------- stdin ---------------- */

  function stdinFn(promptText) {
    var v = global.prompt ? global.prompt(promptText || '输入：') : '';
    if (v === null) v = '';
    out(String(v) + '\n', 'in');
    return String(v);
  }

  /* ---------------- 错误格式化 ---------------- */

  function formatError(e, entryPath) {
    if (!e) return '未知错误';
    var s = String(e);
    if (/TimeLimitError|Program exceeded run time limit/i.test(s)) {
      if (RT.execLimitMs == null) {
        return '执行被中断（疑似死循环检查）。\n' +
          '代码里可能有死循环；点输出区「清空」或终端「重置」后修改代码再运行。';
      }
      return '执行超时（' + execLimitLabel(RT.execLimitMs) + ' 限制）。\n' +
        '代码里可能有死循环；点输出区「清空」或终端「重置」后修改代码再运行。';
    }
    var frames = e && e.traceback;
    if (frames && frames.length) {
      var lines = ['Traceback (most recent call last):'];
      frames.forEach(function (f) {
        var fn = f.filename || '<stdin>';
        if (fn === '<stdin>.py' || fn === '<stdin>' || fn === '<console>') fn = entryPath || '<stdin>';
        lines.push('  File "' + fn + '", line ' + (f.lineno || 0));
      });
      lines.push(s.replace(/ on line \d+$/, ''));
      return lines.join('\n');
    }
    return s;
  }

  function errorOf(e, entryPath, t0) {
    var err = new Error(formatError(e, entryPath));
    err.python = e;
    if (t0) err.elapsed = Date.now() - t0;
    return err;
  }

  /* ---------------- 运行整个项目 ---------------- */

  RT.runFile = function (files, entryPath, projectPath) {
    var t0 = Date.now();
    return RT.load()
      .then(function () { return RT.setProject(files, projectPath); })
      .then(function () {
        var entry = cleanPath(entryPath);
        if (!Object.prototype.hasOwnProperty.call(RT.files, entry)) {
          throw new Error('入口文件不存在或不是 Python 文件：' + entry);
        }
        RT.entry = entry;
        var code = RT.files[entry];
        var dir = entry.indexOf('/') >= 0 ? entry.slice(0, entry.lastIndexOf('/')) : '';
        try { global.Sk.syspath = dir ? [dir, '.'] : ['.']; } catch (e) { /* ignore */ }
        try { global.Sk.sysargv = ['./' + entry]; } catch (e) { /* ignore */ }
        setStatus('运行 ' + entry + '…', 'run');
        return global.Sk.misceval.asyncToPromise(function () {
          return global.Sk.importMainWithBody('<stdin>', false, code, true);
        });
      })
      .then(function () {
        return RT.flushFiles().then(function () {
          setStatus('就绪', 'ok');
          return { ms: Date.now() - t0, engine: 'skulpt' };
        });
      }, function (e) {
        return RT.flushFiles().then(function () {
          setStatus('就绪', 'ok');
          throw errorOf(e, RT.entry, t0);
        });
      });
  };

  /* ---------------- 终端（REPL） ---------------- */

  function consoleGlobals() {
    if (!RT._consoleGlobals) {
      var Sk = global.Sk;
      RT._consoleGlobals = {
        __name__: new Sk.builtin.str('__console__'),
        __doc__: Sk.builtin.none.none$,
        __package__: Sk.builtin.none.none$,
      };
    }
    return RT._consoleGlobals;
  }

  function nonEmptyLines(src) {
    return String(src).split('\n').filter(function (l) { return l.trim() !== ''; }).length;
  }

  /** 判断这段代码是「还没输完」还是「真的语法错误」。
   *  mode = 'block'：块头（def/if/for…），按 Python 交互环境的习惯，空行才算结束；
   *  mode = 'expr' ：括号 / 三引号没闭合，补完就结束。
   */
  function classify(src) {
    try {
      global.Sk.compile(src, '<console>', 'exec', true);
      return {};
    } catch (e) {
      var msg = String(e);
      if (/EOF in multi-line statement/i.test(msg)) return { incomplete: true, mode: 'expr' };
      var m = /bad input on line (\d+)/i.exec(msg);
      if (m && parseInt(m[1], 10) > nonEmptyLines(src)) return { incomplete: true, mode: 'block' };
      return { error: msg };
    }
  }

  function runSnippet(src) {
    var Sk = global.Sk;
    var compiled;
    try {
      compiled = Sk.compile(src, '<console>', 'exec', true);
    } catch (e) {
      return Promise.reject(e);
    }
    var fn;
    try {
      fn = Sk.global.eval(compiled.code + '\n' + compiled.funcname + ';');
    } catch (e) {
      return Promise.reject(e);
    }
    return Sk.misceval.asyncToPromise(function () { return fn(consoleGlobals()); })
      .then(function (v) {
        // 终端里用 open(..., 'w') 写出的文件也要在每段代码执行完后落库。
        return RT.flushFiles().then(function () { return v; });
      }, function (e) {
        return RT.flushFiles().then(function () { throw e; }, function () { throw e; });
      });
  }

  /** 像 Python 交互环境那样回显表达式结果：1+1 → 2。 */
  function runMaybeExpression(src) {
    var Sk = global.Sk;
    var wrapped = '__pyedit_last__ = (\n' + src + '\n)';
    try {
      Sk.compile(wrapped, '<console>', 'exec', true);
    } catch (e) {
      return runSnippet(src);
    }
    return runSnippet(wrapped).then(function () {
      var gd = consoleGlobals();
      var val = gd.__pyedit_last__;
      try { delete gd.__pyedit_last__; } catch (e) { /* ignore */ }
      if (val !== undefined && val !== Sk.builtin.none.none$) {
        var rep;
        try { rep = Sk.misceval.objectRepr(val); } catch (e) { rep = String(val); }
        out(String(rep) + '\n', 'out');
      }
    });
  }

  function execSnippet(src) {
    try {
      global.Sk.syspath = ['.'];
    } catch (e) { /* ignore */ }
    return runSnippet(src).then(function () {
      return false;
    }, function (e) {
      errOut(formatError(e) + '\n');
      return false;
    });
  }

  function resetBuffer() {
    RT.replBuf = '';
    RT.replMode = '';
  }

  /**
   * 喂一行终端输入。
   * 返回 Promise<boolean>：true = 这一行还没结束（等待续行），false = 已执行完。
   */
  RT.feed = function (line) {
    if (!RT.ready) return Promise.reject(new Error('Python 运行时尚未加载'));
    var text = String(line == null ? '' : line);
    var pending = RT.replBuf;

    /* --- 已经在一个没输完的块里 --- */
    if (pending) {
      if (RT.replMode === 'block') {
        if (text.trim() === '') {
          var code = pending;
          resetBuffer();
          return execSnippet(code);
        }
        RT.replBuf = pending + '\n' + text;
        return Promise.resolve(true);
      }
      // 括号 / 三引号续行
      var buf2 = pending + '\n' + text;
      var st2;
      try { st2 = classify(buf2); } catch (e) { resetBuffer(); errOut(String(e) + '\n'); return Promise.resolve(false); }
      if (st2.incomplete) {
        RT.replBuf = buf2;
        RT.replMode = st2.mode || 'expr';
        if (text.trim() === '') {
          resetBuffer();
          errOut('括号或引号没有闭合，已取消这一行。\n');
          return Promise.resolve(false);
        }
        return Promise.resolve(true);
      }
      resetBuffer();
      if (st2.error) { errOut(st2.error + '\n'); return Promise.resolve(false); }
      return execSnippet(buf2);
    }

    /* --- 新的一行 --- */
    if (!text.trim()) return Promise.resolve(false);
    var state;
    try {
      state = classify(text);
    } catch (e) {
      errOut(String(e) + '\n');
      return Promise.resolve(false);
    }
    if (state.incomplete) {
      RT.replBuf = text;
      RT.replMode = state.mode || 'block';
      return Promise.resolve(true);
    }
    if (state.error) {
      errOut(state.error + '\n');
      return Promise.resolve(false);
    }
    return runMaybeExpression(text).then(function () {
      return false;
    }, function (e) {
      errOut(formatError(e) + '\n');
      return false;
    });
  };

  RT.resetRepl = function () {
    resetBuffer();
    RT._consoleGlobals = null;
    try {
      if (global.Sk) global.Sk.sysmodules = new global.Sk.builtin.dict([]);
    } catch (e) { /* ignore */ }
    return true;
  };

  RT.stop = function () {
    // Skulpt 的 execLimit 会在下一轮循环检查时中断；这里没有主动打断能力。
    return false;
  };

  global.PyRuntime = RT;
})(typeof self !== 'undefined' ? self : this);
