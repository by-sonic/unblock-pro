'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createMacNetworkSettings, selectFallbackDns } = require('../src/main/mac-network-settings');

const cleanDns = ['1.1.1.1', '8.8.8.8', '1.0.0.1', '8.8.4.4'];

function service(dns = [], proxy = {}) {
  return {
    dns,
    proxy: { enabled: false, server: '', port: 0, authenticated: false, ...proxy }
  };
}

function fakeNetwork(t, services = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-network-test-'));
  const journal = path.join(dir, 'restore.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { location: 'Automatic', services, calls: [], beforeCommand: () => {} };

  function run(command, name, ...args) {
    state.calls.push([command, name, ...args]);
    state.beforeCommand(command, name, ...args);
    if (command === '-getcurrentlocation') return state.location;
    if (command === '-listallnetworkservices') {
      const names = Object.entries(state.services).map(([name, entry]) => entry.disabled ? `*${name}` : name);
      return ['An asterisk (*) denotes that a network service is disabled.', ...names].join('\n');
    }
    const entry = state.services[name];
    if (!entry) throw new Error(`Unknown service: ${name}`);
    switch (command) {
      case '-getdnsservers':
        return entry.dns.length ? entry.dns.join('\n') : `There aren't any DNS Servers set on ${name}.`;
      case '-setdnsservers':
        entry.dns = args[0] === 'Empty' ? [] : args;
        break;
      case '-getsocksfirewallproxy':
        return `Enabled: ${entry.proxy.enabled ? 'Yes' : 'No'}\nServer: ${entry.proxy.server}\nPort: ${entry.proxy.port}\nAuthenticated Proxy Enabled: ${Number(entry.proxy.authenticated)}`;
      case '-setsocksfirewallproxy':
        entry.proxy = { enabled: true, server: args[0], port: Number(args[1]), authenticated: args[2] === 'on' };
        break;
      case '-setsocksfirewallproxystate':
        entry.proxy.enabled = args[0] === 'on';
        break;
      default:
        assert.fail(`Unexpected networksetup command: ${command}`);
    }
  }

  return { journal, state, open: () => createMacNetworkSettings(journal, run) };
}

function noRecord() {
  throw Object.assign(new Error('negative answer'), { code: 'ENOTFOUND' });
}

test('working system DNS, transient negatives and timeouts never trigger a public DNS lookup', async () => {
  let attempts = 0;
  for (const systemLookup of [
    async () => ({ address: '192.0.2.1' }),
    async (host) => {
      if (host === 'www.youtube.com' && attempts++ === 0) noRecord();
      return { address: '192.0.2.1' };
    },
    async () => { throw Object.assign(new Error('timeout'), { code: 'EAI_AGAIN' }); },
    () => new Promise(() => {})
  ]) {
    let publicCalls = 0;
    const resolver = () => { publicCalls++; };
    assert.equal(await selectFallbackDns({ systemLookup, resolver, verify: async () => true, timeoutMs: 40 }), null);
    assert.equal(publicCalls, 0);
  }
  assert.equal(attempts, 2);
});

test('a public resolver must answer every service twice, including when only Discord fails locally', async () => {
  const systemLookup = async (host) => host === 'discord.com' ? noRecord() : { address: '192.0.2.1' };
  const resolver = (server) => {
    let youtubeCalls = 0;
    return {
      async resolve4(host) {
        if (host === 'www.youtube.com') {
          if (server === '1.1.1.1' && ++youtubeCalls === 2) noRecord();
          if (server === '8.8.8.8') return [];
        }
        if (host === 'redirector.googlevideo.com' && server === '1.0.0.1') noRecord();
        return ['192.0.2.1'];
      }
    };
  };
  const verify = async () => true;
  assert.deepEqual(await selectFallbackDns({ systemLookup, resolver, verify }), ['8.8.4.4']);
  assert.deepEqual(await selectFallbackDns({ systemLookup, resolver: () => ({ resolve4: noRecord }), verify }), []);
});

test('fallback DNS skips manual settings and restores the exact subset applied to DHCP services', (t) => {
  const wifi = service(['192.0.2.53']);
  const ethernet = service();
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': wifi, Ethernet: ethernet });
  const settings = open();
  const services = ['Wi-Fi', 'Ethernet'];
  settings.setDns(services, { servers: [], automaticOnly: true });
  assert.deepEqual(state.calls, []);
  assert.equal(settings.hasPending(), false);
  const servers = ['8.8.4.4'];
  assert.deepEqual(settings.setDns(services, { servers, automaticOnly: true }), { applied: 1, changed: 1 });
  assert.deepEqual(ethernet.dns, servers);
  assert.deepEqual(open().restore(), { ok: true });
  assert.deepEqual(ethernet.dns, []);
  assert.deepEqual(wifi.dns, ['192.0.2.53']);
  assert.ok(state.calls.every(([command, name]) => command !== '-setdnsservers' || name !== 'Wi-Fi'));
});

test('cleanup with no journal does not read or alter any system settings', (t) => {
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': service(['9.9.9.9']) });
  assert.deepEqual(open().restore(), { ok: true });
  assert.deepEqual(state.calls, []);
});

test('a new process can restore original DNS and SOCKS from the journal', (t) => {
  const office = { enabled: true, server: 'socks.example.test', port: 1081, authenticated: false };
  const wifi = service(['9.9.9.9', '2001:db8::53'], office);
  const ethernet = service();
  const { journal, state, open } = fakeNetwork(t, { 'Wi-Fi': wifi, Ethernet: ethernet });
  const settings = open();
  state.beforeCommand = (command, name) => {
    if (!command.startsWith('-set')) return;
    const snapshots = JSON.parse(fs.readFileSync(journal, 'utf8'));
    assert.ok(snapshots.some((entry) => entry.service === name &&
      entry.kind === (command === '-setdnsservers' ? 'dns' : 'proxy')));
  };
  assert.deepEqual(settings.setDns(['Wi-Fi', 'Ethernet']), { applied: 2, changed: 2 });
  assert.deepEqual(settings.setProxy(['Wi-Fi', 'Ethernet'], 1080), { applied: 2, changed: 2 });
  assert.deepEqual(wifi.dns, cleanDns);
  assert.equal(wifi.proxy.server, '127.0.0.1');
  assert.equal(settings.hasPending(), true);

  const recovered = open();
  assert.deepEqual(recovered.restore(), { ok: true });
  assert.deepEqual(wifi.dns, ['9.9.9.9', '2001:db8::53']);
  assert.deepEqual(wifi.proxy, office);
  assert.deepEqual(ethernet.dns, []);
  assert.equal(ethernet.proxy.enabled, false); // no prior endpoint: local SOCKS is disabled
  assert.equal(recovered.hasPending(), false);
  state.calls.length = 0;
  assert.deepEqual(recovered.restore(), { ok: true });
  assert.deepEqual(state.calls, []);
});

test('cleanup preserves outside changes and applying SOCKS leaves authenticated proxies alone', (t) => {
  const wifi = service(['9.9.9.9']);
  const office = service([], { enabled: true, server: 'auth.example.test', port: 8080, authenticated: true });
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': wifi, Office: office });
  const settings = open();
  settings.setDns(['Wi-Fi']);
  assert.deepEqual(settings.setProxy(['Wi-Fi', 'Office'], 1080), { applied: 1, changed: 1 });
  assert.equal(office.proxy.authenticated, true);
  assert.equal(office.proxy.server, 'auth.example.test');

  const vpn = { enabled: true, server: 'vpn.example.test', port: 9000, authenticated: false };
  wifi.proxy = vpn;
  wifi.dns = ['192.0.2.53'];
  state.calls.length = 0;
  assert.deepEqual(settings.restore(), { ok: true });
  assert.deepEqual(wifi.proxy, vpn);
  assert.deepEqual(wifi.dns, ['192.0.2.53']);
  assert.ok(state.calls.every(([command]) => !command.startsWith('-set')));
});

test('another process retries a partly restored disabled proxy and failed DNS', (t) => {
  const previous = { enabled: false, server: 'old.example.test', port: 1081, authenticated: false };
  const wifi = service(['9.9.9.9'], previous);
  wifi.disabled = true; // a listed disabled service is still present for restore
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': wifi });
  const settings = open();
  settings.setDns(['Wi-Fi']);
  settings.setProxy(['Wi-Fi'], 1080);
  state.beforeCommand = (command) => {
    if (command === '-setsocksfirewallproxystate' || command === '-setdnsservers') throw new Error('restore failed');
  };
  assert.equal(settings.restore().ok, false);
  assert.equal(settings.hasPending(), true);
  assert.equal(wifi.proxy.server, previous.server);
  assert.equal(wifi.proxy.enabled, true);
  assert.deepEqual(wifi.dns, cleanDns);

  state.beforeCommand = () => {};
  const recovered = open();
  assert.deepEqual(recovered.restore(), { ok: true });
  assert.deepEqual(wifi.proxy, previous);
  assert.deepEqual(wifi.dns, ['9.9.9.9']);
  assert.equal(recovered.hasPending(), false);
});

test('a renamed service remains in the journal without touching the new name or blocking another connection', (t) => {
  const wifi = service(['9.9.9.9']);
  const ethernet = service();
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': wifi, Ethernet: ethernet });
  const settings = open();
  settings.setDns(['Wi-Fi']);
  settings.setProxy(['Wi-Fi'], 1080);
  state.services.Office = wifi;
  delete state.services['Wi-Fi'];
  state.calls.length = 0;
  assert.deepEqual(settings.restore(), { ok: true, pendingService: true });
  assert.equal(settings.hasPending(), true);
  assert.ok(state.calls.every(([, name]) => name !== 'Office'));
  assert.deepEqual(settings.setDns(['Ethernet']), { applied: 1, changed: 1 });
  assert.deepEqual(settings.setProxy(['Ethernet'], 1080), { applied: 1, changed: 1 });
  assert.deepEqual(settings.restore(), { ok: true, pendingService: true });
  assert.deepEqual(ethernet.dns, []);
  assert.equal(ethernet.proxy.enabled, false);

  state.services['Wi-Fi'] = wifi;
  delete state.services.Office;
  assert.deepEqual(open().restore(), { ok: true });
  assert.deepEqual(wifi.dns, ['9.9.9.9']);
  assert.equal(wifi.proxy.enabled, false);
  assert.equal(settings.hasPending(), false);
});

test('switching network locations defers restoration until the original location is active', (t) => {
  const home = service(['9.9.9.9']);
  const office = service(['192.0.2.53']);
  const { state, open } = fakeNetwork(t, { 'Wi-Fi': home });
  const settings = open();
  settings.setDns(['Wi-Fi']);
  state.location = 'Office';
  state.services = { 'Wi-Fi': office };
  assert.deepEqual(settings.restore(), { ok: true, pendingLocation: true });
  assert.deepEqual(office.dns, ['192.0.2.53']);
  state.location = 'Automatic';
  state.services = { 'Wi-Fi': home };
  assert.deepEqual(open().restore(), { ok: true });
  assert.deepEqual(home.dns, ['9.9.9.9']);
});

const systemSays = (address) => async () => ({ address, family: 4 });
const resolverSays = (address) => () => ({ resolve4: async () => [address] });
// Stand-in for the TLS check: only 198.51.100.x belongs to the real site.
const realSite = async (address) => !address.startsWith('203.0.113.');

test('a custom target the system DNS cannot find gets a verified fallback (#46)', async () => {
  // 2.0.34 skipped this check for custom targets: all 51 strategies failed in
  // 185 ms each, although 1.1.1.1 had resolved the same site in 2.0.33.
  const asked = [];
  const result = await selectFallbackDns({
    hosts: ['site.example'], systemLookup: noRecord, verify: realSite,
    resolver: (server) => ({ resolve4: async (host) => {
      asked.push(host);
      return server === '1.1.1.1' ? ['198.51.100.7'] : noRecord();
    } })
  });
  assert.deepEqual(result, ['1.1.1.1']);
  assert.deepEqual([...new Set(asked)], ['site.example'], 'other services do not decide about this site');
});

test('a private custom target that public DNS does not know keeps the system DNS', async () => {
  assert.deepEqual(await selectFallbackDns({ hosts: ['nas.corp.example'], systemLookup: noRecord,
    resolver: () => ({ resolve4: noRecord }), verify: realSite }), []);
  assert.equal(await selectFallbackDns({ hosts: ['nas.corp.example'], systemLookup: systemSays('10.0.0.5'),
    resolver: () => assert.fail('a working private name is left alone'), verify: async () => true }), null);
});

test('an ISP stub address instead of an error is recognised as a broken DNS', async () => {
  assert.deepEqual(await selectFallbackDns({ systemLookup: systemSays('203.0.113.9'),
    resolver: resolverSays('198.51.100.7'), verify: realSite }), cleanDns);
  // A private address can never be YouTube or Discord, whatever answers there.
  for (const address of ['10.10.10.10', '127.0.0.1', '0.0.0.0', '192.168.1.1', '172.20.0.1', '169.254.1.1']) {
    assert.deepEqual(await selectFallbackDns({ systemLookup: systemSays(address),
      resolver: resolverSays('198.51.100.7'), verify: async () => true }), cleanDns, address);
  }
});

test('a fallback that is rewritten to the same stub is not used', async () => {
  assert.deepEqual(await selectFallbackDns({ systemLookup: systemSays('203.0.113.9'),
    resolver: resolverSays('203.0.113.9'), verify: realSite }), []);
});

test('only a foreign certificate counts as a substitution, blocking of the right address does not', async (t) => {
  const { servesHost } = require('../src/main/mac-network-settings');
  // DPI drops or resets connections to the genuine address.
  const reset = net.createServer((socket) => socket.once('data', () => socket.resetAndDestroy()));
  const silent = net.createServer(() => {});
  for (const server of [reset, silent]) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    assert.equal(await servesHost('127.0.0.1', 'www.youtube.com', { port: server.address().port, timeoutMs: 200 }), true);
  }
  for (const code of ['ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT']) {
    const connect = () => { const socket = new EventEmitter(); socket.destroy = () => {};
      setImmediate(() => socket.emit('error', Object.assign(new Error(code), { code }))); return socket; };
    assert.equal(await servesHost('198.51.100.7', 'www.youtube.com', { connect }), false, code);
  }
});
