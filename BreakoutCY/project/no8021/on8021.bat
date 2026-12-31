@echo off
setlocal

echo Deleting Block_A_8021 rules...

netsh ipsec static set policy name=Block_A_8021_Policy assign=n
netsh ipsec static delete policy name=Block_A_8021_Policy
netsh ipsec static delete filteraction name=Block_A_8021_Action
netsh ipsec static delete filterlist name=Block_A_8021

echo.
echo Done.
pause