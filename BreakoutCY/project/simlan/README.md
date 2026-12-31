# sim-phi × Phira（局域网 Fork）

在单机 Fork 的全部能力之上，增加 **A 端（安卓平板，只能 `file://`）↔ B 端（可上网的
服务器设备，Windows 或安卓 Termux）** 的局域网代理：A 端不直接访问互联网，所有 Phira
数据由 B 端的静默服务器转发。

```
┌──────────────────────────┐        Wi-Fi / 局域网        ┌──────────────────────────┐
│ A 端：安卓平板            │  ws://<B-IP>:8765/api/...    │ B 端：Windows 或安卓 Termux│
│ ab/client-A/index.html     │ ───────────────────────────► │ PhiraHub.pyw（静默代理）   │
│ Phira 浏览 / IDB / 模拟器 │ ◄─────────────────────────── │ 访问 api.phira.cn / 5wyxi │
└──────────────────────────┘                              └──────────────────────────┘
```

- B 端只做代理，不保存曲谱；曲谱下载后存在 **A 端的 IndexedDB**，断网也能玩
- A 端记忆上次的 host/port，下次打开自动重连
- B 端响应头带 `Access-Control-Allow-Origin: *`，解决 `file://`（Origin: null）的跨域问题
- 服务器代码不依赖 Windows 专有库，同一份 `PhiraHub.pyw` 在 Windows 与 Termux 共用；
  启动脚本按系统分开（`.bat` / `*-termux.sh`）

---

## 目录

```
simlan/
├── ab/client-A/          # A 端（平板）应用
│   ├── index.html        # 开发版入口
│   ├── dist/index.html   # 单文件分发版（推荐拷到平板）
│   ├── migrate-filebridge.html      # 旧曲库 → 文件桥迁移页
│   ├── dist/migrate-filebridge.html # 迁移页单文件分发版
│   ├── css/  js/         # 与单机 Fork 相同 + js/app/lan.js
│   └── README.md
├── ab/server-B/          # B 端代理（Windows 或安卓 Termux 均可）
│   ├── PhiraHub.pyw      # 静默服务器（仅标准库，跨平台）
│   ├── ws_tunnel.py      # WebSocket 隧道（A 端 file:// 的唯一可靠通道）
│   ├── setup.bat         # Windows：pip 检查 + 防火墙放行 + 显示本机 IP
│   ├── start.bat / stop.bat / status.bat   # Windows 启动/停止/状态
│   ├── setup-termux.sh   # Termux：只安装/校验 Python、Node、npm 等依赖，不启动服务
│   ├── start-termux.sh / stop-termux.sh / status-termux.sh  # Termux 启动/停止/状态
│   ├── show_ip.py        # 显示局域网地址
│   ├── config.json       # 端口、上游、超时、IPv4 等配置
│   └── README.md
├── tests/                # Playwright / Node 自动化测试
└── README.md             # 本文件
```

---

## 一、B 端（Windows / Android Termux）一次性配置

前提：服务器设备与平板连接同一个 Wi-Fi。服务端只依赖 Python 标准库；代码在
Windows 与安卓 Termux 完全共用，只有启动脚本不同。下面二选一。

### 方案 A：Windows 电脑

1. 把 `ab/server-B/` 整个文件夹拷到 Windows 电脑（路径不要含中文更稳妥）。
2. 安装 **Python 3.9+**（安装时勾选 `Add python.exe to PATH`）。
3. 右键 **以管理员身份运行** `setup.bat`（或直接双击，脚本会请求管理员权限）：
   - 检查 Python / pip
   - 放行防火墙 **TCP 8765**（专用/域网络）
   - 打印本机局域网 IP，例如 `http://192.168.0.103:8765/`
4. 双击 `start.bat` 启动服务（`pythonw` 后台运行，无窗口）。
   - 自检页：在电脑浏览器打开 `http://127.0.0.1:8765/`
   - 日志：`ab/server-B/hub.log`；停止：`stop.bat`；状态：`status.bat`
5. 让 B 端保持开机、联网、服务运行。

### 方案 B：安卓 Termux（D 设备，是安卓系统的服务器端）

> 这里是服务器跑在安卓上的情况，不是页面所开的平板 A 端。建议用 F-Droid / GitHub 的
> 新版 Termux，不要用应用商店里停更的旧版。

1. 把 `ab/server-B/` 拷到 Termux 的 `$HOME` 下（例如 `~/simlan/server-B`）。
   如果使用整包 `termux-server-release/`，则在包根目录运行 `bash install-termux.sh`：
   它会复制到 `~/tsr`、安装两个项目依赖并写入 `tsr-sim-start` / `tsr-sim-stop` /
   `tsr-start` / `tsr-stop` 等快捷命令（具体见包根 README）。
