'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream');
const { test } = require('node:test');
const { describeCurlFailure } = require('../src/main/connectivity-probes');

// Execute the production functions with OS/Electron dependencies replaced.
// No app boot, elevation, processes, or machine network settings are involved.
const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8').replace(/\r\n/g, '\n');
function loadFunctions(names, bindings) {
  const functions = names.map((name) => {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
    assert.ok(match, `production function ${name} exists`);
    const end = source.indexOf('\n}', match.index);
    assert.ok(end > match.index, `production function ${name} ends`);
    return source.slice(match.index, end + 2);
  });
  const context = vm.createContext(bindings);
  vm.runInContext(functions.join('\n'), context);
  return context;
}

function stopContext(overrides = {}) {
  const calls = [];
  const bindings = {
    process: { platform: 'darwin' },
    cancelRequested: false,
    elevatedCancelFile: null,
    macNetworkSettings: { restore: () => { calls.push('network-restore'); return { ok: true }; } },
    prepareHostsRemoval: () => ({ changed: true }),
    disableQuicBlock: async () => ({ ok: true }),
    applyHostsRemovalWindows: () => ({ ok: true }),
    stopWinwsMonitor: () => {},
    proxyGeneration: 1,
    proxyProcess: { kill: () => calls.push('child-kill') },
    execSync: () => {},
    isSearching: false,
    isConnected: true,
    currentStrategy: 'test',
    currentOutcome: { level: 'full' },
    connectedSince: 123,
    strategyProgress: { current: 1 },
    cleanupFailed: false,
    lastError: null,
    lastErrorCode: null,
    clearError: () => calls.push('clear-error'),
    updateTrayMenu: () => {},
    sendStatus: () => calls.push('status'),
    sendLog: (event) => calls.push(event),
    ...overrides
  };
  return { calls, context: loadFunctions(['performStopProxy', 'logPendingNetworkRestore'], bindings) };
}

test('performStopProxy waits for macOS cleanup before reporting success', async () => {
  let finishCleanup;
  const cleanup = new Promise((resolve) => { finishCleanup = resolve; });
  const { calls, context } = stopContext({ disableQuicBlock: () => cleanup });
  let settled = false;
  const stopped = context.performStopProxy().then((result) => { settled = true; return result; });
  await Promise.resolve();
  assert.equal(context.cancelRequested, true);
  assert.equal(settled, false, 'disconnect must await the elevated cleanup callback');
  assert.deepEqual(calls, ['network-restore', 'child-kill']);
  finishCleanup({ ok: true });
  const result = await stopped;
  assert.equal(result.success, true);
  assert.equal(context.cleanupFailed, false);
  assert.equal(context.proxyProcess, null);
  assert.equal(context.isConnected, false);
  assert.ok(calls.includes('clear-error'));
});

for (const platformCleanup of ['mac', 'windows']) {
  test(`performStopProxy preserves ${platformCleanup} cleanup failure and does not claim success`, async () => {
    const failing = { ok: false, error: 'cleanup denied' };
    const overrides = platformCleanup === 'mac'
      ? { disableQuicBlock: async () => failing }
      : { applyHostsRemovalWindows: () => failing };
    const { calls, context } = stopContext(overrides);
    const result = await context.performStopProxy();
    assert.equal(result.success, false);
    assert.equal(result.error, 'cleanup denied');
    assert.equal(context.cleanupFailed, true);
    assert.equal(context.lastErrorCode, 'CLEANUP_FAILED');
    assert.equal(calls.includes('clear-error'), false);
  });
}

test('performStopProxy treats failed macOS network restoration as a cleanup failure', async () => {
  const { context } = stopContext({
    macNetworkSettings: { restore: () => ({ ok: false, error: 'DNS restore denied' }) }
  });
  const result = await context.performStopProxy();
  assert.equal(result.success, false);
  assert.equal(result.error, 'DNS restore denied');
  assert.equal(context.cleanupFailed, true);
  assert.equal(context.lastErrorCode, 'CLEANUP_FAILED');
});

test('performStopProxy warns about an unavailable network service without blocking reconnect', async () => {
  const { calls, context } = stopContext({
    macNetworkSettings: { restore: () => ({ ok: true, pendingService: true }) }
  });
  const result = await context.performStopProxy();
  assert.equal(result.success, true);
  assert.equal(context.cleanupFailed, false);
  assert.ok(calls.some((call) => call.type === 'warning' && call.message.includes('недоступна')));
});

test('the log says "by the user" only when the user disconnected', async () => {
  for (const [byUser, isConnected, logged] of [[true, true, true], [false, true, false], [true, false, false]]) {
    const { calls, context } = stopContext({ isConnected });
    await context.performStopProxy({ byUser });
    assert.equal(calls.some((call) => call.message === 'Отключено пользователем'), logged);
  }
});

test('a connection reset in the middle of a download fails instead of hanging forever', async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-length': '1000000' });
    response.write(Buffer.alloc(16000));
    setTimeout(() => response.socket.destroy(), 30);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-download-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'archive.zip');
  const context = loadFunctions(['downloadFileDirect'], { fs, https: http, pipeline, mainWindow: null, ipv4Lookup: undefined });
  let timer;
  const hung = new Promise((resolve) => { timer = setTimeout(() => resolve('hung'), 3000); });
  const outcome = await Promise.race([
    context.downloadFileDirect(`http://127.0.0.1:${server.address().port}/`, dest).then(() => 'saved', (error) => error.message), hung]);
  clearTimeout(timer);
  // downloadFile() retries and then switches to a mirror on this code.
  assert.match(outcome, /ECONNRESET/);
  assert.equal(fs.existsSync(dest), false, 'a truncated archive is not left behind');
});

