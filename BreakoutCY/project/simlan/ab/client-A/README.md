# A 端（安卓平板 / file://）

本目录是局域网 Fork 的平板端应用。除新增的「连接 B 端」界面外，其余功能与
`../../../sim-phi-phira` 完全相同（模拟器、Phira 浏览、IndexedDB 曲库、两个 bug 修复）。

## 快速开始

1. 把 `dist/index.html` 拷到平板（推荐；单文件，无外部依赖）。
2. 用 Chrome / Edge 以本地文件方式打开。
3. 切到「Phira 曲库」，填写 B 端 IP 和端口，点「连接」。
4. 连接成功后：浏览 → 详情 → 下载并载入 → 模拟器播放。
5. 下次打开会自动重连；B 端不在线时仍可从「我的曲库」离线游玩。
6. 旧版本已保存在本地曲库的曲谱，另把 `dist/migrate-filebridge.html` 拷到平板打开，
   可迁移到文件桥 `root/sim-phi-charts`，全部成功后可按需删除旧曲库数据库。

> 平板不能直接上网也没关系：A 端只请求 B 端的 `/api/...`，而且是通过
> `ws://<B-IP>:<port>/ws` 这条 WebSocket 隧道发的（见下文「连接层说明」）。

## 连接层说明

- `js/app/config.js`：`mode: 'lan'`，`apiBase` / `fileBase` 留空（不使用直连）。
- `js/app/lan.js`：
  - `APP.lan.init()`：填充上次地址、绑定连接/断开、有记录时自动连接；
  - `APP.lan.ready()`：是否已连接；
  - `APP.lan.showGate()` / `hideGate()` / `setDetailMode()`：连接界面与浏览界面的切换；
  - 连接探测 `GET /api/health`（7 秒超时），成功后写入 `localStorage['spp.endpoint']`。
- `js/app/wstransport.js`：WebSocket 传输层（`APP.wsTransport`）。
  - `request(host, port, method, path, {params, headers, body, timeout})`
    → `{ok, status, headers, get(), text(), json(), arrayBuffer()}`
  - 大响应走二进制帧（避免 base64 膨胀），以 `{end:true}` 帧收尾。
- `js/app/phira.js` 在 `mode === 'lan'` 时把所有请求指向：
  - 列表：`/api/chart?page=..&pageNum=..&order=..&search=..`
  - 详情：`/api/chart/{id}`
  - 封面：`/api/img?url=<encoded>`
  - 曲谱包：`/api/file?url=<encoded>`
  - **优先经 `ws://<host>:<port>/ws` 隧道发送；失败则回退 `fetch`。**
- 连接失败时保留输入框并显示具体原因，点「重试」即可。

### 关于「A 端连不上 B 端 / 报 404」

平板以 `file://` 打开时 `Origin` 为 `null`。Chrome 对「网页 → 局域网私有地址」
的 `fetch` 会先发一次预检，如果响应里没有

```
Access-Control-Allow-Private-Network: true
```

请求会在发出之前被拦下，页面只能看到一个笼统的网络错误，观感很像服务端返回
了 404 —— 但此时 B 端其实是正常的。

这也解释了为什么 **AnoVNC / WebHeadless 在同一台平板上能连**：它们走的是
WebSocket（`ws://`），根本不触发这类预检；而本项目和文件桥走 `fetch`，所以
只有它们受影响。

**但实测表明，加 CORS / PNA 响应头并不能解决这台平板的问题**：A 端所有走
`fetch` / `XHR` / `<img>` 的请求依旧全部失败，B 端日志里连一条请求都没有
（请求根本没发出去）。而同一台平板上 AnoVNC（6080/6081/6082）一直能用。

真正的分界不是端口、也不是防火墙，而是**协议**：

| 通道 | A 端 |
| --- | --- |
| `ws://` WebSocket | ✅ 可用（AnoVNC / WebHeadless 都靠它） |
| `fetch` / `XHR` / `<img>` → 私有 IP | ❌ 全部被拦，请求不发出 |

因此本版本改为**用 WebSocket 承载 HTTP 请求**：

