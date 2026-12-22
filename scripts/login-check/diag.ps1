# TEMPORARY, test branch only. Why does the installed app die at start on the
# runner? Same launch for the released and the new build, with and without the
# Chromium sandbox. Collects evidence, asserts nothing.
param([string]$Setup, [string]$AppArguments)
$dir = Join-Path $env:ProgramFiles 'UnblockPro'
$exe = "$dir\UnblockPro.exe"
$data = Join-Path $env:APPDATA 'unblock-pro'
$p = Start-Process $Setup '/S' -Wait -PassThru
"setup $(Split-Path -Leaf $Setup) exit $($p.ExitCode); arguments: $AppArguments"
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class T {
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr t, int kind, out int value, int size, out int used);
  public static int Get(int kind) { int v, u; GetTokenInformation(System.Security.Principal.WindowsIdentity.GetCurrent().Token, kind, out v, 4, out u); return v; }
}
'@
"token: elevationType=$([T]::Get(18)) (1 default, 2 full, 3 limited) elevated=$([T]::Get(20))"
New-Item -ItemType Directory -Force $data | Out-Null
[IO.File]::WriteAllText("$data\settings.json", '{"autoStart":true,"autoConnect":false,"autoUpdate":false,"selectedStrategy":"auto"}')
$arguments = @('--enable-logging=stderr') + @($AppArguments -split ' ' | Where-Object { $_ })
Start-Process $exe -ArgumentList $arguments -RedirectStandardOutput "$env:TEMP\out.txt" -RedirectStandardError "$env:TEMP\err.txt"
foreach ($i in 1..6) {
  Start-Sleep 5
  $tasks = @(Get-ScheduledTask -TaskPath '\UnblockPro\' -ErrorAction SilentlyContinue).Count
  "$($i * 5)s app processes=$(@(Get-Process UnblockPro -ErrorAction SilentlyContinue).Count) tasks=$tasks"
}
'===== Run'; (Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run').GetValueNames() | ForEach-Object { "$_ = $((Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run').GetValue($_))" }
'===== log'; Get-Content "$data\unblockpro.log" -Encoding utf8 -Tail 15
'===== stderr'; Get-Content "$env:TEMP\err.txt" -Tail 12
exit 0
