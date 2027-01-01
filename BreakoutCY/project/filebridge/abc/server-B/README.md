FileBridge 2.0 —— A / B / C 三端文件与剪贴板桥
================================================

一句话
------
平板 A 只连 B（用 WebSocket）；B 既是自己的文件服务，也把 A 的请求
转发给 C。A 上可以浏览/下载/上传 B 和 C 的文件、在 B 或 C 本机“打开”
文件、分别读写 B/C 的剪贴板，还可以让 B 直接把文件搬到 C（或反向）。

目录（部署时请按这个结构拷贝）
------------------------------
abc/
  client-A/     A 端：纯静态 HTML/CSS/JS，file:// 直接打开
  server-B/        B 端：本文件所在目录（服务 + 隧道 + C 中继 + 传输）
  server-C/        C 端：与 server-B 相同的服务，默认端口 8071、名字 C 端
  tests/       全部自动化测试与测试素材
  tools/       B → C 代码同步脚本

server-B 目录内容
-------------
FileBridge-Server.pyw      服务本体（仅 Python 标准库）
ws_tunnel.py               A <-> B 的 WebSocket 隧道
cproxy.py                  C 端设备登记 + B -> C 的 WebSocket 代理
transfer.py                B <-> C 的后台文件搬运
FileBridge-server.json     配置（首次运行自动生成）
FileBridge-devices.json    A 添加过的 C 端列表（自动生成）
FileBridge-Server.log      日志（自动滚动，超过 2MB 变 .log.1）
FileBridge-server.status.json  最近一次启动/停止状态
setup.bat                  放行 8070、开机自启、后台启动
Start-FileBridge.bat       手动启动
Stop-FileBridge.bat        停止
Remove-Autostart.bat       取消开机自启

功能
----
B / C 文件（同一套界面）
  * 浏览所有磁盘、主目录、桌面、下载、文档、图片。
  * 下载到 A 的 IndexedDB（分片保存，大文件不爆内存），断网可离线打开。
  * 从手机上传、新建文件夹/文件、重命名、移动、删除（批量有逐项结果）。
  * 文本在线编辑（UTF-8/GBK 自动识别，原子写回，单文件上限 4MB）。
  * 图片/音视频/PDF/Office 在线预览。
  * **在 B 或 C 本机打开文件**：服务端调用 Windows 的
    `os.startfile()`，效果等同在那台电脑上双击——
    txt 用关联程序打开、exe 直接运行、pyw 用 pythonw、文件夹打开资源管理器。
    由 `allow_open` 开关控制。

C 端（第二台电脑）
  * A 端在设备面板输入 C 的 IP 和端口（默认 8071），B 先探测
    `/api/info` 确认是 FileBridge，再登记到 `FileBridge-devices.json`。
  * A 端随后通过 `ws://B:8070/ws?device=<host:port>` 访问 C：B 与 C
    再建一条 WebSocket，把两边的字节原样对拷。A 不需要能访问 C。
  * 下载、上传、编辑、预览、在 C 上打开、C 的剪贴板，全部与 B 一致。
  * 设备列表里可“测试”（重新探测）、“移除”（只取消登记，不影响 C）。

B <-> C 文件传递
  * A 端对文件/文件夹选“复制到另一台电脑…”，选目标电脑和目标文件夹，
    勾选“传输后删除源文件”即为移动。
  * **由 B 端直接搬运**：B 读本机文件并流式 PUT 到 C，或从 C 流式 GET
    写回本机；字节不经过 A，大文件不占平板内存。
  * 后台任务：`POST /api/transfer` 立即返回 job id，A 轮询
    `/api/transfer/status`；可取消。文件夹递归、重名自动改成 `name (1).ext`。
  * 目标目录里同名的文件不会被覆盖。

剪贴板（按电脑分开）
  * B 的 Windows 剪贴板和每台 C 的剪贴板互相独立。
  * A 端剪贴板面板顶部有 B / C 切换条；读取、发送、自动轮询都只针对
    当前选中的那台电脑，不会把 B 的内容误发到 C。
  * 中文用 Unicode 剪贴板，不会乱码。

安装（B 端）
------------
1. 双击 setup.bat，允许管理员权限（用于添加防火墙规则）。
   只用 Python 标准库，不需要 pip。
