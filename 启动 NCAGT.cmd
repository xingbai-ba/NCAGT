@echo off
setlocal
cd /d "%~dp0"
if not exist ".work" mkdir ".work"
set "TEMP=%CD%\.work"
set "TMP=%TEMP%"
set "npm_config_cache=%TEMP%\npm"
if not exist "node_modules\express\package.json" (
  call npm ci
  if errorlevel 1 goto failed
)
if not exist "dist\index.html" (
  call npm run build
  if errorlevel 1 goto failed
)
call npm start
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
