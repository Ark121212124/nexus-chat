@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo =====================================
echo          NEXUS - Lightweight Chat
echo =====================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js 20 или новее.
  pause
  exit /b 1
)

if not exist "node_modules\ws\package.json" (
  echo Устанавливаю зависимости...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo Не удалось установить зависимости. Проверьте подключение к интернету.
    pause
    exit /b 1
  )
)

echo.
echo NEXUS запускается. Откройте http://127.0.0.1:3000
echo Для текстового чата с ПК в одной сети узнайте IPv4 через ipconfig
echo и откройте на втором ПК http://IP-ЭТОГО-ПК:3000
echo Важно: для голосового чата с других ПК нужен HTTPS-адрес.
echo Для остановки нажмите Ctrl+C.
echo.
node server.js
pause
