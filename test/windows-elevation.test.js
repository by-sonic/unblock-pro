'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { RELAUNCH_FLAG, buildElevatedRelaunchScript, relaunchElevated, shouldStartHere } = require('../src/main/windows-elevation');

const exe = 'C:\\Program Files\\UnblockPro\\UnblockPro.exe';

function start(overrides = {}) {
  const calls = [];
  const result = shouldStartHere({
    platform: 'win32', isPackaged: true, argv: [exe],
    canWriteInstalledFiles: () => { calls.push('write'); return false; },
    isRunningAsAdmin: () => { calls.push('admin'); return false; },
    relaunch: () => { calls.push('relaunch'); return 'started'; },
    ...overrides
  });
  return { result, calls };
}

test('the manifest never demands an administrator token from the sandboxed child processes', () => {
  // Chromium starts its children from the same exe with a stripped token. Under
  // an administrator token that UAC has not split (the built-in Administrator)
  // Windows refuses that with ERROR_ELEVATION_REQUIRED if the manifest says
  // requireAdministrator, and the app dies before its window appears.
  const { build } = require('../package.json');
  assert.equal(build.win.requestedExecutionLevel, 'highestAvailable');
});

test('an administrator starts at once, without running PowerShell', () => {
  const { result, calls } = start({ canWriteInstalledFiles: () => true });
  assert.equal(result, true);
  assert.deepEqual(calls, []);
});

test('an administrator who cannot write the installed files is still recognised', () => {
  const { result, calls } = start({ isRunningAsAdmin: () => true });
  assert.equal(result, true);
  assert.deepEqual(calls, ['write']);
});

test('an account without administrator rights is asked for them, as the old manifest did', () => {
  const { result, calls } = start();
  assert.equal(result, false);
  assert.deepEqual(calls, ['write', 'admin', 'relaunch']);
});

test('declining the prompt closes the app', () => {
  assert.equal(start({ relaunch: () => 'declined' }).result, false);
});

test('the app opens and explains itself when Windows cannot show the prompt', () => {
  assert.equal(start({ relaunch: () => 'failed' }).result, true);
});

test('a relaunched copy never asks a second time', () => {
  // With UAC off an ordinary account gets the same token back.
  const { result, calls } = start({ argv: [exe, RELAUNCH_FLAG] });
  assert.equal(result, true);
  assert.deepEqual(calls, []);
});

test('development runs and other systems are left alone', () => {
  for (const overrides of [{ isPackaged: false }, { platform: 'darwin' }]) {
    const { result, calls } = start(overrides);
    assert.equal(result, true);
    assert.deepEqual(calls, []);
  }
});

test('the exit code of the relaunch script tells started, declined and failed apart', () => {
  const outcome = (run) => relaunchElevated({ executablePath: exe, run, getPowerShellPath: () => 'ps.exe' });
  assert.equal(outcome(() => ''), 'started');
  assert.equal(outcome(() => { throw Object.assign(new Error('exit'), { status: 2 }); }), 'declined');
  assert.equal(outcome(() => { throw Object.assign(new Error('exit'), { status: 1 }); }), 'failed');
  assert.equal(outcome(() => { throw new Error('ENOENT'); }), 'failed');
});

test('the path reaches PowerShell as data, not as script text', () => {
  const script = buildElevatedRelaunchScript("C:\\it's $(calc)\\UnblockPro.exe");
  assert.doesNotMatch(script, /calc|it's/);
});

test('real PowerShell reports a program that cannot be started as a failure', { skip: process.platform !== 'win32' }, () => {
  const { systemPowerShellPath } = require('../src/main/windows-protected-runtime');
  const script = buildElevatedRelaunchScript('C:\\missing\\UnblockPro.exe');
  const result = spawnSync(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
});

test('the check runs before the single-instance lock and before any window', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const check = main.indexOf('= shouldStartHere(');
  assert.ok(check > 0);
  assert.ok(check < main.indexOf('app.requestSingleInstanceLock()'));
});