1. **B 端** `ws_tunnel.py`（仅标准库）在同一个端口上接受 `Upgrade: websocket`，
   把每条隧道请求**在本机回环**转发给现有 HTTP 服务，响应原路送回。
   `PhiraHub.pyw` 的 HTTP 路由**一行未改**，浏览器直连照常可用。
2. **A 端** `js/app/wstransport.js` 提供传输层，`js/app/phira.js` 在 LAN 模式下
   优先走隧道；**隧道不可用时自动回退到原来的 `fetch`**，所以桌面浏览器、
   或 B 端未升级时行为与从前完全一致。
3. 封面图也改走隧道并转为 `blob:` URL —— `<img src="http://192.168.x.x/...">`
   同样是对私有地址的 HTTP 请求，一样会被拦。

> 排查同类问题的经验：不要只看端口和防火墙。**先确认请求有没有真正到达
> B 端**（在 B 端加访问日志），再对比「能用的服务」和「不能用的服务」在
> **协议**上的差异。WebSocket 不做 CORS 预检，是这类受限设备上最可靠的通道。

## 持久化

| 数据 | 位置 |
| --- | --- |
| B 端地址 | `localStorage['spp.endpoint']` = `{"host":"192.168.0.103","port":8765}` |
| 曲谱 | IndexedDB `sim-phi-phira` → `charts` |
| 上次曲谱 | `localStorage['spp.lastRecord']`（仅用于显示，不自动载入） |
| 会话标记 | `sessionStorage['spp.session']`（区分「本次载入 / 历史」） |

### 2026-12 可靠性更新

- 曲谱文件不再整体塞进一条 IndexedDB 记录。每首曲谱的主记录只保留元数据/封面/
  manifest，文件按 4 MB 分块写到 `sim-phi-phira / charts` 的内部键；分块全部成功后
  才原子切换主记录，随后清理旧分块。退出、刷新或配额失败不会留下半截可见记录。
- `idb.hydrate()` 负责按需组装文件；`loader.loadRecord()` 直接接收主记录并自动组装。
  解析/解码超时按文件字节数自适应，音频/图片先于谱面加载，同时显示「写入本地」分块进度。
- 图片列表卡全部立即入队并通过 WebSocket 取回，失败重试；我的曲库卡片会正确给封面加
  `loaded` 类（此前 CSS 把图片永远保持在 opacity:0，这是 IndexedDB 曲谱看不到封面的原因）。
- 下载的 WebSocket 二进制响应会逐块报告进度并校验总长度；只有真正停滞才超时，
  大文件不再被固定的短总时长误杀。

## 文件桥与迁移

- `js/app/filebridge.js`：只使用 `filebridge / version 1 / nodes`，通过 `parent` 索引
  找或创建 `root/sim-phi-charts`。绝不升级数据库、清空或整体重写。
  - 新文件写 `parts`（4 MB Blob 分片），不写 `blob`，`size` 为真实总字节。
  - 写入前按大小/字节内容查重；相同 zip 复用节点，不同内容遇到同名则生成新名称，
    不覆盖在文件桥内编辑过的文件。
- `js/app/phira-ui.js`：下载/导入成功后自动调用 `APP.filebridge.saveZip()`；
  FileBridge 不可用不会影响本地曲库保存。启动后及「从文件桥同步」按钮会读取
  `sim-phi-charts` 的全部 zip，新增/更新的曲谱同步进本地离线曲库。
  - **同一曲谱多版本只留一条**：同步按 Phira ID（文件名 `phira-<id>-...`）或去掉
    FileBridge 重名后缀 ` (n)` 后的 zip 名分组，每组只导入 `updatedAt` 最新的一版；
    旧版本不会变成新的本地记录。simlan 不会删除 FileBridge 里的旧版本文件，只是忽略
    它们（同步完成后可按需在文件桥里手动清理以释放空间）。
  - **本地重复清理**：同步结束时会合并已有重复记录（同 Phira ID / 同文件桥节点 /
    同 zip 名），保留最新内容并归并到 `phira:<id>` 键；删除记录时只丢掉重复记录自己的
    分块，不会误删保留记录的分块。页签徽标、总数和卡片都基于去重后的记录。
  - **外来 zip**：把 zip 直接放进 `root/sim-phi-charts` 即可被导入；编辑同一个文件桥
    节点，或上传同名文件让 FileBridge 生成 ` (1)` 版本，都会更新同一条本地记录。
    如果完全改名且文件名里没有 `phira-<id>-` 前缀，会按新曲谱处理（这是有意的：
    不凭曲名猜测合并不同曲谱）。
  - **多 JSON 的 zip**：一个 zip 即使含多个 JSON（RPE 备份、附加信息等），也只选一个
    真正的谱面（优先含 `judgeLineList` 的），只产生一条本地记录。
