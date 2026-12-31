@echo off
chcp 65001 >nul
title AnoVNC B端环境安装
cd /d "%~dp0"
setlocal EnableExtensions EnableDelayedExpansion

echo ============================================================
echo   AnoVNC  B 端环境安装 / 更新
echo   目录: %~dp0
echo ============================================================
echo.

rem ---------- 管理员权限 ----------
net session >nul 2>&1
if not "%errorlevel%"=="0" (
    echo 正在申请管理员权限，请在弹窗中点“是”...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

rem ---------- Python ----------
set "PY=python"
python --version >nul 2>&1
if errorlevel 1 (
    py -3 --version >nul 2>&1
    if errorlevel 1 (
        echo [错误] 未找到 Python。
        echo 请先安装 Python 3.9+，安装时勾选 "Add Python to PATH"。
        echo 下载: https://www.python.org/downloads/windows/
        pause
        exit /b 1
    )
    set "PY=py -3"
)
set "PYTHONW=pythonw.exe"
for /f "delims=" %%I in ('where pythonw.exe 2^>nul') do (
    if not defined PYTHONW_FOUND set "PYTHONW=%%I" & set "PYTHONW_FOUND=1"
)
if not exist "%PYTHONW%" set "PYTHONW=pythonw.exe"

echo [1/4] 安装/更新 websockify ...
%PY% -m pip install --upgrade pip --disable-pip-version-check -q
%PY% -m pip install --upgrade websockify --disable-pip-version-check -q -i https://pypi.tuna.tsinghua.edu.cn/simple
if errorlevel 1 (
    echo     清华镜像失败，改用官方源重试...
    %PY% -m pip install --upgrade websockify --disable-pip-version-check
)
if errorlevel 1 (
    echo [错误] websockify 安装失败，请检查网络后重试。
    pause
    exit /b 1
)
echo     websockify 就绪。

echo.
echo [2/4] 配置 Windows 防火墙 ...
netsh advfirewall firewall delete rule name="AnoVNC-6080" >nul 2>&1
netsh advfirewall firewall add rule name="AnoVNC-6080" dir=in action=allow protocol=TCP localport=6080 profile=any >nul
netsh advfirewall firewall delete rule name="AnoVNC-Block-5900" >nul 2>&1
netsh advfirewall firewall add rule name="AnoVNC-Block-5900" dir=in action=block protocol=TCP localport=5900 profile=any >nul
echo     已放行 6080（WebSocket），并阻止外部直接访问 5900（VNC 原生端口）。

echo.
echo [3/4] 检查 TightVNC ...
set "TVNS="
if exist "%ProgramFiles%\TightVNC\tvnserver.exe" set "TVNS=%ProgramFiles%\TightVNC\tvnserver.exe"
if exist "%ProgramFiles(x86)%\TightVNC\tvnserver.exe" set "TVNS=%ProgramFiles(x86)%\TightVNC\tvnserver.exe"
powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',5900); exit 0}catch{exit 1}finally{$c.Close()}" >nul 2>&1
if errorlevel 1 (
    if defined TVNS (
        echo     检测到 TightVNC 未运行，正在尝试启动...
        start "" /min "!TVNS!" -start
        timeout /t 3 /nobreak >nul
    ) else (
        echo     [提示] 未检测到 TightVNC。
        echo     请安装 TightVNC 并设置 VNC 密码：
        echo     https://www.tightvnc.com/download.php
        echo     安装后在托盘图标中勾选 "Allow loopback connections"。
    )
) else (
    echo     TightVNC 正在监听 5900，正常。
)

echo.
echo [4/4] 安装开机自启并启动后台服务 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*AnoVNC-Server.pyw*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v AnoVNC /t REG_SZ /d "\"%PYTHONW%\" \"%~dp0AnoVNC-Server.pyw\"" /f >nul
if errorlevel 1 (
    echo     [警告] 开机自启注册失败，可手动把 AnoVNC-Server.pyw 的快捷方式放入启动文件夹。
) else (
    echo     已加入当前用户开机自启。
)

start "" "%PYTHONW%" "%~dp0AnoVNC-Server.pyw" >nul 2>&1
timeout /t 3 /nobreak >nul

powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',6080); exit 0}catch{exit 1}finally{$c.Close()}" >nul 2>&1
if errorlevel 1 (
    echo.
    echo [警告] 6080 端口没有就绪，最近日志：
    echo ------------------------------------------------------------
    powershell -NoProfile -Command "if (Test-Path 'AnoVNC-Server.log') { Get-Content 'AnoVNC-Server.log' -Tail 25 }"
    echo ------------------------------------------------------------
) else (
    echo.
    echo [成功] AnoVNC 后台服务已启动（无黑框），监听 6080。
)

echo.
echo ============================================================
echo   手机 A 端填写下面任一 IP，端口 6080：
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'Loopback|vEthernet|VMware|VirtualBox|WSL' } | ForEach-Object { '     ' + $_.IPAddress + '   (' + $_.InterfaceAlias + ')' }"
echo ============================================================
echo.
echo 提示：
echo   * 本窗口可以关闭，服务在后台继续运行。
echo   * 停止服务：双击 Stop-AnoVNC.bat
echo   * 日志文件：AnoVNC-Server.log
echo   * 配置端口：编辑 AnoVNC-server.json 后重新运行本脚本。
echo.
pause
endlocal
