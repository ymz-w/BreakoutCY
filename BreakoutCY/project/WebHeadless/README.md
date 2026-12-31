WebHeadless —— 平板遥控无头浏览器（Windows / Android Termux）
=================================================================

版本：v1.6（2026-12）
一页速览：A 端仍是纯 file:// 遥控器；主页、下载列表、资源嗅探、Cookie 管理
和查看源码改为 A 端本地 DOM 页面，不再经过无头浏览器推流。下载任务仍在 B 端
后台执行且不依赖 A 端保存位置，并按 A 设备隔离；Cookie/下载列表同时在 A 端
本地缓存；分辨率可在 A 端设置；UA 切换对全部标签页生效；B 端支持 Android Termux；
设置里可选当前页音频（WebAudio / 同源媒体有限捕获）。

目录
----
abc 布局：ab\client-A（A 端）、ab\server-B（B 端）、tests（测试）

ab\client-A\                   A 端：纯静态 HTML/CSS/JS，file:// 直接打开
ab\client-A\js\tools.js        A 端：设置 / 剪贴板（下载与 Cookie 页面不在这里）
ab\client-A\js\pages.js        A 端：原生主页 / 下载 / 资源 / Cookie / 源码
ab\client-A\js\audio.js        A 端：当前页音频播放（MSE，WebM/Opus）
ab\client-A\css\pages.css      A 端：上述原生页面的样式
ab\client-A\js\files.js        A 端：本机文件桥、后台保存队列、上传
ab\server-B\internal\          B 端浏览器里的半内嵌页面：下载/嗅探、Cookie、源码
ab\server-B\setup.bat          B 端：安装依赖、防火墙、开机自启并启动服务
ab\server-B\setup-termux.sh    D 端（Android Termux）：只安装并校验依赖，不自动启动
ab\server-B\start-termux.sh    D 端（Android Termux）：nohup 后台启动并申请 wake lock
ab\server-B\stop-termux.sh     D 端（Android Termux）：按 pid 停止并释放 wake lock
ab\server-B\WebHeadless-Server.pyw   B 端：无黑框后台服务（pythonw）
ab\server-B\WebHeadless-server.json  配置（首次运行自动生成）
ab\server-B\WebHeadless-cookies.json 保留 Cookie 模式的 Cookie 档案（按 A 设备分区，运行时生成）
ab\server-B\WebHeadless-downloads.json 下载历史、进度和重试信息（运行时生成）
ab\server-B\WebHeadless-downloads\   下载任务的 B 端临时文件（运行时生成）
ab\server-B\WebHeadless-Server.log   日志（运行时滚动，最多约 8MB）
ab\server-B\WebHeadless-server.pid  服务进程 pid（端口绑定成功后写入，运行时生成）
ab\server-B\WebHeadless-server.status.json 运行状态（运行时生成）
ab\server-B\Start-WebHeadless.bat    手动启动
ab\server-B\Stop-WebHeadless.bat     停止
ab\server-B\requirements.txt         Python 依赖清单

架构
----
A 端（安卓 Chrome/Edge，file://）
  Canvas 显示 JPEG 帧；触摸拖动 = 远端滚动，点按 = 点击，长按 = 右键；
  支持双指等多指手势；标签页、收藏夹、地址栏、全屏、软键盘都在本地实现。
  主页、下载列表、资源嗅探、Cookie 管理、查看源码是本地 DOM 标签页，
  不经过远端浏览器渲染；文字可选择、输入框直接使用平板键盘、页面可正常滚动。
  B 端下载任务创建后立即开始，不等待 A 端选择保存目录；A 端联网时自动把完成的
  文件写入文件桥的 IndexedDB，也可以关闭页面后再回来继续保存。
  菜单里增加下载当前页面、下载列表、资源嗅探、Cookie 管理、查看源码、设置。
  底部导航栏和全屏悬浮栏增加“复制选中 / 鼠标-触摸切换”等富操作。
  设置可开启当前远端的有限音频传输；A 用 MSE 播放 B 发来的 WebM/Opus 分片。

