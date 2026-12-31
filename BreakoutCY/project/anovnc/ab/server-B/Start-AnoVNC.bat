@echo off
chcp 65001 >nul
title 启动 AnoVNC 服务
cd /d "%~dp0"

set "PYTHONW=pythonw.exe"
for /f "delims=" %%I in ('where pythonw.exe 2^>nul') do set "PYTHONW=%%I"
if not exist "%PYTHONW%" set "PYTHONW=pythonw.exe"

echo 正在启动 AnoVNC 后台服务（无黑框）...
start "" "%PYTHONW%" "%~dp0AnoVNC-Server.pyw" >nul 2>&1
timeout /t 3 /nobreak >nul

powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',6080); exit 0}catch{exit 1}finally{$c.Close()}" >nul 2>&1
if errorlevel 1 (
    echo [警告] 6080 未就绪，请查看 AnoVNC-Server.log。
) else (
    echo [成功] 服务已启动，监听 6080。
)
echo.
pause
