@echo off
chcp 65001 >nul
title FileBridge B端环境安装
cd /d "%~dp0"
setlocal EnableExtensions EnableDelayedExpansion

echo ============================================================
echo   FileBridge  B 端环境安装 / 更新
echo   目录: %~dp0
echo ============================================================
echo.

rem ---------- 管理员权限（防火墙需要） ----------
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

echo [1/3] FileBridge 只使用 Python 标准库，无需 pip 安装任何依赖。
%PY% -c "import ctypes,http.server,json" >nul 2>&1
if errorlevel 1 (
    echo [错误] Python 标准库不完整，请重新安装 Python。
    pause
    exit /b 1
)
echo     Python 就绪。

echo.
echo [2/3] 配置 Windows 防火墙（放行 8070）...
netsh advfirewall firewall delete rule name="FileBridge-8070" >nul 2>&1
netsh advfirewall firewall add rule name="FileBridge-8070" dir=in action=allow protocol=TCP localport=8070 profile=any >nul
echo     已放行 TCP 8070。

echo.
echo [3/3] 安装开机自启并启动后台服务 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*FileBridge-Server.pyw*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v FileBridge /t REG_SZ /d "\"%PYTHONW%\" \"%~dp0FileBridge-Server.pyw\"" /f >nul
if errorlevel 1 (
    echo     [警告] 开机自启注册失败，可手动把 FileBridge-Server.pyw 快捷方式放入启动文件夹。
) else (
    echo     已加入当前用户开机自启。
)

start "" "%PYTHONW%" "%~dp0FileBridge-Server.pyw" >nul 2>&1
timeout /t 3 /nobreak >nul

powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 10;$i++){ $c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8070);$ok=$true}catch{}finally{$c.Close()}; if($ok){break}; Start-Sleep -Seconds 1 }; if($ok){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 (
    echo.
    echo [警告] 8070 端口没有就绪，最近日志：
    echo ------------------------------------------------------------
    powershell -NoProfile -Command "if (Test-Path 'FileBridge-Server.log') { Get-Content 'FileBridge-Server.log' -Tail 30 }"
    echo ------------------------------------------------------------
) else (
    echo.
    echo [成功] FileBridge 后台服务已启动，监听 8070。
)

echo.
echo ============================================================
echo   手机 A 端填写下面任一 IP，端口 8070：
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'Loopback|vEthernet|VMware|VirtualBox|WSL' } | ForEach-Object { '     ' + $_.IPAddress + '   (' + $_.InterfaceAlias + ')' }"
echo ============================================================
echo.
echo 提示：
echo   * 本窗口可以关闭，服务在后台继续运行。
echo   * 停止服务：双击 Stop-FileBridge.bat
echo   * 日志文件：FileBridge-Server.log
echo   * 配置端口：编辑 FileBridge-server.json 后重新运行本脚本。
echo.
pause
endlocal