2. 在 Termux 中执行：

   ```bash
   cd ~/simlan/server-B
   bash setup-termux.sh
   ```

   脚本只负责安装并校验依赖：会 `pkg update`，安装 `python`、`python-pip`、`nodejs`、
   `npm`，检查 `requirements.txt` 的 pip 依赖。它**不会启动服务器**，也不会写 pid
   或设置自动启动。Node.js/npm 会一并安装，但 `PhiraHub` 运行本身只用 Python 标准库。
   安装前会持久化配置全局镜像：Termux APT 与 pip 默认用中科大镜像
   （`mirrors.ustc.edu.cn/termux/apt`、`mirrors.ustc.edu.cn/pypi/simple`），npm 默认用
   `https://registry.npmmirror.com/`（USTC 的 npm 反代已停用并指向该站）；可用
   `TSR_TERMUX_MIRROR` / `TSR_PIP_INDEX_URL` / `TSR_NPM_REGISTRY` 覆盖。
   脚本会先执行 `pkg update -y` 与 `pkg upgrade -y` 对齐 Termux 已安装软件包，再安装
   `python`、`python-pip`、`nodejs`、`npm`；不执行 Termux 禁止的 `ensurepip` 或 pip 自升级。
3. 启动/停止/查看状态：

   ```bash
   bash start-termux.sh
   bash status-termux.sh
   bash stop-termux.sh
   ```

   `start-termux.sh` 用 `nohup` 后台运行，并尽力执行 `termux-wake-lock` 防止 CPU 休眠；
   `stop-termux.sh` 按 `hub.pid`（核对进程命令行后）停止并释放唤醒锁。也可以用
   `python PhiraHub.pyw` 前台调试。
4. 保持 Termux 在后台常驻；若锁屏后服务被系统杀掉，请在安卓「电池优化」里把 Termux
   设为不受限制。

### 换端口

> 端口被占用 / 想换端口：修改 `ab/server-B/config.json` 的 `port`。
> Windows 需重新运行 `setup.bat` 放行新端口；Termux 直接重启 `start-termux.sh` 即可
> （安卓一般没有 Windows 那样的入站防火墙规则）。A 端填写相同端口。

---

## 二、A 端（平板）使用

1. 把 `ab/client-A/dist/index.html`（单文件版）拷到平板，用 Chrome / Edge 打开。
   - 也可以拷贝整个 `ab/client-A/` 目录打开 `index.html`（非单文件版）。
   - 必须是 `file://` 打开（本地文件），不需要装 App、不需要服务器。
2. 进入 **Phira 曲库**，首次会显示连接界面：
   - 填写 B 端 IP（如 `192.168.0.103`）和端口（默认 `8765`），点「连接」。
   - 连接失败会显示原因；改地址后点「重试」。
3. 连接成功后与单机 Fork 完全一致：
   - 浏览列表 → 详情 → 「下载并载入」（经 B 端下载 zip）
   - 自动存入 IndexedDB 并载入模拟器 → 回模拟器点「播放」
4. 地址会存进 `localStorage`（键 `spp.endpoint`），**下次打开自动重连**。
5. 断网 / B 端关闭时：**我的曲库** 中已下载的曲谱仍可载入游玩。
6. 顶栏「断开」可清除连接状态，重新显示连接界面。

### 曲谱图片、可靠保存与文件桥

- **图片**：Phira 列表的预览图不再等 `IntersectionObserver` 或点击，进入页面后全部入队
  加载（并发 4，失败自动重试），列表与详情共用缓存。我的曲库卡片会给封面加
  `loaded` 类，保存到 IndexedDB 的曲谱封面现在会真正显示。
- **大曲谱 / 中途退出**：曲谱元数据仍放在 `sim-phi-phira / charts`，文件内容按 4 MB
  分块写入同库的内部键。先写暂存分块，全部完成后才用一个事务切换主记录；中途退出或
  写入失败时旧记录保持可读，不会出现半截曲库。写入有分块进度；下次打开会清理过期暂存。
  旧版“一条记录塞全部 files”的曲谱仍可读取，迁移页也能导出。
- **音符皮肤**：不再等待 `AudioContext` 才加载皮肤图片；音频音效独立尝试。每 350 ms
  只做引用检查，发现引擎默认皮肤覆盖就重新应用，解决启动竞态导致的“有时候默认皮肤”。
- **滚动**：模拟器 / Phira 曲库 / 我的曲库分别记录滚动位置，载入曲谱回模拟器时不会
  把曲库页的底部位置带过去。
- **文件桥**：下载或导入成功后，原 zip 自动保存到文件桥根目录 `sim-phi-charts`
  （自动创建）。使用 `filebridge v1 / nodes` 的 `parts` 分片写法，绝不升级、清空或
  改写其它文件；相同字节复用已有文件，不同内容同名时另存，不覆盖在文件桥里编辑过的曲谱。
  应用启动后和「我的曲库 → 从文件桥同步」会把直接移入/编辑过的 zip 导入或更新到本地库。
  直接放进 `sim-phi-charts` 的外来 zip 也可以被识别和导入。
