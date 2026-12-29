Unicode true
!include "x64.nsh"
!include "LogicLib.nsh"
RequestExecutionLevel user
Name "TreeMapper"
OutFile "..\dist\TreeMapper-Windows-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\TreeMapper"
Icon "..\dist\treemapper.ico"
UninstallIcon "..\dist\treemapper.ico"
SetCompressor /SOLID lzma
ShowInstDetails nevershow
AutoCloseWindow true
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "TreeMapper"
VIAddVersionKey "FileDescription" "TreeMapper for WLED"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "TreeMapper contributors"
!define RegPath "Software\Microsoft\Windows\CurrentVersion\Uninstall\TreeMapper"

Section
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "TreeMapper requires 64-bit Windows." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  SetShellVarContext current
  ; /D is reserved for isolated package verification. Never redirect a normal update.
  StrCpy $2 "$LOCALAPPDATA\Programs\TreeMapper"
  StrCpy $3 "$INSTDIR\v${VERSION}"
  IfFileExists "$3\.installed" ready
  SetOutPath "$3"
  ClearErrors
  File /r "${PAYLOAD}\*.*"
  IfErrors failed
  FileOpen $0 "$3\.installed" w
  FileWrite $0 "TreeMapper v${VERSION}"
  FileClose $0
  IfErrors failed
ready:
  SetOutPath "$3"
  ; An isolated silent test install writes only under its chosen temporary prefix.
  StrCmp "$INSTDIR" "$2" 0 done
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\TreeMapper.lnk" "$3\node.exe" '--use-system-ca "$3\windows\launch.js"' "$3\treemapper.ico"
  CreateShortcut "$DESKTOP\TreeMapper.lnk" "$3\node.exe" '--use-system-ca "$3\windows\launch.js"' "$3\treemapper.ico"
  WriteRegStr HKCU "${RegPath}" "DisplayName" "TreeMapper for WLED"
  WriteRegStr HKCU "${RegPath}" "Publisher" "TreeMapper"
  WriteRegStr HKCU "${RegPath}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${RegPath}" "DisplayIcon" "$3\treemapper.ico"
  WriteRegStr HKCU "${RegPath}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${RegPath}" "NoModify" 1
  WriteRegDWORD HKCU "${RegPath}" "NoRepair" 1
  IfSilent done
  Exec '"$3\node.exe" --use-system-ca "$3\windows\launch.js"'
  Goto done
failed:
  SetErrorLevel 1
  Abort
done:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCmp "$INSTDIR" "$LOCALAPPDATA\Programs\TreeMapper" 0 stop
  Delete "$SMPROGRAMS\TreeMapper.lnk"
  Delete "$DESKTOP\TreeMapper.lnk"
  DeleteRegKey HKCU "${RegPath}"
  FindFirst $0 $1 "$INSTDIR\v*"
loop:
  StrCmp $1 "" finished
  IfFileExists "$INSTDIR\$1\.installed" 0 skip
  FileOpen $2 "$INSTDIR\$1\.installed" r
  FileRead $2 $3
  FileClose $2
  StrCmp $3 "TreeMapper $1" 0 skip
  RMDir /r "$INSTDIR\$1"
skip:
  FindNext $0 $1
  Goto loop
finished:
  FindClose $0
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
stop:
SectionEnd
