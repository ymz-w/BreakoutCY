@echo off
rem ==========================================================================
rem  start_b.bat -- 以管理员身份启动 B 端服务
rem
rem  为什么必须管理员：IPsec 策略的增删（netsh ipsec static ...）需要提权。
rem  本脚本先自提权，再用 pythonw 后台启动 server.pyw（无控制台窗口）。
rem
rem  编码说明：本文件存为 GBK + CRLF。
rem    cmd.exe 不认 UTF-8，也不认单独的 LF 换行；
rem    存错会出现 "'Y' 不是内部或外部命令" 之类的乱码报错。
rem ==========================================================================
setlocal

set "HERE=%~dp0"
set "ENTRY=%HERE%server.pyw"

if not exist "%ENTRY%" (
    echo [ERROR] 找不到 %ENTRY%
    pause
    exit /b 1
)

rem ---- 判断是否已有管理员权限 -------------------------------------------
rem  net session 需要管理员才能成功，是判断提权的常用办法。
net session >nul 2>&1
if not errorlevel 1 goto :elevated

echo 正在请求管理员权限，请在弹窗中选「是」...
echo.

rem ---- 自提权 ------------------------------------------------------------
rem  经 VBScript 的 ShellExecute runas 提权，比用 PowerShell 拼引号可靠得多：
rem  PowerShell 那条路在路径含空格或中文时经常把参数拆错。
set "VBS=%TEMP%\dsh_elevate_%RANDOM%.vbs"
> "%VBS%" echo Set U = CreateObject("Shell.Application")
>>"%VBS%" echo U.ShellExecute "cmd.exe", "/c """"%~f0""""", "", "runas", 1

cscript //nologo "%VBS%" >nul 2>&1
if errorlevel 1 (
    rem cscript 不可用时退回 PowerShell
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','\"%~f0\"' -Verb RunAs" >nul 2>&1
)
del "%VBS%" >nul 2>&1

rem 提权后的新窗口会自己继续跑；本窗口使命完成，直接退出。
exit /b 0

rem ======================================================================
:elevated
echo [OK] 已获得管理员权限
echo 正在启动 B 端服务，日志见：
echo   %HERE%server.log
echo.

rem ---- 检查是否已有实例在跑 ----------------------------------------------
rem  刻意**不自动结束**任何进程：机器上可能还有别的 pythonw 在干别的事，
rem  一律 taskkill /im pythonw.exe 会误伤。这里只报告，由人决定。
netstat -ano | findstr /r /c:"LISTENING" | findstr /c:"0.0.0.0:8120 " >nul 2>&1
if not errorlevel 1 (
    echo.
    echo [提示] 8120 端口已被占用，可能已有一个 B 端在运行。
    echo        本次启动会自行放弃（单一实例保护）。
    echo        如需重启，请先确认并结束旧进程：
    netstat -ano ^| findstr /r /c:"LISTENING" ^| findstr /c:"0.0.0.0:8120 "
    echo.
    echo        按任意键继续尝试启动...
    pause >nul
)

rem ---- 找 pythonw 并启动 ------------------------------------------------
rem  用 where 探测而不是硬编码路径，硬编码在别人机器上必挂。
for /f "delims=" %%P in ('where pythonw.exe 2^>nul') do (
    echo 使用 %%P
    start "" /b "%%P" "%ENTRY%"
    goto :after_launch
)

where py.exe >nul 2>&1
if not errorlevel 1 (
    echo 使用 py.exe -3 -w
    start "" /b py.exe -3 -w "%ENTRY%"
    goto :after_launch
)

echo [ERROR] 找不到 pythonw.exe 或 py.exe
echo         请确认已安装 Python 3 并加入 PATH。
pause
exit /b 1

rem ======================================================================
:after_launch
echo 已发出启动命令，等待 3 秒后显示日志末尾...
timeout /t 3 /nobreak >nul
echo ---------------------------------------------------------------
if exist "%HERE%server.log" (
    powershell -NoProfile -Command "Get-Content -LiteralPath '%HERE%server.log' -Tail 15"
) else (
    echo [WARN] 还没有 server.log，服务可能没起来，请检查 Python 环境。
)
echo ---------------------------------------------------------------
echo 本机 IP 应为 192.168.40.90，A 端连 ws://192.168.40.90:8120
echo 关闭服务： 按 server.pid 里的 PID 结束（不要用 /im pythonw.exe，会误伤别的程序）
echo.
pause
