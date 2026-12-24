@echo off
rem The sas command for cmd and PowerShell. It finds Studio from its own place, so the folder may move.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\Signals & Sorcery.exe" "%~dp0..\resources\app.asar\dist\cli\sas.js" %*
