# 8021 访问开关（A 端 HTML + B 端 WebSocket 服务）

用 A 端（安卓平板 / Chrome）的一个本地网页，控制 **B 端（192.168.40.90）是否允许该 A 的 IP 访问 8021 端口**。
底层机制与 `no8021.bat` / `on8021.bat` 完全一致：**Windows 静态 IPsec 策略**（不是防火墙规则）。

---

## 1. 目录结构

```
no8021/
├── no8021.bat / on8021.bat    ← 原有的手工脚本（保留；服务启动时会清理它们留下的对象）
├── README.md                  ← 本文件
│
└── ab/
    ├── client-A/              ← A 端：纯静态，file:// 直接打开
│   ├── index.html
│   ├── css/app.css
│   └── js/
│       ├── wstransport.js     ← WebSocket 传输层（自动重连 / 请求配对 / 心跳）
│       ├── api.js             ← 业务接口（所有网络调用集中在此）
│       └── app.js             ← 界面逻辑
│
    └── server-B/              ← B 端：Python 服务
    ├── server.pyw             ← 主服务（双击即自动提权；无控制台窗口）
    ├── ws_tunnel.py           ← WebSocket 服务端（标准库实现，无第三方依赖）
    ├── ipsec.py               ← IPsec 策略控制（封装 netsh）
    ├── start_b.bat            ← 一键启动（自提权）
    ├── run_tests.bat          ← 一键跑全部自检
    ├── lan_probe.py           ← 局域网可达性探测（排查用）
    ├── check_admin_status.py  ← 查正在运行的 B 端有没有管理员权限
    ├── dump_netsh.py          ← 打印 netsh 真实输出（对格式 / 排查用，需管理员）
    ├── selftest.py            ← 协议 / 握手 / IP 校验自检
    ├── test_commands.py       ← 指令层测试（验证多 A、幂等、换 IP、回读校验）
    ├── test_startup.py        ← 启动清理 + A 端记录持久化测试
    ├── test_netsh_parse.py    ← netsh 输出解析测试（中英文 / 全角冒号）
    ├── test_live_ipsec.py     ← 真实 IPsec 往返测试（需管理员）
    ├── check_js.py            ← A 端静态检查（语法结构 / 平板兼容性）
    ├── server.log             ← 运行日志（运行时生成；UTF-8 带 BOM）
    ├── server.pid             ← 当前服务 PID（运行时生成，用于自行重启）
    └── peers.json             ← A 端记录（见过的设备 + 最后出现时间）
```

---

## 2. 快速开始

### 第一步：在 B 端启动服务

两种方式**都可以**，都会弹 UAC：

```
方式一：双击 ab\server-B\start_b.bat       （推荐，会显示启动日志）
方式二：双击 ab\server-B\server.pyw        （它会自己弹 UAC 重新拉起自己）
```

看到 `WebSocket 服务已就绪：ws://0.0.0.0:8120` 即成功。

> **关于提权**：`server.pyw` 启动时会检测自己是不是管理员，
> 不是的话就用 `ShellExecuteW("runas")` 把自己重新拉起一次。
> 所以你直接双击 `.pyw` 也能拿到管理员权限，不必非得用 bat。
> 若 UAC 弹窗被拒绝，服务仍会以普通权限启动，
> 此时 A 端能连上、能看状态，但「禁止/放行」会失败并明确提示。

> **本程序不会结束任何其他进程**。若 8120 已被占用，它只报告并退出，
> 绝不 `taskkill /im pythonw.exe`（那会误伤机器上别的 Python 程序）。

### 第二步：把 A 端页面拷到平板

把整个 **`ab/client-A/` 目录**原样拷到平板（例如 `/sdcard/8021/ab/client-A/`），用 Chrome 打开 `index.html`。

> ⚠ `file://` 页面缓存非常激进。**改完 A 端代码必须彻底关掉标签页重开**，普通刷新往往不够。

### 第三步：点按钮

页面顶部显示连接状态；中间大字显示「已禁止访问 / 放行中」；两个按钮就地展开确认条后生效。

---

## 3. 它是怎么工作的

```
┌─────────────────────────┐         ws://192.168.40.90:8120        ┌──────────────────────────┐
│  A 端 平板 Chrome       │ ────────────────────────────────────► │  B 端 192.168.40.90      │
│  file:///sdcard/no8021/ab/client-A/...   │ ◄──────────────────────────────────── │  server.pyw (pythonw)    │
│                         │        JSON 指令 / 状态应答            │         │                │
│  只有 ws:// 这条通道可用 │                                       │         ▼                │
└─────────────────────────┘                                       │  ipsec.py → netsh ipsec  │
                                                                  │  给「该 A 的 IP」增删    │
                                                                  │  专属 filterlist + rule  │
                                                                  └──────────────────────────┘
```

