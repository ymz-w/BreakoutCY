@echo off
chcp 65001 >nul
title 注销 FileBridge 开机自启
cd /d "%~dp0"

reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v FileBridge /f >nul 2>&1
if errorlevel 1 (
    echo 未找到 FileBridge 的开机自启项。
) else (
    echo 已注销 FileBridge 的开机自启。
)
echo.
pause