2. 脚本放行 TCP 8070、加入开机自启并立即后台启动。
3. 记下脚本最后打印的局域网 IP。

安装（C 端）
------------
1. 把整个 server-C 文件夹拷到第二台 Windows 电脑。
2. 双击 setup-server-C.bat（建议管理员），放行 8071 并启动。
3. 在 A 端设备面板添加它的 IP:8071。
要求：B 能访问 C 的 8071；A 不需要能访问 C。

安装（A 端）
------------
1. 把 client-A 文件夹整体拷到平板。
2. 用 Chrome 打开 client-A/index.html。
3. 右上角齿轮填 B 端 IP 和端口 8070，保存并连接。
4. 右上角设备按钮可切换 B/C、添加 C。
5. 下载的文件进入“本机文件”，之后可完全离线打开、编辑。

配置（FileBridge-server.json）
------------------------------
{
  "listen_host": "0.0.0.0",
  "listen_port": 8070,
  "allow_delete": true,
  "allow_open": true,
  "device_name": "B 端",
  "role": "b"
}

* allow_delete=false：禁止远程删除。
* allow_open=false：禁止远程在本机打开文件/运行程序。
* device_name：服务自身报告的机器名；A 端界面统一显示为 B 端 / C 端。
  多台 C 端由 A 端按 `/api/c/list` 的连接（登记）顺序显示为“C 端 1”“C 端 2”……，
  只有一台时只叫“C 端”；添加时填写的自定义名称只在设备面板里作为备注。
* C 端列表 `/api/c/list` 按登记时间 `added` 顺序返回（旧 `FileBridge-devices.json`
  里已有的 `added` 会保留，所以升级后编号不会乱）。
* role：b 或 c，仅用于显示与默认值；两端接口完全相同。

HTTP API（B 与 C 都有，均带 CORS）
----------------------------------
GET  /api/info                        服务信息（含 device_name / features）
GET  /api/stat?path=...               单个文件/文件夹信息
GET  /api/list?path=C:\Users          列目录（返回 kind=dir/file）
GET  /api/search?path=<目录>&q=<关键词>&depth=<层>  深层文件名搜索（depth 0=当前目录，默认 3，最大 20；上限 2000 个目录/500 条结果）
GET  /api/download?path=...&inline=1  支持 Range/206
HEAD /api/download?path=...
PUT  /api/upload?path=<目录>&name=<文件名>&overwrite=1   原始字节流
POST /api/mkdir      {"path":"...","name":"..."}
POST /api/newfile    {"path":"...","name":"...","content":"..."}
POST /api/rename     {"path":"...","name":"..."}
POST /api/move       {"paths":[...],"to":"<目录>","name":"<可选>"}
POST /api/delete     {"paths":[...]}   批量删除（最多 2000 项；逐项 results，并返回 deleted/failed）
GET  /api/read?path=...
POST /api/write      {"path":"...","text":"..."}
GET  /api/clipboard
POST /api/clipboard  {"text":"..."}
POST /api/open       {"path":"..."}      在本机打开（等同双击）

B 端独有（C 端也有路由，但没有设备可管）
GET  /api/c/list
POST /api/c/add      {"host":"...","port":8071,"name":"..."}
POST /api/c/remove   {"id":"host:port"}
POST /api/c/ping     {"id":"host:port"}
POST /api/transfer   {"from":"b"|"c","fromId":"...","to":"b"|"c",
                      "toId":"...","paths":[...],"toDir":"...","move":false}
GET  /api/transfer/status?id=...
POST /api/transfer/cancel {"id":"..."}
GET  /ws?device=<host:port>           把这条 WebSocket 代理到 C

WebSocket 隧道协议（A -> B，或经 B -> C）
-----------------------------------------
  {"id":1,"method":"GET","path":"/api/list?path=..."}
  {"id":2,"method":"POST","path":"/api/mkdir","body":"<base64 JSON>",
   "headers":{"Content-Type":"application/json"}}
响应：
  {"id":1,"status":200,"headers":{...},"body":"<base64>"}
大响应：
  {"id":1,"status":200,"headers":{...},"binary":true,"length":N}
  <N 字节二进制帧...>
  {"id":1,"end":true}
