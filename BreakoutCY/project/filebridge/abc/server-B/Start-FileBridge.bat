@echo off
chcp 65001 >nul
title 启动 FileBridge 服务
cd /d "%~dp0"

set "PYTHONW=pythonw.exe"
for /f "delims=" %%I in ('where pythonw.exe 2^>nul') do set "PYTHONW=%%I"
if not exist "%PYTHONW%" set "PYTHONW=pythonw.exe"

echo 正在启动 FileBridge 后台服务（无黑框）...
start "" "%PYTHONW%" "%~dp0FileBridge-Server.pyw" >nul 2>&1
timeout /t 2 /nobreak >nul

powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8070); exit 0}catch{exit 1}finally{$c.Close()}" >nul 2>&1
if errorlevel 1 (
    echo [警告] 8070 未就绪，请查看 FileBridge-Server.log。
) else (
    echo [成功] 服务已启动，监听 8070。
)
echo.
pause