### 为什么只有 WebSocket

A 端是 `file://` + 私有 IP 的组合，Chrome 会拦掉 `fetch` / `XHR` / `<img>` 打到私有 IP 的请求
（**请求根本不发出**，页面只看到笼统错误）。`ws://` 握手不做 CORS 预检，是唯一可靠通道。
详见 [`doc/AB架构说明.md`](../../doc/AB架构说明.md) 第 2 节。

### 指令协议

A → B（JSON 文本帧，`id` 用于配对）：

| 指令 | 含义 |
|---|---|
| `{"id":1,"cmd":"hello"}` | 打招呼 + 回报状态 |
| `{"id":2,"cmd":"status"}` | 查询当前禁止/放行状态 |
| `{"id":3,"cmd":"block"}` | 禁止**本机 IP** 访问 B 的 8021 |
| `{"id":4,"cmd":"unblock"}` | 放行本机 IP |
| `{"id":5,"cmd":"list"}` | 列出所有已知 A 端及其状态 |

B → A 统一应答：`{"id":N,"ok":true,...}` 或 `{"id":N,"ok":false,"error":"中文原因"}`。

---

## 4. 四个关键设计点（对应你提的需求）

### ① 端口用 8120，不用 8021

8021 是**被管控的目标端口**，8120 是**控制通道**，两者分开，互不干扰。

### ② A 端可能有多个、且会换 IP —— 怎么在系统里区分？

**每个 A 端 IP 独占一组按名字可识别的对象，所有 A 共用同一个策略和阻断动作：**

```
策略  Block_A_8021_Policy
 ├── 动作  Block_A_8021_Action（block）
 ├── 规则  Block_A_8021_192.168.40.11_Rule
 │     └── 列表 Block_A_8021_192.168.40.11
 │           └── 筛选器 src=192.168.40.11 → dst=me, TCP 8021
 ├── 规则  Block_A_8021_192.168.40.12_Rule
 │     └── 列表 Block_A_8021_192.168.40.12
 │           └── 筛选器 src=192.168.40.12 → dst=me, TCP 8021
 └── …（每个被拦的 A 各占一组）
```

- **列表名和规则名里直接带 IP**，跑 `netsh ipsec static show filterlist all`
  一眼就能看出是哪个 A 被拦，排查时不用猜。
- **必须先加筛选器、再建规则**：netsh 在空列表上建规则会报
  `ERR IPsec[05022] : 在 FilterList 中没有名为 '...' 的筛选器`，
  而且退出码仍是 0。上一版先建规则后加筛选器，所以第一次「禁止访问」必然失败。
- 放行某个 A 时按名字删掉它自己的 rule + filterlist，不影响其他 A；
  筛选器匹配条件不需要再拼一遍。
- **身份只认 TCP 对端 IP**，绝不采信消息体里自报的 IP（防止伪造）。
- A 端换 IP 后，B 端把它当成**新的来源地址**（默认放行），旧 IP 的规则仍在。
- 只接受 `192.168.40.*` 网段来源，其余一律拒绝。

**需要记到 JSON 文件吗？** 分两件事看：

| 内容 | 权威存储 | 说明 |
|---|---|---|
| **谁被拦着**（黑名单本身） | **IPsec 策略**（系统里） | 不写 JSON。系统策略才是真正生效的东西，写两份必然不一致 |
| **见过哪些 A 端**（设备清单） | `ab\server-B\peers.json` | 记录 IP / 最后出现时间 / 备注，纯展示用 |

`peers.json` 只用来在界面上列出历史设备，**不参与拦截判断**。
每次动作后都会重新从系统回读真实状态（`sync_from_system`），
以系统为准，避免内存与实际策略脱节。

### ③ B 端启动时清除遗留阻拦规则 —— 启动即「全部放行」

启动顺序严格是：

```
1. purge_leftovers()   → 删掉整套 IPsec 策略（等价于跑一遍 on8021.bat）
2. load_peers()        → 读回 peers.json 里的历史设备清单
3. friends_reset()     → 把所有设备状态强制置为「放行」并落盘
4. 开始监听 8120       → 等待任何 A 端来连接
```

