# Removes the sign-in tasks the app registered in Task Scheduler.
#
# Run by the NSIS uninstaller, but not when it runs as part of an update: the
# task has to survive that. There is one task per Windows account, all in one
# folder, so the whole folder goes.
#
# ASCII-only on purpose: PowerShell 5.1 misreads a UTF-8 script without a BOM.

param(
    [string]$TaskFolder = 'UnblockPro'
)

$ErrorActionPreference = 'Stop'

try {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    $root = $service.GetFolder('\')
    $folder = $null
    foreach ($candidate in $root.GetFolders(0)) { if ($candidate.Name -eq $TaskFolder) { $folder = $candidate } }
    if (-not $folder) {
        Write-Output 'no autostart tasks found, nothing to do'
        exit 0
    }
    foreach ($task in $folder.GetTasks(1)) { $folder.DeleteTask($task.Name, 0) }
    $root.DeleteFolder($TaskFolder, 0)
    Write-Output 'autostart tasks removed'
    exit 0
} catch {
    Write-Output "failed to remove autostart tasks: $_"
    exit 1
}
