@echo off
title WA Cloud Platform
color 0A

echo.
echo  ==========================================
echo   WA Cloud - WhatsApp Messaging Platform
echo  ==========================================
echo.

:: Check Node.js
node -v >nul 2>&1
IF %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Node.js is NOT installed!
    echo Please download from: https://nodejs.org
    echo.
    pause
    exit /b 1
)

echo [OK] Node.js version:
node -v
echo.


echo [INFO] Starting WA Cloud Platform...
echo.
echo  ==========================================
echo   Open browser: http://localhost:3000
echo   Login: superadmin / admin@123
echo   Press CTRL+C to stop the server
echo  ==========================================
echo.

node server.js

echo.
echo [INFO] Server stopped.
pause
