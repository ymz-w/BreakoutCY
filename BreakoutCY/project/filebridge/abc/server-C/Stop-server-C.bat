@echo off
chcp 65001 >nul
echo 正在停止 FileBridge C 端...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*server-C*FileBridge-Server.pyw*' }; if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Write-Host '已停止 C 端。' } else { Write-Host '没有正在运行的 C 端服务。' }"
pause
