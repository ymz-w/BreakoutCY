@echo off
chcp 65001 >nul
cd /d "%~dp0"
net session >nul 2>&1
if errorlevel 1 (
  echo [警告] 当前不是管理员：没有自动添加防火墙规则。
  echo        如果 B 端连不上本机，请手动放行 TCP 8071。
) else (
  netsh advfirewall firewall delete rule name="FileBridge-C-8071" >nul 2>&1
  netsh advfirewall firewall add rule name="FileBridge-C-8071" dir=in action=allow protocol=TCP localport=8071 profile=any >nul
  echo [成功] 已放行 TCP 8071。
)
start "" pythonw "%~dp0FileBridge-Server.pyw"
powershell -NoProfile -Command "for($i=0;$i -lt 10;$i++){ $c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8071);$ok=$true}catch{}finally{$c.Close()}; if($ok){break}; Start-Sleep -Seconds 1 }; if($ok){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 (
  echo [警告] 8071 端口没有就绪，最近日志：
  powershell -NoProfile -Command "if (Test-Path 'FileBridge-Server.log') { Get-Content 'FileBridge-Server.log' -Tail 30 }"
) else (
  echo [成功] FileBridge C 端已启动，监听 8071。
)
pause
