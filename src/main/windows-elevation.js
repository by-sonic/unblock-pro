'use strict';

// The app needs administrator rights, but its manifest must not demand them.
// Chromium starts its sandboxed processes from the same exe with a stripped
// token. When UAC has not split the administrator's token (the built-in
// Administrator account), Windows treats that stripped token as not elevated
// and refuses a requireAdministrator exe with ERROR_ELEVATION_REQUIRED (740):
// no GPU process, and the app exits before its window appears
// (electron/electron#33131). Hence highestAvailable, which still elevates every
// administrator. Only accounts without such rights start unelevated with it, so
// for them the app raises here the prompt the old manifest used to raise.
const { execFileSync } = require('node:child_process');
const { systemPowerShellPath } = require('./windows-protected-runtime');

const RELAUNCH_FLAG = '--elevated-relaunch';
const DECLINED = 2;

function buildElevatedRelaunchScript(executablePath) {
  const payload = Buffer.from(JSON.stringify({ executablePath, flag: RELAUNCH_FLAG }), 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
try {
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
  $start = New-Object Diagnostics.ProcessStartInfo $request.executablePath, $request.flag
  $start.UseShellExecute = $true
  $start.Verb = 'runas'
  [void][Diagnostics.Process]::Start($start)
  exit 0
} catch {
  # ERROR_CANCELLED: the user said no.
  if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { exit ${DECLINED} }
  exit 1
}
`;
}

function relaunchElevated({ executablePath, run = execFileSync, getPowerShellPath = systemPowerShellPath }) {
  const script = buildElevatedRelaunchScript(executablePath);
  try {
    // No timeout: it returns once the user has answered the prompt.
    run(getPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      stdio: 'ignore', windowsHide: true
    });
    return 'started';
  } catch (error) {
    return error.status === DECLINED ? 'declined' : 'failed';
  }
}

// False when this copy must quit: an elevated one took over, or the user
// declined. The write probe is only a shortcut that spares administrators the
// PowerShell start; a failed probe proves nothing and is checked properly.
function shouldStartHere({ platform, isPackaged, argv, canWriteInstalledFiles, isRunningAsAdmin, relaunch }) {
  if (platform !== 'win32' || !isPackaged || argv.includes(RELAUNCH_FLAG)) return true;
  if (canWriteInstalledFiles() || isRunningAsAdmin()) return true;
  return relaunch() === 'failed';
}

module.exports = { RELAUNCH_FLAG, buildElevatedRelaunchScript, relaunchElevated, shouldStartHere };
