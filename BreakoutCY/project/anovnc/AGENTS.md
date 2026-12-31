# anovnc/AGENTS.md

AnoVNC：完整版与受限版两个 A 端 + 一个 B 端。项目说明见 [`README.md`](README.md)。

## 目录

```
ab/
  client-A/            完整版 A 端（构建产物，整目录拷到设备）
  client-A-limited/    受限版 A 端（构建产物）
  server-B/            B 端：AnoVNC-Server.pyw、setup/start/stop 脚本、配置
source/
  client-A/            完整版源码：phone-src/、build.py
  client-A-limited/    受限版源码：src/、build.py
  noVNC/               noVNC 1.7.0 上游源码（两个变体共用，只读）
tools/
  esbuild/             构建用 esbuild（node_modules）
  _build/              构建中间文件（运行时生成，不入库）
tests/                 Playwright 测试
```

## 必须遵守

* 不要直接修改 `ab/` 下的构建产物；改 `source/` 后重新构建。
* 构建命令（路径已适配当前目录）：

  ```powershell
  python source\client-A\build.py
  python source\client-A-limited\build.py
  ```

* `source/noVNC` 是上游参考，尽量不直接改；需要定制时改 `phone-src/` / `src/` 与
  `build.py` 的注入逻辑。
* 两个变体都必须保持纯静态、无 `fetch`/XHR 依赖、无 ES module；语言包以全局字典加载。
* `client-A-limited` 是只读观看：`viewOnly=true`、自动重连、自动寻找 6080/6081/6082；
  不要重新引入侧边栏或悬浮控件。
* 端口约定：B 的 noVNC/websockify 为 6080，VNC 为 5900（仅本机回环）；改端口要同步
  A 端、`AnoVNC-server.json`、`setup.bat` 的防火墙规则和文档。
* 构建产物中的 `README.txt`、`build-info.json` 由 `build.py` 生成，不要手工维护。
* 测试与测试素材保留；移动目录后同步测试里的 `ROOT` / `PAGE` 路径。

## 测试

```powershell
python tests\test_phone.py
python tests\test_anosp_ui.py
python tests\test_anosp_v2_ui.py
python tests\test_mouse_ui.py
python tests\test_e2e.py
python tests\test_limited_ui.py
python tests\test_credential_flow.py
```

## 打包

`python packaging\build_client_server_release.py` 会输出：

* `client-server-release/client-A/anovnc/`（完整版静态）、
  `client-server-release/client-A/anovnc-limited/`（受限版静态）；
* `client-server-release/client-A/#sharing/`（受限版 + GeoGebra，入口 `共享屏幕入口.html`）；
* `client-server-release/server/anovnc/`（server-B 内容 + README）。

`python packaging\build_project_release.py` 输出
`project-release/anovnc/{client-A,client-A-limited,server-B}`。
