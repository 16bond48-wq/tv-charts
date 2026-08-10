@echo off
chcp 65001 >nul
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue; if ($c) { $c | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }; Write-Host '  Сервер остановлен.' } else { Write-Host '  Сервер не запущен.' }"
timeout /t 2 >nul
exit /b 0
