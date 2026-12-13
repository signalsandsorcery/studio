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
