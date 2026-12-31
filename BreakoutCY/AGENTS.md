# AGENTS.md —— 接任迭代任务的 agent 必读

本文件是全局入口，适用于本工作区所有项目。每个项目目录还有自己的
`AGENTS.md`，动手前先读项目级文件。

## 1. 先读什么

1. 本文件。
2. [`README.md`](README.md)：项目一览、目录结构与三套打包体系。
3. [`doc/AB架构说明.md`](doc/AB架构说明.md)：A/B 两端角色、WebSocket 隧道、平板兼容性。
4. 涉及文件桥存储时读 [`doc/INDEXEDDB-SHARED-API.md`](doc/INDEXEDDB-SHARED-API.md)。
5. 目标项目的 `README.md` 与 `AGENTS.md`。
6. 改打包时读 [`packaging/README.md`](packaging/README.md) 与
   [`packaging/projects.json`](packaging/projects.json)。

不要凭猜测改代码。文档是当前结构和约定的第一来源；代码与文档冲突时，先把冲突
弄清楚并在交付时说明。

## 2. 工作区边界

* **所有工程在 `project/<项目>/` 下**；共享文档在 `doc/`；打包工具、注册表、静态资源
  与产物在 `packaging/`。不要把工程文件再放回工作区根目录。
* 每个项目至少包含 `README.md` 与 `AGENTS.md`。
* 项目内部 A 端是 `client-A`（受限版 `client-A-limited`），B 端是 `server-B`，
  文件桥第三端是 `server-C`。部署目录保留 `ab/` 或 `abc/`，测试在 `tests/`。
* 跨项目共享文档只放 `doc/`；项目文档放各自 `README.md` 或项目内的 README。

## 3. 贯穿所有项目的硬约束

* **A 端是纯静态页面**：只通过 `file://` 打开，不依赖 CDN、不写 `fetch`/XHR 打私有 IP，
  不使用 ES module（浏览器在 `file://` 下会因 CORS 拒绝）。需要打包模块时用经典脚本
  （如 AnoVNC 的 esbuild IIFE）。
* **A 端只可靠放行 WebSocket**：网络请求集中到传输层，业务层不直接发起 HTTP。
* **A 端 UI 就地展开**：不使用 `inset` 简写、不依赖浮层弹窗（老平板 WebView 会“布局了但
  不绘制”）。
* **IndexedDB 共享库不可升级**：数据库名 `filebridge`、版本 `1`、表 `nodes` 是跨项目契约。
  不要 `clear()`、不要 `deleteDatabase()`，不要改版本号。
* **B 端是 Windows / Termux 服务**：Windows 默认 `pythonw` 静默运行。Termux 的
  `setup-termux.sh` 只安装/校验依赖，不启动服务；后台启停用独立的
  `start-termux.sh` / `stop-termux.sh`（启动申请 wake lock，停止前核对 pid 与命令行，
  不误杀其它 Python 进程）。B/C 代码一致的项目改完要同步。
* **运行态文件不入库**：日志、pid、status、`__pycache__`、测试截图、Cookie/下载记录、
  临时构建目录都不应作为源码提交或打包。
* **测试代码保留**：清理时不要删除测试与测试素材；路径因重组变化时要同步更新测试。

## 4. 项目框架的保留与注册（重点）

打包格式依赖稳定的项目框架。我们采用 **注册表 + 构建校验 + AGENTS 约束**：

* 唯一清单是 [`packaging/projects.json`](packaging/projects.json)。它记录了每个项目的
  `a_packages`（client-A 包名与源目录）、`servers`（B/C 端目录）、`release` 的客户端/
  服务器布局、README 与根文件；`termux_server` 记录 Termux 专用包要包含的服务器文件与
  根安装脚本名。
* 三套打包脚本都通过 `packaging/framework.py` 读取该清单，并 **在构建前校验**：
  * `project/` 下出现未注册目录 → 构建失败；
  * 注册了项目但目录、A 端目录、服务器目录、README 或根文件缺失 → 构建失败；
  * `client-A` 包名重复、`#sharing` 引用的 A 包不存在 → 构建失败；
  * `termux_server` 里列出的文件/目录、根安装脚本缺失 → 构建失败；
  * 三套 `packaging/assets/<输出目录>/README.md` 缺失 → 构建失败。
* **不要改名或搬动** `project/<id>/`、`ab/`/`abc/`、`client-A`、`client-A-limited`、
  `server-B`、`server-C`、`tests/` 等框架目录。确需调整时，同一提交内同步修改：
  1. 代码与测试路径；
  2. `packaging/projects.json`；
  3. `packaging/build_client_server_release.py` / `build_project_release.py` /
     `build_termux_server_release.py`（仅当规则本身变化）；
  4. 项目 `README.md` / `AGENTS.md` 与根 `README.md`。
