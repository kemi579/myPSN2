@echo off
setlocal
set "freedomUrl=https://server.example.invalid/freedom/"
if /i "%~1"=="local" set "freedomUrl=http://127.0.0.1:9443/freedom/"
for %%A in ("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" "%ProgramFiles%\Google\Chrome\Application\chrome.exe") do (
  if exist "%%~A" (
    start "" "%%~A" --app="%freedomUrl%"
    exit /b 0
  )
)
start "" "%freedomUrl%"
