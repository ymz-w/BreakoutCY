# simlan/AGENTS.md

sim-phi × Phira 的局域网 Fork：A 端离线游玩，B 端代理 Phira 上游。项目说明见
[`README.md`](README.md)；A 端细节见 [`ab/client-A/README.md`](ab/client-A/README.md)，
B 端接口见 [`ab/server-B/README.md`](ab/server-B/README.md)。

## 目录

```
ab/
  client-A/    A 端应用（index.html、dist/、css/、js/、build.py）
  server-B/    B 端代理：PhiraHub.pyw、配置、启动脚本、WebSocket 隧道测试
tests/         Playwright / Node 测试
README.md
```

## 必须遵守

* **IndexedDB 名称不可改**：本地曲库是 `sim-phi-phira`，旧迁移库是
  `sim-phi-phira-lan`；文件桥共享库是 `filebridge` v1。改这些字符串会破坏老数据。
* 曲谱文件写入文件桥时使用 `filebridge v1 / nodes` 与 `parts` 分片，不升级、不
  `clear()`、不删除其它节点。
* A 端不直接访问互联网；Phira 请求统一经 `js/app/lan.js` → B 端 `/api/*`。
* B 端只做代理，不落盘保存曲谱；`/api/file`、`/api/img` 保持域名白名单，防止任意代理。
* 默认端口 8765，CORS/PNA 头、`/api/health` 与预检行为不要随意改。
* B 端 `PhiraHub.pyw` / `ws_tunnel.py` 同时支持 Windows 与安卓 Termux：
  - 不要引入 Windows 专有依赖；调用 `ctypes.windll` 等必须先用 `sys.platform` 判断。
  - 启动脚本按系统分开：Windows 用 `.bat`，Termux 用 `setup-termux.sh` /
    `start-termux.sh` / `stop-termux.sh` / `status-termux.sh`；两套都保持可用。
  - Termux 脚本必须用 LF 换行、不带 BOM；依赖安装用 `pkg`，不要要求 root。
  - Termux 的 `setup-termux.sh` 只安装/校验依赖，不启动服务；后台启停由
    `start-termux.sh` / `stop-termux.sh` 负责（启动申请 wake lock，停止前核对 pid）。
* 曲谱去重身份：`js/app/util.js` 的 `chartIdentityKeys`（Phira ID / FileBridge 文件 id /
  zip 名去 ` (n)` 后缀）是同步去重的依据。改它时要同步检查
  `phira-ui.js` 的同步/修复逻辑与 `tests/test_iteration.py` 的去重测试，
  避免把同名但确实不同的曲谱误合并。
* `dist/index.html` 是单文件分发版，改 `index.html` / `css` / `js` 后要重建：

  ```powershell
  python ab\client-A\build.py --dist-only
  ```

  完整构建需要上游 `sim-phi`（`../sim-phi` 与 `phi-h5`），当前工作区通常只需
  `--dist-only`。
* 测试保留；移动目录后同步测试里的 `BASE` 与 `ab/client-A` 路径。

## 测试

```powershell
cd tests
python test_connect.py        # 需要 B 端运行
python test_dist.py
python test_delete_inline.py
python test_delete_modal.py
python test_fullscreen.py
python test_iteration.py
python test_skin.py
python test_skin_connect.py
python test_skin_noactx.py
python test_skin_race.py
```

B 端 WebSocket 自测在 `ab/server-B/`：`test_ws_tunnel.py`、`test_ws_e2e.js`、
`test_ws_jsclient.js`、`test_ws_covers.js`。

## 打包

三套打包输出：

* `packaging\client-server-release\client-A\simlan\`（A 端静态，不含 dist）、
  `packaging\client-server-release\server\simlan\`（服务器，不含 test_ws_* 等测试）；
* `packaging\project-release\simlan\{client-A,server-B}\`（client-A 含 dist）；
* `packaging\termux-server-release\simlan\`（PhiraHub、ws_tunnel、show_ip、配置、
  requirements 与 `*-termux.sh`；不含客户端、.bat、测试）。
