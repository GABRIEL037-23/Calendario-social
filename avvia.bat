@echo off
cd /d "%~dp0"
echo Piano Post in esecuzione su http://localhost:8080
echo Chiudi questa finestra per fermare l'app.
start "" http://localhost:8080
python -m http.server 8080 --bind 127.0.0.1
