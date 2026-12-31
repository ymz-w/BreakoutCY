@echo off
chcp 65001 >nul
title 停止 WebHeadless 服务
cd /d "%~dp0"

rem ---------- 管理员权限（结束由管理员启动的服务） ----------
net session >nul 2>&1
if not "%errorlevel%"=="0" (
    echo 正在申请管理员权限，请在弹窗中点“是”...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

echo 正在停止 WebHeadless 后台服务...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*WebHeadless-Server.pyw*' }; if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host '已停止。' } else { Write-Host '没有正在运行的 WebHeadless 服务。' }"
echo.
pause