所以**每次启动都是确定的干净状态：黑名单为空，谁都能连**，
不残留上次的阻拦规则，也不残留上次的「已拦」标记。
只动 `Block_A_8021*` 命名空间内的对象，**不碰系统里其他策略**。

> 这一步**尽力而为**：若没有管理员权限，清理会失败，
> 服务仍会启动，并把失败原因如实通过 `status` 告诉 A 端（而不是假装成功）。

### ⑤ 不结束其他进程

早期版本的 `start_b.bat` 会 `taskkill /f /pid` 掉占用 8120 的进程 —— **已移除**。
现在如果 8120 被占用，程序**只报告并退出**，由你自己决定是否结束那个进程。

原因：`pythonw.exe` 是通用名字，机器上可能有完全无关的 Python 程序在跑，
批量结束或误杀都会造成难以察觉的损失。当前服务把自己的 PID 写在 `ab\server-B\server.pid`，
要重启时按那个 PID 精确结束即可。

### ④ 用 IPsec，不用防火墙规则

全部通过 `netsh ipsec static` 完成，与 `no8021.bat` 同机制。
对应关系：

| 操作 | 等价 bat 命令 |
|---|---|
| 禁止某 A | `no8021.bat`（旧版共享列表；服务启动会清理） |
| 放行某 A | 删掉 `Block_A_8021_<该 IP>` 列表与同名 `_Rule` |
| 放行全部 | `on8021.bat` / 服务启动清理 |

---

## 5. 自检与排查

### 跑自检（不需要管理员权限）

```
双击 ab\server-B\run_tests.bat
```

当前全部通过：
协议 27 + 指令层 34 + 启动与记录 35 + netsh 解析 33 + A 端静态 13 = **142 项**。

另有一个**需要管理员权限**的真实 IPsec 往返测试：

```
python ab\server-B\test_live_ipsec.py
```

它会真的执行 拦住 → 回读 → 放行 → 回读 → 清理，用一个现实中不存在的
测试地址（`192.168.40.222`），跑完确保清理干净。

### 连不上时，按这个顺序查

1. **B 端服务起了吗？** → 看 `ab\server-B\server.log` 末尾；或跑 `python ab\server-B\lan_probe.py`
2. **是管理员起的吗？** → `python ab\server-B\check_admin_status.py`
   （会直接问服务进程「你自己是不是管理员」，比看进程可靠）
3. **端口在听吗？** → `netstat -ano | findstr :8120` 应看到 `0.0.0.0:8120 LISTENING`
4. **A 端连的是 ws:// 吗？** → 页面地址栏的输入框里应是 `192.168.40.90`
5. **A 端页面是不是旧的？** → **彻底关标签页重开**，普通刷新不够
6. **B 端代码改了没重启？** → 改完 B 端必须重启服务

### 关掉服务

**按 PID 精确结束，不要用 `/im pythonw.exe`**：

```cmd
type ab\server-B\server.pid
taskkill /f /pid <上面显示的PID>
```

（结束服务需要管理员权限。）

### 手工验尸（确认 IPsec 到底加了什么）

```cmd
netsh ipsec static show filterlist all level=verbose
netsh ipsec static show policy name=Block_A_8021_Policy
```

`show filterlist all` 里，名字形如 `Block_A_8021_192.168.40.11` 的就是被拦的 A；
规则名则多一个 `_Rule` 后缀。

---

## 6. 一键回滚（恢复没有任何阻拦规则的状态）

等价于手工跑一遍 `on8021.bat`。新版每个 IP 一个列表，下面把 `.11` 换成实际被拦的 IP
（有几个就删几个；旧版共享列表 `Block_A_8021` 也一并删掉）：

```cmd
netsh ipsec static set policy name=Block_A_8021_Policy assign=n
netsh ipsec static delete policy name=Block_A_8021_Policy
netsh ipsec static delete filteraction name=Block_A_8021_Action
netsh ipsec static delete filterlist name=Block_A_8021
netsh ipsec static delete filterlist name=Block_A_8021_192.168.40.11
```

---

## 7. 已知限制

- **IPsec 只拦 TCP**：过滤器限定 `protocol=TCP dstport=8021`，UDP 不受影响（与 bat 一致）。
- **策略存储是全局的**：同一台 B 上若还有别的程序在改 IPsec 静态策略，双方可能互相影响；
  本服务只操作自己的命名空间，且每次写操作前都会重建骨架。
