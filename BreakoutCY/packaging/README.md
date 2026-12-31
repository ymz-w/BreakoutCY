# packaging —— 打包工具

三套独立打包脚本都从 `project/` 读取源码，并在构建前校验项目框架与发布包资源。

```powershell
python packaging\build_client_server_release.py   # 1. 客户端 / 服务器角色拆分
python packaging\build_project_release.py         # 2. 按子项目展平
python packaging\build_termux_server_release.py   # 3. 安卓 Termux 服务器专用
```

每次运行都会 **删除旧输出后全量重建**，不要手工修改输出目录里的文件。
`build_termux_server_release.py` 还会把目录同步压成 `packaging/termux-server-release.zip`
（zip 内顶层目录为 `termux-server-release/`），便于直接传到手机。

## 文件

| 文件 | 作用 |
|---|---|
| `projects.json` | 项目注册表：A 包、服务器目录、project-release 布局、Termux include 列表、根安装脚本名 |
| `framework.py` | 三套脚本共用：注册表校验、过滤复制、发布包资源覆盖复制 |
| `build_client_server_release.py` | 生成 `client-server-release/` |
| `build_project_release.py` | 生成 `project-release/` |
| `build_termux_server_release.py` | 生成 `termux-server-release/` |
| `assets/` | 三套发布包的静态根资源（README、根目录脚本、手工附加文件）与共享 `GeoGebra.ggb` |
| 三个 `*-release/` | 输出目录（脚本生成，不入库） |

## 发布包资源 `assets/`

`assets/` 只放**不变的静态资源**，由人手工维护；打包脚本不会回写这里。

```
assets/
├── GeoGebra.ggb
├── client-server-release/      → 复制到 client-server-release/ 根目录
│   └── README.md
├── project-release/            → 复制到 project-release/ 根目录
│   └── README.md               （含 {{PROJECT_LIST}} 占位符）
└── termux-server-release/      → 复制到 termux-server-release/ 根目录
    ├── README.md
    └── install-termux.sh       （一键依赖安装脚本）
```

* 每次构建在组装完项目文件后，把 `assets/<输出目录名>/` 整棵树原样复制到对应输出根目录；
  里面的 README、`.sh` 或之后手工新增的任何文件/子目录都会自动带上（保留可执行权限）。
* `project-release/README.md` 中的 `{{PROJECT_LIST}}` 由 `build_project_release.py` 用当前项目
  注册表生成的表格替换；若占位符被删掉，构建会在文末追加 `## 项目列表`。
* `assets/` 根目录不再另放 `README.md`；资源规则统一记录在本文件。
* 构建前 `framework.py` 会检查三套 `assets/<输出目录>/README.md` 是否存在，以及 Termux 根
  安装脚本 `assets/termux-server-release/install-termux.sh` 是否存在。

## 1. `client-server-release/`

按“客户端 / 服务器”第一次划分，两半各自按项目分目录。

```
client-server-release/
├── README.md                 来自 assets/client-server-release/
├── client-A/                 所有 A 端静态文件
│   ├── filebridge/ webheadless/ anovnc/ anovnc-limited/
│   ├── no8021/ simlan/ pyedit/
│   ├── #sharing/             受限版 AnoVNC + GeoGebra（入口 共享屏幕入口.html）
│   └── GeoGebra.ggb
└── server/                   所有 B/C 端程序
    ├── filebridge/{server-B,server-C}/ + README.md
    └── WebHeadless/ anovnc/ no8021/ simlan/ ...
```

* `client-A/` 等价于原来的 afile：只收静态运行文件，排除 README、许可证、
  `build.py`、`build-info.json`、测试、`dist/`（simlan 按旧规则不放入）等。
* `server/` 不含客户端文件、测试与开发工具脚本、`ab/`/`a/`/`b/` 包装层、共享
  `doc/` 与 `AGENTS.md`；允许保留项目/组件 README。单服务端项目直接展平，FileBridge
  保留 `server-B` / `server-C` 两个角色目录。
* 一律排除：`__pycache__`、`*.pyc`、`*.log`、`*.pid`、`*.status.json`、`nohup.out`、
  `node_modules`、`.git`、测试截图、WebHeadless Cookie/下载运行记录、`AGENTS.md`。

## 2. `project-release/`

按“子项目”第二次划分：每个项目一个文件夹，A/B 端放在一起。

```
project-release/
├── README.md                 来自 assets/project-release/README.md + 项目列表
├── <project>/
│   ├── client-A/             完整 A 端部署文件
│   ├── server-B/（及 server-C）
│   └── README.md             项目说明
```

* 不含 `AGENTS.md`、共享 `doc/`、测试与开发工具；不含 `ab/`/`abc/` 包装层。
* 项目 README 随项目保留；输出根目录 README 由模板与动态项目表合成。

## 3. `termux-server-release/`

只给安卓 Termux 的服务器包，目前只包含 simlan 与 WebHeadless，不含任何客户端页面。

```
termux-server-release/
├── README.md          来自 assets/termux-server-release/README.md
├── install-termux.sh  来自 assets/termux-server-release/（一键安装根目录脚本）
├── WebHeadless/       WebHeadless-Server.pyw、配置、requirements、setup-termux.sh、
│                      start-termux.sh、stop-termux.sh、internal/
└── simlan/            PhiraHub.pyw、ws_tunnel.py、show_ip.py、配置、requirements、*-termux.sh
```

* 不含 Windows `.bat`、测试与开发工具、其它项目。
* 包含的项目文件由 `projects.json` 的 `termux_server.projects[].include` 显式登记；
  缺失文件会让构建失败。根目录的 README、`install-termux.sh` 及其他手工资源由
  `assets/termux-server-release/` 覆盖复制。
* `install-termux.sh` 把包复制到 `~/tsr`，依次执行两个项目的 `setup-termux.sh`（只安装依赖、
  不启动服务），并在 `~/.bashrc` 写入 `tsr-*` 启动/停止快捷命令；启动命令负责申请
  Termux wake lock。详见资源里的 README 与脚本。
* 每个项目目录保留自己的 README 与 `requirements.txt`。
* 同时生成 `packaging/termux-server-release.zip`，内容与目录一致。

## 框架校验与新增项目

`framework.py` 会在构建前检查：

1. `project/` 下是否有未注册的项目目录；
2. 注册的 README、A 端目录、服务器目录、project-release 目录、根文件是否都存在；
3. `client-A` 包名是否重复；`#sharing` 引用的 A 包是否存在；
4. `termux_server` 中登记的服务器文件/目录是否存在；
5. 三套 `assets/<输出目录>/README.md` 与 Termux 根安装脚本是否存在。

任一失败都会中止构建。新增项目时：

1. 在 `project/<新项目>/` 建立框架（README、AGENTS、部署目录、测试）；
2. 在 `projects.json` 增加一个项目条目，填好 A 包、服务器目录、project-release 布局；
3. 如需进入 Termux 服务器包，再在 `termux_server` 中登记 include 列表；
4. 重新运行三套打包脚本确认通过。

详细规则见根目录 [`AGENTS.md`](../AGENTS.md) 第 4 节。

## GeoGebra 资源

`assets/GeoGebra.ggb` 是静态资源，不需要更新。`build_client_server_release.py` 把它复制为：

* `client-server-release/client-A/GeoGebra.ggb`
* `client-server-release/client-A/#sharing/GeoGebra入口.ggb`

如果该文件缺失，脚本会打印警告并跳过复制；把备份放回 `packaging/assets/` 后重新打包即可。
它不参与 `assets/<输出目录>/` 的根目录资源覆盖（两者用途不同）。
