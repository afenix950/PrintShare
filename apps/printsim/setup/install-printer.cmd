@echo off
rem PrintSim: install the Windows printer manually (asks for administrator rights)
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0install-printer.ps1'"
pause