test('a probe can never bypass the strategy through NO_PROXY or a personal .curlrc', { skip: process.platform === 'win32' }, async (t) => {
  const server = http.createServer((_request, response) => response.end('direct'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-curl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, '.curlrc'), 'noproxy = "*"\n');
  const context = loadFunctions(['readBodySample', 'testSingleConnection'], {
    fs, path, process, Buffer, probeCounter: 0, BODY_SAMPLE_BYTES: 1024, lastProbeFailure: null, describeCurlFailure,
    app: { getPath: () => home }, probeRequest: () => ({}), validateProbe: (_url, status) => status === 200,
    execFile: (file, args, options, done) => execFile(file, args,
      { ...options, env: { ...process.env, HOME: home, CURL_HOME: home, NO_PROXY: '*', no_proxy: '*' } }, done)
  });
  // Nothing listens on port 9: only a request that skipped the proxy can pass.
  assert.equal(await context.testSingleConnection(9, 3, `http://127.0.0.1:${server.address().port}/`), false);
  assert.equal(context.lastProbeFailure, 'локальный прокси не отвечает', 'the reason is kept for the log');
});

function statusContext(overrides) {
  const sent = [];
  return { sent, context: loadFunctions(['sendStatus'], {
    mainWindow: { webContents: { send: (_channel, status) => sent.push(status) } },
    fs, getBinaryPath: () => '', isConnected: false, isSearching: false, isDownloading: false,
    currentOutcome: null, currentStrategy: null, lastError: null, lastErrorCode: null,
    disconnectReason: null, connectedSince: null, strategyProgress: null, ...overrides
  }) };
}

test('every status tells the window that a search is running, also when it was not started there', () => {
  const searching = statusContext({ isSearching: true });
  searching.context.sendStatus();
  assert.equal(searching.sent[0].searching, true);
  const connected = statusContext({ isSearching: true, isConnected: true });
  connected.context.sendStatus();
  assert.equal(connected.sent[0].searching, false);
  const handler = source.slice(source.indexOf("ipcMain.handle('get-status'"));
  assert.match(handler.slice(0, handler.indexOf('\n});')), /searching: isSearching && !isConnected/);
});

function recoveryContext({ platform = 'darwin', leftover = null, hosts = null, answer = 0, ...overrides } = {}) {
  const calls = [];
  const context = loadFunctions(['recoverInterruptedSession'], {
    process: { platform }, isConnected: false, isSearching: false,
    mainWindow: { isVisible: () => false, once: (event, callback) => { calls.push(event); callback(); } },
    quicBlockEnabled: false, pfEnableToken: null,
    macPfSession: platform === 'darwin' ? { load: () => leftover } : null,
    prepareHostsRemoval: () => hosts,
    applyHostsRemovalWindows: () => { calls.push('hosts-removed'); return { ok: true }; },
    dialog: { showMessageBox: async () => { calls.push('asked'); return { response: answer }; } },
    stopProxy: async () => { calls.push('cleanup'); return { success: true }; },
    sendLog: () => {}, ...overrides
  });
  return { calls, context };
}

test('a clean previous exit asks nothing at launch', async () => {
  const { calls, context } = recoveryContext();
  await context.recoverInterruptedSession();
  assert.deepEqual(calls, []);
});

test('pf rules and hosts left by a crash are offered for removal at the next macOS launch', async () => {
  const { calls, context } = recoveryContext({ leftover: { rules: true, token: '42' }, hosts: { next: '' } });
  await context.recoverInterruptedSession();
  assert.deepEqual(calls, ['show', 'asked', 'cleanup'], 'the question waits for the window');
  assert.equal(context.quicBlockEnabled, true);
  assert.equal(context.pfEnableToken, '42');
});

test('postponing keeps the leftovers known, so the next disconnect or quit removes them', async () => {
  const { calls, context } = recoveryContext({ leftover: { rules: true, token: '42' }, answer: 1 });
  await context.recoverInterruptedSession();
  assert.deepEqual(calls, ['show', 'asked']);
  assert.equal(context.quicBlockEnabled, true);
});

test('Windows removes a leftover hosts block at launch without a question', async () => {
  const { calls, context } = recoveryContext({ platform: 'win32', hosts: { next: '' } });
  await context.recoverInterruptedSession();
  assert.deepEqual(calls, ['hosts-removed']);
});

test('auto-connect rewrites both itself, so launch only remembers what is left', async () => {
  for (const platform of ['darwin', 'win32']) {
    const { calls, context } = recoveryContext({ platform, hosts: { next: '' }, leftover: { rules: true, token: '42' } });
    await context.recoverInterruptedSession({ willReconnect: true });
    assert.deepEqual(calls, []);
    assert.equal(context.quicBlockEnabled, platform === 'darwin');
  }
});

test('turning automatic updates off also cancels the install on quit', () => {
  const start = source.indexOf("ipcMain.handle('set-auto-update'");
  const block = source.slice(start, source.indexOf('\n});', start) + 4);
  let handler;
  let settings = { autoUpdate: true };
  const autoUpdater = { autoDownload: true, autoInstallOnAppQuit: true };
  const { resolveUpdateMode } = require('../src/main/update-mode');
  const context = loadFunctions(['applyUpdateMode'], {
    process: { platform: 'win32' }, isDev: false, autoUpdater, resolveUpdateMode,
    loadSettings: () => ({ ...settings }), saveSettings: (next) => { settings = next; },
    ipcMain: { handle: (_name, callback) => { handler = callback; } }
  });
  vm.runInContext(block, context);
  handler(null, false);
  assert.deepEqual(autoUpdater, { autoDownload: false, autoInstallOnAppQuit: false });
  handler(null, true);
  assert.deepEqual(autoUpdater, { autoDownload: true, autoInstallOnAppQuit: true });
});
