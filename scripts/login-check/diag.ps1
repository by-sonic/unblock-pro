# TEMPORARY, test branch only. Shows what the installed app does on the runner
# when autostart is saved as on. Collects evidence, asserts nothing.
param([string]$Setup, [ValidateSet('direct', 'explorer-env')][string]$Mode)
$dir = Join-Path $env:ProgramFiles 'UnblockPro'
$exe = "$dir\UnblockPro.exe"
$data = Join-Path $env:APPDATA 'unblock-pro'
$p = Start-Process $Setup '/S' -Wait -PassThru
"setup exit $($p.ExitCode); session $((Get-Process -Id $PID).SessionId); explorer: $(@(Get-Process explorer -ErrorAction SilentlyContinue).Count)"
New-Item -ItemType Directory -Force $data | Out-Null
[IO.File]::WriteAllText("$data\settings.json", '{"autoStart":true,"autoConnect":false,"autoUpdate":false,"selectedStrategy":"auto"}')
if ($Mode -eq 'explorer-env') { $env:PSModulePath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine') }
"PSModulePath: $env:PSModulePath"
Start-Process $exe -ArgumentList '--enable-logging=file', "--log-file=$env:TEMP\chrome.log" -RedirectStandardOutput "$env:TEMP\out.txt" -RedirectStandardError "$env:TEMP\err.txt"
foreach ($i in 1..9) {
  Start-Sleep 5
  $tasks = @(Get-ScheduledTask -TaskPath '\UnblockPro\' -ErrorAction SilentlyContinue)
  $running = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(UnblockPro|powershell)\.exe$' } | ForEach-Object { "$($_.Name):$($_.ProcessId)<-$($_.ParentProcessId)" }
  "$($i * 5)s tasks=$($tasks.Count) $($running -join ' ')"
}
foreach ($f in "$data\unblockpro.log", "$env:TEMP\out.txt", "$env:TEMP\err.txt", "$env:TEMP\chrome.log") { "===== $f"; if (Test-Path $f) { Get-Content $f -Encoding utf8 -Tail 40 } else { 'missing' } }
'===== all tasks named like ours'; Get-ScheduledTask | Where-Object { "$($_.TaskPath)$($_.TaskName)" -match 'unblock|autostart' } | Format-List TaskPath, TaskName, State | Out-String
'===== settings folders'; Get-ChildItem $env:APPDATA -Directory | Where-Object Name -match 'unblock' | ForEach-Object { $_.FullName; Get-ChildItem $_.FullName | Select-Object -ExpandProperty Name }
'===== settings now'; Get-Content "$data\settings.json"
'===== our script, run directly from Electron'
Get-Process UnblockPro -ErrorAction SilentlyContinue | Stop-Process -Force
$env:ELECTRON_RUN_AS_NODE = '1'
$js = "const s=Date.now();require(process.argv[1]).setWindowsAutostart({enabled:true,executablePath:process.execPath}).then(r=>console.log(JSON.stringify(r),Date.now()-s,'ms'))"
& $exe -e $js "$dir\resources\app.asar\src\main\windows-autostart.js" 2>&1 | Out-String
exit 0
