# htmlpy-editor/AGENTS.md

网页版多文件 Python 编辑器 PyEdit（Skulpt）。详细说明见
[`pyedit/README.md`](pyedit/README.md)；共享存储契约见
[`../doc/INDEXEDDB-SHARED-API.md`](../../doc/INDEXEDDB-SHARED-API.md)。

## 目录

```
pyedit/
  index.html / migrate.html / selftest.html
  css/app.css
  js/            core / store / runtime / theme / cheatsheet / app / migrate / selftest
  vendor/        CodeMirror 5、Skulpt 1.2.0
  test/          Node + Playwright 测试
  build.py       资源与页面引用自检
  README.md      完整说明（功能、存储、限制、迁移）
```

## 必须遵守

* 纯静态、无后端、不联网；只用普通 `<script>` 与本地文件，不用动态 import / wasm。
* 数据只写到文件桥共享库 `filebridge` v1 的 `PyEditor/` 子树下；不建新库、不改表结构、
  不 `clear()`、不 `deleteDatabase()`。项目元信息放 `localStorage`（`pyedit.*`）。
* 不要重新引入 Pyodide / 网络运行时；目标设备 WebView（Chrome 80）不支持。
* 编辑器只在 `filebridge` 同源下工作：必须与文件桥同为 `file://`、同浏览器、同配置。
* 测试保留；`test/` 中的截图是运行时产物，可按需清理，但不要删除测试脚本。

## 运行与检查

```powershell
python pyedit\build.py            # 检查 vendor/skulpt 与页面引用
node pyedit\test\core.test.js
python pyedit\test\browser.e2e.py
python pyedit\test\browser.ui.py
python pyedit\test\browser.migrate.py
python pyedit\test\browser.features.py
python pyedit\test\browser.fs.py
python pyedit\test\browser.layout.py
```

浏览器测试需要本机 Edge（`channel='msedge'`）。

## 打包

两套打包输出：

* `packaging\client-server-release\client-A\pyedit\`（只含静态文件，不含 README、
  build.py、test、截图）；
* `packaging\project-release\htmlpy-editor\client-A\`（含应用文件与 README，仍不含
  test/build.py）。