- `migrate-filebridge.html` / `dist/migrate-filebridge.html`：读取旧本地库
  `sim-phi-phira` 的记录（兼容旧 files 记录与新分块记录），用 `zip-export.js`
  重新打包为确定性 zip 后写入文件桥；只有全部迁移成功（或已存在相同文件）才启用
  删除旧库，删除前有就地二次确认。迁移失败不会删除旧库，也不会改变文件桥其它节点。
- 文件桥必须与曲谱应用处于同一浏览器、同一用户配置下的 `file://` 同源环境。

## 性能

平板端默认开启「性能模式」（触屏设备自动启用），并在模拟器页「曲谱与设置 → 性能」里可调：

- **帧率上限**：默认 60 FPS（高刷平板不会跑 120 帧），可调 30/45/60/不限
- **性能模式**：把渲染分辨率限制在约 1.25 设备像素/CSS 像素（DPR 2 时像素量减少约 60%）

同时做了：`ResizeObserver` 包装 `resizeCanvas` 消除每帧强制布局、移动端关闭顶栏
`backdrop-filter`、切页停止渲染循环。实测在 4× CPU 降频下帧率约提升 3 倍。
详见 `../../../sim-phi-phira/README.md` 的「性能优化」一节。

## 构建（可选）

`dist/index.html` 已生成；修改源码后：

```bash
cd simlan/ab/client-A
python build.py --dist-only   # 只内联当前本地 CSS/JS，生成两个 dist 单文件
python build.py                # 同时从只读上游重建 vendor 皮肤/包（需要上游存在）
```

`--dist-only` 生成 `dist/index.html` 与 `dist/migrate-filebridge.html`。完整构建还会读取
`../../../sim-phi/phi-h5`（只读上游），生成：

- `css/sim-phi.css`：上游样式（移除 Material Icons）
- `js/vendor/sim-phi.bundle.js`：引擎 + Worker + 皮肤 + 音频修复
- `dist/index.html`：单文件版

## 全屏

模拟器的全屏由引擎驱动（双击画面右下角），把 `#stage` 设为 `position:fixed`。
外壳通过 `body.stage-fullscreen` 隐藏顶栏 / 侧栏 / 底栏，并让画面铺满视口。

此前的两个问题已修复：

1. **画面被裁切**：原样式用 `height:100vh`，而安卓地址栏收起/展开时 `100vh`
   高于实际可见区域，导致底部超出屏幕。现改用 `inset:0` + `100dvh`
   （不支持时回退 `100vh`），尺寸跟随真实视口。
2. **状态卡住**：判定全屏时读取了 `getComputedStyle`，而应用自身的
   `.stage-fullscreen` 规则也让元素呈现 `fixed`，形成自证循环 —— 一旦进入
   就无法退出。现仅依据引擎实际写入的**内联** `position` 与全屏 API 判定。

## 已知环境要求

- Chrome / Edge 90+；需要 IndexedDB、Blob Worker、`createImageBitmap`
- 新版 Chrome 首次访问局域网地址可能弹出「本地网络访问」权限，请选择允许
- 必须保持 B 端在线才能浏览/下载；已下载曲谱不受影响

## 与单机 Fork 的差异

1. `config.js`：`mode: 'lan'`
2. `js/app/lan.js`（本目录独有）：连接界面与自动重连
3. `index.html`：Phira 页增加 `#lan-gate` 连接面板、顶栏连接状态、断开按钮
4. `css/app.css`：连接面板样式

其余文件与单机 Fork 一致（可直接对比 `../../../sim-phi-phira`）。
