# TEMPORARY, test branch only: never merge. Runs once inside a throwaway VM:
# picks the account and UAC state for the scenario, installs the app, restarts,
# and lets verify.ps1 watch that account open the app after sign-in.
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
  # Nobody is there to answer, so the split-token administrator is elevated
  # without a question; the token he gets is the same.
  Set-ItemProperty $policy ConsentPromptBehaviorAdmin 0 -Type DWord
  Set-ItemProperty $policy PromptOnSecureDesktop 1 -Type DWord
  New-Item -Force 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' | Out-Null
  Set-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' DisablePrivacyExperience 1 -Type DWord
  $user = 'Docker'
  if ($scenario -in 'administrator', 'standard') {
    $password = [Guid]::NewGuid().ToString('N') + 'aA1!'
    $secret = ConvertTo-SecureString $password -AsPlainText -Force
    if ($scenario -eq 'administrator') {
      $account = Get-LocalUser | Where-Object { $_.SID.Value -like '*-500' }
      $account | Set-LocalUser -Password $secret
      $account | Enable-LocalUser
    } else {
      $account = New-LocalUser -Name 'plain' -Password $secret
      Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $account
      # Typed into the UAC prompt by the host; exists only in this VM.
      Set-LocalUser 'Docker' -Password (ConvertTo-SecureString 'startcheck1' -AsPlainText -Force)
    }
    $user = $account.Name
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
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut('C:\u.lnk')
  $link.TargetPath = Join-Path $env:ProgramFiles 'UnblockPro\UnblockPro.exe'
  $link.Save()
  Set-Content "$work\user.txt" $user -NoNewline -Encoding ascii
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File $oem\verify.ps1"
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask 'start-check' -Trigger (New-ScheduledTaskTrigger -AtLogOn -User "$env:COMPUTERNAME\$user") -Action $action -Principal $principal -Force | Out-Null
  "ready: $scenario as $user"
} catch { "FAILED: $_ $($_.ScriptStackTrace)" }
Stop-Transcript | Out-Null
Invoke-WebRequest -UseBasicParsing -Method Put -InFile "$work\setup.txt" -Uri "$collector/setup.txt" | Out-Null
# The image's own first sign-in steps are still running.
Start-Sleep -Seconds 45
shutdown.exe /r /t 0 /f
