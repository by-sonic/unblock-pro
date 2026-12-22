'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { runServiceProbes } = require('../src/main/service-probe-run');

const YT_HOME = 'https://www.youtube.com/';
const YT_VIDEO = 'https://redirector.googlevideo.com/';
const YT_VOLUME = 'https://redirector.googlevideo.com/?unblock=volume';
const DC_API = 'https://discord.com/api/v10/gateway';
const DC_CDN = 'https://cdn.discordapp.com/embed/avatars/0.png';
const DC_APP = 'https://discord.com/app';

// Builds probe functions that pass exactly the listed urls, and records the
// order in which they were called.
function probes(passing, calls = []) {
  const run = (url) => {
    calls.push(url);
    return Promise.resolve(passing.includes(url));
  };
  return { screen: run, full: run, calls };
}

test('everything passing is a full outcome', async () => {
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME, DC_API, DC_CDN, DC_APP]);
  const { outcome, failed } = await runServiceProbes({ screen, full });

  assert.equal(outcome.level, 'full');
  assert.deepEqual(failed, []);
});

test('Discord blocked, YouTube fine — a partial result instead of a rejection', async () => {
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME]);
  const { outcome, failed } = await runServiceProbes({ screen, full });

  assert.equal(outcome.level, 'partial');
  assert.deepEqual(outcome.services, { youtube: true, discord: false });
  assert.deepEqual(failed, ['Discord API']);
});

test('YouTube blocked, Discord fine — the mirror case is also partial', async () => {
  const { screen, full } = probes([DC_API, DC_CDN, DC_APP]);
  const { outcome } = await runServiceProbes({ screen, full });

  assert.deepEqual(outcome.services, { youtube: false, discord: true });
});

test('a service that fails screening does not pay for the expensive probe', async () => {
  const calls = [];
  const { screen, full } = probes([DC_API, DC_CDN, DC_APP], calls);
  await runServiceProbes({ screen, full });

  assert.ok(calls.includes(YT_VIDEO), 'дешёвая проба YouTube всё же выполняется');
  assert.ok(!calls.includes(YT_HOME), 'страница YouTube не скачивается для мёртвой службы');
});

test('when both services fail screening nothing else runs at all', async () => {
  const calls = [];
  const { screen, full } = probes([], calls);
  const { outcome } = await runServiceProbes({ screen, full });

  assert.equal(outcome.level, 'none');
  assert.deepEqual(calls.sort(), [DC_API, YT_VIDEO].sort());
});

test('slow screening of one service does not delay the other service', async () => {
  const pending = new Map();
  const result = runServiceProbes({
    screen: (url) => new Promise((resolve) => pending.set(url, resolve)),
    full: () => assert.fail('full probes should be skipped after failed screening')
  });

  assert.deepEqual([...pending.keys()].sort(), [YT_VIDEO, DC_API].sort());
  pending.get(DC_API)(false);
  pending.get(YT_VIDEO)(false);
  assert.deepEqual((await result).failed, ['YouTube video (googlevideo)', 'Discord API']);
});

test('a failing gateway WebSocket disqualifies Discord even when HTTP passed', async () => {
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME, DC_API, DC_CDN, DC_APP]);
  const { outcome, failed } = await runServiceProbes({
    screen,
    full,
    discordExtra: async () => false
  });

  assert.equal(outcome.services.discord, false);
  assert.equal(outcome.services.youtube, true);
  assert.ok(failed.includes('Discord gateway (WebSocket)'));
});

test('the gateway check is skipped when Discord is already out', async () => {
  let called = false;
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME]);
  await runServiceProbes({
    screen,
    full,
    discordExtra: async () => { called = true; return true; }
  });

  assert.equal(called, false);
});

test('failures are reported by human label, for the log and the error text', async () => {
  const { screen, full } = probes([YT_VIDEO, DC_API]);
  const { failed } = await runServiceProbes({ screen, full });

  assert.deepEqual(failed.sort(), ['Discord CDN', 'Discord Web (volume)', 'YouTube Web', 'YouTube video (googlevideo, volume)']);
});

test('what is logged names the probes that failed', async () => {
  const entries = [];
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME]);
  await runServiceProbes({ screen, full, log: (e) => entries.push(e) });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'warning');
  assert.match(entries[0].message, /Discord API/);
});

test('a clean run logs nothing', async () => {
  const entries = [];
  const { screen, full } = probes([YT_HOME, YT_VIDEO, YT_VOLUME, DC_API, DC_CDN, DC_APP]);
  await runServiceProbes({ screen, full, log: (e) => entries.push(e) });

  assert.deepEqual(entries, []);
});

test('a failed custom target says why, in the log and in the summary', async () => {
  const logs = [];
  const { failed } = await runServiceProbes({
    targetUrl: 'https://example.org/', screen: async () => true, full: async () => false,
    targetReason: () => 'имя не найдено', log: (entry) => logs.push(entry.message)
  });
  assert.deepEqual(failed, ['Выбранный сайт (имя не найдено)']);
  assert.deepEqual(logs, ['Не прошли проверку: Выбранный сайт (имя не найдено)']);
});
