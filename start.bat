@echo off
cd /d "%~dp0"
:loop
call npm start
echo.
echo Bot stopped - restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
