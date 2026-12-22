@echo off
setlocal
cd /d "%~dp0"
echo Persian subtitle translation server
echo ===================================
REM Prefer Python 3.12: available wheels and existing installations on Windows.
py -3.12 -c "import sys" >nul 2>&1
if not errorlevel 1 (
  py -3.12 launch.py %*
  goto finished
)
py -3 -c "import sys" >nul 2>&1
if not errorlevel 1 (
  py -3 launch.py %*
  goto finished
)
python -c "import sys" >nul 2>&1
if not errorlevel 1 (
  python launch.py %*
  goto finished
)
echo Python was not found. Install Python 3.12 from python.org and retry.
:finished
pause
