# FileBridge 2.0 —— A / B / C 三端文件桥

> 本文是当前目录结构的入口说明。
> 历史背景见 [`doc/AB架构说明.md`](../../doc/AB架构说明.md)（A/B 两端的经验总结）；
> 本文件描述的是**现在已经实现的三端版本**，端口、端点和目录都以此为准。

## 1. 三端关系

```
   A 端（安卓平板 Chrome，file://）
     │  只有 ws:// 可靠（fetch/XHR 到私有 IP 会被拦）
     ▼
   B 端（Windows，默认 8070）—— 唯一对 A 开放的入口
     │  ws://B:8070/ws                 → B 自己的文件/剪贴板
     │  ws://B:8070/ws?device=C:8071   → B 再开一条 WS 到 C，字节原样转发
     ▼
   C 端（另一台 Windows，默认 8071）—— 与 B 完全相同的 FileBridge 服务
```

**关键约束**

* A 不需要能访问 C；只需要能访问 B。
* B 需要能访问 C 的 HTTP/WS（同一局域网，或端口转发/VPN）。
* C 是完整的 FileBridge 节点（浏览、上传、下载、编辑、预览、剪贴板、
  在本机打开文件），不是简化客户端。
* B 与 C 之间还有一条**普通 HTTP** 通道，只用于后台文件搬运
  （`/api/transfer` 由 B 端执行，字节不经过 A）。

## 2. 目录

```
abc/
  client-A/            A 端纯静态页面（file:// 打开，无构建步骤）
  server-B/            B 端服务 + 隧道 + C 中继 + 传输
  server-C/            C 端服务（与 server-B 代码相同，配置不同）
  tests/               自动化测试、浏览器测试、测试素材
  tools/               维护脚本（把 server-B 代码同步到 server-C）
```

详细部署/端点/安全说明见：

* [`abc/server-B/README.md`](abc/server-B/README.md) —— B 端完整说明（也适用于 C 端）
* [`abc/server-C/README.md`](abc/server-C/README.md) —— C 端部署
* [`abc/client-A/README.md`](abc/client-A/README.md) —— A 端页面说明
* [`abc/tools/README.txt`](abc/tools/README.txt) —— B → C 代码同步脚本
* [`../doc/INDEXEDDB-SHARED-API.md`](../../doc/INDEXEDDB-SHARED-API.md) —— 文件桥 IndexedDB 共享 API（其他项目复用）

## 3. 快速开始

### B 端

1. 双击 `server-B/setup.bat`（管理员），放行 TCP 8070 并后台启动。
2. 本机验证：`http://127.0.0.1:8070/api/info` 返回 `version: 2.0`。

### C 端（可选，但本轮新增）

1. 把整个 `server-C` 文件夹拷到第二台 Windows 电脑。
2. 双击 `server-C/setup-server-C.bat`（管理员），放行 TCP 8071 并启动。
3. 确认 B 能打开 `http://<C-IP>:8071/api/info`。

### A 端

1. 把整个 `client-A` 文件夹拷到平板，Chrome 打开 `index.html`。
2. 右上角齿轮：填 B 的 IP 和端口 8070，保存并连接。
3. 右上角设备按钮：
   * 在 B / 已添加的 C 之间切换；
   * 输入 C 的 IP、端口 8071、可选名称，点“连接并添加 C 端”。
   * 多台 C 端按连接顺序显示为“C 端 1”“C 端 2”……，只有一台时只叫“C 端”；
     自定义名称只作为设备面板备注。
4. 下载的文件保存在平板的 IndexedDB（“本机文件”），可离线使用。

> A 端更新后要**彻底关闭标签页再重开**（`file://` 缓存很激进）。
> B/C 更新后必须**重启服务**。

## 4. 本轮需求对照

| 需求 | 实现 |
|---|---|
| A 远程让 B 本机打开文件（txt/pyw/exe/文件夹，等同双击） | `POST /api/open` → `os.startfile()`；A 行菜单“在 B 上打开” |
| 新增 C 端，经 B 间接连接，A 不直连 C | B 的设备登记 `/api/c/*` + `ws://B/ws?device=<id>` WebSocket 代理 |
| A 输入 C 的 IP 连接 C | 设备面板填写 IP/端口 → B 探测 `/api/info` → 登记并自动切换 |
| B 转接 C 的端口给 A / 或在 B 上操作 | B 端逐字节转发 WS；也可由 B 直接执行传输 |
| 目录重组 | `abc/{client-A,server-B,server-C,tests,tools}` |
| B、C 文件互传，仍在 A 上操作 | A 选“复制到另一台电脑…” → B 后台 `/api/transfer`（流式/递归/可取消/可移动） |
| 在 C 本机打开文件 | C 端同样是 `/api/open` |
| 四端 UI 调整 | 顶栏设备徽标 + 设备面板 + 每台设备的“当前”/测试/移除 |
| 下载交叉 | 下载任务记录来源设备；切换设备不会改道；本机重名自动改名 |
| 剪贴板分 B/C | 剪贴板面板目标条；每台电脑独立缓存/轮询，互不串 |
| 鲁棒性 | C 不可达单独报错不拖垮 B；代理失败 502；传输重名不覆盖；原子写文件；坏 IndexedDB 键单条丢弃 |

### 2026-12 A 端体验迭代

