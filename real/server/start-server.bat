@echo off
rem myPSN2 server - one-click launcher for the home PC.
rem The PS5 finds this server by itself on the LAN (title auto-discovery),
rem so no IP address needs to be typed anywhere on the console.
title myPSN2 server
cd /d %~dp0

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is required. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies ^(first run only^)...
  call npm install
  if errorlevel 1 (
    echo npm install failed. Check your internet connection and run this file again.
    pause
    exit /b 1
  )
)

echo.
echo myPSN2 is starting. Keep this window open while playing.
echo This PC on the network:
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -like '192.168.*' -and $_.PrefixOrigin -ne 'WellKnown' } | ForEach-Object { '  http://' + $_.IPAddress + ':9443/mypsn/' }"
echo.
echo On the PS5: open the "myPSN2 Sign In" app and log in - the server is
echo found automatically. Press Ctrl+C to stop.
echo.
echo Activation step ^(one time, external tool^): after sign-in, inject the
echo MangoScango ps5-account-tools ELF on the PS5, open http://^<PS5-IP^>:6769/
echo in a browser and activate the same user there.
echo This server makes it easy: after the console finds this PC, the exact
echo activator address appears at http://^<this-PC-IP^>:9443/freedom/health
echo field "activatorUrl".
echo.

node src/server.mjs
pause