- **手工 bat 与服务不要同时改策略**：`no8021.bat` 用的是旧版共享列表，
  服务启动时会把这类历史对象一起清掉；两者同时操作会出现状态不一致。
- **必须管理员**：这是 Windows 的硬性要求，无法绕过。双击 `server.pyw` 会自动弹 UAC。
- **`server.pyw` 的提权只尝试一次**：若 UAC 被拒，会以普通权限启动（用命令行参数
  `--elevated-attempt` 做标记防止无限自我重启）。
- **A 端现象只能靠用户描述**：F12 看不到 A 的请求，排查时要问「你看到的确切文字是什么」。
- **`file://` 页面缓存激进**：A 端改完必须彻底关标签页重开。

---

## 8. 踩过的坑（改动记录）

这些是实测踩到并修掉的问题，记下来避免重犯：

| 现象 | 原因 | 处理 |
|---|---|---|
| `start_b.bat` 报 `'Y' 不是内部或外部命令`、`'xit' 不是…`、满屏乱码 | 文件存成了 **UTF-8 + LF**；`cmd.exe` 既不认 UTF-8 也不认单独 LF，会把一行拆断 | 改为 **GBK + CRLF**（简体中文代码页 936） |
| 第二次 block 报 `ERR IPsec[05010] : 名为 'Block_A_8021' 的 FilterList 已经存在` | netsh 对「对象已存在」返回**非零退出码**，被当成失败 | 幂等调用加 `allow_exists=True` |
| 第一次「禁止访问」就报 `ERR IPsec[05022] : 在 FilterList 中没有名为 'Block_A_8021' 的筛选器` | 上一版先建 rule、后加 filter；netsh 不允许在空列表上建规则，且**退出码仍是 0** | 改为「动作/策略 → filterlist → filter → rule → assign」，并加真实 IPsec 往返测试 |
| 放行后仍显示「已禁止」/ 日志说「删除过滤器未生效」 | `delete filter` 只给 `filterlist+srcaddr`，netsh 要求完整匹配条件（dstaddr/protocol/dstport），缺参数只打印语法错误且退出码 0 | 不再按条件删 filter，改为按名字删整个 `Block_A_8021_<IP>` 列表 |
| 中文系统下读不到被拦 IP 列表，block 后总报「回读系统状态不符」 | 真机标签是 **`源 IP 地址`** / **`Source IP Address`**，旧解析只认 `SrcAddr` / `源地址` | `parse_src_ips()` 兼容真机四种写法，并新增 `parse_filterlists()` 按列表名分组 |
| 清理时把 `05074 / 05075`（对象不存在）误判成「需要管理员权限」 | 权限判断里用了泛化的 `策略存储` 关键字 | 改为精确匹配「不能打开策略存储」「拒绝访问」「需要提升」等措辞 |
| 重复 block 报 `ERR IPsec[05020] : …规则已经在策略 … 中存在` | 「已经在策略…中存在」不是连续的「已经存在」 | `_is_already_exists()` 增加「中存在」匹配 |
| 双击 `server.pyw` 后 UAC 点了「是」，服务却没起来 | `self_elevate()` 把 exe 也拼进了 ShellExecuteW 的 `lpParameters`；Python 把 `pythonw.exe` 当脚本，提权后静默退出 | 参数只传脚本 + 一次性标记；`test_startup.py` 增加参数检查 |
| 无法从普通权限结束已提权的服务 | 提权进程受保护，`Access is denied` | 属正常；用管理员按 `server.pid` 精确结束 |
| 提权后 `server.log` 变成乱码 | 日志是 UTF-8 无 BOM，中文记事本按 GBK 读 | 首次写入用 `utf-8-sig`（带 BOM） |
| A 端显示「name 'time' is not defined」 | `ipsec.py` 新增的 `touch()` 用了 `time.time()` 却漏了 `import time`；假后端覆盖了该方法，单测全绿但真机崩 | 补上 import；新增「直接测真实 `IpsecManager`」与「AST 检查漏 import」两类测试 |
| 日志里「清理完成」紧跟「清理失败」自相矛盾 | `purge_leftovers` 先走完全部步骤再抛权限异常 | 改为返回结构化结果 `{ok, permission, steps, error}`，调用方只报告一次 |
| PowerShell 写回的 `.py` 文件 Python 报 `invalid non-printable character U+FEFF` | `Set-Content -Encoding UTF8` 会加 BOM，Python 用 `encoding="utf-8"` 无法解析 | 改用 `[System.IO.File]::WriteAllText`；测试里加了全量 BOM 检查 |
