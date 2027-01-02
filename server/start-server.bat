@echo off
rem myPSN2 server (MangoScango edition) - one-click launcher for the home PC.
rem Zero dependencies: only Node.js >= 22.5 is required.
title myPSN2 server
cd /d %~dp0

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is required. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

echo.
echo myPSN2 server is starting. Keep this window open while playing.
echo This PC on the network:
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -like '192.168.*' -and $_.PrefixOrigin -ne 'WellKnown' } | ForEach-Object { '  http://' + $_.IPAddress + ':9443/' }"
echo.
echo In the MangoScango fork panel on the PS5, set this server URL
echo ^(http://^<this-PC-IP^>:9443^) and your online ID, then use
echo Register on server / Use Freedom ID / Create room there.
echo Press Ctrl+C to stop.
echo.

node server.mjs
pause
