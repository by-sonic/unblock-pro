# TEMPORARY, test branch only: never merge. Runs as SYSTEM after a sign-in and
# watches what happens when that user opens the app from the desktop.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$oem = 'C:\OEM'
$work = 'C:\probe'
$collector = (Get-Content "$oem\collector.txt" -Raw).Trim()
$scenario = (Get-Content "$oem\scenario.txt" -Raw).Trim()
$user = (Get-Content "$work\user.txt" -Raw).Trim()
$exe = Join-Path $env:ProgramFiles 'UnblockPro\UnblockPro.exe'
$result = [ordered]@{ scenario = $scenario }
function Send([string]$file) { Invoke-WebRequest -UseBasicParsing -Method Put -InFile "$work\$file" -Uri "$collector/$file" -TimeoutSec 20 | Out-Null }
function Record([string]$name, $value) {
  $result[$name] = $value
  "$name = $($value | ConvertTo-Json -Compress -Depth 4)"
}
Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class Token {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int used);
  static int Get(IntPtr token, int kind) { int value, used; if (!GetTokenInformation(token, kind, out value, 4, out used)) throw new Win32Exception(); return value; }
  public static string Of(int pid) {
    IntPtr token; if (!OpenProcessToken(OpenProcess(0x1000, false, pid), 8, out token)) throw new Win32Exception();
    return "type=" + new string[] { "?", "Default", "Full", "Limited" }[Get(token, 18)] + " elevated=" + Get(token, 20);
  }
}
'@
function Get-App { @(Get-CimInstance Win32_Process -Filter "Name='UnblockPro.exe'") }
# The host owns the screen and the keyboard: "shot <name>" or "press <keys>".
function Ask-Host([string]$request) {
  Set-Content "$work\host.txt" $request -NoNewline -Encoding ascii
  Send 'host.txt'
  Start-Sleep -Seconds 8
}
function Get-Facts([bool]$prompt) {
  $all = Get-App
  $facts = [ordered]@{ prompt = $prompt; children = @($all | ForEach-Object { if ($_.CommandLine -match '--type=([\w-]+)') { $Matches[1] } } | Sort-Object) }
  $facts.sandboxOff = [bool]($all | Where-Object { $_.CommandLine -match '--no-sandbox' })
  $facts.main = @($all | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { ($_.CommandLine -replace '^"[^"]*"\s*', '') + ' ' + [Token]::Of($_.ProcessId) })
  return $facts
}
function Close-App {
  Get-Process UnblockPro -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
# One process the desktop user starts with an ordinary, unelevated token.
function Open-AsUser([string]$name, [string]$program, [string]$arguments) {
  $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$user" -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask 'start-check-open' -Action (New-ScheduledTaskAction -Execute $program -Argument $arguments) -Principal $principal -Force | Out-Null
  Start-ScheduledTask 'start-check-open'
  Watch-Open $name
}
# The user opens the shortcut from the Run dialog, on the keyboard. Only a real
# keystroke gives the app the foreground, and with it the UAC prompt.
function Open-ByKeyboard([string]$name) {
  Ask-Host 'press meta_l-r'
  Ask-Host 'press c shift-semicolon backslash u dot l n k ret'
  Watch-Open $name
}
function Watch-Open([string]$name) {
  $prompt = $false; $renderer = $null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline -and -not $renderer -and -not $prompt) {
    Start-Sleep -Milliseconds 500
    $prompt = [bool](Get-Process consent -ErrorAction SilentlyContinue)
    $renderer = Get-App | Where-Object { $_.CommandLine -match '--type=renderer' } | Select-Object -First 1
  }
  Start-Sleep -Seconds 6
  Ask-Host "shot $name"
  Record $name (Get-Facts $prompt)
}
try {
  $policy = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  Record 'enableLUA' $policy.EnableLUA
  Record 'user' "$user $((Get-LocalUser $user).SID.Value -replace '^.*-', 'RID ')"
  $deadline = (Get-Date).AddSeconds(240)
  while (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { if ((Get-Date) -gt $deadline) { throw 'nobody signed in' }; Start-Sleep -Seconds 2 }
  Start-Sleep -Seconds 20
  Record 'desktopToken' ([Token]::Of((Get-Process explorer | Select-Object -First 1).Id))
  if ($scenario -eq 'standard') { Open-ByKeyboard 'opened' } else { Open-AsUser 'opened' 'explorer.exe' "`"$exe`"" }
  if ($scenario -eq 'standard') {
    # A real "No": Esc on the prompt. The app must not stay behind.
    Ask-Host 'press esc'
    Start-Sleep -Seconds 10
    Ask-Host 'shot declined'
    Record 'afterDecline' ([ordered]@{ prompt = [bool](Get-Process consent -ErrorAction SilentlyContinue); processes = @(Get-App).Count })
    Close-App
    # And a real "Yes" with the test password vm-setup.ps1 gave the administrator.
    Open-ByKeyboard 'again'
    Ask-Host 'press s t a r t c h e c k 1 ret'
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline -and -not (Get-App | Where-Object { $_.CommandLine -match '--type=renderer' })) { Start-Sleep -Seconds 1 }
    Start-Sleep -Seconds 6
    Ask-Host 'shot approved'
    Record 'approved' (Get-Facts ([bool](Get-Process consent -ErrorAction SilentlyContinue)))
  }
  Close-App
  if ($scenario -eq 'split-token') {
    # The app's own request for rights, for real: started unelevated on purpose,
    # it has to come back elevated (this VM elevates without asking).
    $script = "`$env:__COMPAT_LAYER = 'RunAsInvoker'; Start-Process '$exe'"
    Open-AsUser 'relaunched' 'powershell.exe' "-NoProfile -WindowStyle Hidden -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script)))"
    Close-App
  }
  Record 'done' $true
} catch { Record 'error' "$_ $($_.ScriptStackTrace)" }
[IO.File]::WriteAllText("$work\result.json", ($result | ConvertTo-Json -Depth 4))
Send 'result.json'
