'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMediaProbe, mediaEndpoint, WATCH_PAGE } = require('../src/main/youtube-media');
const { runServiceProbes } = require('../src/main/service-probe-run');
const { describeOutcome, isAcceptable, pickBetterOutcome, buildOutcome } = require('../src/main/strategy-outcome');

const host = 'rr12---sn-abc-xyz.googlevideo.com';
const page = { status: 200, body: '<link href="https://' + host + '/videoplayback?token=discard">' };
const options = { port: 1080, seconds: 6, shouldAbort: () => false };
const success = async () => true;

test('CDN discovery keeps only the Google host, never credentials, paths or query strings', () => {
  assert.equal(mediaEndpoint(page.body), 'https://' + host + '/generate_204');
  assert.equal(mediaEndpoint('<link rel="preconnect" href="https://' + host + '">'), mediaEndpoint(page.body));
  for (const value of [host + '.evil.test', host + '@evil.test', host + ':8443', 'evil.' + host,
    'redirector.googlevideo.com', '127.0.0.1', 'rr1---sn-a-.googlevideo.com']) {
    assert.equal(mediaEndpoint('https://' + value + '/'), null);
  }
});

test('the CDN is checked for every strategy through its own port, with discovery once per sweep', async () => {
  const requests = [];
  const check = createMediaProbe(async (url, seconds, port) => {
    requests.push([url, seconds, port]);
    return url === WATCH_PAGE ? page : { status: port === 1081 ? 204 : 302 };
  });
  assert.equal(await check(options), 'failed');
  assert.equal(await check({ ...options, port: 1081 }), 'reachable');
  const cdn = 'https://' + host + '/generate_204';
  assert.deepEqual(requests, [[WATCH_PAGE, 6, 1080], [cdn, 6, 1080], [cdn, 6, 1081]]);
});

test('a working redirector with an unreachable CDN cannot pass the YouTube checks (#90)', async () => {
  const check = createMediaProbe(async (url) => url === WATCH_PAGE ? page : null);
  const { outcome, failed } = await runServiceProbes({ screen: success, full: success, youtubeExtra: () => check(options) });
  assert.deepEqual(outcome.services, { youtube: false, discord: true });
  assert.equal(outcome.level, 'partial');
  assert.deepEqual(failed, ['YouTube CDN (rr*.googlevideo.com)']);
});

test('missing media host reports an unverified server and does not discard a reachable website', async () => {
  const check = createMediaProbe(async () => ({ status: 200, body: 'consent' }));
  const { outcome } = await runServiceProbes({ screen: success, full: success, youtubeExtra: () => check(options) });
  assert.equal(outcome.media, 'unknown');
  assert.match(describeOutcome(outcome), /видеосервер не проверен/);
});

test('custom targets, cancellation and failed screening skip CDN discovery', async () => {
  for (const extra of [{ targetUrl: 'https://example.org/' }, { shouldAbort: () => true }, { screen: async () => false }]) {
    await runServiceProbes({ screen: success, full: success, youtubeExtra: () => assert.fail('unexpected request'), ...extra });
  }
});

test('cancelling a CDN request skips the gateway and never yields a usable result', async () => {
  let cancelled = false;
  const { outcome } = await runServiceProbes({
    screen: success, full: success,
    shouldAbort: () => cancelled,
    youtubeExtra: async () => { cancelled = true; return 'reachable'; },
    discordExtra: () => assert.fail('unexpected gateway request')
  });
  assert.equal(outcome.level, 'none');
});

test('unknown media is only a fallback, retry discovery on another strategy', async () => {
  let pages = 0;
  const check = createMediaProbe(async url => url === WATCH_PAGE
    ? (++pages === 1 ? { status: 200, body: 'consent' } : page)
    : { status: 204 });
  const run = () => runServiceProbes({ screen: success, full: success, youtubeExtra: () => check(options) });
  const first = (await run()).outcome;
  assert.equal(first.level, 'partial');
  assert.equal(isAcceptable(first), false);
  assert.equal(isAcceptable(first, true), true);
  const second = (await run()).outcome;
  assert.equal(second.media, 'reachable');
  assert.equal(isAcceptable(second), true);
  assert.equal(pickBetterOutcome(first, second), second);
  assert.equal(pages, 2);
});

test('persistent discovery failures are bounded and cannot displace verified service', async () => {
  let requests = 0;
  const check = createMediaProbe(async () => { requests++; return null; });
  for (let i = 0; i < 22; i++) assert.equal(await check(options), 'unknown');
  assert.equal(requests, 3);
  const discord = buildOutcome({ discord: true });
  const pageOnly = buildOutcome({ youtube: true }, 'unknown');
  assert.equal(pickBetterOutcome(pageOnly, discord), discord);
  const both = buildOutcome({ youtube: true, discord: true }, 'unknown');
  assert.equal(pickBetterOutcome(discord, both), both);
  assert.equal(isAcceptable(both), false);
});

test('the watch page gets the page budget, the CDN handshake keeps the short one', async () => {
  // The page is ~1.35 MB, larger than the volume probe that is given 12 s. With
  // the 6 s screening budget a slow but working link never found the server, so
  // every strategy stayed "unverified" and the sweep ran to the end.
  const requests = [];
  const check = createMediaProbe(async (url, seconds) => {
    requests.push(seconds);
    return url === WATCH_PAGE ? page : { status: 204 };
  });
  assert.equal(await check({ ...options, pageSeconds: 12 }), 'reachable');
  assert.deepEqual(requests, [12, 6]);
});

test('the probe tells when the media server can no longer be discovered', async () => {
  const lost = createMediaProbe(async () => null);
  for (let i = 0; i < 3; i++) { assert.equal(lost.exhausted(), false); await lost(options); }
  assert.equal(lost.exhausted(), true);
  const found = createMediaProbe(async (url) => url === WATCH_PAGE ? page : { status: 204 });
  for (let i = 0; i < 5; i++) await found(options);
  assert.equal(found.exhausted(), false);
});