* 大文件下载边读边发：B 端只保留 512KB 窗口，不把整个文件读进内存。
* 二进制帧没有 id，因此**同一连接同时只能有一个流式下载**；A 端每次
  下载独占一个请求（队列串行），C 端由 B 端另开 WebSocket 代理。

安全
----
* 默认监听 0.0.0.0 且无鉴权；只应在可信局域网使用。
* 获得访问权限的人可以读写/删除文件，甚至用 allow_open 在这台电脑上
  运行程序。不需要时把 allow_open 设为 false。
* `FileBridge-devices.json` 里的 C 端可被 B 主动连接；不要把 B 暴露到公网。
* 剪贴板可能包含密码等敏感内容，不用时关闭自动读取。

排错顺序
--------
1. B 端起了吗：本机访问 http://127.0.0.1:8070/api/info。
2. B 对局域网开放了吗：listen_host 是 0.0.0.0，防火墙放行 8070。
3. A 连的是 WebSocket 吗：A 只能用 ws://，不能用 fetch。
4. A 页面旧吗：file:// 缓存很激进，改完 A 要彻底关标签页重开。
5. B 代码旧吗：改完 B/C 必须重启服务。
6. C 连不上：先在 A 的设备面板点“测试”；再在 B 本机用浏览器打开
   `http://<C-IP>:8071/api/info`，确认 B 能访问 C。
7. 传输失败：确认目标文件夹存在、C 端 allow_delete 未禁用（移动时需要）。

常见问题
--------
* 8070 没起来：看 FileBridge-Server.log，确认 Python 已安装。
* 连接失败（404/无法访问）：确认服务已启动、IP/端口正确、防火墙放行；
  A 端以 file:// 打开时只能走 WebSocket，本版本已内置隧道。
* 下载大文件失败：多为手机内存/存储不足；现在按分片写入 IndexedDB。
* 中文乱码：文本读取自动尝试 UTF-8/GBK；剪贴板用 Unicode。
* 删除没反应：检查 allow_delete 是否为 false。
* “在电脑上打开”没反应：检查 allow_open；若系统没有该扩展名的关联程序，
  Windows 会弹出“选择应用”或返回错误，A 端会显示原因。

A 端 UI 交互
------------
* 单击行：选中并在该行下方展开操作栏；双击：打开/进入；长按：同操作栏。
* 重命名、删除、新建、冲突处理全部就地展开，不用浮层弹窗。
* 顶栏设备按钮：切换 B / C、添加 C、测试、移除。
* 文件行的“…”菜单：预览、在 <设备> 上打开、下载到本机、
  复制路径、复制到另一台电脑…、重命名、移动、删除。
* 剪贴板面板顶部：B / C 目标切换（各自独立缓存）。

测试
----
在 abc/tests 下：
  node test_*.js                      Node / DOM stub 与真实 wstransport
  python test_hub.py                  B + C 进程内端到端（C 中继/open/传输）
  python test_conflict.py             需要已运行的 B（FB_PORT 可改端口）
  python test_move.py                 需要已运行的 B；含真实浏览器部分
  python test_new_ui.py               需要 8070 上的 B；真实浏览器
  python test_connect.py              FB_HOST/FB_PORT 可改
说明：真实浏览器测试会调用本机 Edge/Chromium；没有浏览器时只跑非浏览器部分。

2.0 更新（本轮）
----------------
* 新增“在电脑上打开”：B/C 端 `POST /api/open`，服务端 os.startfile。
* 新增 C 端：A 输入 IP 添加，B 登记并向 C 做 WebSocket 代理；C 端接口与 B 相同。
* 新增 B <-> C 后台传输：流式、递归、重名不覆盖、可取消、可移动。
* 剪贴板按 B/C 分开：目标条 + 每台电脑独立缓存与轮询。
* 下载队列记录来源设备；A 切换设备不会把已排队的下载改到另一台。
* 目录重组为 abc/{client-A,server-B,server-C,tests,tools}；测试路径同步更新。
* 服务版本 2.0：/api/info 增加 role/device_name/features；/api/list 增加 kind；
  新增 /api/stat、/api/open、/api/c/*、/api/transfer*。
* 上传允许 0 字节文件（原来直接报错）。
* 每台设备的最后浏览目录分别记住（localStorage fb.remotePaths）。
