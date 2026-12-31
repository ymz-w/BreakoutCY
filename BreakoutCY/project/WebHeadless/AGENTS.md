# WebHeadless/AGENTS.md

平板遥控无头浏览器（B 端 Windows 或 Android Termux）。项目说明见
[`README.md`](README.md)（含配置项、功能与测试清单）。

## 目录

```
ab/
  client-A/    A 端纯静态遥控页面（file://，经典脚本）
  server-B/    B 端：WebHeadless-Server.pyw、internal/ 页面、启动脚本、配置、
               setup-termux.sh（Android/Termux）
tests/         Playwright 测试（默认连 8090）
README.md
```

## 必须遵守

* A 端不使用 ES module，不引入 CDN；所有网络走 WebSocket 与 B 端 `/api/`。
* `client-A/js/db.js` 必须与文件桥的 IndexedDB 契约一致：库 `filebridge`、版本 1、表
  `nodes`。**不要改库名或版本**；只允许在节点上增加可选字段。
* 内部页（`server-B/internal/`）只调用同源 `/api/`，不要直接联网。
* 新版 A 端的主页/下载/资源/Cookie/源码由本地 `client-A/js/pages.js` 渲染；不要
  把它们重新改回“在 B 端开内部标签页再推流”。修改这些页面时保持经典脚本、
  不引入 ES module/CDN，并按旧平板 WebView 的 CSS 限制处理。
* B 端根路径旧主页已废弃。初始远端标签页和“关闭最后标签页”后的兜底页使用
  `about:blank`；A 端必须始终回落本地主页，不能让旧主页重新出现。
* 下载/上传/浏览器下载由 B 端队列管理，A 断线不应中止 B 端任务；注意保持
  `whDownloadId` 去重与临时文件清理逻辑。
* 下载任务按 A 设备 id 归属（WS 查询参数 `wh_device`）。关闭 A 端保存框不得发送
  `download-cancel`；只有用户明确点“取消下载”才取消。不要破坏任务列表/提示的
  设备隔离。
* 手动/资源/当前地址下载创建后，B 端必须立即开始，不等待 A 端保存位置；A 端只
  负责本地 IndexedDB 落盘。下载列表在 A 端 localStorage 有缓存，B 端记录丢失时
  只能标为“仅本机记录”，不能偷偷取消任务或清空历史。保存框未处理就退出时，
  下次连接应自动落盘到默认 download 文件夹（保留用户后续改选位置的能力）。
* UA 只切 UA/触摸，不切视口纵横比；A 端固定横屏，分辨率按设备设置。UA 切换必须
  应用到该 Session 的全部远程标签页，不能只重载当前页。
* 当前页音频是**有限支持**：只允许捕获页面 WebAudio 与同源媒体，不能偷偷绕过
  跨域限制或引入浏览器扩展/系统音频采集。设置默认关闭；A 本地页面必须暂停音频，
  回到远端页面再恢复；B 端切标签/导航/UA 重载后要重启当前活动页的采集。
* 音频只能走现有 WebSocket 的 0x04 二进制帧（WebM/Opus），A 端用 MSE 播放；
  不要引入 CDN、ES module 或新的 Python 运行时依赖，保持 Termux 可运行。
* B 端代码必须同时在 Windows（pythonw/Edge）与 Termux（系统 Chromium）下可导入、
  可启动；任何 `ctypes.windll` 或 Windows 路径必须放在平台判断里。
* 保留 Cookie 模式会写 `WebHeadless-cookies.json`（可能含登录凭据，按 A 设备 id
  分区），A 端也会在 localStorage 保存完整 Cookie 档案并在重连时回灌缺项；不要把
  Cookie/下载记录纳入源码或打包。`WebHeadless-downloads.json` 同理。
* 日志必须保持滚动限额（约 2MB × 3 个备份），并避免未消费的 asyncio/CDP 任务
  异常持续刷日志；不要把日志写回无限增长的单文件。
* B 端代码/配置改动后需要重启服务；A 端改动后彻底关闭标签页再打开（`file://` 缓存）。
* 测试与测试素材保留；移动目录后同步 `tests/*.py` 里的 `ROOT` / `INDEX` 路径。

## 运行与测试

B 端：Windows 在 `ab/server-B/` 下运行 `setup.bat`，或用
`pythonw WebHeadless-Server.pyw`；Termux 用 `bash setup-termux.sh` 只安装并校验
依赖（不自动启动服务器），之后用 `bash start-termux.sh` / `bash stop-termux.sh`
后台启停（启动申请 wake lock，服务端在端口绑定成功后写 `WebHeadless-server.pid`），
也可以前台运行 `python WebHeadless-Server.pyw`。
测试（需要 B 在 8090 运行；可用 `WH_PORT` 换端口）：

```powershell
cd tests
python test_ui.py
python test_interact.py
python test_fullscreen.py
python test_touch_multi.py
python test_file_transfer.py
python test_features.py
python test_downloads.py
python test_native_pages.py
python test_audio.py
python test_internal_pages.py   # 不需要 B 服务
```

## 打包

三套打包输出：

* `packaging\client-server-release\client-A\webheadless\`（A 端静态）、
  `packaging\client-server-release\server\WebHeadless\`（服务器，不含 tests）；
* `packaging\project-release\WebHeadless\{client-A,server-B}\`；
* `packaging\termux-server-release\WebHeadless\`（Termux 服务器：Python 服务、配置、
  requirements、setup-termux.sh、internal/；不含客户端、.bat、测试）。
