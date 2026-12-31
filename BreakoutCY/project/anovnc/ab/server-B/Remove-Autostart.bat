@echo off
chcp 65001 >nul
title 注销 AnoVNC 开机自启
cd /d "%~dp0"

reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v AnoVNC /f >nul 2>&1
if errorlevel 1 (
    echo 未找到 AnoVNC 的开机自启项。
) else (
    echo 已注销 AnoVNC 的开机自启。
)
echo.
pause
