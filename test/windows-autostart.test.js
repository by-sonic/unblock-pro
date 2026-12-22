'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const { buildAutostartScript, setWindowsAutostart } = require('../src/main/windows-autostart');

const root = path.join(__dirname, '..');
const EXE = 'C:\\Program Files\\UnblockPro\\UnblockPro.exe';

function decodeRequest(script) {
  const payload = /FromBase64String\('([^']+)'\)/.exec(script);
  assert.ok(payload, 'the request must travel as base64 data, not as script text');
  return JSON.parse(Buffer.from(payload[1], 'base64').toString('utf8'));
}

test('autostart runs PowerShell through execFile with separate arguments', async () => {
  const calls = [];
  const result = await setWindowsAutostart({
    enabled: true, executablePath: EXE,
    getPowerShellPath: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    run: async (file, args, options) => { calls.push({ file, args, options }); return { stdout: '{"ok":true}\r\n' }; }
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.match(calls[0].file, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(calls[0].args.length, 4);
  assert.notEqual(calls[0].options.shell, true);
  const script = Buffer.from(calls[0].args[3], 'base64').toString('utf16le');
  assert.deepEqual(decodeRequest(script), { enabled: true, executablePath: EXE, taskFolder: 'UnblockPro' });
});

test('a path with quotes or PowerShell syntax stays data', () => {
  const hostile = "C:\\Program Files\\it's $(calc) `\"x\"\\UnblockPro.exe";
  const script = buildAutostartScript({ enabled: true, executablePath: hostile });
  assert.equal(script.includes('calc'), false);
  assert.equal(decodeRequest(script).executablePath, hostile);
});

test('the task starts elevated for this user only and is not limited like a default task', () => {
  const script = buildAutostartScript({ enabled: true, executablePath: EXE });
  // Scheduler defaults would skip a laptop on battery, kill the app after 72
  // hours and run it, with winws, at below-normal priority.
  for (const line of [
    /Triggers\.Create\(9\)/, /\$trigger\.UserId = \$sid/, /Principal\.UserId = \$sid/,
    /Principal\.LogonType = 3/, /Principal\.RunLevel = 1/,
    /DisallowStartIfOnBatteries = \$false/, /StopIfGoingOnBatteries = \$false/,
    /ExecutionTimeLimit = 'PT0S'/, /Settings\.Priority = 5/
  ]) assert.match(script, line);
});

test('a failure reaches the caller instead of leaving a toggle that does nothing', async () => {
  const base = { enabled: true, executablePath: EXE, getPowerShellPath: () => 'powershell.exe' };
  const refused = await setWindowsAutostart({ ...base, run: async () => ({ stdout: '{"ok":false,"error":"Access is denied"}' }) });
  assert.deepEqual(refused, { ok: false, error: 'Access is denied' });
  const crashed = await setWindowsAutostart({ ...base, run: async () => { throw new Error('spawn ENOENT'); } });
  assert.equal(crashed.ok, false);
  assert.match(crashed.error, /ENOENT/);
  const silent = await setWindowsAutostart({ ...base, run: async () => ({ stdout: '' }) });
  assert.equal(silent.ok, false);
});

// ============= main.js wiring =============

const mainSource = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8');

function loadApplyAutoStart(overrides) {
  const start = mainSource.indexOf('let autoStartQueue');
  const end = mainSource.indexOf('\n// The macOS runtime is compiled', start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({ isDev: false, ...overrides });
  return vm.runInContext(mainSource.slice(start, end) + '\napplyAutoStart;', context);
}

test('Windows registers the task and then drops the old Run entry', async () => {
  const events = [];
  const apply = loadApplyAutoStart({
    process: { platform: 'win32', execPath: EXE },
    app: { setLoginItemSettings: (settings) => events.push({ ...settings }) },
    setWindowsAutostart: async (options) => { events.push({ ...options }); return { ok: true }; }
  });
  assert.equal((await apply(true)).ok, true);
  assert.deepEqual(events, [{ enabled: true, executablePath: EXE }, { openAtLogin: false }]);
});

test('a failed task keeps the old Run entry and reports the reason', async () => {
  const apply = loadApplyAutoStart({
    process: { platform: 'win32', execPath: EXE },
    app: { setLoginItemSettings: () => assert.fail('nothing replaced the Run entry yet') },
    setWindowsAutostart: async () => ({ ok: false, error: 'denied' })
  });
  const result = await apply(true);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'denied');
});

test('overlapping changes are applied one after another', async () => {
  const order = [];
  const apply = loadApplyAutoStart({
    process: { platform: 'win32', execPath: EXE },
    app: { setLoginItemSettings: () => {} },
    setWindowsAutostart: async ({ enabled }) => {
      order.push(`start ${enabled}`);
      await new Promise((resolve) => setTimeout(resolve, enabled ? 20 : 0));
      order.push(`end ${enabled}`);
      return { ok: true };
    }
  });
  await Promise.all([apply(true), apply(false)]);
  assert.deepEqual(order, ['start true', 'end true', 'start false', 'end false']);
});

test('macOS keeps its login item exactly as before', async () => {
  const events = [];
  const apply = loadApplyAutoStart({
    process: { platform: 'darwin' },
    app: { setLoginItemSettings: (settings) => events.push({ ...settings }) },
    setWindowsAutostart: () => assert.fail('the Task Scheduler is Windows only')
  });
  await apply(true);
  await apply(false);
  assert.deepEqual(events, [
    { openAtLogin: true, openAsHidden: true }, { openAtLogin: false, openAsHidden: true }
  ]);
});

test('a refused change is not kept in the settings', async () => {
  const start = mainSource.indexOf("ipcMain.handle('set-auto-start'");
  const end = mainSource.indexOf("ipcMain.handle('set-auto-connect'", start);
  assert.ok(start >= 0 && end > start);
  for (const ok of [true, false]) {
    let handler;
    let stored = { autoStart: false, autoConnect: true };
    const logs = [];
    vm.runInNewContext(mainSource.slice(start, end), {
      ipcMain: { handle: (_name, callback) => { handler = callback; } },
      loadSettings: () => ({ ...stored }), saveSettings: (next) => { stored = { ...next }; },
      applyAutoStart: async () => (ok ? { ok: true } : { ok: false, error: 'denied' }),
      sendLog: (entry) => logs.push(entry)
    });
    const result = await handler(null, true);
    assert.equal(result.success, ok);
    assert.deepEqual(stored, { autoStart: ok, autoConnect: true });
    assert.equal(logs.length, ok ? 0 : 1);
    if (!ok) assert.equal(result.error, 'denied');
  }
});

test('the switch goes back when the change was refused', async () => {
  const renderer = fs.readFileSync(path.join(root, 'src/renderer/renderer.js'), 'utf8');
  const start = renderer.indexOf("autostartToggle.addEventListener('change'");
  const end = renderer.indexOf("autoconnectToggle.addEventListener('change'", start);
  assert.ok(start >= 0 && end > start);
  for (const success of [true, false]) {
    let changed;
    const errors = [];
    const autostartToggle = { checked: true, disabled: false, addEventListener: (_event, callback) => { changed = callback; } };
    vm.runInNewContext(renderer.slice(start, end), {
      autostartToggle, showError: (...args) => errors.push(args), Error,
      window: { api: { setAutoStart: async () => {
        assert.equal(autostartToggle.disabled, true, 'a second click must wait for the first');
        return success ? { success } : { success, error: 'denied' };
      } } }
    });
    await changed();
    assert.equal(autostartToggle.checked, success);
    assert.equal(autostartToggle.disabled, false);
    assert.deepEqual(errors, success ? [] : [['AUTOSTART_FAILED', 'denied']]);
  }
});

// ============= uninstaller =============

test('the uninstaller removes the task, but not while updating', () => {
  const installer = fs.readFileSync(path.join(root, 'build/installer.nsh'), 'utf8');
  const body = /!macro customUnInstall\r?\n([\s\S]*?)!macroend/.exec(installer)[1];
  const guarded = /\$\{ifNot\} \$\{isUpdated\}([\s\S]*?)\$\{endIf\}/.exec(body);
  assert.ok(guarded, 'electron-builder runs the old uninstaller with --updated on every update');
  assert.match(guarded[1], /uninstall-remove-autostart\.ps1/);
  assert.doesNotMatch(body.replace(guarded[0], ''), /uninstall-remove-autostart/);

  const shipped = require('../package.json').build.extraResources.map((entry) => entry.to);
  assert.ok(shipped.includes('uninstall-remove-autostart.ps1'));
  const script = fs.readFileSync(path.join(root, 'scripts/uninstall-remove-autostart.ps1'), 'utf8');
  assert.match(script, /^[\x00-\x7F]*$/, 'PowerShell 5.1 misreads UTF-8 without a BOM');
});

// ============= real Task Scheduler (Windows, elevated: the CI runner) =============

const POWERSHELL = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function readTasks(taskFolder) {
  const command = `$tasks = @(Get-ScheduledTask -TaskPath '\\${taskFolder}\\' -ErrorAction SilentlyContinue | ForEach-Object { Export-ScheduledTask -TaskPath $_.TaskPath -TaskName $_.TaskName }); ConvertTo-Json -Compress -InputObject $tasks`;
  return JSON.parse(execFileSync('powershell.exe', [...POWERSHELL, '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 60000 }));
}

function isElevated() {
  try { execFileSync('fltmc.exe', [], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
}

test('a real task is created, survives a repeat, and is removed again', { skip: process.platform !== 'win32' || !isElevated() }, async (t) => {
  // A folder of its own, so running the tests never touches a real install.
  const taskFolder = `UnblockPro-test-${process.pid}`;
  const uninstallScript = path.join(root, 'scripts/uninstall-remove-autostart.ps1');
  const uninstall = () => execFileSync('powershell.exe', [...POWERSHELL, '-File', uninstallScript, '-TaskFolder', taskFolder], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  t.after(uninstall);
  const executablePath = path.win32.join(process.env.ProgramFiles, 'UnblockPro test', 'UnblockPro.exe');
  const set = (enabled, exe = executablePath) => setWindowsAutostart({ enabled, executablePath: exe, taskFolder });

  assert.deepEqual(await set(false), { ok: true }, 'nothing to remove is not an error');
  assert.deepEqual(await set(true), { ok: true });
  assert.deepEqual(await set(true), { ok: true });
  const tasks = readTasks(taskFolder);
  assert.equal(tasks.length, 1);
  assert.ok(tasks[0].includes(executablePath), tasks[0]);
  for (const element of [
    /<LogonTrigger>[\s\S]*<UserId>[^<]+<\/UserId>[\s\S]*<\/LogonTrigger>/, /<RunLevel>HighestAvailable<\/RunLevel>/,
    /<LogonType>InteractiveToken<\/LogonType>/, /<DisallowStartIfOnBatteries>false</, /<StopIfGoingOnBatteries>false</,
    /<ExecutionTimeLimit>PT0S</, /<Priority>5</
  ]) assert.match(tasks[0], element);

  assert.deepEqual(await set(false), { ok: true });
  assert.deepEqual(readTasks(taskFolder), []);

  // An elevated task pointing at a user-writable file would hand out admin rights.
  const outside = await set(true, 'C:\\Users\\Public\\UnblockPro.exe');
  assert.equal(outside.ok, false);
  assert.deepEqual(readTasks(taskFolder), []);

  assert.deepEqual(await set(true), { ok: true });
  uninstall();
  assert.deepEqual(readTasks(taskFolder), []);
});
