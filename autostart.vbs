' Qoder BYOK autostart entry (logon trigger, no window).
' Invoked by scheduled task "Qoder BYOK autostart"; double-click works the same.
' start.ps1 is idempotent: already-listening services are skipped, so re-running is safe.
' Path is derived from this script's own location, so the folder can be moved freely.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\start.ps1""", 0, False
