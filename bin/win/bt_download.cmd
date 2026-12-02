@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0bt_download.ps1" %*
exit /b %ERRORLEVEL%
