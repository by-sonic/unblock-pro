'use strict';

// Windows does not start programs that require administrator rights from the
// Run registry key at sign-in, and this app requires them. A scheduled task with
// the highest run level is the supported way to start it at logon.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { systemPowerShellPath } = require('./windows-protected-runtime');

const TASK_FOLDER = 'UnblockPro';

function buildAutostartScript({ enabled, executablePath, taskFolder = TASK_FOLDER }) {
  const payload = Buffer.from(JSON.stringify({ enabled, executablePath, taskFolder }), 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
try {
  # One task per account: another user's switch must not replace or delete it.
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $taskName = "Autostart $sid"
  $service = New-Object -ComObject Schedule.Service
  $service.Connect()
  $root = $service.GetFolder('\\')
  $folder = $null
  foreach ($candidate in $root.GetFolders(0)) { if ($candidate.Name -eq $request.taskFolder) { $folder = $candidate } }
  if ($request.enabled) {
    # The task gives the file administrator rights without a prompt, so it must
    # not point at a place an ordinary program can write to.
    $exe = [IO.Path]::GetFullPath($request.executablePath)
    $registry = Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion'
    $inside = $false
    foreach ($base in @($registry.ProgramFilesDir, $registry.'ProgramFilesDir (x86)', $registry.ProgramW6432Dir)) {
      if ($base -and $exe.StartsWith([IO.Path]::GetFullPath($base).TrimEnd('\\') + '\\', [StringComparison]::OrdinalIgnoreCase)) { $inside = $true }
    }
    if (-not $inside) { throw 'Автозапуск доступен только приложению, установленному в Program Files через установщик.' }
    if (-not $folder) { $folder = $root.CreateFolder($request.taskFolder) }
    $task = $service.NewTask(0)
    $task.RegistrationInfo.Author = 'UnblockPro'
    $task.RegistrationInfo.Description = 'Запуск UnblockPro при входе в Windows'
    $trigger = $task.Triggers.Create(9)
    $trigger.UserId = $sid
    $action = $task.Actions.Create(0)
    $action.Path = $exe
    $task.Principal.UserId = $sid
    $task.Principal.LogonType = 3
    $task.Principal.RunLevel = 1
    # Defaults skip the start on battery, stop the app after 72 hours and run it
    # (and the engine it starts) below normal priority.
    $task.Settings.DisallowStartIfOnBatteries = $false
    $task.Settings.StopIfGoingOnBatteries = $false
    $task.Settings.ExecutionTimeLimit = 'PT0S'
    $task.Settings.Priority = 5
    [void]$folder.RegisterTaskDefinition($taskName, $task, 6, $null, $null, 3)
  } elseif ($folder) {
    $others = 0
    foreach ($existing in $folder.GetTasks(1)) {
      if ($existing.Name -eq $taskName) { $folder.DeleteTask($taskName, 0) } else { $others++ }
    }
    if ($others -eq 0) { $root.DeleteFolder($request.taskFolder, 0) }
  }
  @{ ok = $true } | ConvertTo-Json -Compress
} catch {
  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`;
}

// Never rejects: the caller has a switch to put back and a message to show.
async function setWindowsAutostart({ enabled, executablePath, taskFolder = TASK_FOLDER, run = promisify(execFile), getPowerShellPath = systemPowerShellPath }) {
  try {
    const script = buildAutostartScript({ enabled, executablePath, taskFolder });
    const { stdout } = await run(getPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8', timeout: 30000, windowsHide: true
    });
    const result = JSON.parse(String(stdout).trim());
    return result.ok === true ? { ok: true } : { ok: false, error: result.error || 'Планировщик заданий не ответил' };
  } catch (error) {
    return { ok: false, error: `Планировщик заданий недоступен: ${error.message}` };
  }
}

module.exports = { buildAutostartScript, setWindowsAutostart };
