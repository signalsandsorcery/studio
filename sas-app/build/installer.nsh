; D-872: an unmet system requirement says why. Signals & Sorcery (Electron 45) runs on Windows 10 or newer; on an
; older Windows the installer stops here with the requirement and the remedy, instead of installing an app that
; cannot start. A silent install (/S) skips the dialog and exits with code 1.
!include "WinVer.nsh"

!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "Signals & Sorcery needs Windows 10 or newer (64-bit). This computer runs an older version of Windows, so it can't be installed here. Update Windows to version 10 or 11, then run this installer again." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
!macroend

; The sas command: the uninstaller takes Studio's folder off the user's PATH again. By then the files are gone, so the script
; is copied first. An update uninstalls the old version too, and leaves the PATH alone; when the new version goes to another
; folder, the installer moves the entry there. Both folders were read from the registry before anything was changed.
!ifndef USER_PATH_KEY
  !define USER_PATH_KEY "Environment"
!endif

!macro customUnInit
  InitPluginsDir
  CopyFiles /SILENT "$INSTDIR\bin\user-path.ps1" "$PLUGINSDIR"
!macroend

!macro customInstall
  !insertmacro moveUserPath "$perUserInstallationFolder"
  !insertmacro moveUserPath "$perMachineInstallationFolder"
!macroend

!macro moveUserPath FROM
  ${If} "${FROM}" != ""
  ${AndIf} "${FROM}" != $INSTDIR
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\bin\user-path.ps1" replace "$INSTDIR\bin" "${USER_PATH_KEY}" "${FROM}\bin"`
    Pop $0
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\user-path.ps1" remove "$INSTDIR\bin" "${USER_PATH_KEY}"`
    Pop $0
  ${EndIf}
!macroend
