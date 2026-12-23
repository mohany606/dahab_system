@echo off
setlocal
cd /d "%~dp0"

title FloCafe POS

:: Ensure Electron launches as a desktop app even if invoked from an Electron-based IDE/terminal
set "ELECTRON_RUN_AS_NODE="

set "FORCE_BUILD=0"
if /I "%~1"=="--build" set "FORCE_BUILD=1"

echo Cleaning ports 3001, 3002, 3003...
call npm run clean
if errorlevel 1 goto :error

if "%FORCE_BUILD%"=="1" goto :build
if not exist "frontend\out\index.html" goto :build
if not exist "dist\main\index.js" goto :build
goto :launch

:build
echo Building frontend...
call npm run build:frontend
if errorlevel 1 goto :error

echo Building backend...
call npm run build
if errorlevel 1 goto :error

:launch
echo Starting FloCafe...
call npm start
if errorlevel 1 goto :error
goto :eof

:error
echo.
echo FloCafe exited with an error (code %errorlevel%).
pause
exit /b %errorlevel%
