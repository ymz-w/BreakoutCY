@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 FileBridge C 端（端口 8071）...
start "" pythonw "%~dp0FileBridge-Server.pyw"
powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8071); exit 0}catch{exit 1}finally{$c.Close()}" >nul 2>&1
if errorlevel 1 (
  echo [警告] 8071 端口没有就绪，请查看 FileBridge-Server.log
) else (
  echo [成功] FileBridge C 端已在 8071 监听。
)
pause