| 需求 | 实现 |
|---|---|
| 多 C 端命名 | 按 B 端设备列表的连接时间（`added`）编号：“C 端 1/2…”，单台时“C 端”；已登记设备沿用旧 `added`。设备面板测试/移除改为行内反馈，不再依赖 `window.confirm` |
| 大 HTML 打开 | 设置里的最大打开限制边输入边保存；HTML 完整渲染，去掉固定 2MB 截断；HTML 仍归网页而非文本文档 |
| 排序 | 列表排序栏支持类型 / 时间 / 命名 + 正序 / 逆序；本机文件显示 `createdAt` 载入时间 |
| 滚动位置 | 列表按文件夹保留滚动位置，仅保留父级，退出子文件夹即丢弃；刷新/下载/导出后不跳顶；列表、文本编辑器、文本阅读器滚到底可把最后一项/行顶到顶部；文本区域字符行保持编辑区底色，无字符填充区纯黑 |
| 保存卡顿 | 保存不再整页刷新列表，只就地更新行信息；存储用量统计做防抖；并发保存合并 |
| 压缩/解压 | 本机 zip / 7z 文件可解压（默认当前目录，可选目标目录与密码），文件/文件夹可压缩为 zip 或 7z（同目录，可设密码）；使用内嵌 7-Zip WASM，按需加载 |

### 2026-12 后续迭代

| 需求 | 实现 |
|---|---|
| 音频播放 | mp3 / m4a 等音频按扩展名校正 Blob MIME；索引库写入时补全 MIME；媒体容器显式占满宽度（修复音频条被 Flex 压成 0 宽只剩灰底）；错误提示在预览窗内可见 |
| 压缩包预览 | 本机 zip / 7z 的预览界面提供“解压…”按钮，关闭预览并跳回列表解压操作条 |
| 多选批量 | 路径栏新增多选按钮；支持全选/取消；按来源批量导入/导出/移动到/压缩；批量压缩不套额外根目录 |
| A 端卡顿 | 行内操作条改为局部更新（单击行不再重建整个列表）；搜索防抖；设备文件大小回填按行索引；编辑器滚动不再每帧测量布局 |

### 2027-01 迭代

| 需求 | 实现 |
|---|---|
| 多选批量删除 | 多选操作条新增「删除」及就地确认；本机 IndexedDB 走 `DB.removeMany`（一次 readwrite 事务递归删除所选文件夹子树，根目录不可删）；B/C 走批量 `POST /api/delete`，沿用逐项结果并回传 `deleted / failed`，客户端按 100 项分块兼容旧服务 |
| 深层搜索 | 搜索从当前目录向下查找名称匹配的文件和文件夹；右上角设置新增「搜索最大深度」（`fb.searchDepth`，默认 3 层、范围 0–20，0 仅当前目录）。本机由 `DB.searchDeep` 一次扫描；B/C 新增 `GET /api/search?path=&q=&depth=`；旧服务自动退回递归 `/api/list`；设备路径用 `DevFS.list` 递归。结果按当前排序显示，并标注所在目录；上限 500 条防卡顿 |
| 客户端流畅度 | 列表行先在 DocumentFragment 中构建再一次性挂载，减少逐行触发布局；深层搜索/递归列表按文件夹让出事件循环，结果上限 500；服务端扫描上限 2000 个目录、深度最多 20，防止误搜整个磁盘 |
| 图片切换 | 「本机 / B / C / 设备路径」的图片预览在非全屏（非专注）模式左右两侧显示 `<` `>` 按钮，按当前列表排序及搜索过滤后的图片顺序切换，首尾禁用；全屏（`media-fs`）时自动隐藏按钮 |

## 5. 端口与文件

| 用途 | 位置 |
|---|---|
| B HTTP/WS | `0.0.0.0:8070` |
| C HTTP/WS | `0.0.0.0:8071` |
| B 日志 | `server-B/FileBridge-Server.log` |
| B 配置 | `server-B/FileBridge-server.json` |
| B 的 C 设备列表 | `server-B/FileBridge-devices.json` |
| C 日志/配置 | `server-C/` 下同名文件 |

## 6. 测试

```powershell
cd abc\tests
node test_*.js            # 纯 Node / DOM stub / 真实 wstransport
python test_hub.py        # 进程内 B+C：C 中继、open、B<->C 传输（19 项）
python test_conflict.py   # 需要已运行的 B（FB_PORT 可改）
python test_move.py       # 同上；含真实浏览器
python test_new_ui.py     # 需要 8070 上的 B；真实浏览器
python test_iteration_browser.py  # 无需 B：排序/滚动/文本背景/zip-7z 真实浏览器
```

本机已验证：Node 套件全绿、`test_hub.py` 18/18、`test_conflict.py` 19/19、
`test_move.py` 69/69、`test_new_ui.py` 37/37、`test_connect.py` 12/12、
`test_vscode.py` 17/17、`test_c_api.js` 18/18、`test_devices_browser.py` 16/16。

server-B 与 server-C 的 Python 代码必须一致；改完 B 端后运行：

```powershell
powershell -ExecutionPolicy Bypass -File abc\tools\sync-server-C.ps1
```

## 7. 安全

* 默认无鉴权，只应在可信局域网使用，不要直接映射公网。
* `allow_open` 允许远程在电脑上运行程序（exe 等），不需要时设为 `false`。
* `allow_delete` 可禁止远程删除。
* 剪贴板可能含敏感内容，不用时关闭自动读取。
