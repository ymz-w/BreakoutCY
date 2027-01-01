/* app.js —— PyEdit 界面控制器
 *
 * 存储模型（与 INDEXEDDB-SHARED-API.md 一致）：
 *   filebridge / v1 / nodes
 *   root/
 *     PyEditor/                ← 本编辑器的隔离目录（唯一入口）
 *       <项目名>/              ← 一个项目 = 一个文件夹
 *         main.py
 *         pkg/...
 * 项目元信息（入口文件、打开的标签页）放 localStorage，不往共享库里加私货。
 */
(function () {
  'use strict';

  var C = window.PyEditCore;
  var Store = window.PyStore;
  var RT = window.PyRuntime;
  var $ = function (sel) { return document.querySelector(sel); };

  var ROOT_NAME = 'PyEditor';
  var AUTOSAVE_MS = 650;
  var MAX_OPEN_BYTES = 2 * 1024 * 1024;
  // Text files above this size stay as metadata only in the Python
  // filesystem snapshot. They still appear in os.listdir()/exists(), but
  // Python won't try to pull a huge log into memory or truncate it on save.
  var PY_TEXT_SNAPSHOT_MAX = 16 * 1024 * 1024;
  var LS = {
    font: 'pyedit.font',
    sidebar: 'pyedit.sidebar',
    outH: 'pyedit.outH',
    outCollapsed: 'pyedit.outCollapsed',
    lastProject: 'pyedit.lastProject',
    entry: 'pyedit.entry.',
    tabs: 'pyedit.tabs.',
    file: 'pyedit.file.',
    execLimit: 'pyedit.execLimit',
  };

  var S = {
    root: null,
    projects: [],
    pid: null,
    pname: '',
    nodes: new Map(),
    paths: new Map(),
    pathToId: Object.create(null),
    tree: [],
    collapsed: new Set(),
    actionsId: null,
    targetId: null,
    tabs: [],
    currentId: null,
    savedText: '',
    viewState: Object.create(null),
    saveTimer: 0,
    saving: Promise.resolve(),
    suspendChange: false,
    running: false,
    replMore: false,
    replBusy: false,
    replHistory: [],
    replIdx: -1,
    capture: 'output',
    inline: null,
  };

  var cm = null;
  var highlightTimer = 0;
  var prefixMarks = [];
  var lastEditorCopy = { text: '', at: 0 };
  var EXEC_LIMIT_DEFAULT = 30000;

  /* ================= 启动 ================= */

  document.addEventListener('DOMContentLoaded', function () {
    setupCM();
    bindUI();
    loadPrefs();
    start();
  });

  async function start() {
    try {
      setStatus('连接文件库…', 'loading');
      S.root = await Store.ensureFolder(Store.ROOT, ROOT_NAME);
      setDbStatus(true, '文件库已连接');
      await refreshProjects(true);
      setStatus(RT.ready ? RT.versionLabel() : '就绪', 'ok');
      updateStorage();
    } catch (e) {
      fatal(e);
    }
  }

  function fatal(e) {
    console.error(e);
    setStatus('文件库不可用', 'err');
    setDbStatus(false, '文件库异常');
    var msg = (e && e.message) ? e.message : String(e);
    askInline({
      title: '无法打开本机文件库（filebridge）',
      desc: msg + '\n\n请确认：同一浏览器、同一设备、用 file:// 打开；或先打开一次「文件桥」。',
      okText: '重试',
      cancelText: '环境自检',
    }).then(function (ok) {
      if (ok) start();
      else location.href = 'selftest.html';
    });
  }

  /* ================= CodeMirror ================= */

  function setupCM() {
    cm = CodeMirror.fromTextArea($('#editor'), {
      mode: 'python',
      theme: currentTheme(),
      lineNumbers: true,
      indentUnit: 4,
      tabSize: 4,
      indentWithTabs: false,
      autoCloseBrackets: { pairs: '()[]{}""\'\'', delete: false },
      matchBrackets: true,
      styleActiveLine: true,
      lineWrapping: false,
      viewportMargin: 40,
      inputStyle: 'contenteditable',
      spellcheck: false,
      autocorrect: 'off',
      autocapitalize: 'off',
      extraKeys: {
        'Ctrl-Enter': function () { runCurrent(); },
        'Cmd-Enter': function () { runCurrent(); },
        'Ctrl-S': function () { saveNow(true); },
        'Cmd-S': function () { saveNow(true); },
        'Tab': function (editor) {
          if (editor.somethingSelected()) editor.execCommand('indentMore');
          else editor.replaceSelection('    ', 'end');
        },
        'Shift-Tab': function (editor) { editor.execCommand('indentLess'); },
      },
    });

    cm.on('change', function () {
      if (S.suspendChange) return;
      markDirty();
      updateSelectionTools();
      scheduleHighlight(80);
      scheduleScrollPastEnd();
      clearTimeout(S.saveTimer);
      S.saveTimer = setTimeout(function () { saveNow(); }, AUTOSAVE_MS);
    });
    cm.on('cursorActivity', function () { updateSelectionTools(); });
    cm.on('viewportChange', function () { scheduleHighlight(30); });
    cm.on('refresh', function () { updateScrollPastEnd(true); });
    setupEditorClipboard();
    updateSelectionTools();
    updateScrollPastEnd(true);
    cm.on('render', function () { /* noop */ });
  }

  /**
   * 滚到底后仍能把最后一行滚到视口顶部（类似 Vim 的 zz / 现代编辑器的
   * scrollPastEnd）。通过给 CodeMirror 的 sizer 加底部 padding 实现：
   * 只有真实行有行号，padding 区域不会出现行号。
   */
  var scrollPastRaf = 0;
  var lastPastKey = '';

  /**
   * Recomputing the bottom padding on EVERY keystroke used to touch the
   * sizer's height synchronously while CodeMirror was handling the input,
   * which made the viewport jump by a line now and then. Defer it to the next
   * animation frame and only recompute when the relevant geometry changed.
   */
  function scheduleScrollPastEnd() {
    if (scrollPastRaf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    scrollPastRaf = raf(function () {
      scrollPastRaf = 0;
      updateScrollPastEnd(false);
    });
  }

  function updateScrollPastEnd(force) {
    if (!cm) return;
    var display = cm.display;
    var sizer = display.lineSpace && display.lineSpace.parentNode;
    if (!sizer) return;
    var count = cm.lineCount();
    var scrollerH = display.scroller.clientHeight || 0;
    var last = count > 1 ? cm.getLineHandle(cm.lastLine()) : null;
    var lastH = (last && last.height) || cm.defaultTextHeight() || 20;
    var key = count + '|' + scrollerH + '|' + lastH;
    if (!force && key === lastPastKey) return;
    lastPastKey = key;
    var padding = '';
    if (count > 1) {
      // CodeMirror 的 .CodeMirror-scroll 自带 50px 底部 padding（用于滚动条），
      // 所以这里扣掉它，才能让最后一行正好停在视口顶部。
      padding = Math.max(0, scrollerH - lastH - 50) + 'px';
    }
    if (sizer.style.paddingBottom !== padding) sizer.style.paddingBottom = padding;
  }

  /* ================= 编辑辅助（顶栏快捷键 / 缩进 / 高亮 / 剪贴板） ================= */

  function scheduleHighlight(delay) {
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(highlightStringPrefixes, delay == null ? 80 : delay);
  }

  /**
   * 字符串前缀高亮：只给真正的字符串 token 的 f/r/b/u 前缀上色
   * （f"123{num}" 的 f 按关键字色、r"1\1" 的 r 同理）。
   * 用 CodeMirror 的词法结果，而不是全文正则，所以注释/字符串内容里的
   * f"..." 不会被误判，三引号字符串续行里的 f"..." 也不会被误判。
   * 只处理当前视口附近的行，避免大文件全文 markText 卡顿。
   */
  function highlightStringPrefixes() {
    if (!cm) return;
    for (var i = 0; i < prefixMarks.length; i++) {
      try { prefixMarks[i].clear(); } catch (e) { /* ignore */ }
    }
    prefixMarks = [];
    if (cm.getOption('mode') !== 'python') return;

    var view = cm.getViewport();
    var first = cm.firstLine();
    var from = Math.max(first, view.from - 2);
    var to = Math.min(cm.lastLine(), view.to + 2);
    var initial = cm.getStateAfter(-1, true);
    var mainTokenize = initial && initial.tokenize;

    for (var li = from; li <= to; li++) {
      var state = li === first ? initial : cm.getStateAfter(li - 1, true);
      var tokens = cm.getLineTokens(li, true);
      for (var ti = 0; ti < tokens.length; ti++) {
        var tok = tokens[ti];
        var beforeMain = state && state.tokenize === mainTokenize;
        if (beforeMain && tok.type && tok.type.indexOf('string') >= 0 && tok.string) {
          var m = /^([rRbBuUfF]{1,2})(?=['"])/.exec(tok.string);
          if (m && /^(?:[rbuf]|br|rb|fr|rf)$/i.test(m[1])) {
            try {
              prefixMarks.push(cm.markText(
                { line: li, ch: tok.start },
                { line: li, ch: tok.start + m[1].length },
                { className: 'str-prefix' }
              ));
            } catch (e) { /* ignore */ }
          }
        }
        if (tok.state) state = tok.state;
      }
    }
  }

  function updateSelectionTools() {
    var tools = $('#sel-tools');
    if (!tools || !cm) return;
    tools.classList.toggle('visible', cm.somethingSelected());
  }

  function insertAtCursor(text, cursorOffset) {
    if (!cm) return;
    var repl = $('#repl-input');
    if (document.activeElement === repl && !repl.disabled) {
      var start = repl.selectionStart == null ? repl.value.length : repl.selectionStart;
      var end = repl.selectionEnd == null ? repl.value.length : repl.selectionEnd;
      repl.value = repl.value.slice(0, start) + text + repl.value.slice(end);
      var pos = start + text.length + (cursorOffset || 0);
      repl.setSelectionRange(pos, pos);
      return;
    }
    cm.replaceSelection(text, 'end');
    if (cursorOffset) {
      var cur = cm.getCursor();
      cm.setCursor({ line: cur.line, ch: cur.ch + cursorOffset });
    }
    cm.focus();
    updateSelectionTools();
  }

  function tabButton() {
    var repl = $('#repl-input');
    if (document.activeElement === repl && !repl.disabled) {
      insertAtCursor('    ', 0);
      return;
    }
    if (!cm) return;
    if (cm.somethingSelected()) cm.execCommand('indentMore');
    else cm.replaceSelection('    ', 'end');
    cm.focus();
    updateSelectionTools();
  }

  function editorUndo() {
    if (!cm) return;
    cm.undo();
    cm.focus();
    updateSelectionTools();
    scheduleHighlight(0);
  }

  function selectionIndentMore() {
    if (!cm) return;
    cm.execCommand('indentMore');
    cm.focus();
    updateSelectionTools();
  }

  function selectionIndentLess() {
    if (!cm) return;
    cm.execCommand('indentLess');
    cm.focus();
    updateSelectionTools();
  }

  function rememberEditorCopy(text) {
    lastEditorCopy.text = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    lastEditorCopy.at = Date.now();
  }

  function normalizePastedText(text) {
    var norm = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    var last = lastEditorCopy.text;
    if (!last || norm === last) return norm;
    // 某些浏览器/输入法会把从编辑器复制出的换行在剪贴板里变成双换行。
    // 只有「恰好是刚才从本编辑器复制的文本多了一倍换行」时才还原，
    // 外部复制来的空行、以及粘贴未复制过的文本都原样保留。
    if (Date.now() - lastEditorCopy.at < 10 * 60 * 1000 && norm.indexOf('\n\n') >= 0) {
      if (norm.replace(/\n\n/g, '\n') === last) return last;
    }
    return norm;
  }

  /**
   * 接管编辑器里的纯文本粘贴：统一换行后直接 replaceSelection。
   * 不走 contenteditable 的原生多行粘贴，避免每行之间被 DOM 多插入一个空行；
   * 外部复制的正常空行不会丢。复制时记下来源文本，供上面的还原判断使用。
   */
  function setupEditorClipboard() {
    var wrap = cm.getWrapperElement();
    var pasteHandledAt = 0;
    var clipboardReadPending = false;
    var skipPasteEvent = false;

    function clipboardText(cd) {
      if (!cd) return '';
      try { return cd.getData('text/plain') || cd.getData('Text') || ''; } catch (e) { return ''; }
    }

    function insertPaste(text) {
      clipboardReadPending = false;
      pasteHandledAt = Date.now();
      cm.replaceSelection(normalizePastedText(text), 'end', 'paste');
      cm.focus();
      updateSelectionTools();
    }

    function readClipboardText() {
      return new Promise(function (resolve) {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
            navigator.clipboard.readText().then(function (t) {
              resolve(String(t == null ? '' : t));
            }, function () { resolve(''); });
            return;
          }
        } catch (e) { /* fall through */ }
        resolve('');
      });
    }

    /*
     * Some native keyboards (and older WebViews) send paste / beforeinput
     * WITHOUT clipboardData or dataTransfer. Letting those fall through to
     * contenteditable is exactly what inserts an empty line between every
     * pasted line. Block the native insertion and ask the Clipboard API for
     * plain text instead; the result goes through the same replaceSelection
     * path as the long-press browser paste, which already preserves normal
     * blank lines.
     */
    function pasteFromClipboardApi() {
      if (clipboardReadPending) return;
      clipboardReadPending = true;
      readClipboardText().then(function (t) {
        if (t) {
          insertPaste(t);
        } else {
          clipboardReadPending = false;
          toast('无法读取剪贴板；请长按输入框选择系统“粘贴”', 'error');
        }
      });
    }

    wrap.addEventListener('copy', function (ev) {
      var cd = ev.clipboardData;
      if (!cd) return;
      var sel = cm.getSelection('\n');
      try {
        var t = clipboardText(cd);
        if (sel) {
          // 某些设备（Android WebView / 输入法）从 contenteditable 原生复制时，
          // 会把每个换行变成两个。这里用编辑器里的真实选区文本纠正剪贴板内容，
          // 从源头上避免「粘贴后行间多一行」。
          var tn = String(t || '').replace(/\r\n?/g, '\n');
          if (!t || (tn !== sel && (tn === sel || tn.replace(/\n\n/g, '\n') === sel))) {
            ev.preventDefault();
            cd.setData('text/plain', sel);
            t = sel;
          }
          rememberEditorCopy(sel);
        } else if (t) {
          rememberEditorCopy(t);
        }
      } catch (e) { /* ignore */ }
    });
    wrap.addEventListener('paste', function (ev) {
      if (clipboardReadPending || skipPasteEvent) {
        skipPasteEvent = false;
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
        return;
      }
      var cd = ev.clipboardData || window.clipboardData;
      var text = clipboardText(cd);
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      if (text) { insertPaste(text); }
      else { pasteFromClipboardApi(); }
    }, true);
    // Android 键盘 / 输入法的粘贴有时不派发带 clipboardData 的 paste 事件，
    // 而是走 beforeinput(insertFromPaste)。这里再兜一层，避免原生 contenteditable
    // 多行粘贴把行与行之间多加一个空行。
    wrap.addEventListener('beforeinput', function (ev) {
      if (!ev) return;
      var type = ev.inputType || '';
      if (type !== 'insertFromPaste' && type !== 'insertFromDrop' && type !== 'insertReplacementText') return;
      if (clipboardReadPending || Date.now() - pasteHandledAt < 200) { ev.preventDefault(); return; }
      var text = '';
      try {
        if (ev.dataTransfer && ev.dataTransfer.getData) {
          text = ev.dataTransfer.getData('text/plain') || ev.dataTransfer.getData('Text') || '';
        }
      } catch (e) { /* ignore */ }
      if (!text && ev.data) text = String(ev.data);
      if (!text) {
        // Only a clipboard paste can be recovered through the Clipboard API.
        // Drops / replacements without inline data are left to the browser.
        if (type === 'insertFromPaste') {
          ev.preventDefault();
          pasteFromClipboardApi();
        }
        return;
      }
      ev.preventDefault();
      // If beforeinput already inserted this paste, the matching paste event
      // that follows must be swallowed. (Only that paired event is skipped;
      // two genuine paste events in a row, e.g. rapid Ctrl+V, still both work.)
      skipPasteEvent = true;
      setTimeout(function () { skipPasteEvent = false; }, 0);
      insertPaste(text);
    }, true);
    // 最后一层兜底：CodeMirror 自己的 paste 路径（拿不到 clipboardData 时）
    // 产生的改动也按同样规则纠正。
    cm.on('beforeChange', function (editor, change) {
      if (!change || !change.origin || change.origin.indexOf('paste') < 0) return;
      if (!change.text || change.text.length < 2) return;
      var joined = change.text.join('\n');
      var fixed = normalizePastedText(joined);
      if (fixed !== joined) change.text = fixed.split('\n');
    });
  }

  async function selectionCopy() {
    if (!cm) return;
    var sel = cm.getSelection('\n');
    if (!sel) return;
    rememberEditorCopy(sel);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(sel);
        toast('已复制', 'success');
        return;
      }
    } catch (e) { /* 退回 execCommand */ }
    var ta = document.createElement('textarea');
    ta.value = sel;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制', 'success'); }
    catch (e) { toast('复制失败', 'error'); }
    document.body.removeChild(ta);
    if (cm) cm.focus();
  }

  async function selectionCut() {
    if (!cm) return;
    var sel = cm.getSelection('\n');
    if (!sel) return;
    await selectionCopy();
    cm.replaceSelection('', 'end', 'cut');
    cm.focus();
    updateSelectionTools();
  }

  function selectionDelete() {
    if (!cm) return;
    cm.replaceSelection('', 'end', 'delete');
    cm.focus();
    updateSelectionTools();
  }

  function currentTheme() {
    return (window.PyTheme && !window.PyTheme.isDark()) ? 'pyedit' : 'github-dark';
  }

  function applyTheme(t) {
    t = window.PyTheme ? window.PyTheme.set(t) : (t === 'dark' ? 'dark' : 'light');
    if (cm) cm.setOption('theme', t === 'dark' ? 'github-dark' : 'pyedit');
    var b = $('#theme-btn');
    if (b) b.textContent = t === 'dark' ? '浅色' : '深色';
    if (cm) cm.refresh();
    return t;
  }

  function setEditorText(text) {
    S.suspendChange = true;
    try {
      cm.setValue(text || '');
      cm.clearHistory();
    } finally {
      S.suspendChange = false;
    }
    markDirty();
    updateSelectionTools();
    scheduleHighlight(0);
  }

  function modeFor(name) {
    var e = C.extOf(name);
    if (e === 'py' || e === 'pyw') return 'python';
    if (e === 'js' || e === 'mjs' || e === 'json') return 'javascript';
    if (e === 'md' || e === 'markdown') return 'markdown';
    return 'text/plain';
  }

  function setMode(name) {
    cm.setOption('mode', modeFor(name));
    scheduleHighlight(0);
  }

  /* ================= 项目 ================= */

  async function reloadProjectList() {
    var kids = await Store.list(S.root.id);
    S.projects = kids.filter(function (n) { return n.type === 'folder'; })
      .sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }); });
    renderProjectList();
  }

  async function refreshProjects(initial) {
    await reloadProjectList();

    if (!S.projects.length) {
      if (!localStorage.getItem('pyedit.seeded')) {
        await seedDemoProject();
        return;
      }
      showEmptyProject();
      return;
    }

    var pick = null;
    if (initial) {
      var last = localStorage.getItem(LS.lastProject);
      if (last) pick = S.projects.filter(function (p) { return p.id === last; })[0];
    }
    if (!pick && S.pid) pick = S.projects.filter(function (p) { return p.id === S.pid; })[0];
    if (!pick) pick = S.projects[0];
    await openProject(pick.id);
  }

  function showEmptyProject() {
    S.pid = null;
    S.pname = '';
    S.tree = [];
    S.nodes = new Map();
    S.paths = new Map();
    S.pathToId = Object.create(null);
    S.tabs = [];
    S.currentId = null;
    setEditorText('');
    $('#project-name').textContent = '（没有项目）';
    renderTabs();
    renderTree();
    updatePathLabel();
    setStatus('就绪', 'ok');
  }

  async function seedDemoProject() {
    try {
      localStorage.setItem('pyedit.seeded', '1');
      setStatus('创建示例项目…', 'loading');
      var folder = await Store.ensureFolder(S.root.id, '示例项目');
      var main = [
        '# 示例项目：多文件协作',
        '# tools.py 与本文件同目录，直接 import 即可',
        '',
        'from tools import shout, sum_to',
        '',
        'name = "PyEdit"',
        'print(shout(name), "欢迎使用")',
        'print("1 + 2 + ... + 10 =", sum_to(10))',
        '',
        'for i in range(3):',
        '    print(i, shout("第 %d 行" % i))',
        '',
      ].join('\n');
      var tools = [
        'def shout(text):',
        '    return str(text).upper() + "!"',
        '',
        '',
        'def sum_to(n):',
        '    return sum(range(1, n + 1))',
        '',
      ].join('\n');
      await Store.addFile(folder.id, 'main.py', new Blob([main], { type: C.mimeOf('main.py') }), { mime: C.mimeOf('main.py'), onConflict: 'overwrite' });
      await Store.addFile(folder.id, 'tools.py', new Blob([tools], { type: C.mimeOf('tools.py') }), { mime: C.mimeOf('tools.py'), onConflict: 'overwrite' });
      setStatus('就绪', 'ok');
    } catch (e) {
      console.error(e);
    }
    await refreshProjects(false);
  }

  async function openProject(id) {
    await saveNow();
    S.pid = id;
    var p = S.projects.filter(function (x) { return x.id === id; })[0];
    S.pname = p ? p.name : '';
    localStorage.setItem(LS.lastProject, id);
    $('#project-name').textContent = S.pname;
    $('#project-panel').hidden = true;

    S.tabs = [];
    S.currentId = null;
    S.savedText = '';
    S.collapsed = new Set();
    S.actionsId = null;
    setEditorText('');
    // 切换项目后终端里的 import 要重新拿当前项目的文件快照。
    try { RT.projectLoaded = false; } catch (e) { /* ignore */ }
    renderTabs();
    updatePathLabel();

    await reloadTree();
    S.targetId = S.pid;
    renderTree();

    var restore = [];
    try {
      restore = JSON.parse(localStorage.getItem(LS.tabs + id) || '[]');
    } catch (e) { restore = []; }
    S.tabs = restore.filter(function (tid) { return S.nodes.has(tid); });
    renderTabs();

    var want = null;
    var lastFile = localStorage.getItem(LS.file + id);
    if (lastFile && S.pathToId[lastFile]) want = S.pathToId[lastFile];
    if (!want) {
      var ep = getEntry();
      if (ep) want = S.pathToId[ep];
    }
    if (!want && S.tabs.length) want = S.tabs[0];
    if (!want) {
      var first = null;
      S.paths.forEach(function (p2, nid) {
        var n = S.nodes.get(nid);
        if (!first && n && n.type === 'file') first = nid;
      });
      want = first;
    }
    if (want) await openFile(S.nodes.get(want), true);
    else renderTabs();
    persistTabs();
  }

  async function reloadTree() {
    var nodes = await Store.listTree(S.pid);
    S.nodes = new Map();
    nodes.forEach(function (n) {
      S.nodes.set(n.id, n);
    });
    S.tree = C.buildTree(nodes, S.pid);
    var paths = C.pathsFromTree(S.tree);
    S.paths = new Map();
    S.pathToId = Object.create(null);
    nodes.forEach(function (n) {
      var p = paths[n.id];
      if (p == null) return;
      S.paths.set(n.id, p);
      S.pathToId[p] = n.id;
      // 树里只需要元信息；内容（blob）按需从 IndexedDB 再取，避免大项目常驻内存
      delete n.blob;
      delete n.parts;
    });
  }

  function getEntry(save) {
    if (!S.pid) return null;
    var stored = localStorage.getItem(LS.entry + S.pid);
    if (stored && S.pathToId[stored]) return stored;
    var all = [];
    S.paths.forEach(function (p) { all.push(p); });
    var g = C.guessEntry(all);
    if (g && save) localStorage.setItem(LS.entry + S.pid, g);
    return g;
  }

  function setEntry(path) {
    localStorage.setItem(LS.entry + S.pid, path);
    toast('入口设为 ' + path, 'success');
    renderTree();
  }

  /* ================= 项目面板 ================= */

  function renderProjectList() {
    var host = $('#project-list');
    host.textContent = '';
    if (!S.projects.length) {
      var empty = document.createElement('div');
      empty.className = 'project-empty';
      empty.textContent = '还没有项目';
      host.appendChild(empty);
      return;
    }
    S.projects.forEach(function (p) {
      var b = document.createElement('button');
      b.className = 'project-item' + (p.id === S.pid ? ' active' : '');
      var dot = document.createElement('span'); dot.className = 'pi-dot';
      var name = document.createElement('span'); name.className = 'pi-name'; name.textContent = p.name;
      b.appendChild(dot); b.appendChild(name);
      b.addEventListener('click', function () {
        if (p.id === S.pid) { $('#project-panel').hidden = true; return; }
        openProject(p.id).catch(function (e) { toast('打开项目失败：' + e.message, 'error'); });
      });
      host.appendChild(b);
    });
  }

  function newProjectFlow() {
    askInline({
      title: '新建项目',
      desc: '会在 ' + ROOT_NAME + '/ 下建一个同名文件夹，并生成 main.py。',
      input: true,
      value: '新项目',
      okText: '创建',
    }).then(async function (name) {
      if (!name) return;
      var v = C.validateName(name);
      if (!v.ok) { toast(v.msg, 'error'); return; }
      try {
        var folder = await Store.createFolder(S.root.id, v.name);
        var content = '# ' + v.name + '\n\nprint("Hello from ' + v.name + '")\n';
        await Store.addFile(folder.id, 'main.py', new Blob([content], { type: C.mimeOf('main.py') }), { mime: C.mimeOf('main.py') });
        await reloadProjectList();
        await openProject(folder.id);
        toast('项目已创建', 'success');
      } catch (e) {
        toast('创建失败：' + e.message, 'error');
      }
    });
  }

  function renameProjectFlow() {
    if (!S.pid) return;
    askInline({ title: '重命名项目', input: true, value: S.pname, okText: '保存' })
      .then(async function (name) {
        if (!name || name === S.pname) return;
        try {
          var n = await Store.renameNode(S.pid, name);
          S.pname = n.name;
          $('#project-name').textContent = S.pname;
          await reloadProjectList();
          updatePathLabel();
          toast('项目已重命名', 'success');
        } catch (e) { toast('重命名失败：' + e.message, 'error'); }
      });
  }

  function deleteProjectFlow() {
    if (!S.pid) return;
    askInline({
      title: '删除项目「' + S.pname + '」',
      desc: '会递归删除该项目里的所有文件和子目录，且无法撤销。',
      okText: '删除',
      danger: true,
    }).then(async function (ok) {
      if (!ok) return;
      try {
        var id = S.pid;
        await Store.removeTree(id);
        localStorage.removeItem(LS.tabs + id);
        localStorage.removeItem(LS.entry + id);
        localStorage.removeItem(LS.file + id);
        if (localStorage.getItem(LS.lastProject) === id) localStorage.removeItem(LS.lastProject);
        S.pid = null;
        await refreshProjects(false);
        toast('项目已删除', 'success');
      } catch (e) { toast('删除失败：' + e.message, 'error'); }
    });
  }

  /* ================= 文件树 ================= */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function renderTree() {
    var host = $('#tree');
    host.textContent = '';
    var entry = getEntry(false);
    var empty = $('#tree-empty');
    if (!S.tree.length) {
      empty.hidden = false;
      empty.textContent = '';
      if (S.pid) {
        empty.appendChild(el('div', 'te-title', '这个项目还是空的'));
        empty.appendChild(el('div', 'te-sub', '点上方「＋文件」建一个 main.py 开始'));
      } else {
        empty.appendChild(el('div', 'te-title', '还没有项目'));
        var sub = el('div', 'te-sub', '');
        sub.appendChild(el('span', null, '用左上角「项目 ▾」新建，或 '));
        var b = el('button', 'mini primary', '立即新建项目');
        b.addEventListener('click', newProjectFlow);
        sub.appendChild(b);
        empty.appendChild(sub);
      }
      return;
    }
    empty.hidden = true;
    S.tree.forEach(function (n) { host.appendChild(nodeEl(n, 0, entry)); });
    updateTargetLabel();
  }

  function isCollapsed(id) { return S.collapsed.has(id); }

  function nodeEl(n, depth, entry) {
    var wrap = document.createElement('div');
    wrap.className = 'node';
    wrap.dataset.id = n.id;

    var row = document.createElement('div');
    row.className = 'node-row';
    row.dataset.id = n.id;
    row.style.paddingLeft = (4 + depth * 13) + 'px';
    if (n.id === S.currentId) row.classList.add('active');
    if (n.type === 'folder' && n.id === S.targetId) row.classList.add('target-dir');

    if (n.type === 'folder') {
      var tw = document.createElement('span');
      tw.className = 'twisty';
      tw.textContent = isCollapsed(n.id) ? '▸' : '▾';
      row.appendChild(tw);
    } else {
      var ghost = document.createElement('span');
      ghost.className = 'twisty ghost';
      ghost.textContent = '▸';
      row.appendChild(ghost);
    }

    var icon = document.createElement('span');
    icon.className = 'ficon ' + (n.type === 'folder' ? 'ext-dir' : 'ext-' + (C.extOf(n.name) || 'other'));
    icon.textContent = n.type === 'folder' ? 'DIR' : (C.extOf(n.name) || 'TXT').slice(0, 3);
    row.appendChild(icon);

    var name = document.createElement('span');
    name.className = 'nname';
    name.textContent = n.name;
    row.appendChild(name);

    if (n.type === 'file' && entry && S.paths.get(n.id) === entry) {
      var chip = document.createElement('span');
      chip.className = 'entry-chip';
      chip.textContent = '入口';
      row.appendChild(chip);
    }

    if (n.type === 'file') {
      var sz = document.createElement('span');
      sz.className = 'nsize';
      sz.textContent = C.formatSize(n.size);
      row.appendChild(sz);
    }

    var more = document.createElement('button');
    more.className = 'more';
    more.title = '更多操作';
    more.textContent = '⋯';
    more.addEventListener('click', function (ev) {
      ev.stopPropagation();
      S.actionsId = (S.actionsId === n.id) ? null : n.id;
      renderTree();
    });
    row.appendChild(more);

    row.addEventListener('click', function () {
      if (n.type === 'folder') {
        if (isCollapsed(n.id)) S.collapsed.delete(n.id); else S.collapsed.add(n.id);
        S.targetId = n.id;
        S.actionsId = null;
        renderTree();
      } else {
        S.targetId = n.parent;
        openFile(n).catch(function (e) { toast('打开失败：' + e.message, 'error'); });
      }
    });
    wrap.appendChild(row);

    if (S.actionsId === n.id) wrap.appendChild(actionsEl(n));

    if (n.type === 'folder' && !isCollapsed(n.id) && n.children && n.children.length) {
      var kids = document.createElement('div');
      kids.className = 'node-children';
      n.children.forEach(function (c) { kids.appendChild(nodeEl(c, depth + 1, entry)); });
      wrap.appendChild(kids);
    }
    return wrap;
  }

  function actionsEl(n) {
    var bar = document.createElement('div');
    bar.className = 'node-actions';

    function btn(label, fn, cls) {
      var b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        S.actionsId = null;
        fn();
      });
      bar.appendChild(b);
    }

    if (n.type === 'folder') {
      btn('＋文件', function () { newFileFlow(n.id); });
      btn('＋目录', function () { newFolderFlow(n.id); });
      btn('重命名', function () { renameNodeFlow(n); });
      btn('删除', function () { deleteNodeFlow(n); }, 'danger');
      btn('收起', function () { S.actionsId = null; renderTree(); });
    } else {
      btn('打开', function () { openFile(n); });
      btn('重命名', function () { renameNodeFlow(n); });
      btn('下载', function () { downloadNode(n); });
      btn('设为入口', function () { setEntry(S.paths.get(n.id)); });
      btn('删除', function () { deleteNodeFlow(n); }, 'danger');
    }
    return bar;
  }

  function targetLabel() {
    if (!S.targetId || S.targetId === S.pid) return '/';
    return '/' + (S.paths.get(S.targetId) || '');
  }

  function updateTargetLabel() {
    $('#target-dir').textContent = targetLabel();
    $('#target-dir').title = '新建位置：' + S.pname + targetLabel();
  }

  /* ================= 文件操作 ================= */

  function newFileFlow(parentId) {
    var pid = parentId || S.targetId || S.pid;
    askInline({
      title: '新建文件',
      desc: '位置：' + S.pname + '/' + (S.paths.get(pid) || ''),
      input: true,
      value: 'untitled.py',
      okText: '创建',
    }).then(async function (raw) {
      if (!raw) return;
      var v = C.validateName(raw);
      if (!v.ok) { toast(v.msg, 'error'); return; }
      try {
        var kids = await Store.list(pid);
        var finalName = C.uniqueName(v.name, kids);
        var blob = new Blob([C.templateFor(finalName)], { type: C.mimeOf(finalName) });
        var node = await Store.addFile(pid, finalName, blob, { mime: C.mimeOf(finalName), onConflict: 'fail' });
        await reloadTree();
        S.collapsed.delete(pid);
        renderTree();
        await openFile(S.nodes.get(node.id));
        toast('已创建 ' + node.name, 'success');
      } catch (e) { toast('创建失败：' + e.message, 'error'); }
    });
  }

  function newFolderFlow(parentId) {
    var pid = parentId || S.targetId || S.pid;
    askInline({
      title: '新建文件夹',
      desc: '位置：' + S.pname + '/' + (S.paths.get(pid) || ''),
      input: true,
      value: 'package',
      okText: '创建',
    }).then(async function (raw) {
      if (!raw) return;
      var v = C.validateName(raw);
      if (!v.ok) { toast(v.msg, 'error'); return; }
      try {
        var node = await Store.createFolder(pid, v.name);
        await reloadTree();
        S.collapsed.delete(pid);
        renderTree();
        toast('已创建目录 ' + node.name, 'success');
      } catch (e) { toast('创建失败：' + e.message, 'error'); }
    });
  }

  function renameNodeFlow(n) {
    askInline({ title: '重命名', desc: n.type === 'folder' ? '文件夹' : '文件', input: true, value: n.name, okText: '保存' })
      .then(async function (raw) {
        if (!raw || raw === n.name) return;
        var oldPath = S.paths.get(n.id);
        try {
          await Store.renameNode(n.id, raw);
          var entry = localStorage.getItem(LS.entry + S.pid);
          await reloadTree();
          if (entry === oldPath) {
            var newPath = S.paths.get(n.id);
            if (newPath) localStorage.setItem(LS.entry + S.pid, newPath);
          }
          renderTree();
          renderTabs();
          if (S.currentId === n.id) {
            var cur = S.nodes.get(n.id);
            if (cur) { setMode(cur.name); updatePathLabel(); }
          }
          toast('已重命名', 'success');
        } catch (e) { toast('重命名失败：' + e.message, 'error'); }
      });
  }

  function deleteNodeFlow(n) {
    askInline({
      title: '删除「' + n.name + '」',
      desc: n.type === 'folder' ? '会连同里面的所有文件一起删除，且无法撤销。' : '删除后无法撤销。',
      okText: '删除',
      danger: true,
    }).then(async function (ok) {
      if (!ok) return;
      var prefix = S.paths.get(n.id) || '';
      var doomed = [];
      S.paths.forEach(function (p, id) {
        if (p === prefix || p.indexOf(prefix + '/') === 0) doomed.push(id);
      });
      try {
        await Store.removeTree(n.id);
        S.tabs = S.tabs.filter(function (id) { return doomed.indexOf(id) < 0; });
        if (doomed.indexOf(S.currentId) >= 0) {
          S.currentId = null;
          S.savedText = '';
          setEditorText('');
        }
        await reloadTree();
        renderTree();
        renderTabs();
        updatePathLabel();
        if (!S.currentId) {
          var ep = getEntry(false);
          if (ep && S.pathToId[ep]) await openFile(S.nodes.get(S.pathToId[ep]));
        }
        persistTabs();
        toast('已删除', 'success');
      } catch (e) { toast('删除失败：' + e.message, 'error'); }
    });
  }

  async function downloadNode(n) {
    try {
      var node = await Store.get(n.id);
      var blob = Store.blobOf(node);
      if (!blob) { toast('文件内容缺失', 'error'); return; }
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = n.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
    } catch (e) { toast('下载失败：' + e.message, 'error'); }
  }

  /* ================= 标签页 / 编辑器 ================= */

  async function openFile(n, force) {
    if (!n || n.type !== 'file') return;
    if (S.currentId === n.id && !force) return;
    if (!C.isTextName(n.name)) {
      toast('二进制文件不在这里打开；可在「文件桥」里预览或下载', 'error');
      return;
    }
    if (!(await saveNow())) return;

    var node = await Store.get(n.id);
    if (!node) { toast('文件已不存在', 'error'); await reloadTree(); renderTree(); return; }
    if (node.size > MAX_OPEN_BYTES) {
      toast('文件超过 2MB，未在编辑器里打开', 'error');
      return;
    }
    var blob = Store.blobOf(node);
    if (!blob) { toast('文件内容缺失', 'error'); return; }
    var text = await blob.text();

    if (S.currentId) {
      S.viewState[S.currentId] = { cursor: cm.getDoc().getCursor(), scroll: cm.getScrollInfo().top };
    }
    S.currentId = n.id;
    S.savedText = text;
    if (S.tabs.indexOf(n.id) < 0) S.tabs.push(n.id);
    setEditorText(text);
    setMode(n.name);
    var vs = S.viewState[n.id];
    if (vs) {
      try { cm.getDoc().setCursor(vs.cursor); cm.scrollTo(null, vs.scroll); } catch (e) { /* ignore */ }
    }
    updatePathLabel();
    renderTabs();
    renderTree();
    persistTabs();
    localStorage.setItem(LS.file + S.pid, S.paths.get(n.id) || '');
    cm.focus();
  }

  function closeTab(id) {
    var idx = S.tabs.indexOf(id);
    if (idx < 0) return Promise.resolve();
    return saveNow().then(function () {
      S.tabs.splice(idx, 1);
      if (S.currentId === id) {
        S.currentId = null;
        S.savedText = '';
        setEditorText('');
        var next = S.tabs[Math.max(0, idx - 1)];
        persistTabs();
        renderTabs();
        if (next && S.nodes.has(next)) return openFile(S.nodes.get(next));
        updatePathLabel();
        renderTree();
      } else {
        persistTabs();
        renderTabs();
      }
    });
  }

  function renderTabs() {
    var host = $('#tabs');
    host.textContent = '';
    S.tabs.forEach(function (id) {
      var n = S.nodes.get(id);
      if (!n) return;
      var b = document.createElement('div');
      b.className = 'tab' + (id === S.currentId ? ' active' : '');
      b.title = S.paths.get(id) || n.name;
      var dirty = (id === S.currentId) && cm.getValue() !== S.savedText;
      var dot = document.createElement('span');
      dot.className = 'tab-dot' + (dirty ? '' : ' saved');
      var nm = document.createElement('span');
      nm.className = 'tab-name';
      nm.textContent = n.name;
      var x = document.createElement('button');
      x.className = 'tab-close';
      x.textContent = '×';
      x.title = '关闭';
      x.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeTab(id);
      });
      b.appendChild(dot); b.appendChild(nm); b.appendChild(x);
      b.addEventListener('click', function () {
        if (S.nodes.has(id)) openFile(S.nodes.get(id));
      });
      host.appendChild(b);
    });
    updateRunLabel();
  }

  function updateTabDirty() {
    var active = $('#tabs .tab.active .tab-dot');
    if (!active) return;
    var dirty = S.currentId && cm.getValue() !== S.savedText;
    active.classList.toggle('saved', !dirty);
  }

  function markDirty() {
    var dirty = S.currentId && cm.getValue() !== S.savedText;
    updateTabDirty();
    if (dirty) setStatus('未保存', 'loading');
    else if (RT.ready) setStatus(RT.versionLabel(), 'ok');
  }

  function updatePathLabel() {
    var host = $('#path-label');
    host.textContent = '';
    if (!S.pid) { host.textContent = '—'; updateRunLabel(); return; }
    var proj = document.createElement('span');
    proj.textContent = S.pname;
    host.appendChild(proj);
    if (S.currentId) {
      var parts = (S.paths.get(S.currentId) || '').split('/');
      parts.forEach(function (seg, i) {
        var sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '/';
        host.appendChild(sep);
        var s = document.createElement('span');
        if (i === parts.length - 1) {
          var b = document.createElement('b');
          b.textContent = seg;
          s.appendChild(b);
        } else {
          s.textContent = seg;
        }
        host.appendChild(s);
      });
    }
    updateRunLabel();
  }

  function persistTabs() {
    try { localStorage.setItem(LS.tabs + S.pid, JSON.stringify(S.tabs)); } catch (e) { /* ignore */ }
  }

  /* ================= 保存 ================= */

  function saveNow(force) {
    S.saving = S.saving.then(function () { return doSave(force); }, function () { return doSave(force); });
    return S.saving;
  }

  async function doSave(force) {
    if (!S.currentId) return true;
    var text = cm.getValue();
    if (!force && text === S.savedText) { updateTabDirty(); return true; }
    var n = S.nodes.get(S.currentId);
    if (!n) return true;
    var mime = C.mimeOf(n.name);
    var blob = new Blob([text], { type: mime });
    try {
      await Store.writeFile(S.currentId, blob, mime);
      S.savedText = text;
      n.size = blob.size;
      n.updatedAt = Date.now();
      updateTabDirty();
      setStatus(RT.ready ? RT.versionLabel() : '就绪', 'ok');
      return true;
    } catch (e) {
      if (e && e.code === 'E_GONE') {
        toast('文件已被其它页面删除，已关闭标签页', 'error');
        S.tabs = S.tabs.filter(function (id) { return id !== S.currentId; });
        S.currentId = null;
        S.savedText = '';
        setEditorText('');
        renderTabs();
        try { await reloadTree(); renderTree(); } catch (e2) { /* ignore */ }
        return false;
      }
      toast('保存失败：' + e.message, 'error');
      setStatus('保存失败', 'err');
      return false;
    }
  }

  /* ================= Python 写回（open / os 生成的文件） ================= */

  function isSafeRelPath(p) {
    if (!p) return false;
    var parts = String(p).split('/');
    for (var i = 0; i < parts.length; i++) {
      if (!C.validateName(parts[i]).ok) return false;
    }
    return true;
  }

  /**
   * runtime.js 在执行完 Python 后回调这里：把虚拟文件系统里改过的文件
   * 写回 filebridge 共享库，并刷新文件树 / 当前编辑器。
   */
  async function applyPythonFileChanges(changes) {
    if (!changes) return;
    var writes = changes.writes || {};
    var deletes = changes.deletes || [];
    var mkdirs = changes.mkdirs || [];
    var rmdirs = changes.rmdirs || [];
    var failed = [];
    var i;

    // Python paths are now absolute from the filebridge root. Build the
    // path <-> node-id lookup for the WHOLE library (not just this project),
    // because os may create, rename or delete files outside PyEditor/.
    var all = await Store.listTree(Store.ROOT);
    var byId = Object.create(null);
    all.forEach(function (n) { byId[n.id] = n; });
    var cache = Object.create(null);
    cache[Store.ROOT] = '';
    function nodePath(id) {
      if (cache[id] !== undefined) return cache[id];
      var n = byId[id];
      if (!n) return null;
      var parent = nodePath(n.parent);
      var p = parent === null ? null : (parent ? parent + '/' + n.name : n.name);
      cache[id] = p;
      return p;
    }
    var dirIds = Object.create(null);
    var fileIds = Object.create(null);
    dirIds[''] = Store.ROOT;
    all.forEach(function (n) {
      var p = nodePath(n.id);
      if (p == null || p === '') return;
      if (n.type === 'folder') dirIds[p] = n.id;
      else fileIds[p] = n.id;
    });
    var projectPath = S.pid ? nodePath(S.pid) : null;
    if (projectPath == null) projectPath = currentProjectPath();

    async function ensureDirPath(p) {
      if (!p) return Store.ROOT;
      if (dirIds[p]) return dirIds[p];
      var parent = C.dirname(p);
      var name = C.basename(p);
      var v = C.validateName(name);
      if (!v.ok) throw new Error('目录名不合法：' + name);
      var parentId = await ensureDirPath(parent);
      var folder = await Store.ensureFolder(parentId, v.name);
      dirIds[p] = folder.id;
      return folder.id;
    }

    mkdirs.sort(function (a, b) { return a.length - b.length; });
    for (i = 0; i < mkdirs.length; i++) {
      var dp = mkdirs[i];
      if (!isSafeRelPath(dp)) { failed.push('目录名不合法：' + dp); continue; }
      try { await ensureDirPath(dp); } catch (e) { failed.push(dp + '：' + e.message); }
    }

    for (i = 0; i < deletes.length; i++) {
      var delPath = deletes[i];
      var delId = fileIds[delPath];
      if (!delId) continue;
      try { await Store.removeNode(delId); delete fileIds[delPath]; }
      catch (e) { failed.push(delPath + '：' + e.message); }
    }

    for (i = 0; i < rmdirs.length; i++) {
      var rdPath = rmdirs[i];
      var rdId = dirIds[rdPath];
      if (!rdId) continue;
      try { await Store.removeNode(rdId); delete dirIds[rdPath]; }
      catch (e) { failed.push(rdPath + '：' + e.message); }
    }

    var writtenPaths = Object.keys(writes);
    for (i = 0; i < writtenPaths.length; i++) {
      var path = writtenPaths[i];
      if (!isSafeRelPath(path)) { failed.push('文件名不合法：' + path); continue; }
      try {
        var parentPath = C.dirname(path);
        var fileName = C.basename(path);
        var parentId = await ensureDirPath(parentPath);
        var mime = C.mimeOf(fileName);
        var blob = new Blob([writes[path]], { type: mime });
        if (fileIds[path]) {
          await Store.writeFile(fileIds[path], blob, mime);
        } else {
          var node = await Store.addFile(parentId, fileName, blob, { mime: mime, onConflict: 'overwrite' });
          fileIds[path] = node.id;
        }
      } catch (e) {
        failed.push(path + '：' + e.message);
      }
    }

    if (S.pid) {
      await reloadTree();
      S.tabs = S.tabs.filter(function (id) { return S.nodes.has(id); });
      renderTree();
      renderTabs();
      updateTargetLabel();
      persistTabs();
    }

    var curId = S.currentId;
    if (curId) {
      if (!S.nodes.has(curId)) {
        // 当前文件被 Python 删除了
        S.tabs = S.tabs.filter(function (id) { return id !== curId; });
        S.currentId = null;
        S.savedText = '';
        setEditorText('');
        renderTabs();
        updatePathLabel();
        var next = S.tabs[S.tabs.length - 1];
        if (next && S.nodes.has(next)) await openFile(S.nodes.get(next));
      } else {
        var curPath = S.paths.get(curId);
        var fullCur = curPath ? (projectPath ? projectPath + '/' + curPath : curPath) : '';
        if (fullCur && Object.prototype.hasOwnProperty.call(writes, fullCur)) {
          var text = writes[fullCur];
          var vs = { cursor: cm.getDoc().getCursor(), scroll: cm.getScrollInfo().top };
          setEditorText(text);
          S.savedText = text;
          try { cm.getDoc().setCursor(vs.cursor); cm.scrollTo(null, vs.scroll); } catch (e) { /* ignore */ }
          markDirty();
          updatePathLabel();
        }
      }
    }

    if (failed.length) {
      console.warn('Python 写回失败：', failed);
      toast('有 ' + failed.length + ' 个文件写回失败：' + failed[0], 'error');
      throw new Error(failed[0]);
    }
  }

  /* ================= 运行 ================= */

  function updateRunLabel() {
    var b = $('#run-btn');
    if (!b) return;
    b.textContent = S.running ? '运行中…' : '▶ 运行';
    b.disabled = S.running;
  }

  async function ensureRuntime(target) {
    if (RT.ready) return true;
    target = target || 'output';
    setStatus('加载 Python 运行时…', 'loading');
    emit(target, '首次运行需要加载 Python 运行时（Skulpt，约 1MB，1–3 秒）…\n', 'dim');
    try {
      await RT.load();
      var took = RT.loadMs < 1000 ? RT.loadMs + ' 毫秒'
        : (Math.round(RT.loadMs / 100) / 10) + ' 秒';
      emit(target, RT.versionLabel() + ' 加载完成（' + took + '）\n\n', 'ok');
      return true;
    } catch (e) {
      emit(target, '\n' + (e && e.message ? e.message : String(e)) + '\n', 'err');
      setStatus('运行时加载失败', 'err');
      return false;
    }
  }

  /**
   * Absolute path of the current project inside the filebridge tree, used as
   * Python's working directory (its '/' is still the filebridge root).
   */
  function currentProjectPath() {
    return S.pname ? (ROOT_NAME + '/' + S.pname) : '';
  }

  /**
   * Snapshot the WHOLE filebridge tree for Python.
   *
   * Python's os root must be the filebridge IndexedDB root, so loading only
   * the current project is no longer enough. Every folder and file name is
   * included; text files carry their Blob (read lazily by runtime.setProject)
   * and binaries / oversized files are metadata-only. Paths are absolute from
   * the filebridge root ('/PyEditor/项目/main.py'); the current project is
   * passed separately as the working directory so relative open() paths keep
   * working exactly as before.
   */
  async function snapshotForRun() {
    var all = await Store.listTree(Store.ROOT);
    var byId = Object.create(null);
    all.forEach(function (n) { byId[n.id] = n; });
    var cache = Object.create(null);
    cache[Store.ROOT] = '';
    function fullPath(id) {
      if (cache[id] !== undefined) return cache[id];
      var n = byId[id];
      if (!n) return null;
      var parent = fullPath(n.parent);
      var p = parent === null ? null : (parent ? parent + '/' + n.name : n.name);
      cache[id] = p;
      return p;
    }
    var files = [];
    all.forEach(function (n) {
      var p = fullPath(n.id);
      if (p === null || p === '') return;
      if (n.type === 'folder') {
        files.push({ path: '/' + p, type: 'folder' });
        return;
      }
      var blob = Store.blobOf(n);
      if (blob && blob.size <= PY_TEXT_SNAPSHOT_MAX) {
        files.push({ path: '/' + p, type: 'file', blob: blob });
      } else {
        // Still visible to os.listdir / os.path.exists, but not read as text.
        files.push({ path: '/' + p, type: 'file', metaOnly: true });
      }
    });
    return files;
  }

  async function runCurrent() {
    if (S.running) { toast('正在运行，请稍候', 'error'); return; }
    var entry = null;
    var node = S.currentId ? S.nodes.get(S.currentId) : null;
    if (node && node.type === 'file' && /\.py$/i.test(node.name)) entry = S.paths.get(node.id);
    if (!entry) entry = getEntry(false);
    if (!entry) { toast('项目里没有 .py 文件', 'error'); return; }
    await runEntry(entry);
  }

  async function runEntry(entry) {
    if (S.running) return;
    if (!S.pathToId[entry]) { toast('入口文件不存在：' + entry, 'error'); return; }
    if (!(await saveNow())) return;

    switchPanel('output');
    if ($('#output-panel').classList.contains('collapsed')) toggleCollapse();
    S.running = true;
    updateRunLabel();
    setStatus('运行 ' + entry + '…', 'run');
    emit('output', '▶ 运行 ' + entry + '\n', 'prompt');

    try {
      if (!(await ensureRuntime())) return;
      var files = await snapshotForRun();
      S.capture = 'output';
      var r = await RT.runFile(files, entry, currentProjectPath());
      emit('output', '\n[完成 ' + r.ms + ' ms]\n', 'ok');
      setStatus(RT.versionLabel(), 'ok');
    } catch (e) {
      var msg = (e && e.message) ? e.message : String(e);
      emit('output', '\n' + msg + '\n', 'err');
      setStatus('运行出错', 'err');
    } finally {
      S.running = false;
      S.capture = 'output';
      updateRunLabel();
    }
  }

  /* ================= 输出 / 终端 ================= */

  function emit(target, text, kind) {
    if (!text) return;
    var pre = target === 'repl' ? $('#repl-log') : $('#out');
    var atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48;
    var span = document.createElement('span');
    span.className = 'o-' + (kind || 'out');
    span.textContent = text;
    pre.appendChild(span);

    var MAX = 4000;
    while (pre.childNodes.length > MAX) {
      pre.removeChild(pre.firstChild);
    }
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  }

  function clearOutput(target) {
    var pre = target === 'repl' ? $('#repl-log') : $('#out');
    pre.textContent = '';
    if (target === 'repl') {
      var tip = document.createElement('span');
      tip.className = 'o-dim';
      tip.textContent = 'Python 终端：输入一行回车执行；多行块（def/if/for…）用空行结束。';
      pre.appendChild(tip);
      S.replMore = false;
      updateReplPrompt();
    }
  }

  function switchPanel(tab) {
    document.querySelectorAll('.ptab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    $('#out-wrap').hidden = tab !== 'output';
    $('#repl-wrap').hidden = tab !== 'repl';
    $('#repl-reset').hidden = tab !== 'repl';
    if (tab === 'repl') setTimeout(function () { $('#repl-input').focus(); }, 30);
    cm.refresh();
  }

  function updateReplPrompt() {
    $('#repl-prompt').textContent = S.replMore ? '...' : '>>>';
  }

  async function replSend() {
    if (S.replBusy) {
      toast('Python 正在加载 / 运行，请稍候再回车', 'error');
      return;
    }
    var input = $('#repl-input');
    var sendBtn = $('#repl-send');
    var line = input.value;
    input.value = '';
    S.replBusy = true;
    sendBtn.disabled = true;
    var prevCapture = null;
    try {
      if (!RT.ready) {
        emit('repl', '加载 Python 运行时…\n', 'dim');
        if (!(await ensureRuntime('repl'))) return;
      }
      var prefix = S.replMore ? '... ' : '>>> ';
      emit('repl', prefix + line + '\n', 'prompt');
      if (line.trim()) {
        S.replHistory.push(line);
        S.replIdx = S.replHistory.length;
      }
      prevCapture = S.capture;
      S.capture = 'repl';
      if (!RT.projectLoaded) {
        try { await RT.setProject(await snapshotForRun(), currentProjectPath()); } catch (e) { /* ignore */ }
      }
      // 让 UI 先画出这一行，再跑同步的 Python
      await new Promise(function (r) { setTimeout(r, 0); });
      S.replMore = await RT.feed(line);
    } catch (e) {
      emit('repl', '\n' + ((e && e.message) ? e.message : String(e)) + '\n', 'err');
      S.replMore = false;
    } finally {
      if (prevCapture) S.capture = prevCapture;
      S.replBusy = false;
      sendBtn.disabled = false;
      updateReplPrompt();
      input.focus();
    }
  }

  /* ================= 文档 ================= */

  function renderDocs() {
    var q = ($('#docs-search').value || '').trim().toLowerCase();
    var body = $('#docs-body');
    body.textContent = '';
    var shown = 0;
    (window.CN_CHEATSHEET || []).forEach(function (group) {
      var items = group.items.filter(function (it) {
        if (!q) return true;
        return (it.name + ' ' + it.sig + ' ' + it.desc).toLowerCase().indexOf(q) >= 0;
      });
      if (!items.length) return;
      shown += items.length;
      var g = document.createElement('div');
      g.className = 'cn-group';
      var title = document.createElement('div');
      title.className = 'cn-group-title';
      title.textContent = group.group;
      g.appendChild(title);
      var list = document.createElement('div');
      list.className = 'cn-items';
      items.forEach(function (it) {
        var item = document.createElement('div');
        item.className = 'cn-item';
        var nm = document.createElement('div'); nm.className = 'cn-item-name'; nm.textContent = it.name;
        var sig = document.createElement('div'); sig.className = 'cn-item-sig'; sig.textContent = it.sig;
        var desc = document.createElement('div'); desc.className = 'cn-item-desc'; desc.textContent = it.desc;
        item.appendChild(nm); item.appendChild(sig); item.appendChild(desc);
        list.appendChild(item);
      });
      g.appendChild(list);
      body.appendChild(g);
    });
    if (!shown) {
      var empty = document.createElement('div');
      empty.className = 'docs-empty';
      empty.textContent = '没有匹配的条目';
      body.appendChild(empty);
    }
    $('#docs-count').textContent = shown + ' 条';
  }

  function openDocs() {
    renderDocs();
    $('#docs-view').classList.add('open');
    $('#docs-view').setAttribute('aria-hidden', 'false');
    setTimeout(function () { $('#docs-search').focus(); }, 200);
  }

  function closeDocs() {
    $('#docs-view').classList.remove('open');
    $('#docs-view').setAttribute('aria-hidden', 'true');
  }

  /* ================= 就地操作条 ================= */

  function askInline(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      if (S.inline) {
        var old = S.inline;
        S.inline = null;
        try { old(null); } catch (e) { /* ignore */ }
      }
      var bar = $('#inline-bar');
      var input = $('#ib-input');
      $('#ib-title').textContent = opts.title || '';
      $('#ib-desc').textContent = opts.desc || '';
      input.hidden = !opts.input;
      input.value = opts.input ? (opts.value || '') : '';
      input.placeholder = opts.placeholder || '';
      $('#ib-ok').textContent = opts.okText || '确定';
      $('#ib-cancel').textContent = opts.cancelText || '取消';
      $('#ib-ok').className = 'ib-btn ' + (opts.danger ? 'danger' : 'primary');
      bar.hidden = false;

      var finished = false;
      function finish(v) {
        if (finished) return;
        finished = true;
        if (S.inline === finish) S.inline = null;
        bar.hidden = true;
        bar.removeEventListener('keydown', onKey);
        $('#ib-ok').removeEventListener('click', onOk);
        $('#ib-cancel').removeEventListener('click', onCancel);
        resolve(v);
      }
      function onOk() {
        var v = opts.input ? input.value.trim() : true;
        if (opts.input && !v) { input.focus(); return; }
        finish(v);
      }
      function onCancel() { finish(null); }
      function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
        else if (ev.key === 'Enter' && opts.input) { ev.preventDefault(); onOk(); }
      }
      S.inline = finish;
      $('#ib-ok').addEventListener('click', onOk);
      $('#ib-cancel').addEventListener('click', onCancel);
      bar.addEventListener('keydown', onKey);
      setTimeout(function () {
        if (opts.input) { input.focus(); input.select(); }
        else { $('#ib-ok').focus(); }
      }, 20);
    });
  }

  /* ================= 状态 / 提示 ================= */

  function setStatus(text, kind) {
    var badge = $('#status-badge');
    $('#status-text').textContent = text;
    badge.className = 'badge ' + (kind === 'loading' ? 'loading' : kind === 'ok' ? 'ok' : kind === 'run' ? 'run' : kind === 'err' ? 'err' : '');
  }

  function setDbStatus(ok, text) {
    var dot = $('#db-dot');
    dot.className = 'db-dot ' + (ok ? 'ok' : 'err');
    if (text) $('#db-status').textContent = text;
  }

  function toast(msg, kind) {
    var root = $('#toast-root');
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(function () {
      el.style.opacity = '0';
      el.style.transition = 'opacity .2s';
      setTimeout(function () { el.remove(); }, 220);
    }, 2600);
  }

  function updateStorage() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        navigator.storage.estimate().then(function (est) {
          if (!est || !est.quota) return;
          var u = C.formatSize(est.usage || 0);
          var q = C.formatSize(est.quota);
          $('#storage-info').textContent = '已用 ' + u + ' / ' + q;
        }).catch(function () { /* ignore */ });
      }
    } catch (e) { /* ignore */ }
  }

  /* ================= 布局 / 偏好 ================= */

  /* ---------- 疑似死循环检查时长（Skulpt execLimit） ---------- */

  function execLimitText(ms) {
    if (ms == null) return '不限制';
    return (Math.round(ms / 100) / 10) + ' 秒';
  }

  function syncExecLimitUI(ms) {
    var sel = $('#exec-limit');
    if (!sel) return;
    var old = document.getElementById('exec-limit-custom');
    if (old) old.parentNode.removeChild(old);
    if (ms == null) { sel.value = 'unlimited'; return; }
    var val = String(ms);
    var found = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === val) { found = true; break; }
    }
    if (!found) {
      var opt = document.createElement('option');
      opt.id = 'exec-limit-custom';
      opt.value = val;
      opt.textContent = execLimitText(ms) + '（自定义）';
      sel.insertBefore(opt, sel.querySelector('option[value="custom"]'));
    }
    sel.value = val;
  }

  function applyExecLimit(ms, persist) {
    var applied = RT.setExecLimit(ms);
    if (persist !== false) {
      try { localStorage.setItem(LS.execLimit, applied == null ? 'unlimited' : String(applied)); }
      catch (e) { /* ignore */ }
    }
    syncExecLimitUI(applied);
    return applied;
  }

  function restoreExecLimit() {
    var raw = localStorage.getItem(LS.execLimit);
    var ms = EXEC_LIMIT_DEFAULT;
    if (raw === 'unlimited') ms = null;
    else if (raw != null && raw !== '') {
      var n = Number(raw);
      if (isFinite(n) && n > 0) ms = n;
    }
    applyExecLimit(ms, false);
  }

  function loadPrefs() {
    applyTheme(window.PyTheme ? window.PyTheme.get() : 'light');
    try { restoreExecLimit(); } catch (e) { /* ignore */ }
    var fs = parseInt(localStorage.getItem(LS.font) || '14', 10);
    applyFont(isFinite(fs) ? fs : 14);
    if (localStorage.getItem(LS.sidebar) === '1') $('#sidebar').classList.add('hidden');
    var h = parseInt(localStorage.getItem(LS.outH) || '', 10);
    if (isFinite(h) && h > 80) {
      document.documentElement.style.setProperty('--out-h', h + 'px');
    }
    if (localStorage.getItem(LS.outCollapsed) === '1') {
      applyPanelCollapsed(true, false);
    }
    setupViewport();
  }

  function applyFont(px) {
    px = Math.max(8, Math.min(40, px));
    localStorage.setItem(LS.font, String(px));
    document.documentElement.style.setProperty('--editor-fs', px + 'px');
    if (cm) cm.refresh();
  }

  function setupViewport() {
    var vv = window.visualViewport;
    if (!vv) return;
    var lastH = 0;
    var refreshTimer = 0;
    var update = function (force) {
      var h = Math.round(vv.height);
      // `scroll` fires continuously while the soft keyboard animates. Only
      // react when the visible height really changed, and debounce the
      // CodeMirror refresh instead of calling it on every viewport scroll
      // (that was what made the editor viewport jump during typing).
      if (!force && h === lastH) return;
      lastH = h;
      document.documentElement.style.setProperty('--app-h', vv.height + 'px');
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(function () {
        refreshTimer = 0;
        if (cm) { cm.refresh(); updateScrollPastEnd(true); }
      }, 140);
    };
    vv.addEventListener('resize', function () { update(false); });
    vv.addEventListener('scroll', function () { update(false); });
    window.addEventListener('orientationchange', function () { setTimeout(function () { update(true); }, 250); });
    update(true);
  }

  function toggleSidebar() {
    var s = $('#sidebar');
    s.classList.toggle('hidden');
    localStorage.setItem(LS.sidebar, s.classList.contains('hidden') ? '1' : '0');
    setTimeout(function () { if (cm) cm.refresh(); }, 220);
  }

  function toggleCollapse() {
    applyPanelCollapsed(!$('#output-panel').classList.contains('collapsed'), true);
  }

  /** 彻底收起输出 / 终端面板：只保留标题栏（状态、标签、展开按钮）。 */
  function applyPanelCollapsed(collapsed, persist) {
    var p = $('#output-panel');
    p.classList.toggle('collapsed', !!collapsed);
    $('#main').classList.toggle('panel-collapsed', !!collapsed);
    $('#panel-chevron').textContent = collapsed ? '▸' : '▾';
    $('#panel-chevron').title = collapsed ? '展开输出 / 终端' : '彻底收起（只留标题栏）';
    if (persist !== false) localStorage.setItem(LS.outCollapsed, collapsed ? '1' : '0');
    if (cm) cm.refresh();
  }

  /** Enter/leave the terminal/output "focus" fullscreen state (CSS driven). */
  function setOutputFull(on) {
    var main = $('#main');
    on = !!on;
    if (on && $('#output-panel').classList.contains('collapsed')) {
      applyPanelCollapsed(false, true);
    }
    main.classList.toggle('output-full', on);
    var btn = $('#panel-full');
    if (btn) {
      btn.title = on ? '退出全屏' : '输出区全屏';
      btn.textContent = on ? '⤡' : '⤢';
    }
    setTimeout(function () { if (cm) cm.refresh(); }, 60);
  }

  function toggleOutputFull() {
    setOutputFull(!$('#main').classList.contains('output-full'));
  }

  function setupSplitter() {
    var sp = $('#splitter');
    var panel = $('#output-panel');
    var dragging = false;
    var startY = 0;
    var startH = 0;
    function down(ev) {
      dragging = true;
      startY = ev.clientY;
      startH = panel.getBoundingClientRect().height;
      sp.setPointerCapture && sp.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    }
    function move(ev) {
      if (!dragging) return;
      var main = $('#main');
      var mr = main.getBoundingClientRect();
      var h = startH + (startY - ev.clientY);
      // Dragging the splitter all the way to the top of the workspace means
      // "give me the whole terminal": switch to the same fullscreen state as
      // the ⤢ button instead of stopping 140px short at a tall-but-not-full
      // panel. The previous height stays in --out-h / localStorage, so
      // leaving fullscreen restores it.
      if (ev.clientY <= mr.top + 28 || h >= mr.height - 12) {
        dragging = false;
        try { sp.releasePointerCapture && sp.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
        // Discard intermediate drag heights so leaving fullscreen returns to
        // the height the panel had before this gesture.
        document.documentElement.style.setProperty('--out-h', startH + 'px');
        setOutputFull(true);
        return;
      }
      var max = Math.max(84, mr.height - 100);
      h = Math.max(84, Math.min(max, h));
      document.documentElement.style.setProperty('--out-h', h + 'px');
      if (cm) cm.refresh();
    }
    function up() {
      if (!dragging) return;
      dragging = false;
      localStorage.setItem(LS.outH, String(Math.round(panel.getBoundingClientRect().height)));
      if (cm) cm.refresh();
    }
    sp.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  /* ================= 事件绑定 ================= */

  function bindUI() {
    RT.configure({
      onStatus: function (text, kind) {
        if (S.running) return;
        setStatus(text, kind);
      },
      onOut: function (text, kind) { emit(S.capture, text, kind); },
      onErr: function (text) { emit(S.capture, text, 'err'); },
      onFilesFlush: applyPythonFileChanges,
    });

    $('#menu-btn').addEventListener('click', toggleSidebar);
    $('#sidebar-toggle').addEventListener('click', toggleSidebar);
    $('#run-btn').addEventListener('click', runCurrent);
    $('#save-btn').addEventListener('click', function () { saveNow(true); });
    $('#run-entry-btn').addEventListener('click', function () {
      var e = getEntry(true);
      if (e) runEntry(e); else toast('没有 .py 文件可运行', 'error');
    });
    $('#refresh-btn').addEventListener('click', async function () {
      try {
        await saveNow();
        await reloadTree();
        renderTree();
        renderTabs();
        toast('文件列表已刷新', 'success');
      } catch (e) { toast('刷新失败：' + e.message, 'error'); }
    });

    $('#project-btn').addEventListener('click', function () {
      var p = $('#project-panel');
      p.hidden = !p.hidden;
      if (!p.hidden) renderProjectList();
    });
    $('#project-new').addEventListener('click', function () { $('#project-panel').hidden = true; newProjectFlow(); });
    $('#project-rename').addEventListener('click', function () { $('#project-panel').hidden = true; renameProjectFlow(); });
    $('#project-delete').addEventListener('click', function () { $('#project-panel').hidden = true; deleteProjectFlow(); });
    $('#project-refresh').addEventListener('click', async function () {
      try { await refreshProjects(false); toast('项目列表已刷新', 'success'); }
      catch (e) { toast('刷新失败：' + e.message, 'error'); }
    });

    $('#new-file').addEventListener('click', function () { newFileFlow(); });
    $('#new-folder').addEventListener('click', function () { newFolderFlow(); });
    $('#upload-btn').addEventListener('click', function () { $('#file-input').click(); });
    $('#file-input').addEventListener('change', onFilesPicked);

    $('#more-btn').addEventListener('click', function () {
      var b = $('#more-bar');
      b.hidden = !b.hidden;
    });
    $('#font-dec').addEventListener('click', function () {
      applyFont(parseInt(localStorage.getItem(LS.font) || '14', 10) - 1);
    });
    $('#font-inc').addEventListener('click', function () {
      applyFont(parseInt(localStorage.getItem(LS.font) || '14', 10) + 1);
    });
    $('#docs-btn').addEventListener('click', function () { $('#more-bar').hidden = true; openDocs(); });
    $('#theme-btn').addEventListener('click', function () {
      applyTheme(window.PyTheme && window.PyTheme.isDark() ? 'light' : 'dark');
    });
    $('#exec-limit').addEventListener('change', async function () {
      var sel = this;
      if (sel.value === 'custom') {
        var cur = RT.execLimitMs;
        var curSec = cur == null ? 30 : Math.max(1, Math.round(cur / 1000));
        var answer = await askInline({
          title: '自定义死循环检查时长',
          desc: '输入秒数（1–86400）。也可以在「死循环检查」里选「不限制」关闭检查。',
          input: true, value: String(curSec), placeholder: '例如 45', okText: '应用',
        });
        if (answer === null) { syncExecLimitUI(RT.execLimitMs); return; }
        var sec = Number(answer);
        if (!isFinite(sec) || sec < 1 || sec > 86400 || Math.floor(sec) !== sec) {
          toast('请输入 1–86400 的整数秒数', 'error');
          syncExecLimitUI(RT.execLimitMs);
          return;
        }
        var applied = applyExecLimit(sec * 1000);
        toast('死循环检查：' + execLimitText(applied), 'success');
        return;
      }
      var ms = sel.value === 'unlimited' ? null : Number(sel.value);
      if (ms !== null && (!isFinite(ms) || ms <= 0)) {
        syncExecLimitUI(RT.execLimitMs);
        return;
      }
      var applied2 = applyExecLimit(ms);
      if (applied2 == null) toast('已关闭死循环检查：死循环可能卡住页面，只能刷新恢复', 'error');
      else toast('死循环检查：' + execLimitText(applied2), 'success');
    });
    $('#docs-back').addEventListener('click', closeDocs);
    $('#docs-close').addEventListener('click', closeDocs);
    $('#docs-search').addEventListener('input', renderDocs);

    document.querySelectorAll('.ptab').forEach(function (b) {
      b.addEventListener('click', function () { switchPanel(b.dataset.tab); });
    });
    $('#panel-chevron').addEventListener('click', toggleCollapse);
    $('#panel-full').addEventListener('click', toggleOutputFull);
    $('#clear-btn').addEventListener('click', function () {
      clearOutput($('#repl-wrap').hidden ? 'output' : 'repl');
    });
    $('#repl-send').addEventListener('click', replSend);
    $('#repl-input').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); replSend(); }
      else if (ev.key === 'ArrowUp') {
        if (!S.replHistory.length) return;
        ev.preventDefault();
        S.replIdx = Math.max(0, (S.replIdx < 0 ? S.replHistory.length : S.replIdx) - 1);
        $('#repl-input').value = S.replHistory[S.replIdx] || '';
      } else if (ev.key === 'ArrowDown') {
        if (!S.replHistory.length) return;
        ev.preventDefault();
        S.replIdx = Math.min(S.replHistory.length, S.replIdx + 1);
        $('#repl-input').value = S.replHistory[S.replIdx] || '';
      }
    });
    $('#repl-reset').addEventListener('click', function () {
      try { RT.resetRepl(); } catch (e) { /* ignore */ }
      clearOutput('repl');
      emit('repl', '已重置终端环境\n', 'dim');
    });

    /* ---- old 版顶栏编辑快捷区 ---- */
    Array.prototype.forEach.call(document.querySelectorAll(
      '#undo-btn, #tab-btn, [data-insert], [data-pair], #sel-tools .tb-btn'
    ), function (btn) {
      // 防止点按钮时编辑器 / 终端输入框失焦（选中内容才不会丢）
      btn.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
    });
    $('#undo-btn').addEventListener('click', editorUndo);
    $('#tab-btn').addEventListener('click', tabButton);
    Array.prototype.forEach.call(document.querySelectorAll('[data-insert]'), function (btn) {
      btn.addEventListener('click', function () { insertAtCursor(btn.dataset.insert, 0); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-pair]'), function (btn) {
      btn.addEventListener('click', function () { insertAtCursor(btn.dataset.pair, -1); });
    });
    $('#sel-indent-btn').addEventListener('click', selectionIndentMore);
    $('#sel-outdent-btn').addEventListener('click', selectionIndentLess);
    $('#sel-copy-btn').addEventListener('click', selectionCopy);
    $('#sel-cut-btn').addEventListener('click', selectionCut);
    $('#sel-del-btn').addEventListener('click', selectionDelete);

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        if ($('#docs-view').classList.contains('open')) { closeDocs(); return; }
        if (S.inline) { S.inline(null); return; }
        if (!$('#project-panel').hidden) { $('#project-panel').hidden = true; return; }
        if (!$('#more-bar').hidden) { $('#more-bar').hidden = true; return; }
      }
      var mod = ev.ctrlKey || ev.metaKey;
      if (mod && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveNow(true); }
      if (mod && ev.key === 'Enter') { ev.preventDefault(); runCurrent(); }
    });

    document.addEventListener('click', function (ev) {
      var panel = $('#project-panel');
      if (!panel.hidden) {
        if (!ev.target.closest('.project-box')) panel.hidden = true;
      }
      var more = $('#more-bar');
      if (!more.hidden && !ev.target.closest('#more-bar') && !ev.target.closest('#more-btn')) {
        more.hidden = true;
      }
    });

    setupSplitter();

    window.addEventListener('beforeunload', function () {
      if (S.currentId && cm.getValue() !== S.savedText) saveNow();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && S.currentId) saveNow();
    });
    window.addEventListener('resize', function () {
      if (cm) { cm.refresh(); updateScrollPastEnd(true); }
    });
  }

  async function onFilesPicked(ev) {
    var files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    var pid = S.targetId || S.pid;
    var okCount = 0;
    var errs = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var v = C.validateName(f.name);
      var name = v.ok ? v.name : C.sanitizeName(f.name, 'imported.bin');
      try {
        var kids = await Store.list(pid);
        var finalName = C.uniqueName(name, kids);
        await Store.addFile(pid, finalName, f, { mime: f.type || C.mimeOf(finalName), onConflict: 'fail' });
        okCount++;
      } catch (e) {
        errs.push(f.name + '：' + e.message);
      }
    }
    await reloadTree();
    renderTree();
    toast('已导入 ' + okCount + ' 个文件' + (errs.length ? '，' + errs.length + ' 个失败' : ''), errs.length ? 'error' : 'success');
    if (errs.length) console.warn(errs);
  }
})();
