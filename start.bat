@echo off
chcp 65001 >nul
echo Запуск сайта OrbitGPT и Telegram-бота...
start "OrbitGPT Telegram Bot" powershell -NoExit -NoProfile -ExecutionPolicy Bypass -File "%~dp0bot.ps1"
start "" "http://localhost:8080/"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" -Port 8080
pause
