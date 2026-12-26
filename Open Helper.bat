@echo off
rem Opens the investment helper on this PC only, using the data already in site\data.
rem To refresh the data first, run:  python fetch_data.py   (takes about 20 minutes)
cd /d "%~dp0"
echo The helper is open at http://localhost:8790  Close this window to stop it.
set PAGE=
if exist site\start.html set PAGE=start.html
start "" http://localhost:8790/%PAGE%
python -m http.server 8790 --bind 127.0.0.1 --directory site
pause
