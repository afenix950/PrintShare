; PrintShare (electron-builder NSIS): remove the autostart task and running copies on uninstall
!macro customUnInstall
  nsExec::Exec 'taskkill /IM "PrintShare.exe" /F'
  nsExec::Exec 'taskkill /IM "printshare-engine.exe" /F'
  nsExec::Exec 'schtasks /Delete /TN "PrintShare" /F'
!macroend
