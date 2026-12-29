@echo off
title TreeMapper
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get version 22 or newer from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist "node_modules\express" (
  echo First start: installing what TreeMapper needs...
  call npm ci --omit=dev
  if errorlevel 1 (
    echo The install failed. Check the internet connection and try again.
    pause
    exit /b 1
  )
)
echo Starting TreeMapper. Keep this window open; close it to stop (the tree goes back to WLED).
node server/index.js
pause
