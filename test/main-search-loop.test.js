'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const outcomes = require('../src/main/strategy-outcome');
const lifecycle = require('../src/main/process-lifecycle');
const { targetHost } = require('../src/main/custom-target');
const { PATIENT_TIMEOUTS, PROBE_TIMEOUTS } = require('../src/main/connectivity-probes');

// Runs the production strategy loop. Engine processes, probes and system
// settings are fakes: nothing is spawned and no network is used.
const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('async function runProxyStartAttempt()');
const loop = source.slice(start, source.indexOf('\n}', start) + 2);

function search({ strategies, answers, mediaProbe = { exhausted: () => false }, ...overrides }) {
  const tried = [];
  const logs = [];
  const committed = [];
  const context = vm.createContext({
    ...outcomes, ...lifecycle, PATIENT_TIMEOUTS, PROBE_TIMEOUTS, path, setTimeout,
    process: { platform: 'darwin', env: { HOME: '/nonexistent' } },
    app: { isPackaged: true, getPath: () => '/nonexistent' },
    fs: { existsSync: (file) => file === '/tpws' },
    isConnected: false, proxyProcess: null, proxyGeneration: 0, cancelRequested: false,
    strategyProgress: null, lastError: null, lastErrorCode: null, activeTargetUrl: '', tpwsPort: 1080,
    macNetworkSettings: null,
    clearError: () => {}, sendStatus: () => {}, sendLog: (entry) => logs.push(entry.message),
    stopProxy: async () => ({ success: true }),
    getBinaryPath: () => '/tpws', isMachOBinaryRunnable: () => true,
    getActiveNetworkServices: () => ['Wi-Fi'], killStrayTpws: async () => {},
    probeSocksRuntime: async () => ({ ok: true }), selectFallbackDns: async () => null,
    prepareMacSystem: async () => {}, flushDnsCache: () => {},
    loadSettings: () => ({ selectedStrategy: 'auto' }),
    getStrategiesForPlatform: () => strategies.map((name) => ({ name, args: [name] })),
    waitForPortState: async () => true, terminateChild: async () => true,
    createMediaProbe: () => mediaProbe,
    spawn: (_binary, [name]) => {
      tried.push(name);
      return Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null
      });
    },
    testProxyConnection: async () => answers(tried.at(-1), tried.filter((name) => name === tried.at(-1)).length),
    enableSystemProxy: () => true,
    commitConnectedStrategy: (name, outcome) => committed.push({ name, outcome }),
    targetHost, ...overrides
  });
  vm.runInContext(loop, context);
  return context.runProxyStartAttempt().then((result) => ({ result, tried, logs, committed, context }));
}

const youtubeOnly = { outcome: outcomes.buildOutcome({ youtube: true }), failed: ['Discord API'] };
const nothing = { outcome: outcomes.buildOutcome(), failed: ['Discord API', 'YouTube Web'] };

test('a fallback that stopped working is followed by the next one, not by "nothing works" (#46, #84)', async () => {
  // Real logs: 15 partial strategies in a 12-minute sweep, then the only
  // retried one failed and the user was left with nothing.
  const { result, tried, committed } = await search({
    strategies: ['a', 'b', 'c'],
    answers: (name, attempt) => (name === 'a' && attempt === 2) || name === 'c' ? nothing : youtubeOnly
  });
  assert.equal(result.success, true);
  assert.deepEqual(tried, ['a', 'b', 'c', 'a', 'b']);
  assert.equal(committed[0].name, 'b');
});

test('the retry pass is bounded when every fallback fails again', async () => {
  const strategies = Array.from({ length: 20 }, (_, i) => `s${i}`);
  const { result, tried } = await search({
    strategies, answers: (_name, attempt) => attempt === 1 ? youtubeOnly : nothing
  });
  assert.equal(result.success, false);
  assert.ok(tried.length > 21 && tried.length <= 25, `retried ${tried.length - 20}`);
});

test('the failure summary never counts a strategy twice ("2 из 1" in #84)', async () => {
  const { context } = await search({
    strategies: ['only'], answers: (_name, attempt) => attempt === 1 ? youtubeOnly : nothing
  });
  assert.match(context.lastError, /Discord API — 1 из 1/);
  assert.doesNotMatch(context.lastError, /2 из 1/);
});

test('the sweep stops once an unverifiable media server is the best any strategy can get', async () => {
  let attempts = 3;
  const { tried, committed } = await search({
    strategies: Array.from({ length: 51 }, (_, i) => `s${i}`),
    mediaProbe: { exhausted: () => attempts <= 0 },
    answers: () => { attempts--; return { outcome: outcomes.buildOutcome({ youtube: true, discord: true }, 'unknown'), failed: [] }; }
  });
  assert.equal(tried.length, 3, 'three page attempts, then no strategy can score higher');
  assert.equal(committed[0].outcome.level, 'partial', 'still reported as unverified');
});

test('an unverified media server does not end the sweep while its address can still be found', async () => {
  const full = { outcome: outcomes.buildOutcome({ youtube: true, discord: true }, 'reachable'), failed: [] };
  const unknown = { outcome: outcomes.buildOutcome({ youtube: true, discord: true }, 'unknown'), failed: [] };
  const { committed } = await search({ strategies: ['a', 'b'], answers: (name) => name === 'a' ? unknown : full });
  assert.equal(committed[0].name, 'b');
});

test('a custom target is checked against the system DNS before the sweep (#46)', async () => {
  let checked;
  let applied;
  await search({
    strategies: ['a'], answers: () => nothing, activeTargetUrl: 'https://site.example/page',
    selectFallbackDns: async (options) => { checked = options.hosts; return ['1.1.1.1']; },
    macNetworkSettings: { setDns: (_services, options) => { applied = options; return { applied: 1, changed: 1 }; } }
  });
  assert.deepEqual(Array.from(checked), ['site.example']);
  assert.equal(applied.automaticOnly, true, 'manual DNS settings are still preserved');
  assert.deepEqual(applied.servers, ['1.1.1.1']);
});

test('a failed sweep for a custom target explains that YouTube and Discord were not tried', async () => {
  const target = await search({ strategies: ['a'], answers: () => nothing, activeTargetUrl: 'https://site.example/' });
  assert.match(target.context.lastError, /только сайт из поля «Сайт для подбора»/);
  const usual = await search({ strategies: ['a'], answers: () => nothing });
  assert.doesNotMatch(usual.context.lastError, /Сайт для подбора/);
});