B 端（Windows 10 / Android Termux）
  Windows 用 pythonw 静默运行；Termux 用 python 前台或 nohup 后台运行。
  Playwright 启动 Edge/系统 Chromium 无头浏览器（找不到时使用 Playwright Chromium）；
  每个 A 设备连接创建独立 BrowserContext，默认保留 Cookie 模式会把 Cookie 持久化；
  通过 CDP Page.startScreencast 抓取 JPEG 帧，WebSocket 二进制推送；
  可选音频通过页面注入脚本采集 WebAudio / 同源媒体，MediaRecorder 编码后
  以 0x04 二进制帧推给 A；当前远程标签页切换或导航时自动重启采集；
  接收 A 端归一化坐标，映射到视口后执行鼠标/键盘/导航；
  拦截 Playwright 的 download / filechooser；下载任务由服务端队列管理，
  A 断线不会停止 B 端正在执行的下载；
  Cookie 档案按 A 设备 id 分区，A 端本地也保存一份完整档案，连接时缺项回灌；
  服务端仍保留 http://webheadless.local 下的 /downloads、/cookies、/source
  内部页供兼容与独立测试；根路径的旧主页已废弃，只返回升级提示。

安装（B 端）
-----------
1. 双击 setup.bat，允许管理员权限（仅用于添加防火墙规则）。
   脚本会安装 playwright、websockets，放行 TCP 8090，
   把服务加入当前用户开机自启，并立即后台启动。
2. 首次启动需要 10–25 秒启动 Edge 无头浏览器；脚本会等待并打印结果。
3. 记下脚本最后打印的局域网 IP。

安装（D 端：Android / Termux）
-----------------------------
1. 先确认运行位置：
   - 源码树里进入 `project/WebHeadless/ab/server-B/`；
   - 使用 `termux-server-release/WebHeadless/` 平铺包时，直接进入与包内
     `README.md` 同级的 `WebHeadless/` 目录，`setup-termux.sh`、
     `WebHeadless-Server.pyw` 和 `requirements.txt` 都在这一层，**没有**
     `ab/server-B/` 这两层。

   先把整个目录放到最终位置，再在该目录中继续（本脚本使用 Termux 的系统 Python，
   不创建带绝对路径 shebang 的 venv）。
2. 运行：

   ```bash
   bash setup-termux.sh
   ```

   脚本只安装依赖并校验结果，**不会启动服务器，不会写 pid 文件，也不会设置
   开机自启或注册任何自动启动项**。安装成功后的输出会给出下面的手动启动命令。
3. 脚本会执行 `pkg update`，安装 `x11-repo`/`tur-repo`、`python`、
   `python-greenlet`、`chromium`、`nodejs`/`npm`、`termux-api`、`procps`、`clang`、
   `libffi`、`openssl`、`which`。x11-repo 的 Chromium 实际命令名是
   `chromium-browser`，脚本会幂等创建 `$PREFIX/bin/chromium` 软链接（已有的真实
   `chromium` 可执行文件不会被覆盖）；服务端自身也会同时查找这两个名字和
   `$PREFIX/bin`。
   安装前会把 Termux APT 源持久化换到中科大镜像（`termux-main` / `termux-x11` /
   `termux-root`，保留 `*.ustc.bak` 备份；USTC 未收录的 `tur` 仓库不改），之后 pip 使用
   `https://mirrors.ustc.edu.cn/pypi/simple`（写入用户 pip 全局配置，失败时本次回退官方
   PyPI），npm 使用 `https://registry.npmmirror.com/` 写入 `~/.npmrc`。USTC 官方 npm
   反向代理已停用并指向 npmmirror，因此 npm 默认落到该地址；可用环境变量
   `TSR_TERMUX_MIRROR` / `TSR_PIP_INDEX_URL` / `TSR_NPM_REGISTRY` 覆盖。
   脚本会先执行 `pkg update -y` 与 `pkg upgrade -y` 对齐 Termux 已安装软件包，再安装
   `python-pip` 等依赖；不使用 Termux 禁止的 `ensurepip` / `pip install --upgrade pip`。
   添加 x11 源后还会再次升级已安装的 x11 包；安装结束会实际运行 `node --version` 与
   `chromium --version`，无法运行时提示先 `pkg upgrade -y` 并返回失败。
