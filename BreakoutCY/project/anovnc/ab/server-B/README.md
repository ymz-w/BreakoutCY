AnoVNC  —  手机直连 Windows 桌面（noVNC + TightVNC）
========================================================

目录说明
--------
（A 端在 ../client-A/；本目录只放 B 端）
setup.bat              B 端：安装 websockify、配置防火墙、设置开机自启并启动服务
AnoVNC-Server.pyw      B 端：静默后台服务（pythonw，无黑框），6080 -> 5900
AnoVNC-server.json     可选配置（首次运行自动生成）
AnoVNC-Server.log      运行日志
Start-AnoVNC.bat       手动启动服务
Stop-AnoVNC.bat        停止服务

B 端安装（Windows 10）
---------------------
1. 安装 TightVNC（如果还没装）：https://www.tightvnc.com/download.php
   * 安装时设置 VNC 密码；
   * 在托盘图标里勾选 "Allow loopback connections"（允许本机回环连接）。
2. 双击 setup.bat，按提示允许管理员权限。
   脚本会：安装/更新 websockify、放行 TCP 6080、阻止外部直连 5900、
   把 AnoVNC-Server.pyw 加入当前用户开机自启，并立即在后台启动。
3. 记下脚本最后打印的局域网 IP。

A 端使用（安卓）
---------------
1. 把 ../client-A 文件夹整体拷到手机（例如 /sdcard/AnoVNC/client-A/）。
2. 用 Chrome 打开 client-A/index.html（file:// 直接打开，无需本地服务器）。
3. 点“填写 B 端地址”，或点左侧 ⚙ → 高级 → WebSocket：
     主机：B 端 IP（如 192.168.1.20）
     端口：6080
     路径：websockify
   关闭设置，点“连接”。VNC 密码由 noVNC 原生弹窗询问。
4. 右侧悬浮滚动条：
   * 拖动蓝色滑块 = 上下滚动远端画面（真正的 VNC 滚轮事件）；
   * 点轨道上/下半区，或点 ▲/▼ = 只滚动一格，不会连续滚动；
   * 拖动顶部三点区域 = 移动滚动条位置；
   * 点 × 收起，点屏幕右边缘的 ⇕ 展开；
   * 滚动只在按住/拖动时发送，松手立即停止；位置和收起状态保存在 localStorage。
5. 右侧 ⌨ 按钮打开屏幕键盘：
   * 拖动顶部三点区域 = 移动键盘；用 − / + 缩放；
   * Ctrl / Alt / Shift / Win 是粘滞键：点一下按下，再点一下松开；
     按任意普通键时会自动连同这些修饰键一起松开；
   * Fn 把数字行临时切换成 F1-F12（再点 Fn 也可取消）；
   * 关闭键盘会自动松开所有粘滞修饰键，避免远端一直按着 Ctrl。

多设备
------
websockify 支持多个手机同时连接同一个 TightVNC。noVNC 默认 shared=true，
多台设备看到同一桌面；如需各自独立桌面，需要多用户/多会话的 VNC 服务
（本项目按“共享一台 B 端桌面”设计）。

安全提示
--------
* 6080 是唯一对局域网开放的端口；5900 仅允许本机回环，且 setup.bat 会
  添加入站阻止规则，避免别人绕过 WebSocket 直连 VNC。
* 请务必给 TightVNC 设置密码；局域网内没有密码等于没有锁。
* 如果 B 端有多个网卡，请选择与手机同一 Wi-Fi 网段的那个 IP。

常见问题
--------
* 6080 没起来：看 AnoVNC-Server.log；确认 Python 已加入 PATH、websockify 已安装。
* 能连上但黑屏：TightVNC 必须在已登录的桌面会话中运行；无显示器的机器
  请保持自动登录，或使用 RDP/HDMI 诱骗器保持会话激活。
* 手机提示需要凭证：输入 TightVNC 的 VNC 密码（不是 Windows 登录密码）。
* 修改端口：编辑 AnoVNC-server.json 后重新运行 setup.bat，并同步修改 A 端端口。

技术说明
--------
* A 端基于 noVNC 1.7.0（MPL-2.0）源码改造；由于 file:// 不能加载 ES module，
  使用 esbuild 预打包为经典脚本，仍然保持 HTML/CSS/JS/图片多文件结构。
* 语言包以 app/locale/locales.js 全局字典加载，不发起 fetch，不拦截 fetch，
  file:// 下无 CORS 报错，中文界面生效。
* 图标为 noVNC 原始 SVG，已逐个校验 XML 并随文件一起加载；测试中 0 破图。
* 去除旧版自定义顶栏；主机/端口/密码全部回到 noVNC 原生侧边栏与原生密码框。
