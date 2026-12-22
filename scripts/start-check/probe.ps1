# TEMPORARY, test branch only: never merge.
# Does the installed app start under this account's token, and if not, what does
# Windows answer to the call Chromium makes for its sandboxed children?
# Changes nothing in the installed app: variants run from copies of the exe that
# differ only in the requested execution level. Windows PowerShell 5.1, ASCII.
param([string]$Out = "$env:TEMP\probe.json", [string]$Scenario = 'runner')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dir = Join-Path $env:ProgramFiles 'UnblockPro'
$exe = Join-Path $dir 'UnblockPro.exe'

Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.ComponentModel; using System.IO;
using System.Runtime.InteropServices; using System.Security.Principal; using System.Text;
public static class StartProbe {
  [StructLayout(LayoutKind.Sequential)] public struct SidAttr { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct StartupInfo {
    public int cb; public string reserved; public string desktop; public string title;
    public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2Size;
    public IntPtr reserved2, stdIn, stdOut, stdErr; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int used);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr token, uint flags,
    int denyCount, [In] SidAttr[] deny, int deleteCount, IntPtr delete, int restrictCount, [In] SidAttr[] restrict, out IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token,
    string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags,
    IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo info);

  static IntPtr Info(IntPtr token, int kind) {
    int size; GetTokenInformation(token, kind, IntPtr.Zero, 0, out size);
    IntPtr buffer = Marshal.AllocHGlobal(size);
    if (!GetTokenInformation(token, kind, buffer, size, out size)) throw new Win32Exception();
    return buffer;
  }
  static string Describe(IntPtr token) {
    string[] names = { "?", "Default", "Full", "Limited" };
    return "type=" + names[Marshal.ReadInt32(Info(token, 18))] + " elevated=" + Marshal.ReadInt32(Info(token, 20));
  }
  static IntPtr Open(int pid) {
    IntPtr token;
    IntPtr process = pid == 0 ? GetCurrentProcess() : OpenProcess(0x1000, false, pid);
    if (!OpenProcessToken(process, pid == 0 ? 0xF01FFu : 8u, out token)) throw new Win32Exception();
    return token;
  }
  public static string Token(int pid) { return Describe(Open(pid)); }

  // The same shape as USER_LOCKDOWN in Chromium's restricted_token_utils.cc:
  // every group and the user deny-only, privileges gone, restricted to NULL SID.
  static IntPtr Lockdown() {
    IntPtr token = Open(0), result;
    List<SidAttr> deny = new List<SidAttr>();
    IntPtr groups = Info(token, 2);
    int size = Marshal.SizeOf(typeof(SidAttr));
    for (int i = 0; i < Marshal.ReadInt32(groups); i++) {
      SidAttr group = (SidAttr)Marshal.PtrToStructure(new IntPtr(groups.ToInt64() + IntPtr.Size + i * size), typeof(SidAttr));
      if ((group.Attributes & 0x20) != 0 || (group.Attributes & 0xC0000000) == 0xC0000000) continue;
      group.Attributes = 0; deny.Add(group);
    }
    SidAttr user = (SidAttr)Marshal.PtrToStructure(Info(token, 1), typeof(SidAttr));
    user.Attributes = 0; deny.Add(user);
    byte[] bytes = new byte[12]; new SecurityIdentifier("S-1-0-0").GetBinaryForm(bytes, 0);
    SidAttr none = new SidAttr(); none.Sid = Marshal.AllocHGlobal(bytes.Length); Marshal.Copy(bytes, 0, none.Sid, bytes.Length);
    if (!CreateRestrictedToken(token, 1, deny.Count, deny.ToArray(), 0, IntPtr.Zero, 1, new SidAttr[] { none }, out result)) throw new Win32Exception();
    return result;
  }
  public static string LockdownToken() { return Describe(Lockdown()); }
  public static string Spawn(string file) {
    StartupInfo startup = new StartupInfo(); startup.cb = Marshal.SizeOf(typeof(StartupInfo));
    ProcessInfo info;
    if (!CreateProcessAsUserW(Lockdown(), file, new StringBuilder("\"" + file + "\" --type=probe"), IntPtr.Zero, IntPtr.Zero, false,
        0x4 | 0x8, IntPtr.Zero, null, ref startup, out info)) {
      int error = Marshal.GetLastWin32Error();
      return "error " + error + ": " + new Win32Exception(error).Message;
    }
    TerminateProcess(info.process, 0); CloseHandle(info.thread); CloseHandle(info.process);
    return "created";
  }
  // Same length on disk: the freed characters become spaces after the attribute.
  public static int CopyWithLevel(string from, string to, string level) {
    byte[] data = File.ReadAllBytes(from); byte[] old = Encoding.ASCII.GetBytes("requireAdministrator"); int patched = 0;
    for (int i = 7; i < data.Length - old.Length; i++) {
      if (data[i] != old[0]) continue;
      int j = 1; while (j < old.Length && data[i + j] == old[j]) j++;
      if (j < old.Length || Encoding.ASCII.GetString(data, i - 7, 6) != "level=") continue;
      byte quote = data[i + old.Length];
      byte[] value = Encoding.ASCII.GetBytes(level + (char)quote + new string(' ', old.Length - level.Length));
      Buffer.BlockCopy(value, 0, data, i, value.Length); patched++;
    }
    File.WriteAllBytes(to, data); return patched;
  }
}
'@

