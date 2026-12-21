; Install-time hardening.
;
; The app refuses to run its engine as administrator out of a directory an
; ordinary account can modify (windows-protected-runtime.js). Installing over an
; existing folder keeps that folder's ACL, so a folder that once inherited write
; access for Authenticated Users stayed refused on every reinstall (#73). The
; installer runs elevated (oneClick + perMachine) and has just written every
; file itself, so it pins an explicit ACL: SYSTEM and Administrators full,
; Users and app packages read/execute, nothing inherited from the parent.
; SIDs instead of names so localized Windows resolves them too.
;
; The ACL is set on the folder itself only, and everything below is reset to
; inherit it. 2.0.24 and 2.0.25 applied the (OI)(CI) grants with /T instead:
; on files icacls drops those ACEs after /inheritance:r has already removed the
; inherited ones, so every installed file was left with an empty DACL. Nobody,
; not even an elevated administrator, could read UnblockPro.exe, its resources
; or the uninstaller, so the app did not start, could not be updated and could
; not be uninstalled (#79).

!macro customInstall
  nsExec::ExecToLog 'icacls "$INSTDIR" /setowner *S-1-5-32-544 /T /C /Q'
  Pop $0
  nsExec::ExecToLog 'icacls "$INSTDIR" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX *S-1-15-2-1:(OI)(CI)RX /C /Q'
  Pop $0
  nsExec::ExecToLog 'icacls "$INSTDIR\*" /reset /T /C /Q'
  Pop $0
!macroend

; The Windows x64 beta has its own install directory and no legacy installs
; to repair. Reject an override or stale registry entry pointing elsewhere
; before NSIS removes the old version or changes permissions.
!macro customInit
  ${if} $INSTDIR != "$PROGRAMFILES64\UnblockPro Beta"
    SetErrorLevel 1
    Abort
  ${endIf}
!macroend
