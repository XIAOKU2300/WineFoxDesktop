@echo off
setlocal
set "WINEFOX_DATA_ROOT=%~dp0data"
set "WINE_FOX_LOG_DIR=%~dp0data\logs"
start "" /d "%~dp0." "%~dp0WineFox.exe"
