# filebridge/AGENTS.md

A/B/C 三端文件桥。入口说明见 [`README.md`](README.md)；B 端细节见
[`abc/server-B/README.md`](abc/server-B/README.md)；共享存储契约见
[`../doc/INDEXEDDB-SHARED-API.md`](../../doc/INDEXEDDB-SHARED-API.md)。

## 目录

```
abc/
  client-A/    A 端纯静态页面（index.html + css/js/vendor）
  server-B/    B 端服务、隧道、C 中继、传输（默认 8070）
  server-C/    C 端部署（默认 8071，Python 代码应与 server-B 完全一致）
  tests/       Node / Python / Playwright 测试
  tools/       sync-server-C.ps1（把 B 代码同步到 C）
```

## 必须遵守

* A 端不直连 C；A 只连 B，由 B 代理到 C。不要绕过 B 增加直连逻辑。
* `server-B` 与 `server-C` 的 `FileBridge-Server.pyw`、`ws_tunnel.py`、`cproxy.py`、
  `transfer.py` 必须保持一致。改完 B 后运行：

  ```powershell
  powershell -ExecutionPolicy Bypass -File abc\tools\sync-server-C.ps1
  ```

* 不要升级 `filebridge` IndexedDB（版本 1 / `nodes`）；A 端 `js/db.js` 是共享契约。
* 不要改变默认端口与端点语义：B `8070`、C `8071`、隧道 `/ws`、设备代理
  `/ws?device=<id>`、传输 `/api/transfer`。
* 配置/设备列表 JSON 的形状不要在未同步文档和测试的情况下更改。
* 运行时日志、`__pycache__`、状态 JSON 不进入打包；测试代码保留。

## 测试

```powershell
cd abc\tests
node test_*.js
python test_hub.py
python test_conflict.py     # 需要已运行的 B
python test_move.py         # 需要已运行的 B + 浏览器
python test_new_ui.py       # 需要已运行的 B + 浏览器
python test_devices_browser.py    # 自带 B+C；多端命名/切换/传输
python test_iteration_browser.py  # 无需 B；排序/滚动/文本背景/zip-7z
```

测试大量使用 `Path(__file__).parent.parent / "client-A"` / `"server-B"` 等相对路径；
移动目录后要同步这些常量。

## 打包

`python packaging\build_client_server_release.py` 会输出：

* `packaging\client-server-release\client-A\filebridge\`（A 端静态）；
* `packaging\client-server-release\server\filebridge\{server-B,server-C}\`（服务器，
  含各自 README；`tests/` 与 `tools/` 不进入打包）；
* `packaging\project-release\filebridge\{client-A,server-B,server-C}\`（完整展平包）。

共享 `doc/` 不再放入 server 包；跨项目文档以工作区 `doc/` 为准。
