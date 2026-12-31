FileBridge —— C 端（第二台 Windows 电脑）
==========================================

它是什么
--------
C 端是一个和 B 端完全相同的 FileBridge 服务，只是默认端口是 8071、
名字是 C 端。平板 A 不直接连它：A 连 B，B 再用 WebSocket 把 A 的请求
转发到 C。所以 C 只需要能被 B 访问到，不需要被平板访问到。

目录内容
--------
FileBridge-Server.pyw    服务本体（与 server-B 完全相同，便于同步修复）
ws_tunnel.py             WebSocket 隧道
cproxy.py                B 端中继所需的库（C 端同样带上，保持文件一致）
transfer.py              B <-> C 文件传输库（同上）
FileBridge-server.json   配置：端口 8071、名称 C 端、role=c
setup-server-C.bat           放行防火墙 8071 并后台启动
Start-server-C.bat           手动后台启动
Stop-server-C.bat            按 server-C 路径停止

部署
----
1. 把整个 server-C 文件夹拷到第二台 Windows 电脑（任意目录）。
2. 双击 setup-server-C.bat（建议右键“以管理员身份运行”，用于放行 8071）。
3. 记下这台电脑的局域网 IP。
4. 回到 A 端：右上角设备按钮 → 填 C 端 IP、端口 8071 → “连接并添加 C 端”。
   B 端会先探测 C，成功后才登记；随后 A 端自动切到这台 C。

要求
----
* C 端电脑要装 Python 3（只用标准库，不需要 pip）。
* B 端必须能访问 C 端的 8071（同一局域网，或端口转发/虚拟局域网）。
* A 端只需要能访问 B 端，不需要能访问 C 端。

功能（与 B 端完全一致）
----------------------
* 浏览 C 的所有磁盘、下载/上传、新建/重命名/移动/删除；
* 在 C 上“打开文件”（os.startfile，等同双击：txt 用关联程序、exe 直接运行、
  pyw 用 pythonw、文件夹打开资源管理器）；
* C 的独立剪贴板（与 B 的剪贴板互不影响）；
* 作为 B <-> C 传输的目标或来源（由 B 端直接搬运）。

配置（FileBridge-server.json）
------------------------------
{
  "listen_host": "0.0.0.0",
  "listen_port": 8071,
  "allow_delete": true,
  "allow_open": true,
  "device_name": "C 端",
  "role": "c"
}

* allow_open=false 可禁止远程在本机打开文件。
* allow_delete=false 可禁止远程删除。
* 改端口后要重跑 setup-server-C.bat（或手动放行新端口），并在 A 端重新添加。

安全
----
* 默认无鉴权，只应在可信局域网使用，不要直接映射到公网。
* 能连上 B 的人可以通过 B 操作 C；不需要时在 A 的设备列表里“移除” C，
  或直接停掉 C 的服务。

日志
----
FileBridge-Server.log    运行日志（UTF-8）
FileBridge-server.status.json  最近一次启动/停止状态
FileBridge-devices.json  设备列表（C 端通常为空，仅保留以保持代码一致）
