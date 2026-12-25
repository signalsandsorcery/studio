; D-872: an unmet system requirement says why. Signals & Sorcery (Electron 45) runs on Windows 10 or newer; on an
; older Windows the installer stops here with the requirement and the remedy, instead of installing an app that
; cannot start. A silent install (/S) skips the dialog and exits with code 1.
!include "WinVer.nsh"
!include "FileFunc.nsh"

; Whoever uninstalls or updates empties Studio's folder, with everything in it. So both stop, before anything is changed, when a
; project lies there. The installer asks too: the uninstaller that an update runs is the old version's. Without a window
; (/S) nothing is shown and the exit code is 2.
Var projectInTheWay

!macro projectFound
  StrCpy $projectInTheWay $R9
  Push "StopLocate"
!macroend

!ifdef BUILD_UNINSTALLER
  Function un.projectFound
    !insertmacro projectFound
  FunctionEnd
!else
  Function projectFound
    !insertmacro projectFound
  FunctionEnd
!endif

!macro stopForProject FOLDER FOUND
  StrCpy $projectInTheWay ""
  ${If} "${FOLDER}" != ""
    ${Locate} "${FOLDER}" "/L=FD /M=*.sasproject" "${FOUND}"
  ${EndIf}
  ${If} $projectInTheWay != ""
    MessageBox MB_OK|MB_ICONSTOP "A project lies in the folder of Signals & Sorcery Studio:$\r$\n$\r$\n$projectInTheWay$\r$\n$\r$\nAn update or an uninstall empties this folder, and the project would be deleted. Nothing was changed. Move the project to another folder, your Documents for example, then start this again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

; The renders the engine keeps for itself. They are made again from the project when they are missing.
!ifndef RENDER_CACHE_DIR
  !define RENDER_CACHE_DIR "$LOCALAPPDATA\signals-and-sorcery\sas-core\render-cache-core"
!endif

!macro customInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "Signals & Sorcery needs Windows 10 or newer (64-bit). This computer runs an older version of Windows, so it can't be installed here. Update Windows to version 10 or 11, then run this installer again." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro stopForProject $0 projectFound
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro stopForProject $0 projectFound
!macroend

; The sas command: the uninstaller takes Studio's folder off the user's PATH again. By then the files are gone, so the script
; is copied first. An update uninstalls the old version too, and leaves the PATH alone; when the new version goes to another
; folder, the installer moves the entry there. Both folders were read from the registry before anything was changed.
!ifndef USER_PATH_KEY
  !define USER_PATH_KEY "Environment"
!endif

!macro customUnInit
  !insertmacro stopForProject "$INSTDIR" un.projectFound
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
    SetShellVarContext current
    ; Not RMDir /r: that one deletes what lies behind a link, too.
    nsExec::Exec `"$SYSDIR\cmd.exe" /d /c rd /s /q "${RENDER_CACHE_DIR}"`
    Pop $0
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
!macroend
