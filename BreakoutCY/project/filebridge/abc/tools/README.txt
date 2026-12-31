# 工具

## sync-server-C.ps1

server-B 和 server-C 运行的是**同一套 Python 代码**（只有 `FileBridge-server.json`
不同）。改完 B 端后运行它，把四个代码文件同步到 C 端并核对哈希：

```powershell
powershell -ExecutionPolicy Bypass -File .\sync-server-C.ps1
```

它会：

1. 把 `server-B\{FileBridge-Server.pyw, ws_tunnel.py, cproxy.py, transfer.py}`
   复制到 `server-C\`；
2. 打印每个文件的 SHA256，确认两边一致；
3. 不碰 `FileBridge-server.json`、日志、设备列表。

部署到真实 C 电脑时，重新拷贝整个 `server-C` 文件夹即可。
