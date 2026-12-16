@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install it and try again.
  pause
  exit /b 1
)
echo Local demo: http://127.0.0.1:8787
echo Keep this window open. No actual payments or payouts.
node server\index.mjs
pause
