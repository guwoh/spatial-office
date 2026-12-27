@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Spatial Office] Node.js 22+ is required. Download from https://nodejs.org/
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 22 (
  echo [Spatial Office] Detected Node.js v%NODE_MAJOR%. Node.js 22+ is required (for built-in node:sqlite).
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [Spatial Office] Installing dependencies (first run)...
  call npm install
  if errorlevel 1 (
    echo [Spatial Office] npm install failed.
    pause
    exit /b 1
  )
)

if not exist "apps\engine\dist\main.js" (
  echo [Spatial Office] Building engine and dashboard...
  call npm run build
  if errorlevel 1 (
    echo [Spatial Office] Build failed.
    pause
    exit /b 1
  )
)

echo [Spatial Office] Opening http://127.0.0.1:47831 ...
start "" http://127.0.0.1:47831
call npm start
pause
