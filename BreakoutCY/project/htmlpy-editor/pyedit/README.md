# PyEdit · 网页版 Python 多文件编辑器（Skulpt）

> 多文件项目 + 文件桥共享存储 + **纯 JavaScript 的 Python 运行时（Skulpt 1.2.0）**。
> 纯静态、无后端、不联网；整个 `pyedit/` 文件夹拷到设备上，用 `file://` 打开 `index.html` 即可。
> UI 默认**深色**（GitHub Dark 语法配色，变量名保持白色），右上「⋯ → 浅色」可切浅色。

---

## 0. 这次修缮改了什么

| | 之前 | 现在 |
|---|---|---|
| Python 运行时 | Pyodide 0.26.4（CPython 3.12，wasm，约 12MB） | **Skulpt 1.2.0（纯 JS，约 1MB，秒开）** |
| 目标设备兼容性 | 平板（Android 9 / Chrome 80 WebView）加载失败 | 只要能执行本地 `<script>` 就能跑 |
| 配色 | 全局深色（Dracula 语法色） | **深色默认 + GitHub Dark 语法配色**（变量名白色），可一键切浅色（`localStorage: pyedit.theme`） |
| 环境自检 | 查 fetch / 动态 import / Pyodide | 查文件桥 + `<script>` + 运行时实测 |

多文件项目、文件桥存储、旧版迁移页这些结构不变。

### 0.1 本轮迭代（顶栏编辑快捷区 / 粘贴 / 高亮 / 超时）

| | 现在 |
|---|---|
| 顶栏快捷区 | 复用 old 版顶栏：`↶` 撤回、`Tab`、`+ - * / % < > = ! , : . ; # \ _ @ " '`、`() [] {}` 快捷键；后面还有中文速查、字体等原有入口不变 |
| 选中操作 | 选中代码时顶栏出现 old 版的操作条：`⇥+` 批量缩进、`⇤−` 撤回缩进、复制、剪切、删除 |
| 复制 / 粘贴 | 编辑器纯文本粘贴统一走 `replaceSelection`（统一 LF），避免 contenteditable 多行粘贴在行间多出空行；外部文本的正常空行保留 |
| 语法高亮 | `f"123{num}"`、`r"1\1"` 等字符串前缀（`f/r/b/u/rf/fr/br/rb`）按关键字色单独高亮；按 CodeMirror 词法 token 识别，注释 / 普通字符串里的 `f"..."` 不会误判；只扫视口附近，大文件不卡 |
| 疑似死循环检查 | 「⋯ → 死循环检查」可选 10 秒 / 30 秒（默认）/ 1 分钟 / 2 分钟 / 5 分钟 / 10 分钟 / 自定义 1–86400 秒 / **不限制**，选择存 `localStorage: pyedit.execLimit`；默认仍是 30 秒 |

> 「不限制」时 Skulpt 不插入超时检查，真正的死循环会卡住页面，只能刷新恢复；选择时会提示。

### 0.2 本轮迭代（状态栏 / 终端收起 / 设备粘贴 / 文件读写）

| | 现在 |
|---|---|
| 状态徽标 | 顶栏的「· 就绪 / · 运行中 / · 未保存」徽标移到下方**输出 / 终端面板的标题栏**；顶栏只留路径和编辑快捷区 |
| 终端彻底收起 | 点输出区 `▾` 折叠后**只保留标题栏**（状态、输出/终端标签、展开按钮），不再残留 84px 空白；分隔条同时隐藏 |
| 设备键盘粘贴 | 编辑器复制时用 CodeMirror 真实选区文本纠正原生 contenteditable 可能产生的双换行；粘贴优先走 `paste`，并补充 `beforeinput(insertFromPaste)` 兜底，避免行间多出空行 |
| 编辑器滚到底 | 最后一行可以滚到视口顶部（类似 scrollPastEnd）；下方填充区域没有实际行，因此**不显示行号** |
| `open()` 文件读写 | Skulpt 的 `open()` 接到项目虚拟文件系统：支持 `r / w / a / x` 及 `b`、`+` 组合；读项目里的文本文件、写/追加/修改后**执行结束自动写回 IndexedDB**（文件桥 `nodes`） |
| `os` 文件操作 | 提供可用的 `os`：`listdir / mkdir / remove / unlink / rmdir / rename / getcwd`，以及 `os.path.exists / isfile / isdir / join / dirname / basename / splitext / abspath` |
| 目录自动创建 | Python 写文件时缺失的父目录会自动在项目里建好；`os.mkdir / rmdir` 的结果也会同步到文件树 |

