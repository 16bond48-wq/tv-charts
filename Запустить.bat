@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto nonode
start "" wscript.exe "%~dp0фон.vbs"
exit /b 0

:nonode
echo.
echo   [!] Node.js не найден.
echo       Установите его с https://nodejs.org и запустите файл заново.
echo.
pause
exit /b 1
