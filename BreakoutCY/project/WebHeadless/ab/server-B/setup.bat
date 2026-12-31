@echo off
chcp 65001 >nul
title WebHeadless B端环境安装
cd /d "%~dp0"
setlocal EnableExtensions EnableDelayedExpansion

echo ============================================================
echo   WebHeadless  B 端环境安装 / 更新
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

echo [1/4] 安装/更新 Python 依赖（playwright + websockets）...
%PY% -m pip install --upgrade pip --disable-pip-version-check -q
%PY% -m pip install --upgrade playwright websockets --disable-pip-version-check -q -i https://pypi.tuna.tsinghua.edu.cn/simple
if errorlevel 1 (
    echo     清华镜像失败，改用官方源重试...
    %PY% -m pip install --upgrade playwright websockets --disable-pip-version-check
)
if errorlevel 1 (
    echo [错误] Python 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
)
echo     依赖就绪。

rem ---------- 浏览器 ----------
echo.
echo [2/4] 准备无头浏览器 ...
set "EDGE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE=1"
if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE=1"
if defined EDGE (
    echo     检测到 Microsoft Edge，将直接使用 Edge 无头模式（无需额外下载）。
) else (
    echo     未检测到 Edge，正在下载 Playwright Chromium（约 150MB，仅首次）...
    %PY% -m playwright install chromium
    if errorlevel 1 (
        echo     [警告] Chromium 下载失败，请安装 Edge 或手动执行：
        echo            %PY% -m playwright install chromium
    )
)

rem ---------- 防火墙 ----------
echo.
echo [3/4] 配置 Windows 防火墙（放行 8090）...
netsh advfirewall firewall delete rule name="WebHeadless-8090" >nul 2>&1
netsh advfirewall firewall add rule name="WebHeadless-8090" dir=in action=allow protocol=TCP localport=8090 profile=any >nul
echo     已放行 TCP 8090。

rem ---------- 启动 ----------
echo.
echo [4/4] 安装开机自启并启动后台服务 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*WebHeadless-Server.pyw*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v WebHeadless /t REG_SZ /d "\"%PYTHONW%\" \"%~dp0WebHeadless-Server.pyw\"" /f >nul
if errorlevel 1 (
    echo     [警告] 开机自启注册失败，可手动把 WebHeadless-Server.pyw 快捷方式放入启动文件夹。
) else (
    echo     已加入当前用户开机自启。
)

start "" "%PYTHONW%" "%~dp0WebHeadless-Server.pyw" >nul 2>&1

echo     正在等待无头浏览器启动（首次可能需要 10-25 秒）...
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 60;$i++){ $c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',8090);$ok=$true}catch{}finally{$c.Close()}; if($ok){break}; Start-Sleep -Seconds 1 }; if($ok){exit 0}else{exit 1}" >nul 2>&1
if errorlevel 1 (
    echo.
    echo [警告] 8090 端口没有就绪，最近日志：
    echo ------------------------------------------------------------
    powershell -NoProfile -Command "if (Test-Path 'WebHeadless-Server.log') { Get-Content 'WebHeadless-Server.log' -Tail 30 }"
    echo ------------------------------------------------------------
    echo 提示：若提示浏览器启动失败，请确认已安装 Edge，或运行：
    echo       %PY% -m playwright install chromium
) else (
    echo.
    echo [成功] WebHeadless 后台服务已启动，监听 8090。
)

echo.
echo ============================================================
echo   手机 A 端填写下面任一 IP，端口 8090：
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'Loopback|vEthernet|VMware|VirtualBox|WSL' } | ForEach-Object { '     ' + $_.IPAddress + '   (' + $_.InterfaceAlias + ')' }"
echo ============================================================
echo.
echo 提示：
echo   * 本窗口可以关闭，服务在后台继续运行。
echo   * 停止服务：双击 Stop-WebHeadless.bat
echo   * 日志文件：WebHeadless-Server.log
echo   * 配置视口/主页/帧率：编辑 WebHeadless-server.json 后重新运行本脚本。
echo.
pause
endlocal