* **新增项目**：在 `project/<新项目>/` 按上述骨架建立目录和 README/AGENTS，然后在
  `packaging/projects.json` 增加一条项目记录（A 包、服务器目录、release 布局、README）；
  如果它属于 Termux 服务器包，还要在 `termux_server` 中登记 include 列表。重新运行三套
  打包脚本确认通过。不要靠“脚本里多加一个 if”来隐藏新项目。
* `packaging/assets/` 只放不变资源：`assets/<输出目录>/` 整棵树（README、根脚本、手工
  附加文件）在构建时原样覆盖复制到对应发布包根目录；`GeoGebra.ggb` 单独作为共享静态资源
  参与 `#sharing` 组装（`anovnc-limited` + GeoGebra，入口 `共享屏幕入口.html`，副本
  `GeoGebra入口.ggb`）。资源规则统一写在 `packaging/README.md`，不要在 assets 里再放
  说明文档；生成后的 README 不手改输出，改 assets 里的稿。

## 5. 迭代流程

1. 读相关文档和代码，确认当前行为、测试基线以及项目是否已在注册表中。
2. 明确改动范围；跨项目改动先确认共享契约（IndexedDB、隧道协议、配置格式）。
3. 修改源码与文档；路径、文件名、配置项变更要同步所有引用、测试与打包注册表。
4. 跑相关测试（项目 `AGENTS.md` 里有命令）。无法运行的测试要说明原因。
5. 如果改了部署结构或新增/删除了文件，运行下面三条并检查输出：

   ```powershell
   python packaging\build_client_server_release.py
   python packaging\build_project_release.py
   python packaging\build_termux_server_release.py
   ```

6. 交付时简述：改了什么、为什么、验证了什么、还有什么风险或未完成项。

## 6. 三套打包产物

* `packaging/client-server-release/client-A/`：所有 A 端静态文件，扁平按项目分目录，并含
  `#sharing/` 与 `GeoGebra.ggb`。
* `packaging/client-server-release/server/`：所有服务器程序，按项目分目录；不含客户端
  文件、测试/开发工具脚本、`ab/`/`a/`/`b/` 包装层、共享 `doc/` 与 `AGENTS.md`；允许保留
  README。
* `packaging/project-release/<project>/`：项目完整展平包，含 `client-A`、`server-B`
  （及 C）、`README.md`，不含测试、工具、`AGENTS.md`、共享 `doc/`。
* `packaging/termux-server-release/`：安卓 Termux 服务器包（目前是 simlan 与
  WebHeadless）。根目录有 README 与 `install-termux.sh`（来自 `packaging/assets/
  termux-server-release/`）；安装脚本复制到 `~/tsr`、运行两个项目的 `setup-termux.sh`
  并写入 `tsr-*` 启停快捷命令。包内不含客户端、Windows `.bat`、测试与工具。
* 输出目录由脚本每次整体删除重建，**不要手工修改**。

## 7. 各项目入口

| 项目 | 项目说明 | 迭代说明 |
|---|---|---|
| filebridge | [`project/filebridge/README.md`](project/filebridge/README.md) | [`project/filebridge/AGENTS.md`](project/filebridge/AGENTS.md) |
| WebHeadless | [`project/WebHeadless/README.md`](project/WebHeadless/README.md) | [`project/WebHeadless/AGENTS.md`](project/WebHeadless/AGENTS.md) |
| anovnc | [`project/anovnc/README.md`](project/anovnc/README.md) | [`project/anovnc/AGENTS.md`](project/anovnc/AGENTS.md) |
| simlan | [`project/simlan/README.md`](project/simlan/README.md) | [`project/simlan/AGENTS.md`](project/simlan/AGENTS.md) |
| no8021 | [`project/no8021/README.md`](project/no8021/README.md) | [`project/no8021/AGENTS.md`](project/no8021/AGENTS.md) |
| htmlpy-editor | [`project/htmlpy-editor/README.md`](project/htmlpy-editor/README.md) | [`project/htmlpy-editor/AGENTS.md`](project/htmlpy-editor/AGENTS.md) |

## 8. 交付前检查清单

- [ ] 相关 README / AGENTS 已随行为或路径变化更新。
- [ ] 测试路径与运行命令仍有效。
- [ ] 没有把日志、缓存、临时文件或密钥/凭据写入源码或打包产物。
- [ ] 共享 IndexedDB/隧道/配置契约未被破坏。
- [ ] 新项目/重命名已登记在 `packaging/projects.json`，三套打包均通过。