> 说明：Python 运行时仍只把**文本文件**放进虚拟文件系统；二进制文件请继续在文件桥里处理。
> 写回发生在一次运行 / 一段终端代码执行完之后；运行过程中文件树要等这次执行结束才刷新。

### 0.3 本轮迭代（终端布局 / 自动全屏 / os 根目录 / 粘贴与视口）

| | 现在 |
|---|---|
| 终端输入条 | 从面板底部移到**终端标题栏（输出/终端标签栏）正下方**，输入框与发送按钮紧接标题栏，日志区在其下方滚动；软键盘弹出时不再被底部输入条挡住 |
| 终端自动全屏 | 向上拖动分隔条到工作区顶部（或面板高度接近整个工作区）时**自动进入全屏**，与标题栏 `⤢` 是同一个 `output-full` 状态；退出后恢复拖动前的高度 |
| `os` 根目录 | Python 虚拟文件系统的 `/` 改为**文件桥 IndexedDB 根目录（本机文件）**：`os.listdir("/")` 能看到所有根目录，`os.getcwd()` 返回当前项目绝对路径（如 `/PyEditor/示例项目`），相对路径仍按当前项目解析，`..` 与绝对路径可访问共享库内其它项目/文件夹 |
| `open()` | 与 `os` 共用同一棵文件桥虚拟文件系统：相对路径仍在当前项目内；支持 `/绝对路径` 和 `../其它项目/...`（不能越出文件桥根目录）；文本文件改动在本次运行 / 终端代码结束时统一回写对应 IndexedDB 节点 |
| 原生键盘粘贴 | `paste` / `beforeinput(insertFromPaste)` 没有携带 `clipboardData` / `dataTransfer` 时，阻止 contenteditable 原生插入，改用 Clipboard API 读取纯文本后走统一的 `replaceSelection` 路径；保留正常空行、统一换行，不再出现行间空行。长按浏览器粘贴仍走同一路径 |
| 编辑视口抖动 | `scrollPastEnd` 的底部 padding 从每次按键同步重算改为下一帧按几何变化重算；`visualViewport` 滚动不再每次触发 `CodeMirror.refresh()`，改为可见高度真正变化后延迟刷新 |
| 中文速查 | 新增「open / os 与 IndexedDB（特殊处理）」分组：存储位置、根目录/当前目录、绝对路径与 `..`、模式、`os` 支持范围、回存时机、二进制与大文件限制、并发写入说明；同步修正旧的占位模块说明 |

> `os` / `open` 仍然只处理**文本文件**。二进制文件、以及单个超过 16MB 的文本文件只出现在 `os.listdir()` / `os.path.exists()` 的元信息里，不能用 Python `open()` 读写或 `os.rename()` 改名；请在文件桥里处理。文本快照在每次「运行」时读取整个文件桥；终端首次执行代码且尚未加载快照时也会读取。运行/终端代码期间外部页面写入不会进入本次快照。

**为什么放弃 Pyodide**：那台平板的 WebView 是 Chrome 80。Pyodide 0.26.4 跑不了，原因有两个（都在自检里有对应错误）：

1. `pyodide.asm.js` 里有 17 处 `||=` / `&&=` / `??=`（ES2021 逻辑赋值，Chrome 85+ 才支持）。
   Chrome 80 解析到就直接整份脚本作废 → `_createPyodideModule` 不存在 → `loadPyodide` 回退去
   `import()` 内核 → 在 `file://` 下被拦。这就是那句
   `Failed to fetch dynamically imported module: .../pyodide.asm.js`。
2. 更关键的是 wasm 本身：`pyodide.asm.wasm` 的类型段里有 **56 个 `externref` 函数签名**
   （WebAssembly 引用类型，Chrome 96+）。Chrome 80 连模块校验都过不去。
   所以就算把 JS 语法全部降级，wasm 仍然装不进来。

结论：这台设备上 Pyodide 没有可行路径，换回 old 版同源的 Skulpt。原来的 Pyodide 运行时
（`vendor/pyodide/`，约 29MB）已经删掉；备份在 `htmlpy-editor-old/vendor/pyodide/`，
以后要恢复可以直接拷回来。

---

## 1. 目录结构

