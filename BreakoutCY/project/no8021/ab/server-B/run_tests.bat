@echo off
rem 一键跑全部自检（不需要管理员权限）
rem 本文件为 GBK + CRLF 编码，与 start_b.bat 一致。
chcp 65001 >nul
setlocal
set "PYTHONIOENCODING=utf-8"
cd /d "%~dp0"

echo ==========================================================
echo  B 端自检套件
echo ==========================================================

python selftest.py
set "RC1=%errorlevel%"
echo.
python test_commands.py
set "RC2=%errorlevel%"
echo.
python test_startup.py
set "RC3=%errorlevel%"
echo.
python test_netsh_parse.py
set "RC4=%errorlevel%"
echo.
python check_js.py
set "RC5=%errorlevel%"

echo.
echo ==========================================================
echo  汇总： 协议=%RC1%  指令=%RC2%  启动与记录=%RC3%  netsh解析=%RC4%  A端静态=%RC5%
echo  （0 = 通过）
echo ==========================================================
echo.
echo 提示：IPsec 的真实生效需要管理员权限。
echo 用 start_b.bat 启动后，可再跑一次：
echo     python test_live_ipsec.py      （需管理员）
echo 它会做一次真实的「拦住 -^> 放行」往返并清理干净。
pause
