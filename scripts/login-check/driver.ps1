# TEMPORARY, test branch only. Drives a throwaway Windows VM through real
# restarts and sign-ins with UAC on, and records whether UnblockPro is started.
#
# Runs as SYSTEM at boot, one stage per boot, so it does not depend on either of
# the two mechanisms under test (Run entries and logon tasks). ASCII-only.

param([string]$Stage)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$oem = 'C:\OEM'
$work = 'C:\probe'
$stageFile = "$work\stage.txt"
$resultFile = "$work\results.json"
$exe = Join-Path $env:ProgramFiles 'UnblockPro\UnblockPro.exe'
$user = 'Docker'
$collector = (Get-Content "$oem\collector.txt" -Raw).Trim()
New-Item -ItemType Directory -Force $work | Out-Null

function Send-File([string]$path) {
  for ($i = 0; $i -lt 5; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -Method Put -InFile $path -TimeoutSec 20 -Uri "$collector/$(Split-Path -Leaf $path)" | Out-Null
      return
    } catch { Start-Sleep -Seconds 3 }
  }
}
function Log([string]$message) {
  Add-Content -LiteralPath "$work\log.txt" -Value ('{0:HH:mm:ss} [{1}] {2}' -f (Get-Date), $script:Stage, $message)
  Send-File "$work\log.txt"
}
$results = @{}
if (Test-Path $resultFile) {
  (Get-Content $resultFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $results[$_.Name] = $_.Value }
}
function Record([string]$name, $value) {
  $results[$name] = $value
  [IO.File]::WriteAllText($resultFile, ($results | ConvertTo-Json -Depth 5))
  Log "$name = $($value | ConvertTo-Json -Compress -Depth 5)"
  Send-File $resultFile
}
function Restart-Into([string]$next) {
  Set-Content -LiteralPath $stageFile -Value $next
  Log "restarting into $next"
  Start-Sleep -Seconds 5
  shutdown.exe /r /t 0 /f
  exit 0
}
function Wait-For([int]$seconds, [scriptblock]$condition) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (& $condition) { return $true }
    Start-Sleep -Seconds 2
  }
  return [bool](& $condition)
}

Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class ProbeToken {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int used);
  public static bool IsElevated(int pid) {
    IntPtr token; int value, used;
    if (!OpenProcessToken(OpenProcess(0x1000, false, pid), 8, out token)) throw new System.ComponentModel.Win32Exception();
    if (!GetTokenInformation(token, 20, out value, 4, out used)) throw new System.ComponentModel.Win32Exception();
    return value != 0;
  }
}
'@