$result = [ordered]@{ scenario = $Scenario }
function Record([string]$name, $value) {
  $result[$name] = $value
  Write-Host "$name = $($value | ConvertTo-Json -Compress -Depth 4)"
  [IO.File]::WriteAllText($Out, ($result | ConvertTo-Json -Depth 4))
}

function Test-Start([string]$name, [string]$file, [string[]]$arguments) {
  $process = Get-Process | Where-Object { $_.Path -like "$dir\*" }
  if ($process) { throw "already running: $($process.Name)" }
  $log = Join-Path $env:TEMP "$name.err"
  $app = Start-Process $file -ArgumentList (@('--enable-logging=stderr') + $arguments) -RedirectStandardError $log -PassThru
  [void]$app.Handle # keeps ExitCode readable after the process is gone
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.Elapsed.TotalSeconds -lt 12 -and -not $app.HasExited) { Start-Sleep -Milliseconds 250 }
  $alive = -not $app.HasExited
  $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id)" | Where-Object { $_.CommandLine -match '--type=([\w-]+)' } | ForEach-Object { $Matches[1] } | Sort-Object)
  $app.Refresh()
  $window = $alive -and $app.MainWindowHandle -ne [IntPtr]::Zero
  $facts = [ordered]@{ alive = $alive; window = $window; children = $children }
  if ($alive) { $facts.token = [StartProbe]::Token($app.Id) } else { $facts.exit = '0x{0:X8}' -f $app.ExitCode; $facts.seconds = [math]::Round($clock.Elapsed.TotalSeconds, 1) }
  Get-Process | Where-Object { $_.Path -eq $file } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  $facts.errors = @(Get-Content $log -ErrorAction SilentlyContinue | Select-String 'launch failed|FATAL|launch-failed' | ForEach-Object { $_.Line -replace '^\[[^\]]*\]\s*', '' } | Select-Object -Unique)
  Record $name $facts
}

try {
  $policy = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  Record 'windows' "$((Get-CimInstance Win32_OperatingSystem).Caption) $([Environment]::OSVersion.Version)"
  Record 'account' "$env:USERNAME $(([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value -replace '^.*-', 'RID ')"
  Record 'enableLUA' $policy.EnableLUA
  Record 'filterAdministratorToken' $policy.FilterAdministratorToken
  Record 'ownToken' ([StartProbe]::Token(0))
  $explorer = Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($explorer) { Record 'desktopToken' ([StartProbe]::Token($explorer.Id)) }
  Record 'lockdownToken' ([StartProbe]::LockdownToken())

  $data = Join-Path $env:APPDATA 'unblock-pro'
  New-Item -ItemType Directory -Force $data | Out-Null
  [IO.File]::WriteAllText("$data\settings.json", '{"autoStart":false,"autoConnect":false,"autoUpdate":false,"selectedStrategy":"auto"}')

  Record 'spawn_shipped' ([StartProbe]::Spawn($exe))
  foreach ($level in 'highestAvailable', 'asInvoker') {
    Record "patched_$level" ([StartProbe]::CopyWithLevel($exe, "$dir\probe-$level.exe", $level))
    Record "spawn_$level" ([StartProbe]::Spawn("$dir\probe-$level.exe"))
  }
  Test-Start 'start_shipped' $exe @()
  Test-Start 'start_shipped_noSandbox' $exe @('--no-sandbox')
  Test-Start 'start_highestAvailable' "$dir\probe-highestAvailable.exe" @()
  Test-Start 'start_asInvoker' "$dir\probe-asInvoker.exe" @()
  $env:__COMPAT_LAYER = 'RunAsInvoker'
  Test-Start 'start_shipped_compatLayer' $exe @()
  $env:__COMPAT_LAYER = $null
  Record 'done' $true
} catch {
  Record 'error' "$_ $($_.ScriptStackTrace)"
} finally {
  Remove-Item "$dir\probe-*.exe" -Force -ErrorAction SilentlyContinue
}
