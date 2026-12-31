@echo off
setlocal

set "PREFIX=192.168.40."
set "PORT=8021"

set /p LASTOCT=Enter last octet of A IP (e.g. 11): 
set "REMOTE_IP=%PREFIX%%LASTOCT%"

echo.
echo Remote IP : %REMOTE_IP%
echo Local Port: %PORT%
echo.

netsh ipsec static add filterlist name=Block_A_8021
netsh ipsec static add filter filterlist=Block_A_8021 srcaddr=%REMOTE_IP% dstaddr=me protocol=TCP dstport=%PORT%
netsh ipsec static add filteraction name=Block_A_8021_Action action=block
netsh ipsec static add policy name=Block_A_8021_Policy
netsh ipsec static add rule name=Block_A_8021_Rule policy=Block_A_8021_Policy filterlist=Block_A_8021 filteraction=Block_A_8021_Action
netsh ipsec static set policy name=Block_A_8021_Policy assign=y

echo.
echo Done. Rule assigned.
pause