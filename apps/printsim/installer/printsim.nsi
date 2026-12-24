; PrintSim — установщик NSIS 3
; makensis -DSRC=../dist/win-unpacked -DVERSION=1.1.0 installer/printsim.nsi
; Автор: zyrvane · Сделано с помощью Claude AI
Unicode true
ManifestDPIAware true
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"

!ifndef SRC
  !define SRC "..\dist\win-unpacked"
!endif
!ifndef VERSION
  !define VERSION "1.1.0"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\dist\PrintSim-Setup-${VERSION}.exe"
!endif
!define APP "PrintSim"
!define EXE "PrintSim.exe"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP}"

Name "${APP} ${VERSION}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\${APP}"
InstallDirRegKey HKLM "${UNKEY}" "InstallLocation"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "${APP} ${VERSION} · zyrvane"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1049 "ProductName" "${APP}"
VIAddVersionKey /LANG=1049 "CompanyName" "zyrvane"
VIAddVersionKey /LANG=1049 "LegalCopyright" "© 2026 zyrvane. Сделано с помощью Claude AI"
VIAddVersionKey /LANG=1049 "FileDescription" "Установка ${APP}"
VIAddVersionKey /LANG=1049 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1049 "ProductVersion" "${VERSION}"

!define MUI_ICON "..\assets\icon.ico"
!define MUI_UNICON "..\assets\icon.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "..\build\installerSidebar.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "..\build\installerSidebar.bmp"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "Установка ${APP} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Эмулятор принтера для проверки печати без настоящего устройства. Будет создан принтер Windows «PrintSim Virtual Printer» на встроенном драйвере Microsoft и порту 127.0.0.1:9200.$\r$\n$\r$\nДвижок принтера написан на Rust.$\r$\n$\r$\nАвтор: zyrvane$\r$\nСделано с помощью Claude AI"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchAsUser
!define MUI_FINISHPAGE_RUN_TEXT "Запустить ${APP}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_WELCOME
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "${APP} работает только в 64-битной Windows 10/11."
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

; start the program as the signed-in user, not elevated
Function LaunchAsUser
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\${EXE}"'
FunctionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Install"
  ; a running copy holds the files and the ports
  nsExec::Exec 'taskkill /IM "${EXE}" /F'
  nsExec::Exec 'taskkill /IM "printsim-engine.exe" /F'
  Sleep 800
  SetOutPath "$INSTDIR"
  RMDir /r "$INSTDIR\resources"
  File /r "${SRC}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  SetShellVarContext all
  CreateDirectory "$SMPROGRAMS\${APP}"
  CreateShortcut "$SMPROGRAMS\${APP}\${APP}.lnk" "$INSTDIR\${EXE}"
  CreateShortcut "$SMPROGRAMS\${APP}\Удалить ${APP}.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UNKEY}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNKEY}" "Publisher" "zyrvane"
  WriteRegStr HKLM "${UNKEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNKEY}" "URLInfoAbout" "https://github.com/zyrvane/PrintShare"
  WriteRegStr HKLM "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNKEY}" "NoRepair" 1
  ; the Windows printer on a built-in Microsoft driver + TCP/IP RAW port 127.0.0.1:9200
  DetailPrint "Создание принтера «PrintSim Virtual Printer»…"
  ${DisableX64FSRedirection}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup\install-printer.ps1" -Port 9200'
  Pop $0
  ${EnableX64FSRedirection}
  ${If} $0 != 0
    DetailPrint "Принтер не создан (код $0). Его можно установить из окна PrintSim."
  ${EndIf}
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /IM "${EXE}" /F'
  nsExec::Exec 'taskkill /IM "printsim-engine.exe" /F'
  Sleep 800
  DetailPrint "Удаление принтера «PrintSim Virtual Printer»…"
  ${DisableX64FSRedirection}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup\remove-printer.ps1"'
  ${EnableX64FSRedirection}
  SetShellVarContext all
  Delete "$DESKTOP\${APP}.lnk"
  RMDir /r "$SMPROGRAMS\${APP}"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKLM "${UNKEY}"
SectionEnd