```
pyedit/
├── index.html              编辑器主页面
├── migrate.html            old 版数据迁移页（只读旧库）
├── selftest.html           环境自检（在目标设备上先跑它）
├── css/app.css             深色 / 浅色主题（CSS 变量）+ 两套语法配色
├── js/
│   ├── core.js             纯逻辑：命名/路径/树/入口/MIME（Node 可测）
│   ├── store.js            文件桥共享库客户端（filebridge v1 / nodes）
│   ├── runtime.js          Skulpt 加载、项目文件 → 内存模块、运行、终端
│   ├── theme.js            深 / 浅色切换（localStorage: pyedit.theme）
│   ├── cheatsheet.js       中文速查数据
│   ├── app.js              界面控制器
│   ├── migrate.js          迁移页逻辑
│   ├── selftest.js         自检页逻辑
│   └── _probe.js           自检用的小文件
├── vendor/
│   ├── codemirror/         CodeMirror 5
│   └── skulpt/             skulpt.min.js + skulpt-stdlib.js（懒加载）
├── test/                   Node / Playwright 测试
├── build.py                资源检查 + 清理脚本
└── README.md
```

---

## 2. 存储模型（与文件桥共用，不污染）

严格按 [`doc/INDEXEDDB-SHARED-API.md`](../../../doc/INDEXEDDB-SHARED-API.md)：

- 数据库：`filebridge`，版本 **固定 1**（绝不升级）
- 表：`nodes`，主键 `id`，索引 `parent`
- 节点：`{ id, parent, name, type: 'folder'|'file', mime, size, blob, createdAt, updatedAt }`

编辑器只在文件桥「本机文件」根目录下建**一个**隔离目录：

```
root/
└── PyEditor/                 ← 本编辑器唯一入口
    ├── 示例项目/              ← 一个项目 = 一个文件夹
    │   ├── main.py
    │   └── tools.py
    ├── 另一个项目/
    │   ├── main.py
    │   └── pkg/              ← 支持多级子目录
    │       └── mod.py
    └── 旧版导入/              ← migrate.html 导入的 old 数据
```

- **项目元信息不写进共享库**：入口文件、打开的标签页、字号、布局、主题都存在 `localStorage`，
  键名以 `pyedit.` 开头。
- 不建自己的数据库、不加表、不 `clear()`、不 `deleteDatabase()`。
- 文件桥里能直接看到/预览/编辑/重命名/移动/删除这些文件；反过来，文件桥里放进 `PyEditor/`
  的文件，编辑器刷新后也能看到。

> 换项目不会复制文件；删除项目 = 递归删除该项目文件夹里的所有节点（有二次确认）。

---

## 3. 快速开始

1. 把整个 `pyedit/` 文件夹拷到目标设备（平板或 PC）。
2. 用浏览器打开 `pyedit/index.html`（`file://` 方式，**不要**用 http 打开，否则和文件桥不在同一个 IndexedDB 源）。
3. 首次打开会自动建 `PyEditor/示例项目`（`main.py` + `tools.py`）。
4. 点右上「▶ 运行」。首次会懒加载 Skulpt（约 1MB，1–3 秒），之后复用。

### 3.1 先跑一次 `selftest.html`

关键检测项只有两个：

| 检测项 | 含义 |
|---|---|
| `filebridge` 共享库 | 能否读写文件桥数据（编辑器存储全在这里） |
| 普通 `<script>` 加载本地文件 | 能否加载 `vendor/skulpt/*.js`（运行时的唯一通道） |

其余（XHR / fetch / 动态 import）只作参考 —— **Skulpt 不需要它们**，被拦也不影响使用。
最后点「加载运行时并运行测试」会真的跑一次 `print(6*7)` 和多文件 `import`。

### 3.2 运行时怎么加载

- 第一次运行/打开终端时，`runtime.js` 用普通 `<script>` 依次加载
  `vendor/skulpt/skulpt.min.js`、`vendor/skulpt/skulpt-stdlib.js`；
- 没有任何 fetch、XHR、动态 `import()`、wasm，所以 `file://` 限制对运行时无效；
- 整个编辑器离线可用，不需要 `http://` 服务。

---

## 4. 功能

- **多文件项目**：项目 / 多级目录 / 文件树 / 多标签页；新建、重命名、删除、下载、导入（可多选）。
- **入口文件**：任意 `.py` 可「设为入口」（默认按 `main.py` → `__main__.py` → `app.py` → 第一个 `.py` 推断）。
- **自动保存**：编辑后 650ms 写入 IndexedDB；切标签、运行、切项目、页面隐藏前都会补存。
- **运行**：把项目里的 `.py` 读进内存，以入口文件为 `__main__` 执行；同目录 `import tools`、
  子目录 `import pkg.mod`（`pkg/__init__.py`）都可以；每次运行都重新导入，改了代码立即生效。
