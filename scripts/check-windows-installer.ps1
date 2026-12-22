# Installs the built setup on the CI runner and checks what the user gets:
# every installed file readable, the app's own protected-runtime inspection
# passing, and a clean uninstall. With -PreviousSetup it first installs that
# release, so upgrading over a broken install is covered too (#79: 2.0.24 and
# 2.0.25 left every installed file with an empty DACL).
#
# It also switches autostart on in the installed app and checks that the sign-in
# task outlives an update and is gone after an uninstall. It cannot check the
# sign-in itself: a hosted runner is never restarted.
#
# Runs on a throwaway runner only: it installs into Program Files.

param(
  [Parameter(Mandatory = $true)][string]$Setup,
  [string]$PreviousSetup
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $env:ProgramFiles 'UnblockPro'
$exe = Join-Path $dir 'UnblockPro.exe'

function Invoke-Setup([string]$path) {
  Write-Host "Installing $path"
  $process = Start-Process -FilePath $path -ArgumentList '/S' -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "$path exited with $($process.ExitCode)" }
  if (-not (Test-Path -LiteralPath $exe)) { throw "$exe is missing after install" }
}

function Get-UnreadableFiles {
  # Reading the bytes, not just the ACL: an empty DACL leaves Get-Acl working
  # for the owner while nobody can open the file.
  Get-ChildItem -LiteralPath $dir -Recurse -File -Force | Where-Object {
    try { [IO.File]::OpenRead($_.FullName).Dispose(); $false } catch { $true }
  } | ForEach-Object { $_.FullName }
}

function Assert-Installed {
  $unreadable = @(Get-UnreadableFiles)
  if ($unreadable.Count -gt 0) {
    $unreadable | Select-Object -First 20 | ForEach-Object { Write-Host "  unreadable: $_" }
    throw "$($unreadable.Count) installed files are unreadable"
  }
  # Users must be able to read and run the app, or Explorer cannot even start
  # the elevation prompt ("no application is associated with this file").
  $rules = (Get-Acl -LiteralPath $exe).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  $usersCanRun = $rules | Where-Object {
    $_.IdentityReference.Value -eq 'S-1-5-32-545' -and
    $_.AccessControlType -eq 'Allow' -and
    ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadAndExecute) -eq [Security.AccessControl.FileSystemRights]::ReadAndExecute
  }
  if (-not $usersCanRun) { throw "Users cannot read and execute $exe" }

  # The same inspection the app performs before every engine launch.
  $check = @'
const { inspectProtectedWindowsRuntime } = require('./src/main/windows-protected-runtime');
const { FLOWSEAL_REQUIRED_WINDOWS_FILES } = require('./src/main/flowseal-bundle');
const result = inspectProtectedWindowsRuntime({
  resourcesPath: process.argv[1], executablePath: process.argv[2], requiredFiles: FLOWSEAL_REQUIRED_WINDOWS_FILES
});
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
'@
  Push-Location $repoRoot
  try { node -e $check (Join-Path $dir 'resources') $exe } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { throw 'Protected runtime inspection rejected the installed app' }
  Write-Host 'Installed files are readable and the protected runtime check passes.'
}

function Get-AutostartTasks {
  Get-ScheduledTask -TaskPath '\UnblockPro\' -ErrorAction SilentlyContinue
}

# The installed app itself applies the saved switch when it starts.
function Invoke-AppWithAutostart([bool]$enabled) {
  $settings = Join-Path $env:APPDATA 'unblock-pro\settings.json'
  New-Item -ItemType Directory -Force (Split-Path -Parent $settings) | Out-Null
  $json = @{ autoStart = $enabled; autoConnect = $false; autoUpdate = $false; selectedStrategy = 'auto' } | ConvertTo-Json
  [IO.File]::WriteAllText($settings, $json)
  Start-Process -FilePath $exe
  try {
    $deadline = (Get-Date).AddSeconds(90)
    while ((@(Get-AutostartTasks).Count -gt 0) -ne $enabled -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
    $tasks = @(Get-AutostartTasks)
    if (($tasks.Count -gt 0) -ne $enabled) {
      Get-Content (Join-Path $env:APPDATA 'unblock-pro\unblockpro.log') -Encoding utf8 -Tail 20 -ErrorAction SilentlyContinue | Write-Host
      throw "Autostart $enabled left $($tasks.Count) scheduled tasks"
    }
  } finally {
    Get-Process -Name 'UnblockPro' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
  }
}

function Assert-AutostartTask([string]$when) {
  $tasks = @(Get-AutostartTasks)
  if ($tasks.Count -ne 1) { throw "$when`: expected one autostart task, found $($tasks.Count)" }
  $action = $tasks[0].Actions[0].Execute.Trim('"')
  if ($action -ne $exe) { throw "$when`: the task starts $action instead of $exe" }
  if ($tasks[0].Principal.RunLevel -ne 'Highest') { throw "$when`: the task is not elevated" }
  Write-Host "$when`: the autostart task is in place."
}

# The runner signs in as the built-in Administrator, whose token UAC does not
# split. Up to 2.0.37 Windows refused to create the sandboxed processes there
# and the app exited before its window appeared.
function Assert-Starts {
  $app = Start-Process -FilePath $exe -PassThru
  try {
    $deadline = (Get-Date).AddSeconds(60)
    do {
      Start-Sleep -Seconds 1
      if ($app.HasExited) { throw 'The installed app exited right after the start' }
      $renderer = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id)" |
        Where-Object { $_.CommandLine -match '--type=renderer' } | Select-Object -First 1
    } until ($renderer -or (Get-Date) -gt $deadline)
    if (-not $renderer) { throw 'The installed app has not created its window process' }
    if ($renderer.CommandLine -match '--no-sandbox') { throw 'The window process runs without the Chromium sandbox' }
    Start-Sleep -Seconds 5
    if ($app.HasExited) { throw 'The installed app did not stay open' }
  } finally {
    Get-Process -Name 'UnblockPro' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  Write-Host 'The installed app starts and keeps its sandbox.'
}

if ($PreviousSetup) {
  Invoke-Setup $PreviousSetup
  $broken = @(Get-UnreadableFiles).Count
  Write-Host "Previous release left $broken unreadable files."
}

Invoke-Setup $Setup
Assert-Installed
Assert-Starts

Invoke-AppWithAutostart $true
Assert-AutostartTask 'Switched on'
Invoke-AppWithAutostart $false
Write-Host 'Switched off: the autostart task is gone.'
Invoke-AppWithAutostart $true
# Installing again runs the uninstaller of the installed version, as updates do.
Invoke-Setup $Setup
Assert-AutostartTask 'After an update'

$uninstaller = Join-Path $dir 'Uninstall UnblockPro.exe'
Write-Host "Uninstalling with $uninstaller"
Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait | Out-Null
# The NSIS uninstaller re-launches itself from %TEMP%, so -Wait returns early.
$deadline = (Get-Date).AddSeconds(120)
while ((Test-Path -LiteralPath $exe) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
if (Test-Path -LiteralPath $exe) { throw "$exe is still present after uninstall" }
Write-Host 'Uninstall removed the app.'
if (@(Get-AutostartTasks).Count -ne 0) { throw 'The autostart task outlived the uninstall' }
Write-Host 'Uninstall removed the autostart task.'
