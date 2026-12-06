@echo off
setlocal
cd /d "%~dp0"
title Piano Post - server locale
set PORT=8080
set URL=http://localhost:%PORT%

rem Python deve funzionare davvero (il segnaposto del Microsoft Store non basta).
python --version >nul 2>nul
if errorlevel 1 (
  echo Python non trovato. Installalo da https://www.python.org/downloads/
  echo e spunta "Add python.exe to PATH" durante l'installazione.
  pause
  exit /b 1
)

rem La porta 8080 e' l'unica autorizzata su Google Cloud: con un'altra il login non funzionerebbe.
rem Se e' gia' in uso (di solito e' l'app gia' avviata) si apre solo il browser.
netstat -ano | findstr /R /C:":%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo Server gia' attivo su %URL% - apro il browser.
  echo Se non vedi l'app, un altro programma sta usando la porta %PORT%.
  start "" "%URL%"
  timeout /t 3 >nul
  exit /b 0
)

echo Piano Post in esecuzione su %URL%
echo Chiudi questa finestra per fermare l'app.
rem Il browser si apre dopo un secondo, quando il server e' gia' pronto.
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 1; Start-Process '%URL%'"
python -m http.server %PORT% --bind 127.0.0.1
if errorlevel 1 pause
