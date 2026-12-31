> 项目来自 [ymz-w/BreakoutCY](https://github.com/ymz-w/BreakoutCY)

# A/B 局域网远程工具集

本工作区收录一组 **A 端（安卓平板，`file://` 页面）+ B 端（Windows 或安卓 Termux 服务）**
的小工具。共同前提：平板上的 `file://` 页面访问私有 IP 时，Chrome 只可靠放行
**WebSocket**（`fetch` / XHR / 图片会被拦）。完整背景与踩坑见
[`doc/AB架构说明.md`](doc/AB架构说明.md)。

## 项目一览

所有工程都在 `project/` 下；`doc/`、`packaging/` 与工程分离。

| 项目 | 用途 | 入口文档 |
|---|---|---|
| `project/filebridge/` | A/B/C 三端文件桥：浏览、上传下载、预览、剪贴板、B↔C 文件搬运 | [`README`](project/filebridge/README.md) |
| `project/WebHeadless/` | 手机遥控无头浏览器（Playwright + CDP 推流，Windows / Termux） | [`README`](project/WebHeadless/README.md) |
| `project/anovnc/` | 手机观看/操作 Windows 桌面（noVNC + websockify + TightVNC，含只读受限版） | [`README`](project/anovnc/README.md) |
| `project/simlan/` | Phira 曲库局域网代理：B 端转发上游，A 端离线 IndexedDB 游玩 | [`README`](project/simlan/README.md) |
| `project/no8021/` | 用平板控制 B 端是否允许本机 IP 访问 8021（Windows IPsec） | [`README`](project/no8021/README.md) |
| `project/htmlpy-editor/` | 纯静态网页版多文件 Python 编辑器（Skulpt），与文件桥共用 IndexedDB | [`README`](project/htmlpy-editor/pyedit/README.md) |

## 目录结构

```
<workspace>/
├── README.md                 本文件（总览）
├── AGENTS.md                 接任迭代任务的 agent 必读（全局规则）
├── doc/                      跨项目共享文档
│   ├── AB架构说明.md
│   └── INDEXEDDB-SHARED-API.md
├── packaging/                打包工具、注册表、资源与输出
│   ├── projects.json         项目注册表 / 打包元数据
│   ├── framework.py          打包脚本共用逻辑与框架校验
│   ├── build_client_server_release.py   按客户端 / 服务器角色拆分
│   ├── build_project_release.py         按项目展平的完整包
│   ├── build_termux_server_release.py   Termux 专用服务器包
│   ├── assets/               发布包根资源（README、根脚本、手工文件）+ GeoGebra.ggb
│   ├── client-server-release/
│   ├── project-release/
│   └── termux-server-release/
└── project/
    ├── filebridge/
    ├── WebHeadless/
    ├── anovnc/
    ├── simlan/
    ├── no8021/
    └── htmlpy-editor/
```

**命名约定**：A 端统一叫 `client-A`；B 端统一叫 `server-B`；文件桥的第三端叫
`server-C`；只读受限版叫 `client-A-limited`。每个项目的部署目录仍叫 `ab/` 或 `abc/`，
测试放在 `tests/`。工程目录结构与打包映射登记在 `packaging/projects.json`。

## 文档与交接

* 全局规则、迭代流程、检查清单：[`AGENTS.md`](AGENTS.md)。
* 每个项目目录下都有自己的 `README.md` 和 `AGENTS.md`。
* 跨项目共享的技术文档统一放在 `doc/`，不要再复制到项目里。
* 历史交接文件、临时提示词、探针脚本和运行日志已清理。

## 常用命令

在工作区根目录执行：

```powershell
# 构建 AnoVNC 两个 A 端
python project\anovnc\source\client-A\build.py
python project\anovnc\source\client-A-limited\build.py

# 构建 simlan 单文件分发包（只需要已有静态资源）
python project\simlan\ab\client-A\build.py --dist-only

# 检查 PyEdit 资源与页面引用
python project\htmlpy-editor\pyedit\build.py

# 打包 1：按客户端 / 服务器角色拆分
python packaging\build_client_server_release.py

# 打包 2：按项目展平的完整包
python packaging\build_project_release.py

# 打包 3：只给安卓 Termux 的服务器端
python packaging\build_termux_server_release.py
```

## 三套打包体系

三套脚本共用 `packaging/projects.json` 注册表，并在构建前校验项目框架；未注册的新项目
目录会让构建失败并提示注册。

三套包的根 README 与任何额外根文件都放在 `packaging/assets/<输出目录>/`，构建时原样
复制到对应发布包根目录；`GeoGebra.ggb` 是 `client-server-release` 专用的共享静态资源。
说明见 [`packaging/README.md`](packaging/README.md)，不要直接改生成后的输出。

### `packaging/client-server-release/` —— 按角色拆分

```
client-server-release/
├── README.md                来自 assets/client-server-release/
├── client-A/                所有 A 端静态文件，按项目分目录
│   ├── filebridge/ webheadless/ anovnc/ anovnc-limited/
│   ├── no8021/ simlan/ pyedit/
│   ├── #sharing/            受限版 AnoVNC + GeoGebra（入口 共享屏幕入口.html）
│   └── GeoGebra.ggb
└── server/                  所有 B/C 端程序，按项目分目录
    ├── filebridge/{server-B,server-C}/ + README.md
    ├── WebHeadless/ anovnc/ no8021/ simlan/ ...
```

* `client-A/` 与原来的 afile 等价（`#sharing` 内文件名保持 `共享屏幕入口.html` /
  `GeoGebra入口.ggb`）。
* `server/` 不含客户端文件，不含 `ab/`、`a/`、`b/` 这类包装目录，删除了测试与开发
  工具脚本；允许保留各项目/组件的 README。共享 `doc/` 和 `AGENTS.md` 不进入该包。
* 运行日志、pid、status、`__pycache__`、测试截图、Cookie/下载记录不会进入打包结果。

### `packaging/project-release/` —— 按项目完整展平

```
project-release/
├── README.md                来自 assets/project-release/ 的稿 + 生成的项目列表
├── filebridge/{client-A,server-B,server-C,README.md}
├── WebHeadless/{client-A,server-B,README.md}
├── anovnc/{client-A,client-A-limited,server-B,README.md}
├── no8021/{client-A,server-B,README.md,no8021.bat,on8021.bat}
├── simlan/{client-A,server-B,README.md}
└── htmlpy-editor/{client-A,README.md}
```

* 每个项目保持 A/B 结构并放在同一个目录下，便于整体拿走。
* 不含 `AGENTS.md`、共享 `doc/`、测试与开发工具；不含 `ab/`/`abc/` 包装层。

### `packaging/termux-server-release/` —— Termux 专用服务器

```
termux-server-release/
├── README.md                     来自 assets/termux-server-release/
├── install-termux.sh             一键：复制到 ~/tsr、运行两个 setup、写入 tsr-* 快捷命令
├── WebHeadless/                  服务器程序 + setup-termux.sh + start/stop-termux.sh + internal/
└── simlan/                       PhiraHub + 隧道 + setup/start/stop/status-termux.sh + 配置
```

* 只包含 simlan 与 WebHeadless 的服务器端，不含任何客户端页面。
* 不含 Windows `.bat`、测试、开发工具和其它项目；每个目录保留项目 README 与
  `requirements.txt`。
* 两个项目的 `setup-termux.sh` 都只安装/校验依赖，不启动服务器；后台启停由各自的
  `start-termux.sh` / `stop-termux.sh` 负责（启动申请 wake lock，停止前核对 pid）。
  `install-termux.sh` 安装完成后写入 `tsr-web-*`、`tsr-sim-*`、`tsr-start`、`tsr-stop`，
  不会自动启动服务或设置开机自启。

打包细节见 [`packaging/README.md`](packaging/README.md)。
