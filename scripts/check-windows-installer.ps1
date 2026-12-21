# Windows beta only. Install a working stable release, then install, reinstall
# and remove the beta on a disposable CI runner. Neither app should start.

param(
  [Parameter(Mandatory = $true)][string]$Setup,
  [Parameter(Mandatory = $true)][string]$PreviousSetup
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -eq 'self-hosted') {
  throw 'Installer checks require a disposable GitHub-hosted Windows runner.'
}
$repoRoot = Split-Path -Parent $PSScriptRoot
$stableDir = Join-Path $env:ProgramFiles 'UnblockPro'
$stableExe = Join-Path $stableDir 'UnblockPro.exe'
$stableUninstaller = Join-Path $stableDir 'Uninstall UnblockPro.exe'
$dir = Join-Path $env:ProgramFiles 'UnblockPro Beta'
$exe = Join-Path $dir 'UnblockPro Beta.exe'
$uninstaller = Join-Path $dir 'Uninstall UnblockPro Beta.exe'
foreach ($folder in @($stableDir, $dir)) {
  if (Test-Path -LiteralPath $folder) { throw "Expected a clean runner, found $folder" }
}

function Invoke-SilentInstaller([string]$path) {
  Write-Host "Running silent setup or removal: $path"
  $process = Start-Process -FilePath $path -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "$path exited with $($process.ExitCode)" }
  if (Get-Process -Name 'UnblockPro', 'UnblockPro Beta' -ErrorAction SilentlyContinue) {
    throw 'A silent installer started the application.'
  }
}

function Get-UninstallEntry([string]$uninstallPath) {
  $key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  Get-ItemProperty -Path $key | Where-Object {
    $_.UninstallString -eq ('"' + $uninstallPath + '" /allusers')
  }
}

function Get-StableSnapshot {
  $entry = @(Get-UninstallEntry $stableUninstaller)
  if ($entry.Count -ne 1) { throw 'Expected one stable uninstall registration.' }
  $entry[0].PSChildName
  $entry[0].DisplayVersion
  (Get-Acl -LiteralPath $stableExe).Sddl
  foreach ($file in @($stableExe, $stableUninstaller, (Join-Path $stableDir 'resources\app.asar'))) {
    (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
  }
}

function Assert-StableUnchanged {
  $after = @(Get-StableSnapshot)
  if (Compare-Object -ReferenceObject $stableSnapshot -DifferenceObject $after -SyncWindow 0) {
    throw 'The beta modified the stable installation or its uninstall registration.'
  }
}

function Get-UnreadableFiles {
  # Reading the bytes, not just the ACL: an empty DACL leaves Get-Acl working
  # for the owner while nobody can open the file.
  Get-ChildItem -LiteralPath $dir -Recurse -File -Force | Where-Object {
    try { [IO.File]::OpenRead($_.FullName).Dispose(); $false } catch { $true }
  } | ForEach-Object { $_.FullName }
}

function Assert-Installed {
  if (@(Get-UninstallEntry $uninstaller).Count -ne 1) { throw 'Missing beta uninstall registration.' }
  if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Beta uninstaller missing.' }
  if (Test-Path -LiteralPath (Join-Path $dir 'resources\uninstall-clean-hosts.ps1')) {
    throw 'The beta must not ship the stable hosts cleanup script.'
  }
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
const path = require('node:path');
const { inspectProtectedWindowsRuntime } = require('./src/main/windows-protected-runtime');
const { FLOWSEAL_REQUIRED_WINDOWS_FILES } = require('./src/main/flowseal-bundle');
const { verifyFlowseal2 } = require('./src/main/flowseal2-bundle');
const result = inspectProtectedWindowsRuntime({
  resourcesPath: process.argv[1], executablePath: process.argv[2], requiredFiles: FLOWSEAL_REQUIRED_WINDOWS_FILES
});
console.log(JSON.stringify(result));
if (!result.ok) process.exit(1);
if (!verifyFlowseal2(path.join(result.runtimeDir, 'v2'))) {
  throw new Error('Installed Flowseal 2 bundle failed integrity verification');
}
'@
  Push-Location $repoRoot
  try { node -e $check (Join-Path $dir 'resources') $exe } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) { throw 'Protected runtime inspection rejected the installed app' }
  Write-Host 'Installed files are readable. Runtime ACLs and the Flowseal 2 manifest passed.'
}

Invoke-SilentInstaller $PreviousSetup
$stableSnapshot = @(Get-StableSnapshot)
foreach ($pass in @('install', 'reinstall')) {
  Write-Host "Beta $pass"
  Invoke-SilentInstaller $Setup
  Assert-Installed
  Assert-StableUnchanged
}

Invoke-SilentInstaller $uninstaller
# The NSIS uninstaller re-launches itself from %TEMP%, so -Wait returns early.
$deadline = (Get-Date).AddSeconds(120)
while (((Test-Path -LiteralPath $dir) -or (Get-UninstallEntry $uninstaller)) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
}
if (Test-Path -LiteralPath $dir) { throw "$dir is still present after uninstall" }
if (Get-UninstallEntry $uninstaller) { throw 'Beta uninstall registration was not removed.' }
Assert-StableUnchanged
Write-Host 'Beta uninstalled. Stable files, permissions and uninstall entry are intact.'
