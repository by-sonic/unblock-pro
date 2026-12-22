# TEMPORARY, test branch only: never merge. Runs once inside a throwaway VM:
# picks the account and UAC state for the scenario, installs the app, restarts,
# and lets the probe run in that account's own desktop session after sign-in.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$oem = 'C:\OEM'
$work = 'C:\probe'
$collector = (Get-Content "$oem\collector.txt" -Raw).Trim()
$scenario = (Get-Content "$oem\scenario.txt" -Raw).Trim()
New-Item -ItemType Directory -Force $work | Out-Null
Start-Transcript "$work\setup.txt" | Out-Null
try {
  $policy = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  # The image is set up with UAC off, so every value is written explicitly.
  Set-ItemProperty $policy EnableLUA ([int]($scenario -ne 'uac-off')) -Type DWord
  Set-ItemProperty $policy ConsentPromptBehaviorAdmin 5 -Type DWord
  Set-ItemProperty $policy PromptOnSecureDesktop 1 -Type DWord
  New-Item -Force 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' | Out-Null
  Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' DisablePrivacyExperience 1 -Type DWord
  $user = 'Docker'
  if ($scenario -eq 'administrator') {
    $account = Get-LocalUser | Where-Object { $_.SID.Value -like '*-500' }
    $user = $account.Name
    $password = [Guid]::NewGuid().ToString('N') + 'aA1!'
    $account | Set-LocalUser -Password (ConvertTo-SecureString $password -AsPlainText -Force)
    $account | Enable-LocalUser
    $logon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    Set-ItemProperty $logon AutoAdminLogon '1'
    Set-ItemProperty $logon DefaultUserName $user
    Set-ItemProperty $logon DefaultDomainName $env:COMPUTERNAME
    Set-ItemProperty $logon DefaultPassword $password
    Remove-ItemProperty $logon AutoLogonCount -ErrorAction SilentlyContinue
  }
  try { Add-MpPreference -ExclusionPath $oem, $work, (Join-Path $env:ProgramFiles 'UnblockPro') } catch { "Defender: $_" }
  $setup = Get-ChildItem "$oem\*-win-setup.exe" | Select-Object -First 1
  $process = Start-Process $setup.FullName '/S' -Wait -PassThru
  "$($setup.Name) exited with $($process.ExitCode)"
  if ($process.ExitCode -ne 0) { throw 'install failed' }
  icacls.exe $work /grant '*S-1-5-32-545:(OI)(CI)M' /Q | Out-Null
  $run = "Start-Sleep 20; & $oem\probe.ps1 -Out $work\result.json -Scenario $scenario *>&1 | Out-File -Encoding ascii -Width 1000 $work\log.txt; foreach (`$f in 'log.txt','result.json') { Invoke-WebRequest -UseBasicParsing -Method Put -InFile $work\`$f -Uri $collector/`$f }"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($run)))"
  $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask 'start-check' -Trigger (New-ScheduledTaskTrigger -AtLogOn -User "$env:COMPUTERNAME\$user") -Action $action -Principal $principal -Force | Out-Null
  "ready: $scenario as $user"
} catch { "FAILED: $_ $($_.ScriptStackTrace)" }
Stop-Transcript | Out-Null
Invoke-WebRequest -UseBasicParsing -Method Put -InFile "$work\setup.txt" -Uri "$collector/setup.txt" | Out-Null
# The image's own first sign-in steps are still running.
Start-Sleep -Seconds 45
shutdown.exe /r /t 0 /f
