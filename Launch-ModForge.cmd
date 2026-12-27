@echo off
setlocal
cd /d "%~dp0"
if exist "%~dp0ModForge.exe" (
  start "" "%~dp0ModForge.exe"
  exit /b 0
)
echo ModForge.exe not built yet — launching local web fallback via Node...
start "" /b node src/server.mjs --port 4190
timeout /t 1 /nobreak >nul
start "" msedge --app="http://127.0.0.1:4190"
