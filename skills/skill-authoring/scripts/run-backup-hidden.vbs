' Launch the shared .agents backup script with no visible console window.
' Used by the scheduled task "Agent Shared Files Daily Backup".
' Kept ASCII-only so wscript.exe parses it regardless of system code page.
Option Explicit

Dim shell, fso, here, scriptPath, pwshPath, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(here, "backup-shared-agent-files.ps1")
If Not fso.FileExists(scriptPath) Then
    WScript.Quit 1
End If

' Prefer the stable App Execution Alias so PowerShell upgrades do not break the task.
pwshPath = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Microsoft\WindowsApps\pwsh.exe"
If Not fso.FileExists(pwshPath) Then
    pwshPath = "pwsh.exe"
End If

command = """" & pwshPath & """ -NoProfile -NonInteractive -WindowStyle Hidden -File """ & scriptPath & """"

' Second argument 0 = SW_HIDE; third argument True = wait and propagate the exit code,
' so Task Scheduler's LastTaskResult still reflects whether the backup script succeeded.
Dim rc
rc = shell.Run(command, 0, True)
WScript.Quit rc