- **终端（REPL）**：持久命名空间（变量跨行保留）、多行块（`def`/`if`/`for` 自动续行 `...`，
  和 Python 一样用**空行结束**）、表达式结果回显（`1+1` → `2`）、上下键历史、重置。
- **超时保护**：单次运行 / 终端执行默认 30 秒（Skulpt `execLimit`），死循环会报「执行超时」而不是卡死页面；
  「⋯ → 死循环检查」可改成其他时长或**不限制**（见 0.1）。
- **中文速查**：沿用 old 版词条，支持搜索。
- **深色 / 浅色**：默认深色，语法高亮用 GitHub Dark 那套（关键字红、函数紫、字符串浅蓝、
  普通变量名白色）；「⋯ → 浅色」可切浅色，选择记在 `localStorage`。
- **文件桥互通**：文件就是文件桥里的普通节点，别的项目/文件桥页面直接可读。
- **Python 文件操作**：项目里的文本文件可以用 `open()` 读写；用 `open(...,'w')`、`os.mkdir()`、
  `os.rename()` 等产生的改动会在运行 / 终端执行结束后写回 IndexedDB，文件树自动刷新。

---

## 5. 迁移 old 版数据

打开 `migrate.html`：

1. 只读扫描 old 版数据库 `py_editor`（表 `files`，字段 `{id, name, content, updatedAt, order}`）；
2. 列出文件名/大小/预览，可勾选；
3. 导入到 `PyEditor/旧版导入/`（项目名可改）：
   - 非法字符自动替换（`/ : * ? " < > |` → `_`）；
   - 同名同内容**跳过**；同名不同内容自动改名（`name (1).py`），不覆盖；
4. **旧库原样保留**，不删除、不修改、不清空；确认无误后可自行在文件桥里清理。

导入完成后可直接点「打开编辑器查看」，会自动定位到该项目。

---

## 6. 限制（务必知道）

Skulpt 是 **Python 3 子集**，不是 CPython：

- **语法**：不支持 `match` 语句、海象运算符 `:=`、部分新语法；常见语法（类、装饰器、生成器、
  f-string、推导式、异常处理）都支持。
- **标准库不完整**：`math` / `random` / `re` / `collections` / `itertools` / `datetime` / `string` /
  `unittest` 等可用；`json` / `functools` / `glob` 在 Skulpt 里是**占位模块**，
  `import` 时会抛 `NotImplementedError`；`typing` / `enum` / `dataclasses` 没有。
  `os` 由本编辑器替换为基于项目文件系统的实现（见 0.2），仅覆盖常用文件操作。
- **没有第三方库**：numpy、pandas、requests 等一概没有（离线、无 wasm）。
- **文件读写范围**：`open()` 与 `os` 读写文件桥共享库里的文本文件。相对路径以当前项目目录为当前目录；
  `/...` 从文件桥根目录开始，`../` 可访问库内其它项目但不能越过根目录。`encoding / errors / newline`
  参数会被接受但忽略（统一按 UTF-8 文本处理）。二进制文件、超过 16MB 的文本文件以及设备上的真实本机文件
  仍不能通过 Python 读写。写入会在本次运行 / 终端代码结束后统一落库。
- **没有超时之外的打断**：超时检查是唯一的保护（默认 30 秒，可改时长或关闭）；超时后点「重置」再改代码。
  设为「不限制」后真死循环会卡住页面，只能刷新。
- **运行时不即时回写**：Python 在虚拟环境里新建/修改的文件要等本次运行 / 终端代码执行结束才存回
  IndexedDB；执行中立刻回文件树看还看不到。
- **单个文件打开上限 2MB**（编辑器里）；更大的文件请在文件桥里处理。
- **必须同源**：编辑器与文件桥必须是同一设备、同一浏览器、同一用户配置下的 `file://` 页面；
  用 `http://` 打开会看不到文件桥数据。
- **不要升级 filebridge 版本**：那会让文件桥整个打不开（见共享 API 文档第 0 节）。

---

## 7. 构建 / 清理

```bash
python build.py                  # 检查 vendor/skulpt 资源 + 页面本地引用
python build.py --clean-pyodide  # 如果又放回了 Pyodide，用它删掉（当前已清理）
```

