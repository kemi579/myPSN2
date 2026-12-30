@echo off
setlocal
title Activate an imported Freedom account
ssh.exe -t -o BatchMode=yes -o StrictHostKeyChecking=yes root@192.0.2.100 "bash /opt/freedom-v1/app/deploy/activate.sh"
if errorlevel 1 echo Freedom could not activate the profile.
pause
