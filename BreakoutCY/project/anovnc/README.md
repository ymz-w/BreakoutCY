# AnoVNC —— 手机 / 平板通过 WebSocket 观看和操作 Windows 桌面

AnoVNC 用 **noVNC 1.7.0 + websockify + TightVNC** 把 Windows 桌面投到安卓设备的浏览器里。
A 端是纯静态页面，用 `file://` 直接打开，不需要 App、不需要本地服务器；B 端是静默运行的
`websockify` 服务（默认 `6080 -> 5900`）。

本目录同时包含两个 A 端变体：

| 变体 | 目录 | 能力 |
|---|---|---|
| 完整版 | `ab/client-A/` | 侧边栏、悬浮滚动条、屏幕键盘、鼠标模式，可点击可输入 |
| 受限版（只观看） | `ab/client-A-limited/` | 无侧边栏 / 无悬浮控件，`viewOnly=true`，自动重连、自动寻找 B 端 |

## 1. 目录结构

```
anovnc/
├── ab/
│   ├── client-A/             完整版 A 端（构建产物，整目录拷到平板）
│   ├── client-A-limited/     受限版 A 端（构建产物）
│   └── server-B/             B 端：AnoVNC-Server.pyw、setup/start/stop 脚本
├── source/
│   ├── client-A/             完整版源码（phone-src/、build.py）
│   ├── client-A-limited/     受限版源码（src/、build.py）
│   └── noVNC/                noVNC 1.7.0 上游源码（两个变体共用，只读）
├── tools/
│   ├── esbuild/              构建用 esbuild（node_modules）
│   └── _build/               构建中间文件（运行时生成）
├── tests/                    Playwright 浏览器测试
├── README.md                 本文件
└── AGENTS.md                 接任迭代说明
```

## 2. 快速开始

### B 端（Windows）

1. 安装 [TightVNC](https://www.tightvnc.com/download.php)，设置 VNC 密码，并在托盘里允许
   `Allow loopback connections`。
2. 进入 `ab/server-B/`，双击 `setup.bat`（管理员）。脚本会安装 websockify、放行 TCP 6080、
   阻止外部直连 5900、设置开机自启并后台启动服务。
3. 记下脚本打印的局域网 IP。自检地址：`http://127.0.0.1:6080` 应返回 noVNC 页面。
4. 常用脚本：`Start-AnoVNC.bat` / `Stop-AnoVNC.bat` / `Remove-Autostart.bat`。
   配置在 `AnoVNC-server.json`，日志为 `AnoVNC-Server.log`。

### A 端（安卓）

1. 把整个 `ab/client-A/`（受限版用 `ab/client-A-limited/`）拷到设备。
2. 用 Chrome 打开其中的 `index.html`（`file://`）。
3. 填写 B 端 IP 和端口 `6080`，路径 `websockify`，连接后按提示输入 VNC 密码。

> 受限版会在 6080/6081/6082 上自动寻找 B 端；默认密码逻辑见
> `ab/client-A-limited/README.txt`（由构建脚本生成）。
> 完整版的滚动条、屏幕键盘、鼠标模式等操作说明见 `ab/server-B/README.md`。

## 3. 构建

两个变体都由 `source/` 下的 `build.py` 生成，输出会自动覆盖 `ab/` 中对应目录。

```powershell
python source\client-A\build.py
python source\client-A-limited\build.py
```

构建依赖 `source/noVNC` 与 `tools/esbuild/node_modules` 中的 esbuild。产物为纯静态、
多文件的 `file://` 站：noVNC 的 ES module 图被 esbuild 预打包成经典脚本，语言包以全局
字典加载，不产生 `fetch`/CORS 请求。

## 4. 测试

测试位于 `tests/`，使用本机 Edge（Playwright）打开构建后的 `file://` 页面：

```powershell
python tests\test_phone.py             # 完整版启动、滚动条 / 键盘 UI
python tests\test_anosp_ui.py
python tests\test_mouse_ui.py
python tests\test_e2e.py
python tests\test_limited_ui.py        # 受限版：扫描、凭证、重连
python tests\test_credential_flow.py
```

## 5. 安全与限制

* 只有 `6080` 对局域网开放；`5900` 只允许本机回环，`setup.bat` 会加防火墙阻止规则。
* 必须给 TightVNC 设置密码；局域网内无密码等于无锁。
* 黑屏通常是 TightVNC 不在已登录的桌面会话中运行，保持自动登录或使用 RDP。
* `file://` 页面缓存激进：A 端更新后需彻底关闭标签页重开；B 端代码/配置变更后需重启服务。
* 本项目 A 端基于 noVNC 1.7.0（MPL-2.0），许可证与作者信息随产物一并保留。

## 6. 相关文档

* [`doc/AB架构说明.md`](../../doc/AB架构说明.md) —— A/B 两端架构约束与踩坑总结。
* [`ab/server-B/README.md`](ab/server-B/README.md) —— B 端部署与 A 端操作细节。
* [`AGENTS.md`](AGENTS.md) —— 接任迭代任务的 agent 必读。
