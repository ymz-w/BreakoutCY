# BreakoutCY

## 快速开始

针对一般用户的 [使用说明文件](./用户使用说明.txt)
对于有一点信息技术基础的用户/开发者, 可以自行阅读体系内的文档.
考虑连续本人获取更多未提及的信息.

## Vulnerability-to-Autonomy

本项目旨在利用cy学生机(本人得到的机型)的特性实现学生机一定的自主性, 具体包括:

 - 文件上传特性:
    班级资料准许`zip`的上传以及解压, 上传`html体系`并可以`file://`模式下使用, 包装在zip或者直接上传的文件夹内的html均可以内联`*.js`,`*.css`以及更多资源
    `html体系`指由 HTML/CSS/JS 组成的本地 Web 应用.

 - 局域网连接特性: 
     凡`192.168.40.xx`局域网IP, `html体系`均可以以`WebSocket`的形式进行访问. 而校内内网网段多为`192.168.40.xx`.

 - 浏览器使用特性:
    它是一个 Chrome 80 左右,以 `file://` 本地 HTML 为主要使用方式的旧内核浏览器环境
    协议基线是标准 opaque origin,非安全上下文,HTTP/fetch 受同源/CORS/混合内容限制,但 WebSocket 不受 CORS 约束,所以"页面内 WS 能通,HTTP 不能随便通"是符合标准的
    无地址栏, 不能随意输端口/导航, 只让本地打开 HTML, 更像 Android 定制壳/网络策略叠加, 不是浏览器标准能力缺失.
    localStorage和indexedDB被允许使用.

- 8021端口特性:
   上课锁屏只依赖本地局域网内的8021端口进行广播, 详见更多信息.

[更多特性的信息](./vulnerabilities.md)

本项目在 AI Agent 辅助下开发, 包括以下几个子项目:

1. anovnc:
    利用noVNC和tightVNC制作的"反控"班级大屏项目, 支持鼠标左右键及移动\滚轮\键盘.
    并包含一个限制版, 只可进行自主投屏.

2. filebridge:
   文件桥, 支持学生机连接到班级大屏幕进行文件传输, 以及读取本地文件, 使用indexedDB进行文件储存和编辑.

3. WebHeadless:
   无头浏览器, 连接局域网服务器实现网络浏览, 以及文件上传下载(文件桥indexedDB), 基本音频同步, cookie的保留删除, 剪贴板支持.

4. simlan:
   依靠lchzh3473开发的[Phigros模拟器](https://github.com/lchzh3473/sim-phi), 和[phira](https://phira.moe)的谱面合集, 实现的 Phigros 音游模拟器, 支持正常游玩, 支持通过ws连接局域网服务器得到phira曲谱进行下载, 谱面文件保存在文件桥indexedDB.

5. htmlpy-editor:
   python编辑器(Skulpt实现), 文件存储在文件桥indexedDB.

6. no8021:
   禁止本机与局域网中有相关服务器的8021端口进行通信, 实现禁止上课锁屏.

## 项目架构

为便于 AI Agent 迭代, 以及开发者阅读方便, 仓库下的主体BreakoutCY结构如下:

```txt
./BreakoutCY
├── AGENTS.md
├── README.md
├── doc (DIR)
│   ├── AB架构说明.md
│   └── INDEXEDDB-SHARED-API.md
├── packaging (DIR)   # 用于生成发布包
│   ├── README.md
│   ├── assets (DIR)
│   ├── build_client_server_release.py
│   ├── build_project_release.py
│   ├── build_termux_server_release.py
│   ├── framework.py
│   └── projects.json
└── project (DIR)    # 子项目目录
    ├── WebHeadless (DIR)
    ├── anovnc (DIR)
    ├── filebridge (DIR)
    ├── htmlpy-editor (DIR)
    ├── no8021 (DIR)
    └── simlan (DIR)
```

此外在`./`有:
- README.md 本文件
- [用户使用说明.txt](./用户使用说明.txt)
- [vulnerabilities.md](./vulnerabilities.md)
- [ABCD-info.md](./ABCD-info.md)
- [MIT LICENSE](./LICENSE)

## 开发与运行环境

本项目的构建与发布脚本使用 Python; 部分服务端/工具链使用 Node.js;部分子项目提供 Termux 下的 `*.sh` 脚本与使用说明.

---

## 合规与免责声明

- 本项目仅供学习,技术研究与授权范围内的交流使用.
- 禁止用于违反校规校纪,干扰教学秩序,侵犯他人隐私或设备权益的用途.
- `anovnc` 仅可用于你拥有管理权限或已获明确授权的大屏设备;`no8021` 仅用于研究网络协议与锁屏机制,使用前请确认学校相关规定.
- 本项目不包含 Phigros 游戏本体,Phira 谱面等受版权保护的资源,相关资源请遵守原项目许可证与版权要求.
- 受地区,时间,机型与内核版本等因素限制, 无法保证兼容所有 CY 学生机; 维护状态为不定期更新.
- 使用本项目所产生的一切后果由使用者自行承担.

## 许可证与声明

除另有说明外,本项目原创代码与文档采用 **MIT License**,完整文本见根目录 [`LICENSE`](./LICENSE).

---

## 致谢

本项目的实现离不开以下开源项目,工具与社区的工作:

- [noVNC](https://github.com/novnc/noVNC):为 `anovnc` 提供远程画面显示与交互基础.
- [TightVNC](https://www.tightvnc.com/): 为 `anovnc` 提供 VNC 服务端支持.
- [Skulpt](https://skulpt.org/): 为 `htmlpy-editor` 提供浏览器内 Python 运行能力.
- [sim-phi](https://github.com/lchzh3473/sim-phi): 为 `simlan` 提供 Phigros 模拟器基础,感谢作者 lchzh3473 及贡献者.
- [Phira](https://phira.moe): 为 `simlan` 提供谱面生态与相关工具支持.
- 所有在浏览器兼容性,WebSocket,IndexedDB,文件打包与发布脚本等方面提供思路的开源项目与社区文档.

同时感谢:

- 参与测试,反馈兼容性问题与使用建议的好友;
- 提供token资助的好友;
- 在 AI Agent 辅助开发,文档整理与发布流程中提供帮助的工具与项目;
- 所有关注本项目,提出 Issue 与改进建议的贡献者.
- 留下的关键特性的CY工作者.

本项目不包含 Phigros 游戏本体,Phira 谱面等受版权保护的资源;相关资源的使用应遵守原项目许可证与版权要求.内含的`GeoGebra.ggb` 默认文件及 GeoGebra 相关资源不纳入本项目 MIT 许可,使用时应遵守 GeoGebra 官方许可与商标政策.若致谢名单有遗漏,欢迎通过 Issue 或 PR 补充.

---

> 维护状态:不定期更新

`-w-`