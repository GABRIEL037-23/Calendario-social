@echo off
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python non trovato. Installalo da https://www.python.org/downloads/
  echo e spunta "Add python.exe to PATH" durante l'installazione.
  pause
  exit /b 1
)
echo Piano Post in esecuzione su http://localhost:8080
echo Chiudi questa finestra per fermare l'app.
start "" http://localhost:8080
python -m http.server 8080 --bind 127.0.0.1
if errorlevel 1 pause
