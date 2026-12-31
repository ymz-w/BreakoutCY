@echo off
chcp 65001 >nul
title 启动 WebHeadless 服务
cd /d "%~dp0"

set "PYTHONW=pythonw.exe"
for /f "delims=" %%I in ('where pythonw.exe 2^>nul') do set "PYTHONW=%%I"
if not exist "%PYTHONW%" set "PYTHONW=pythonw.exe"

echo 正在启动 WebHeadless 后台服务（无黑框）...
start "" "%PYTHONW%" "%~dp0WebHeadless-Server.pyw" >nul 2>&1

echo 正在等待无头浏览器启动...
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 60;$i++){ $c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8090);$ok=$true}catch{}finally{$c.Close()}; if($ok){break}; Start-Sleep -Seconds 1 }; if($ok){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 (
    echo [警告] 8090 未就绪，请查看 WebHeadless-Server.log。
) else (
    echo [成功] 服务已启动，监听 8090。
)
echo.
pause
