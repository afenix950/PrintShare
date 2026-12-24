@echo off
rem PrintSim: remove the Windows printer manually (asks for administrator rights)
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0remove-printer.ps1'"
pause
