; PrintSim (electron-builder NSIS): the same printer steps as installer/printsim.nsi
!macro customInstall
  nsExec::ExecToLog '"$WINDIR\SysNative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup\install-printer.ps1" -Port 9200'
!macroend
!macro customUnInstall
  nsExec::Exec 'taskkill /IM "PrintSim.exe" /F'
  nsExec::Exec 'taskkill /IM "printsim-engine.exe" /F'
  nsExec::ExecToLog '"$WINDIR\SysNative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup\remove-printer.ps1"'
!macroend
