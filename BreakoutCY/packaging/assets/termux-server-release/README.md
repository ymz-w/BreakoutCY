> 来自 [ymz-w/BeakoutCY](https://github.com/ymz-w/BeakoutCY)

# WebHeadless + simlan —— Android Termux 服务器包

本目录由 `packaging/build_termux_server_release.py` 根据 `packaging/assets/termux-server-release/`
与两个项目源码生成。只包含可在安卓 Termux 运行的服务器端，不含客户端页面、Windows
`.bat`、测试或开发工具。

```
WebHeadless/        WebHeadless 无头浏览器服务（默认端口 8090）
simlan/             Phira 局域网代理（默认端口 8765）
install-termux.sh   一键依赖安装：复制到 ~/tsr、运行两个 setup、写入 tsr-* 快捷命令
README.md           本文件
```

## 一键安装依赖

在 Termux 中进入本目录（包含 `install-termux.sh` 的那一层），执行：

```bash
bash install-termux.sh
```

脚本按顺序做三件事：

1. 把包内文件复制到 `~/tsr`（以后所有命令都使用 `~/tsr/WebHeadless` 与 `~/tsr/simlan`）；
   如果安装脚本本身就在 `~/tsr` 中运行，则跳过复制。
2. 依次运行 `~/tsr/WebHeadless/setup-termux.sh` 和 `~/tsr/simlan/setup-termux.sh`。
   两个 setup 都**只安装并校验依赖，不启动服务器，不写 pid，不设置自动启动**。
3. 在 `~/.bashrc` 写入（重跑时整体更新）`tsr-*` 快捷命令。

安装完成后执行 `source ~/.bashrc`，或重新打开 Termux。`install-termux.sh` 本身也不会启动服务。

> 重新安装会用包内同名文件覆盖 `~/tsr` 中的文件，包括 `WebHeadless-server.json` / `config.json`；
> 如已自定义端口或上游配置，请先备份。日志、pid 等运行态文件不会被删除。

## 快捷命令

| 命令 | 作用 |
|---|---|
| `tsr` | `cd ~/tsr` |
| `tsr-web-start` / `tsr-web-stop` | 启动 / 停止 WebHeadless（`~/tsr/WebHeadless`） |
| `tsr-sim-start` / `tsr-sim-stop` | 启动 / 停止 simlan（`~/tsr/simlan`） |
| `tsr-start` | 依次启动两个服务，并申请 Termux wake lock 防止锁屏休眠 |
| `tsr-stop` | 依次停止两个服务；两个都退出后释放 wake lock |

- `tsr-start` / `tsr-*-start` 通过 `nohup` 让服务在后台继续运行，并在启动时执行
  `termux-wake-lock`；单个服务停止时，只要另一个仍在运行，快捷命令会重新保持 wake lock。
- 若 `termux-wake-lock` 不存在会静默跳过。仍建议在安卓电池设置中允许 Termux 后台运行，
  否则系统仍可能回收 Chromium / Termux 进程。
- 快捷命令是写入 `~/.bashrc` 的 bash 函数/别名，只在新的或已 `source ~/.bashrc` 的交互式
  shell 中生效。

## 手动命令（不用快捷命令时）

```bash
# 安装依赖（只安装，不启动）
cd ~/tsr/WebHeadless && bash setup-termux.sh
cd ~/tsr/simlan && bash setup-termux.sh

# 启动 / 停止（Termux 后台运行，启动时申请 wake lock）
cd ~/tsr/WebHeadless && bash start-termux.sh   # 或 bash stop-termux.sh
cd ~/tsr/simlan && bash start-termux.sh        # 或 bash stop-termux.sh / bash status-termux.sh
```

也可以前台调试：在对应目录运行 `python WebHeadless-Server.pyw` 或 `python PhiraHub.pyw`。

## 全局镜像（默认中科大）

两个项目的 `setup-termux.sh` 都会在安装依赖前写入**持久化的全局镜像配置**，以后直接运行
`pkg` / `pip` / `npm` 也会生效（不需要每次带 `-i` 或 `--registry`）：

| 工具 | 配置位置 | 默认地址 |
|---|---|---|
| Termux `pkg`/APT | `$PREFIX/etc/apt/sources.list` 与 `sources.list.d/` | `https://mirrors.ustc.edu.cn/termux/apt`（重写 `termux-main` / `termux-main-21` / `termux-x11` / `termux-root`） |
| pip | `~/.config/pip/pip.conf`（`pip config set --user`） | `https://mirrors.ustc.edu.cn/pypi/simple` |
| npm | `~/.npmrc`（`npm config set registry`） | `https://registry.npmmirror.com/` |

- Termux 源改写前会保留一次 `*.ustc.bak` 备份；USTC 没有收录的 `tur` 等仓库保持原地址，
  不会被改成不存在的镜像路径。
- **npm 说明**：中科大官方 npm 反向代理已于 2026-06-12 停止服务并提示改用 npmmirror，
  原地址已不可用，因此 npm 的默认落点为 npmmirror（仍可覆盖）。
- 可用环境变量覆盖默认值：`TSR_TERMUX_MIRROR`、`TSR_PIP_INDEX_URL`、`TSR_NPM_REGISTRY`。
  例如：`TSR_NPM_REGISTRY=https://registry.npmjs.org/ bash setup-termux.sh`。
- WebHeadless 安装 Python 包时优先用中科大 PyPI，失败会自动回退官方 PyPI；镜像只会加速下载，
  不改变安装内容。

## Termux 滚动升级与 pip 注意事项

- Termux 是滚动发行版，`ffmpeg` / `libplacebo` / `libc++` / `node` / `chromium` 版本不一致会导致
  `CANNOT LINK EXECUTABLE`、`dpkg` 配置失败，以及 Playwright 报
  `Connection closed while reading from the driver`。两个项目的 `setup-termux.sh` 现在会先
  `pkg update -y`，再执行 `pkg upgrade -y` 对齐所有已安装软件包（失败会尝试
  `apt-get --fix-broken install -y` 后重试），然后才安装新包；WebHeadless 在添加 `x11-repo`
  后还会再次升级已安装的 x11 包。
- Termux 禁止 `ensurepip` 和 `pip install --upgrade pip`（会破坏 `python-pip` 包）。脚本不再
  执行这两个操作，而是用 `pkg install python-pip` 提供 pip；若仍有旧的半升级状态，可手动执行
  `pkg upgrade -y` 后重跑 `bash install-termux.sh`。
- WebHeadless setup 会实际运行 `node --version` 与 `chromium --version` 校验二进制可用；
  node/Chromium 存在但无法运行时会在 setup 阶段报错，不会继续声称安装成功。

## 端口、日志与依赖

- **WebHeadless**：默认 `8090`，配置 `~/tsr/WebHeadless/WebHeadless-server.json`，日志
  `WebHeadless-Server.log`。setup 会安装 Termux 的 Python、Chromium、Node.js 等，并配置官方
  `playwright` + 社区 `termux-playwright` 补丁；`PLAYWRIGHT_NODEJS_PATH` 由服务端自动设置。
- **simlan / PhiraHub**：默认 `8765`，配置 `~/tsr/simlan/config.json`，日志 `hub.log`，健康检查
  `http://127.0.0.1:8765/api/health`。PhiraHub 只用 Python 标准库，setup 仍会安装 Python 与
  Node.js/npm。
- 两个项目的启动脚本分别只管理自己的 pid 文件（`WebHeadless-server.pid` / `hub.pid`），停止前会
  核对进程命令行，避免误杀复用 PID 的其它进程。
- A 端平板与服务器连同一 Wi-Fi/热点：WebHeadless 遥控页连接 `ws://<本机 IP>:8090/`；simlan 的
  A 端在 Phira 曲库填写 `<本机 IP>` 与 `8765`。两个服务都只面向可信局域网、没有鉴权，请勿映射到公网。