4. Python 依赖的安装顺序是：先用 `requirements.txt` 安装官方 `playwright` 和
   `websockets`，再安装社区辅助包
   [`termux-playwright`](https://pypi.org/project/termux-playwright/)，最后直接调用
   `termux_playwright.patcher.apply_core_bundle_patch()` 并用
   `is_core_bundle_patched()` 校验。官方 `playwright` 与 `termux-playwright` 必须
   同时存在，前者提供 `import playwright` 的模块，后者只提供补丁/兼容工具，不能
   用后者替代或卸载前者。脚本不依赖社区包中可能损坏的 `termux-playwright-install`
   CLI。若 Termux 的 pip 无法直接解析官方 wheel，脚本会回退调用
   `termux_playwright.installer.install_playwright_wheel()` 的 Python API 注入兼容
   的官方 wheel。
5. 官方 Playwright 在 Termux 上不自带 Node.js，需要 `PLAYWRIGHT_NODEJS_PATH` 指向
   系统 node。脚本在安装/校验期间会导出 `$PREFIX/bin/node`；手动启动服务时
   `WebHeadless-Server.pyw` 也会在 Termux 上自动填入该变量（已有用户设置时不覆盖），
   不需要修改 `~/.bashrc`。`which` 仅作为诊断工具安装，脚本检查命令一律使用 bash
   内建的 `command -v`。
6. 安装成功后，可以前台启动（按 `Ctrl+C` 停止）：

   ```bash
   cd <server-B 目录>
   python WebHeadless-Server.pyw
   ```

   或后台启动/停止（`start-termux.sh` 使用 `nohup` 并申请 Termux wake lock，
   不会设置开机自启）：

   ```bash
   bash start-termux.sh
   bash stop-termux.sh
   ```

   首次启动会拉起 Chromium 并监听 8090；A 端填本机 Wi-Fi/热点 IP、端口 8090、
   路径 `/`。日志写入 `WebHeadless-Server.log`。服务在端口绑定成功后把真实 Python
   进程号写入 `WebHeadless-server.pid`，停止脚本会核对命令行后结束它。旧命令
   `bash setup-termux.sh --no-start` / `--install-only` 仍可执行，但这两个参数现在
   只是兼容用的空操作，因为安装流程本来就不会启动服务。
7. Termux 没有 Edge，服务会自动寻找系统 `chromium`/`chromium-browser`；也可在
   `WebHeadless-server.json` 里用 `browser_executable` 指定绝对路径。
   `termux-playwright` 是社区维护的 Termux 适配包，不属于本项目源码；如果补丁或
   安卓进程限制导致启动失败，先看 `WebHeadless-Server.log`，并确认安卓电池设置
   允许 Termux 后台运行、未被“幻影进程”限制杀掉 Chromium 子进程。脚本不负责
   开机自启或进程守护；start 脚本已申请 wake lock，锁屏后仍被回收时请在系统电池
   设置中允许 Termux 后台运行。

   如果使用整包 `termux-server-release/`，在包根目录运行 `bash install-termux.sh`
   会复制到 `~/tsr`、安装两个项目依赖并写入 `tsr-web-start` / `tsr-web-stop` 等快捷
   命令；具体见 Termux 包根 README。

使用（A 端）
-----------
1. 把整个 `client-A` 文件夹（即 `ab/client-A`）拷到手机，用 Chrome 打开其中的 `index.html`。
2. 填 B 端 IP，端口 8090，路径 /，点“连接”。
   连接信息会保存在 localStorage，下次打开自动连接。
3. 界面：
   * 顶部：标签页、前进/后退/刷新、地址栏、收藏 ★。
   * 底部：后退、前进、标签列表、键盘、滚动/鼠标模式、复制选中、全屏。
   * 画布：拖动 = 滚动；点按 = 点击；长按 = 右键。
   * 首次连接直接进入 A 端原生主页；主页、下载中心、Cookie、源码都是本地
     标签页，不会把无头浏览器页面当视频播放。需要远端网页时在地址栏输入网址，
     会复用隐藏的远端初始标签页。
   * 关闭全部标签页后会重新打开 A 端原生主页；B 端旧主页已废弃，不会再作为回落页出现。
4. 软键盘：点底部“键盘”，输入中文时通过 composition 事件提交，
   不会把拼音逐个打进远端页面。
5. 收藏夹/标签页面板从底部弹出；收藏保存在 localStorage。
6. 菜单（右上角 ⋯）：下载当前页面、下载列表、资源嗅探、Cookie 管理、
   剪贴板、查看源码、设置。下载与 Cookie 相关页面会在 A 端新开本地标签页。
7. 设置：是否使用 Cookie、Cookie 管理入口、剪贴板入口、“远程画面分辨率”和
   “当前页音频”（传输 / 不传输）。
   分辨率只对当前 A 设备生效；A 端固定横屏，宽小于高时自动交换。

全屏说明
--------
“全屏”按钮有两条路径，会自动选择可用的那条：

1. 系统全屏 API（requestFullscreen）——桌面浏览器与部分安卓浏览器支持；
2. 页面内沉浸模式（body.fs-css）——隐藏顶栏/底栏，画布铺满整个视口。

受限的安卓 WebView 上 requestFullscreen 常常缺失或被静默拒绝，旧版本因此
“点了没反应”。现在会先应用沉浸模式，若系统 API 可用再叠加真实全屏。

**全屏后没有底部栏，所以右下角有一个悬浮圆钮（…）**：
点它打开悬浮工具栏，里面有「键盘 / 复制选中 / 鼠标-触摸 / 后退 / 刷新 / 标签 /
退出全屏」。键盘按钮聚焦平板自己的软键盘；复制选中会把远端选区同步到 A；
鼠标-触摸按钮在当前滚动手势和鼠标指针模式之间切换。工具栏 6 秒无操作自动收起。

菜单与标签页（v1.6）
-------------------
* **下载当前页面**：按当前地址立即发起下载任务，先弹出 A 端保存位置选择，
  确认后由 B 端后台执行。当前是 A 端原生页面时会提示先切回远端网页。
* **下载列表**：打开 A 端原生“下载中心”。
* **资源嗅探**：打开同一个下载中心的“资源嗅探”分页，汇总当前会话各标签页
  捕获到的视频、音频、图片、文档、压缩包等。
* **Cookie 管理**：打开 A 端原生 Cookie 管理页，按站点分组查看与删除。
* **查看源码**：B 端把当前页 HTML 快照通过 WebSocket 发回，A 端用本地
  “查看源码”标签页显示；脚本运行后的 DOM 可能已经变化，页面里会提示。
* **设置**：是否使用 Cookie（保留 / 无）、Cookie 管理入口、剪贴板入口、
  远程画面分辨率。
* **剪贴板**：页面 → 设备的剪贴板面板。

下载（v1.6，后台队列）
----------------------
* **B 端立即下载，A 端只负责选保存位置**：手动/资源/当前地址下载创建后，B 端
  立刻开始下载，不再等待 A 端确认保存目录。A 端仍会弹出目录树保存框（默认
  本机文件/download）；点“开始下载”后保存框关闭，A 可以继续浏览或退出。
  默认仍是 download 文件夹，同名文件自动改名为 `名称 (1).扩展名`，不会覆盖。
* **网页自己触发的下载**（`<a download>`、附件响应、Blob、POST 生成等）：
  B 端一捕获到 download 事件就出现保存框；文件在 B 端后台写入下载临时目录，
  **不会出现在 B 端系统的下载文件夹里**。
* **B 端独立，按 A 设备隔离**：下载任务属于 B 端，但不属于某个 WebSocket 连接；
  每个任务带创建它的 A 设备 id。保存位置提示只发给该设备，其他 A 设备看不到、
  也不能取消或删除它。
  - 手动下载 / 资源嗅探 / 当前地址下载使用服务端 HTTP 队列，与 A 是否在线无关；
  - 网页自身触发的下载必须由 Playwright 完成，A 断开时旧 BrowserContext 会保留到
    下载结束再关闭，A 再次连上后仍可继续保存。
* **A 断线续存**：只要 A 已经选过保存位置，A 端就把“任务 → 目标文件夹/文件名”
  保存在 localStorage。A 关闭或断线不会中止 B 端下载，也不会写入半截文件；
  A 重新连接后会从下载列表发现已完成任务，重新拉取并自动保存，完成后弹出
  “下载完成并已保存到 /本机文件/…：文件名”。B 端临时文件会一直保留到 A 确认
  写入成功或用户删除记录。若保存框未处理 A 就退出，B 端仍会下载完成；A 重连后
  自动保存到默认 `/download`（也可从下载中心重新选择位置）。
* **下载列表**：每条记录显示状态、B 端进度、A 端传送进度、目标位置、来源时间。
  支持：
  - 取消：取消排队中/下载中的任务并删除 B 端临时文件；
  - 重新下载：为可重试的任务建立一个新下载请求，A 再选一次保存位置；
  - 删除记录：只删除 B 端记录和临时文件，**不会删除 A 端文件桥里已保存的文件**；
  - 查看进度：服务端状态会实时推送给 A，下载列表页也会自动刷新。
* **关闭保存框 ≠ 取消下载**：点保存框的关闭/取消只会暂时收起 A 端弹窗，B 端任务
  继续下载。之后可在原生“下载中心”点
  “选择保存位置”重新打开保存框，或点“取消下载”明确取消。
* **下载列表 A 端缓存**：A 端把任务快照写入 localStorage，B 端更新/记录丢失时
  仍能在本机下载中心看到历史；B 端已无对应任务的条目会标为“仅本机记录”，可单独
  删除。B 端仍保存任务与临时文件，用于断线续传和一一对应。
* **IndexedDB 安全**：A 端只有在整个文件收齐后才用一个 IndexedDB 事务写入
  FileBridge（`filebridge` / v1 / `nodes`）；传输中断、页面退出或事务异常时
  不会留下半个节点记录，也不会升级数据库版本。写入的节点带一个额外标记
  `whDownloadId`，A 确认丢失后重连时可识别已经提交过的文件，避免重复保存。
  保存成功后 B 端删除临时文件，但保留列表记录。
* **上传**：`<input type=file>` 仍使用原来的文件选择器；目录树 UI 不变，
  accept 过滤、单选/多选、256KB 分片上传均保留。
* 下载/上传浮窗都有关闭/取消按钮；取消会真正中断对应的传输。
* 依赖 WebHeadless 的 `client-A/js/db.js` 与文件桥的 IndexedDB 结构一致。
  **不要单独修改 db.js 的库名或版本**；本版只在节点对象上增加可选标记字段。

Cookie（v1.6）
--------------
* **Cookie 管理页按网站聚合**：例如 `.example.com`、`www.example.com`、
  `api.example.com` 的 Cookie 会归到 `example.com` 一组，不再零散排列。
* 每个站点卡片可直接“一键删除”整站 Cookie；点“进入站点”后可以勾选具体
  Cookie 删除，也可以返回站点列表。页面底部有“清除全部”（需再次点击确认）。
* Cookie 页面只显示当前会话的实际 Cookie；HttpOnly 也可见可删。
* 设置里切换模式：
   - **保留 Cookie（默认）**：A 端把完整 Cookie 档案写入本机 localStorage，
     同时 B 端写入 `server-B/WebHeadless-cookies.json`（按 A 设备 id 分区）；
     同一台设备下次连接会自动把 A 端档案中的缺项回灌 B 端；
  - **无 Cookie**：当前会话仍可使用站点 Cookie，但断开后不保留，下次从空白开始。
  切换模式会清空当前会话 Cookie，再载入目标模式的状态；页面可能需要刷新。
* Cookie 档案按 A 设备隔离：一台设备删除或新增 Cookie 不会覆盖另一台设备的
  保存档案；旧版 `WebHeadless-cookies.json` 里的 Cookie 会作为新设备首次连接的
  初始副本。
* A 端本地档案也按浏览器/file:// 源隔离；清除浏览器站点数据会同时清除 A 端缓存，
  此时仍可从 B 端档案恢复。
* Cookie 和下载记录中可能包含登录凭据（下载重试会保存请求头）；不要公开分享。

当前页音频（v1.6，有限支持）
---------------------------
* A 端“设置 → 当前页音频”提供“传输音频 / 不传输”，默认关闭；设置保存在 A 端
  localStorage，重连后自动按该设备的设置生效。
* 仅传输当前活动的**远端**标签页；A 切到原生主页、下载、Cookie 等本地页面时自动
  暂停，切回远端页面后恢复。
* 当前实现捕获页面内的 **WebAudio**（`AudioContext` 图）和**同源**
  `<audio>/<video>`；无法捕获跨域受保护媒体（例如很多视频站的外链音视频），
  这些内容会被 Chromium 安全策略静音。不是全站、跨域、系统级音频方案。
* B 端页面注入脚本使用 `MediaRecorder` 输出 WebM/Opus 分片，通过 WebSocket
  0x04 二进制帧推给 A；A 用 MSE + 隐藏 `<audio>` 实时播放。
* 该方案不依赖浏览器扩展、不升级 Chromium、不需要额外 Python 包，因此在
  Termux Chromium 上同样只依赖页面内置的 WebAudio/MediaRecorder/MSE 能力；
  具体安卓 Chromium 版本是否支持对应编码仍以实机为准。
* 若以后需要覆盖跨域音视频，需要升级到支持 CDP `Page.startScreenRecording`
  音频的新版 Chromium，或引入浏览器扩展/系统音频采集；这会明显增加复杂度。

剪贴板与富操作（v1.6）
----------------------
* **复制页面选中文字**：非全屏时点底部“复制选中”，全屏时点悬浮栏“复制选中”。
  B 端读取当前选区并推回 A；如果浏览器仍允许异步写剪贴板会直接写入本机，否则
  自动打开剪贴板面板供一键确认。全屏栏和底部栏都不需要手动打开设置。
* **剪贴板面板**：菜单或设置中的“剪贴板”可打开，支持读取页面选区/正文、复制到
  本机剪贴板；远端页面复制/剪切时也会自动同步到面板并显示来源。
* 单条文字最多同步约 100KB，超出会截断并标注。
* **查看源码**：打开一个 A 端原生源码标签页，保留当前页 HTML 快照。
* 设置页保留 Cookie 开关与管理入口、剪贴板入口、远程画面分辨率、当前页音频；
  下载入口都在主菜单。

加载与标签页的稳健性（v1.2 起保留）
------------------------------------
* 导航不阻塞 WebSocket 接收循环：页面慢时仍可点标签、滚动、开关面板。
* 服务端 `state` 带 loading 标志，A 端据此结束加载状态；真正长时间无响应有
  25–30 秒保护，加载指示不会永久卡住。
* 标签页创建/关闭/切换加锁并按页记录状态；页面崩溃自动关闭并补一个标签。
* 下载任务管理、下载列表 API 和内部页文件读取都不阻塞标签页/帧接收。
* 支持带 BOM 的 JSON 配置读取；Cookie 档案/模式写入 `WebHeadless-cookies.json`，
  不再改写 `WebHeadless-server.json`。

配置（WebHeadless-server.json）
------------------------------
{
  "listen_host": "0.0.0.0",
  "listen_port": 8090,
  "homepage": "http://webheadless.local/",
  "viewport_width": 1280,
  "viewport_height": 800,
  "mobile": false,
  "max_fps": 15,
  "jpeg_quality": 70,
  "browser_channel": "msedge",
  "browser_executable": "",
  "browser_single_process": false,
  "ignore_https_errors": true,
  "cookie_mode": "preserve"
}

* `mobile=true` 时使用安卓 UA + 触摸；`false` 时使用桌面 UA。两种 UA 共用同一个
  横屏视口，切换 UA 不会改变纵横比。
* `viewport_width/height` 是服务端默认分辨率，必须保持横屏；A 端设置里的分辨率
  只对当前设备/会话生效，并在重连时重新应用。
* `browser_executable` 为空时自动查找浏览器。Windows 依次尝试 Edge/Chrome 和
  Playwright Chromium；Termux 优先使用 `chromium`/`chromium-browser` 系统包（也会
  直接检查 `$PREFIX/bin`），也可填绝对路径。
* `browser_single_process=true` 会给 Chromium 加 `--single-process`，用于规避
  Android 12+ 的后台子进程数量限制；`setup-termux.sh` 生成的配置默认开启。
* 找不到 Edge 时 setup.bat 会执行 python -m playwright install chromium。
* 修改端口后重新运行 setup.bat，并同步修改 A 端端口。
* `cookie_mode` 可为 `preserve`（保留）或 `nocookie`（不保留），仅作为新 A 设备的
  默认模式；某台 A 设备在设置里切换后，只记录在该设备的 Cookie 分区中。

多设备
------
每个 WebSocket 连接对应独立 BrowserContext 和标签页；同一个 B 端可同时服务
多台 A 设备。A 设备用 localStorage 里的 `wh.device.v1` 标识，连接时作为
`?wh_device=` 传给 B 端：

* 下载任务记录所属设备；任务列表、保存位置提示、取消/重试/删除都只对该设备生效。
  两台设备不会因为一端的弹窗或误操作取消另一端的任务。
* 下载列表在 A 端也有一份按浏览器源隔离的缓存，B 端任务丢失时不会让 A 端历史列表
  瞬间清空；B 端的任务记录与临时文件继续作为断线续传依据。
* 分辨率、UA、Cookie 模式切换都以 Session 为单位；一台设备切 UA/改分辨率不会
  改变另一台的视口。服务端重启后的默认值仍来自 `WebHeadless-server.json`。
* 保留 Cookie 模式按 A 设备 id 分区存放；两台设备各自保留自己的登录状态，互不
  覆盖。Cookie 文件里同一份旧共享档案只作为首次迁移种子。
* A 端可随时通过设置切换 UA；切换会重载该设备连接下的**全部远程标签页**，不是
  只影响当前页。其他 A 设备的 UA 不受影响。

安全与限制
----------
* 默认只监听局域网 8090，无鉴权；请勿把端口映射到公网。
* 保留 Cookie 模式会把登录 Cookie 写到 `server-B/WebHeadless-cookies.json`；
  下载记录文件可能包含重试所需的请求头（含 Cookie），下载目录含文件临时数据；
  不需要时请删除记录/清除 Cookie，或改用无 Cookie 模式。
* 无头浏览器无法绕过网站的登录/验证码。
* 部分站点会检测无头浏览器；可把 browser_channel 改为 chrome 试试。
* 帧率/画质可在配置中调整；手机与 B 端在同一 Wi-Fi 下延迟最低。
* 服务重启时：未完成的网页自身下载会变为“失败，可重新下载”；手动/资源/当前地址
  下载会尝试续跑（不要求 A 在线）；已完成的 B 端临时文件仍在，A 重连后可继续保存。
* 日志使用滚动文件：单文件约 2MB，保留最多 3 个备份（`.log.1`…），不会再无限
  增长。每次切换标签/CDP 断开产生的已知错误会被静默处理，不写入大段 traceback。

常见问题
--------
* 8090 没起来：看 WebHeadless-Server.log；Windows 确认 Edge 已安装或 Chromium
  已下载，Termux 确认 `pkg install chromium` 和 `playwright` 导入成功。
* 以前需要“删日志再重启”：新版会在启动和运行中自动轮转日志，并已消除
  “Task exception was never retrieved / No session with given id” 这类
  每次重连都刷屏的日志源。若仍出现 A 连上但无画面，优先看当天日志末尾的浏览器启动错误。
* A 端下载列表打不开：新版使用本地 `client-A/js/pages.js` / `pages.css`，确认
  `client-A` 整个目录都拷到了设备；旧版 B 端内部页仍在 `server-B/internal/`。
* 画面黑屏：把 max_fps 调到 10 试试；确认 B 端没有杀毒软件拦截 Edge。
* 文字太小/太大：在 A 端“设置 → 远程画面分辨率”调整；或修改服务端
  viewport_width/height 后重启。
* 无法输入中文：确认使用底部“键盘”按钮聚焦，而不是直接点画布。

测试（B 端在 8090 运行时可跑；可用 WH_PORT 换端口）
--------------------------------------------------
  python test_ui.py               连接 / 画面 / 标签页
  python test_interact.py         点击、滚动、键盘、标签页
  python test_fullscreen.py       全屏悬浮按钮 / 悬浮栏 / 平板键盘
  python test_touch_multi.py      多指触控
  python test_file_transfer.py    网页下载、上传到网站
  python test_features.py         设置、剪贴板、富操作、下载当前页/资源、
                                  慢导航、Cookie 模式与后端 Cookie 删除
  python test_downloads.py        大文件：立即弹出保存框、后台进度、A 断线后
                                  B 继续下载、A 重连自动落盘（需要真实 B 服务）
  python test_native_pages.py     原生主页/下载/Cookie/源码、保存框关闭不取消、
                                  多 A 设备隔离、A 端本地缓存、全局 UA、分辨率横屏
                                  （需要真实 B 服务）
  python test_audio.py            当前页音频：WebAudio、同源 <audio>、A 端 MSE 播放、
                                   本地页面暂停/恢复（需要真实 B 服务）
  python test_internal_pages.py   独立验证下载/Cookie 内部页的渲染与按钮逻辑
                                  （不需要 B 服务，使用模拟 API）

测试脚本默认连 8090；PowerShell 指定端口：
  $env:WH_PORT='8091'; python test_features.py

技术说明
--------
* A 端不使用 ES module，全部为经典脚本多文件，file:// 可直接加载。
* 新版 A 端的主页/下载/资源/Cookie/源码是本地经典脚本 `js/pages.js`，数据通过
  WebSocket 读写；B 端仍保留 http://webheadless.local 下的内部页兼容旧 A 端，
  页面 JS 只调用同源 /api/，不直接联网。
* 旧根主页仅返回升级提示；初始远端标签页和“最后标签关闭”后的远端页都是
  `about:blank`，A 端会立即用本地原生主页替代。
* 二进制 WebSocket 帧标签：`0x01` JPEG、`0x02` 下载分片、`0x03` 上传分片、
  `0x04` 音频分片；
  帧和文件共用一条连接。
* 下载任务记录在 B 端 `WebHeadless-downloads.json`，临时文件在
  `WebHeadless-downloads\<任务id>.bin`，由服务端队列统一管理。
* 浏览器自身下载的进度由浏览器级 CDP `Browser.downloadProgress` 提供；
  手动下载用 HTTP Content-Length + 已读字节统计。A 端最终保存时使用
  `parts: [Blob...]` 写入 IndexedDB，不拼成一整块大 Buffer。
* 下载任务队列和数据文件都是服务端级的，不随 WebSocket Session 结束；任务按 A
  设备 id 归属，A 端只发送保存位置、确认写入和取件请求。
* B 端通过 `os.name` / `TERMUX_VERSION` / `PREFIX` 区分 Windows、Termux 与其他
  Linux：Windows 使用 `pythonw` 和 Edge，Termux 使用系统 Chromium 并追加
  `--no-sandbox`，Windows 专有的 `ctypes.windll` 仅在 Windows 分支执行。
* 服务端优先使用 CDP screencast；无帧时降级为 Page.captureScreenshot 轮询。
* Edge 下载内部页 `edge://downloads-hub/` 会被识别并关闭，不推给手机。
