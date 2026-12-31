# no8021/AGENTS.md

用 A 端网页控制 B 端是否允许某来源 IP 访问 8021 端口，底层是 Windows 静态 IPsec 策略。
项目说明见 [`README.md`](README.md)。

## 目录

```
ab/
  client-A/    A 端纯静态页面（index.html + css/js）
  server-B/    B 端 Python 服务、IPsec 封装、启动/测试脚本
README.md
no8021.bat / on8021.bat   原有手工脚本（保留，服务启动时会清理其遗留对象）
```

## 必须遵守

* 控制在 B 端 `8120` 端口的 WebSocket 上，被管控的是 `8021`；两者不要混用。
* 只操作 `Block_A_8021*` 命名空间内的 IPsec 对象，不碰其它策略；必须先加 filterlist
  /filter、再建 rule（顺序见 README 的踩坑记录）。
* 身份以 TCP 对端 IP 为准，不接受消息体自报 IP；只接受 `192.168.40.*` 来源。
* 启动时清理遗留策略、载入 `peers.json` 并全部置为放行；`peers.json` 只用于展示。
* 不要重新加入 `taskkill /im pythonw.exe` 或按进程名误杀；需要停止时按 `server.pid`
  精确结束。
* `start_b.bat` / 其它 bat 含中文，保持 **GBK + CRLF**；Python 文件用 UTF-8 无 BOM。
* `check_js.py` 的 A 端目录已改为 `ab/client-A`；移动 A 端后同步更新。
* 测试脚本保留；真实 IPsec 往返测试需要管理员权限。

## 测试

```powershell
cd ab\server-B
python selftest.py
python test_commands.py
python test_startup.py
python test_netsh_parse.py
python check_js.py
python test_live_ipsec.py      # 需要管理员
# 或双击 run_tests.bat
```

## 打包

两套打包输出：

* `packaging\client-server-release\client-A\no8021\`（A 端静态）、
  `packaging\client-server-release\server\no8021\`（server.pyw、ipsec.py、start_b.bat、
  两个手工 bat、peers.json、README；tests/诊断脚本不进入）；
* `packaging\project-release\no8021\{client-A,server-B}`（两个手工 bat 在项目根）。
