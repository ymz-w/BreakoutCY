/* core.test.js —— 纯逻辑单测（node test/core.test.js） */
'use strict';

const path = require('path');
const C = require(path.join(__dirname, '..', 'js', 'core.js'));

let pass = 0;
let fail = 0;
const failures = [];

function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass++; return; }
  fail++;
  failures.push(name + ': 期望 ' + e + '，实际 ' + a);
}
function ok(v, name) {
  if (v) { pass++; return; }
  fail++;
  failures.push(name + ': 期望为真');
}

/* ---- 名称 ---- */
eq(C.splitExt('a.py'), ['a', '.py'], 'splitExt 普通');
eq(C.splitExt('main'), ['main', ''], 'splitExt 无扩展');
eq(C.splitExt('.gitignore'), ['.gitignore', ''], 'splitExt 点开头');
eq(C.extOf('A.PY'), 'py', 'extOf 小写化');
eq(C.extOf('noext'), '', 'extOf 无扩展');

eq(C.validateName('ok.py').ok, true, 'validateName 合法');
eq(C.validateName('  中文名.py  ').name, '中文名.py', 'validateName 去空白');
eq(C.validateName('').ok, false, 'validateName 空');
eq(C.validateName('a/b').ok, false, 'validateName 斜杠');
eq(C.validateName('a:b').ok, false, 'validateName 冒号');
eq(C.validateName('.').ok, false, 'validateName 点');
ok(C.validateName('x'.repeat(121)).ok === false, 'validateName 过长');

eq(C.sanitizeName('a/b:c*?.py'), 'a_b_c__.py', 'sanitizeName 非法字符');
eq(C.sanitizeName('', 'untitled.py'), 'untitled.py', 'sanitizeName 空回退');

eq(C.uniqueName('a.py', []), 'a.py', 'uniqueName 无冲突');
eq(C.uniqueName('a.py', [{ name: 'a.py' }]), 'a (1).py', 'uniqueName 一次冲突');
eq(C.uniqueName('a.py', [{ name: 'a.py' }, { name: 'a (1).py' }]), 'a (2).py', 'uniqueName 两次冲突');
eq(C.uniqueName('A.PY', [{ name: 'a.py' }]), 'A (1).PY', 'uniqueName 忽略大小写');

/* ---- 路径 ---- */
eq(C.joinPath('a', 'b/c'), 'a/b/c', 'joinPath 拼接');
eq(C.joinPath('a', '../b'), 'b', 'joinPath 上跳');
eq(C.joinPath('', '/x//y/'), 'x/y', 'joinPath 规整');
eq(C.dirname('a/b/c.py'), 'a/b', 'dirname');
eq(C.dirname('c.py'), '', 'dirname 顶层');
eq(C.basename('a/b/c.py'), 'c.py', 'basename');

/* ---- 树 ---- */
const nodes = [
  { id: 'P', parent: null, name: 'proj', type: 'folder' },
  { id: 'd1', parent: 'P', name: 'pkg', type: 'folder' },
  { id: 'f1', parent: 'P', name: 'main.py', type: 'file' },
  { id: 'f2', parent: 'P', name: 'a.txt', type: 'file' },
  { id: 'f3', parent: 'd1', name: 'mod.py', type: 'file' },
];
const tree = C.buildTree(nodes.filter(n => n.id !== 'P'), 'P');
eq(tree.map(n => n.name), ['pkg', 'a.txt', 'main.py'], 'buildTree 文件夹优先 + 名称排序');
eq(tree[0].children.map(n => n.name), ['mod.py'], 'buildTree 嵌套');
const paths = C.pathsFromTree(tree);
eq(paths.f3, 'pkg/mod.py', 'pathsFromTree 嵌套路径');
eq(paths.f1, 'main.py', 'pathsFromTree 顶层路径');

const tree2 = C.buildTree([
  { id: 'b', parent: 'P', name: 'z.py', type: 'file' },
  { id: 'a', parent: 'P', name: 'a.py', type: 'file' },
], 'P');
eq(tree2.map(n => n.name), ['a.py', 'z.py'], 'buildTree 数字/字母排序');

/* ---- 入口 ---- */
eq(C.guessEntry(['a.py', 'main.py', 'z.py']), 'main.py', 'guessEntry 优先 main.py');
eq(C.guessEntry(['pkg/x.py', 'app.py']), 'app.py', 'guessEntry 优先 app.py');
eq(C.guessEntry(['pkg/x.py', 'b.py', 'a.py']), 'a.py', 'guessEntry 根目录 py');
eq(C.guessEntry(['pkg/x.py']), 'pkg/x.py', 'guessEntry 子目录 py');
eq(C.guessEntry(['a.txt']), null, 'guessEntry 无 py');

/* ---- 类型 / MIME ---- */
ok(C.isTextName('x.py') === true, 'isTextName py');
ok(C.isTextName('x.png') === false, 'isTextName png');
ok(C.isTextName('README') === true, 'isTextName 无扩展');
ok(C.isTextName('x.json') === true, 'isTextName json');
ok(C.mimeOf('a.py').indexOf('text/x-python') === 0, 'mimeOf py');
ok(C.mimeOf('a.json') === 'application/json', 'mimeOf json');
ok(C.mimeOf('a.bin') === 'application/octet-stream', 'mimeOf 未知');
ok(C.templateFor('a.py').indexOf('# a.py') === 0, 'templateFor py');
ok(C.templateFor('a.md').indexOf('# a') === 0, 'templateFor md');

/* ---- 大小 / uid ---- */
eq(C.formatSize(500), '500 B', 'formatSize B');
eq(C.formatSize(2048), '2.0 KB', 'formatSize KB');
eq(C.formatSize(5 * 1024 * 1024), '5.0 MB', 'formatSize MB');
eq(C.formatSize(10 * 1024 * 1024 * 1024), '10.0 GB', 'formatSize GB');
ok(/^n_[a-z0-9]+_[a-z0-9]+$/.test(C.uid()), 'uid 前缀');

/* ---- 结果 ---- */
if (failures.length) {
  console.error('FAILURES:');
  failures.forEach(f => console.error(' - ' + f));
}
console.log(`${pass + fail} checks, ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