- **重复与统计修复**：同一曲谱在文件桥里可能有多个版本（重新下载/修改后 FileBridge 会生成
  `xxx (1).zip`、`xxx (2).zip`），同步只导入最新一版，较旧版本忽略；本地库里已经存在的
  重复记录会在同步时合并清理，能识别出 Phira ID 的记录会归并到 `phira:<id>` 键。
  `我的曲库` 的页签数字、总数文字和卡片数量现在都来自同一份去重结果；Phira 曲库页只显示
  一行合并后的统计，不再同时显示“共 N 首”和“已显示 X / N”两种结果。
  一个 zip 内含多个 JSON 时只取一个真正的谱面（优先含 `judgeLineList` 的），一个 zip 只对应
  一条曲库记录。
- **旧曲库迁移**：在平板上打开 `dist/migrate-filebridge.html`。它读取原
  旧版 `sim-phi-phira-lan` 的 IndexedDB（不是文件桥），把旧记录重新打包成 zip 写入文件桥
  `root/sim-phi-charts`；重复迁移会复用同一文件。只有全部旧曲谱迁移成功才启用
  「删除旧曲库」，删除前还要在当前页内二次确认；任何失败都不会删除旧库。

---

## 三、A ↔ B 通信约定

| 项目 | 约定 |
| --- | --- |
| 监听 | `0.0.0.0:8765`（局域网内可访问） |
| 协议 | HTTP（明文，仅限可信局域网） |
| CORS | 所有响应 `Access-Control-Allow-Origin: *`，并带 `Access-Control-Allow-Private-Network: true` |
| 预检 | `OPTIONS` 返回 204 + CORS 头 |
| 上游 | 主：`https://phira.5wyxi.com`（列表/详情/文件）；备用：`https://api.phira.cn`，超时自动切换 |
| 白名单 | `/api/file`、`/api/img` 只允许 `api.phira.cn / phira.5wyxi.com / phira-cdn.5wyxi.com / phira.moe`，防止被当成任意代理 |

接口见 `ab/server-B/README.md`。

---

## 四、故障排查

| 现象 | 排查 |
| --- | --- |
| A 端点「连接」提示超时 | ① B 端是否运行（`status.bat`）；② IP 是否为 B 端当前局域网 IP（`ipconfig`）；③ 两台设备是否同网段；④ 防火墙是否放行 TCP 端口（`setup.bat` 或手动添加规则）；⑤ 路由器是否开启了 AP 隔离 |
| 连接成功但列表一直「加载中」 | 旧版本会卡在上游 `api.phira.cn` 超时上；当前版本默认走 `phira.5wyxi.com` 并自动切换备用域名，首屏 12 首通常 1 秒内。若仍慢，看 `ab/server-B/hub.log` 的 `API ... on https://...` 行，稍后点「刷新」 |
| 下载卡住 / 失败 | 看 `hub.log` 的 `FILE` 行；上游 CDN 偶发超时，重试即可 |
| 平板 Chrome 首次连局域网弹权限 | 新版 Chrome 的「本地网络访问」提示，选择 **允许** |
| 换 Wi-Fi 后连不上 | IP 变了：在 B 端重新运行 `status.bat`（Termux 用 `bash status-termux.sh`）看新 IP，A 端点「断开」后重填 |
| 端口被占用 | 改 `config.json` 的 `port` → Windows 重跑 `setup.bat` → `start.bat`；Termux 重跑 `start-termux.sh` |
| Termux 锁屏后服务消失 | 关闭 Termux 的电池优化限制，并保持 `start-termux.sh` 启动后的 Termux 通知常驻 |
| 想彻底卸载 | `stop.bat`；删除防火墙规则 `PhiraHub 8765`；删除文件夹 |

---

## 五、安全说明

- 服务只监听局域网，**没有鉴权**：同一局域网内知道地址的人都能通过它访问 Phira 公共接口。
  请仅在家庭 / 可信网络使用，不要把端口映射到公网。
- `/api/file`、`/api/img` 有域名白名单，不能被用来代理任意网站。
- B 端不落盘保存曲谱内容（只写访问日志 `hub.log`）。
- 曲谱版权归原作者 / Phira 社区所有，仅用于个人学习与离线游玩。

---

## 六、与单机 Fork 的差异

| 能力 | 单机 Fork | 局域网 Fork |
| --- | --- | --- |
| 入口 | `sim-phi-phira/dist/index.html` | `project/simlan/ab/client-A/dist/index.html` |
| Phira 浏览 | 直连 `api.phira.cn` | 经 B 端 `/api/chart` |
| 曲谱包下载 | 受 CDN CORS 限制，需手动导入或代理 | B 端服务端取文件，A 端全自动 |
| 封面 | 直连 CDN（`<img>` 不受 CORS 限制） | 经 B 端 `/api/img`（离线也能看已存封面） |
| 连接界面 | 无 | 有（host/port、持久化、自动重连） |
| 断网游玩 | ✅ IndexedDB | ✅ IndexedDB |

A 端应用与单机 Fork 共用同一套代码，仅 `js/app/config.js` 的 `mode: 'lan'` 与
额外的 `js/app/lan.js`（连接层）不同；构建方式见 `ab/client-A/README.md`。