运行时是懒加载的；默认不需要任何构建步骤，`python build.py` 只是自检。

---

## 8. 测试

```bash
node test/core.test.js          # 纯逻辑（命名/路径/树/入口/大小）
python test/browser.e2e.py      # Playwright + 本机 Edge：file:// 建库、运行、自动保存
python test/browser.ui.py       # Playwright：项目/目录/重命名/删除/侧栏/速查/终端
python test/browser.migrate.py  # Playwright：迁移页（只读旧库、去重）
python test/browser.features.py # Playwright：顶栏快捷符号/缩进/粘贴/前缀高亮/超时设置
python test/browser.fs.py       # Playwright：open()/os 文件读写与 IndexedDB 写回
python test/browser.layout.py   # Playwright：状态徽标位置/终端彻底收起/滚到底行为
python test/browser.iteration.py # Playwright：终端输入条位置/拖到顶全屏/无 clipboardData 粘贴/os 根目录
```

Playwright 测试需要本机安装 Edge（`channel='msedge'`）。它们只是开发期验证，不影响交付物。

---

## 9. 与 old 版的差异

| | old 版 | PyEdit |
|---|---|---|
| 运行时 | Skulpt（纯 JS，Python 子集） | Skulpt 1.2.0（同源，同版本） |
| 组织 | 单文件单页面 | 多文件项目 + 多级目录 |
| 存储 | `py_editor` / `files` / `{id,name,content}` | 文件桥 `filebridge` / `nodes`，`PyEditor/<项目>/` |
| 运行 | 当前文件字符串 | 整个项目的 `.py` 进内存，入口文件作 `__main__`，支持跨文件 `import` |
| 入口 | 无 | 可设置入口文件 |
| 终端 | 每次重放全部历史 | 持久命名空间 + 表达式回显 |
| 超时 | 30 秒强制中断 | 默认 30 秒（Skulpt `execLimit`），可在「⋯ → 死循环检查」设置时长或不限制 |
| 部署 | 单个 HTML | 一个文件夹（约 1MB 运行时） |

---

## 10. 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| 打开空白 / 「无法打开本机文件库」 | 不是 `file://`，或浏览器禁止 IndexedDB；看 `selftest.html` |
| 首次运行/终端一直「加载运行时」 | 检查 `vendor/skulpt/` 两个文件是否拷全；看 `selftest.html` 的 `<script>` 一项 |
| `NotImplementedError: xxx is not yet implemented in Skulpt` | 该标准库模块在 Skulpt 里是占位（json/functools/glob），换个写法；`os` 已由 PyEdit 替换为 IndexedDB 文件操作实现 |
| `ImportError: No module named xxx` | 项目里没有这个 `.py`，或该模块 Skulpt 不支持（typing/enum/dataclasses…） |
| 终端里 `import` 项目模块失败 | 先「运行」一次让项目文件进内存，或在项目里执行；终端只认上一次运行的项目快照 |
| 死循环 / 卡住 | 默认 30 秒后会报「执行超时」；若把「⋯ → 死循环检查」设成了「不限制」则只能刷新页面；点终端「重置」可清空终端环境 |
| 看不到文件桥里的文件 | 不同源（http / 另一浏览器 / 无痕）；文件桥与编辑器都必须是同一 `file://` |
| 文件桥里列表没有刚写的文件 | IndexedDB 没有跨标签页事件；在文件桥里退出目录再进，或刷新 |
| 改了文件但运行还是旧代码 | 确认文件已保存（标签页圆点）；每次运行都会重新读项目文件 |
| 文件被外部删了 | 保存时会提示并关闭标签页；点「刷新文件」重载树 |
| 界面太暗 / 太亮 | 「⋯ → 浅色 / 深色」切换，选择会记住 |

---

### 附：为什么不做「Pyodide 兜底」

Pyodide 是更好的 Python（真 CPython 3.12 + 完整标准库），但它对浏览器有硬要求：

- JS 层用了 ES2021 逻辑赋值（Chrome 85+）；
- wasm 用了引用类型 `externref`（Chrome 96+）。

目标平板的系统 WebView 停在 Chrome 80，两条都过不去。内嵌 base64、换加载方式都只解决
「文件怎么读」，解决不了「引擎不支持这些 wasm 特性」。如果以后换到新设备（Chrome 96+），
可以再把运行时换成 Pyodide；原来的那份在 `htmlpy-editor-old/vendor/pyodide/`（备份），
拷回 `pyedit/vendor/pyodide/` 即可。