function Get-MainApp {
  # The browser process is the one Windows started; its helpers carry --type.
  Get-CimInstance Win32_Process -Filter "Name='UnblockPro.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' } | Select-Object -First 1
}
function Stop-App {
  Get-Process -Name UnblockPro -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
function Get-RunKey {
  "Registry::HKEY_USERS\$((Get-LocalUser $user).SID.Value)\Software\Microsoft\Windows\CurrentVersion\Run"
}
function Get-AppRunValue {
  $key = Get-Item -LiteralPath (Get-RunKey)
  foreach ($name in $key.GetValueNames()) {
    $value = [string]$key.GetValue($name)
    if ($value -match 'UnblockPro\.exe') { return "$name = $value" }
  }
}
function Get-AppTasks { Get-ScheduledTask -TaskPath '\UnblockPro\' -ErrorAction SilentlyContinue }

function Set-Switch([bool]$enabled) {
  $dir = "C:\Users\$user\AppData\Roaming\unblock-pro"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $json = @{ autoStart = $enabled; autoConnect = $false; autoUpdate = $false; selectedStrategy = 'auto' } | ConvertTo-Json
  [IO.File]::WriteAllText("$dir\settings.json", $json)
  icacls.exe $dir /grant "${user}:(OI)(CI)F" /T /C /Q | Out-Null
}
function Start-AppAsUser {
  # Stands in for the user opening the app and accepting the UAC prompt.
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask -TaskName 'probe-open' -Action (New-ScheduledTaskAction -Execute $exe) -Principal $principal -Force | Out-Null
  Start-ScheduledTask -TaskName 'probe-open'
  if (-not (Wait-For 60 { Get-MainApp })) { throw 'the app did not open' }
  Unregister-ScheduledTask -TaskName 'probe-open' -Confirm:$false
}
function Install-App([string]$folder) {
  $setup = Get-ChildItem "$oem\$folder\*-win-setup.exe" | Select-Object -First 1
  $process = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -Wait -PassThru
  Log "$($setup.Name) exited with $($process.ExitCode)"
  if ($process.ExitCode -ne 0 -or -not (Test-Path $exe)) { throw 'install failed' }
}

# Two copies of one program that differ only in the manifest. They show whether
# Run entries were processed at this sign-in and what the manifest changes.
function Install-Controls {
  $csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  foreach ($level in 'asInvoker', 'requireAdministrator') {
    Set-Content "$work\$level.cs" 'class P { static void Main() { System.IO.File.WriteAllText(System.Reflection.Assembly.GetExecutingAssembly().Location + ".ran", "ran"); } }'
    Set-Content "$work\$level.manifest" "<?xml version=`"1.0`" encoding=`"UTF-8`"?><assembly xmlns=`"urn:schemas-microsoft-com:asm.v1`" manifestVersion=`"1.0`"><trustInfo xmlns=`"urn:schemas-microsoft-com:asm.v3`"><security><requestedPrivileges><requestedExecutionLevel level=`"$level`" uiAccess=`"false`"/></requestedPrivileges></security></trustInfo></assembly>"
    $output = & $csc /nologo /target:winexe "/win32manifest:$work\$level.manifest" "/out:$work\$level.exe" "$work\$level.cs"
    if ($LASTEXITCODE -ne 0) { throw "csc: $output" }
    Set-ItemProperty -LiteralPath (Get-RunKey) -Name "probe-$level" -Value "`"$work\$level.exe`""
  }
}
function Clear-Controls { Remove-Item "$work\*.ran" -Force -ErrorAction SilentlyContinue }

function Wait-SignIn {
  $signedIn = Wait-For 600 {
    Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object {
      (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $user
    }
  }
  if (-not $signedIn) { throw 'nobody signed in' }
}

# Watches one sign-in and reports what was started, without touching anything.
function Watch-SignIn([string]$prefix) {
  Wait-SignIn
  $explorer = Get-Process explorer | Select-Object -First 1
  Record "${prefix}_enableLUA" (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA
  Record "${prefix}_desktopElevated" ([ProbeToken]::IsElevated($explorer.Id))
  $consent = $false
  $app = $null
  $deadline = (Get-Date).AddSeconds(240)
  while ((Get-Date) -lt $deadline) {
    if (Get-Process -Name consent -ErrorAction SilentlyContinue) { $consent = $true }
    if (-not $app) { $app = Get-MainApp }
    Start-Sleep -Milliseconds 700
  }
  Record "${prefix}_controlAsInvokerRan" (Test-Path "$work\asInvoker.exe.ran")
  Record "${prefix}_controlRequireAdministratorRan" (Test-Path "$work\requireAdministrator.exe.ran")
  Record "${prefix}_uacPromptSeen" $consent
  Record "${prefix}_appStarted" ([bool]$app)
  if ($app) {
    Record "${prefix}_appStillRunning" ([bool](Get-Process -Id $app.ProcessId -ErrorAction SilentlyContinue))
    Record "${prefix}_appElevated" ([ProbeToken]::IsElevated($app.ProcessId))
    Record "${prefix}_appParent" ([string](Get-CimInstance Win32_Process -Filter "ProcessId=$($app.ParentProcessId)").CommandLine)
    Record "${prefix}_appPriority" ([string](Get-Process -Id $app.ProcessId).PriorityClass)
  }
  $events = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Shell-Core/Operational'; Id = 9705, 9706, 9707, 9708 } -MaxEvents 60 -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'UnblockPro|probe' } | ForEach-Object { '{0:HH:mm:ss} {1} {2}' -f $_.TimeCreated, $_.Id, $_.Message }
  Record "${prefix}_shellEvents" @($events)
}

if (-not $Stage) { $Stage = (Get-Content $stageFile -Raw).Trim() }
$script:Stage = $Stage

try {
  switch ($Stage) {
    'Bootstrap' {
      # The VM image is set up with UAC off; put the Windows defaults back.
      $policy = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
      Set-ItemProperty $policy EnableLUA 1 -Type DWord
      Set-ItemProperty $policy ConsentPromptBehaviorAdmin 5 -Type DWord
      Set-ItemProperty $policy PromptOnSecureDesktop 1 -Type DWord
      try { Add-MpPreference -ExclusionPath $oem, $work, (Split-Path -Parent $exe) } catch { Log "Defender: $_" }
      icacls.exe $work /grant '*S-1-5-32-545:(OI)(CI)M' /Q | Out-Null
      $boot = New-ScheduledTaskTrigger -AtStartup
      $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File $oem\driver.ps1"
      $system = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
      Register-ScheduledTask -TaskName 'probe-driver' -Trigger $boot -Action $action -Principal $system -Force | Out-Null
      Record 'windows' ([string](Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).Version)
      Start-Sleep -Seconds 60
      Restart-Into 'OldSwitchOn'
    }
    'OldSwitchOn' {
      Wait-SignIn
      Start-Sleep -Seconds 20
      Install-App 'old'
      Set-Switch $true
      Start-AppAsUser
      [void](Wait-For 90 { Get-AppRunValue })
      Record 'old_runValue' ([string](Get-AppRunValue))
      Stop-App
      Install-Controls
      Clear-Controls
      Restart-Into 'OldSignIn'
    }
    'OldSignIn' {
      Watch-SignIn 'old'
      Stop-App
      Install-App 'new'
      Start-AppAsUser
      [void](Wait-For 90 { Get-AppTasks })
      [void](Wait-For 30 { -not (Get-AppRunValue) })
      Record 'new_taskXml' ([string](Get-AppTasks | Export-ScheduledTask))
      Record 'new_runValueLeft' ([string](Get-AppRunValue))
      Stop-App
      Clear-Controls
      Restart-Into 'NewSignIn'
    }
    'NewSignIn' {
      Watch-SignIn 'new'
      # Switching off must not close the copy this very task has started. The
      # shipped uninstall script makes the same Task Scheduler calls.
      $running = Get-MainApp
      & (Join-Path (Split-Path -Parent $exe) 'resources\uninstall-remove-autostart.ps1') | ForEach-Object { Log $_ }
      Start-Sleep -Seconds 10
      Record 'new_appSurvivesTaskRemoval' ([bool]($running -and (Get-Process -Id $running.ProcessId -ErrorAction SilentlyContinue)))
      Stop-App
      Start-AppAsUser
      Record 'new_taskRestored' (Wait-For 90 { Get-AppTasks })
      Stop-App
      Set-Switch $false
      Start-AppAsUser
      Record 'off_taskRemoved' (Wait-For 90 { -not (Get-AppTasks) })
      Stop-App
      Clear-Controls
      Restart-Into 'OffSignIn'
    }
    'OffSignIn' {
      Watch-SignIn 'off'
      Record 'done' $true
      Set-Content -LiteralPath $stageFile -Value 'Finished'
    }
  }
} catch {
  Log "FAILED: $_ $($_.ScriptStackTrace)"
  Record 'error' "$Stage`: $_"
  Set-Content -LiteralPath $stageFile -Value 'Finished'
}
