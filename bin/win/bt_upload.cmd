@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0bt_upload.ps1" %*
exit /b %ERRORLEVEL%
