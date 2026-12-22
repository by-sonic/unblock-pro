'use strict';

// Runs the real root commands of a connection and of its cleanup: pf rules, the
// pf enable token and /etc/hosts. Unit tests only replace pfctl with a stand-in.
// Changes system settings, so it refuses to run outside a throwaway CI machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync, spawnSync } = require('node:child_process');
const { runMacCleanup, runMacConnect } = require('../src/main/macos-cleanup');
const { createPfSession } = require('../src/main/mac-pf-session');
const { parsePfEnableToken, planHostsRemoval, replaceMarkedBlock } = require('../src/main/system-files');
const { HOSTS_DATA } = require('../src/main/hosts-data');

if (process.platform !== 'darwin' || process.env.GITHUB_ACTIONS !== 'true') {
  console.error('This check changes pf and /etc/hosts and runs only on GitHub Actions macOS runners.');
  process.exit(1);
}

const MARKER = '# UnblockPro Discord/Telegram hosts';
const root = (...args) => {
  const run = spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
  return `${run.stdout}${run.stderr}`;
};
// The same callback contract as sudo-prompt, without the password dialog.
const sudoExec = (command, _options, done) => {
  const run = spawnSync('sudo', ['-n', '/bin/sh', '-c', command], { encoding: 'utf8' });
  done(run.status ? new Error(`exit ${run.status}`) : null, run.stdout, run.stderr);
};
const rules = () => root('pfctl', '-sr');
const references = () => root('pfctl', '-s', 'References');
const readHosts = () => fs.readFileSync('/etc/hosts', 'latin1');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock system '));
  const pfConfPath = path.join(dir, 'pf-quic-block.conf');
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const ours = [...main.matchAll(/^\s+'(block return out quick proto udp [^']+)'/gm)].map((match) => match[1]);
  assert.equal(ours.length, 3, 'the UDP rules of main.js');
  fs.writeFileSync(pfConfPath, `${fs.readFileSync('/etc/pf.conf', 'utf8').trimEnd()}\n${ours.join('\n')}\n`);

  const originalHosts = readHosts();
  const originalRules = rules();
  const hostsUpdate = { hostsPath: '/etc/hosts', original: originalHosts,
    next: replaceMarkedBlock(originalHosts, MARKER, 'ci', HOSTS_DATA) };

  const first = await runMacConnect({ pfConfPath, hostsUpdate }, { sudoExec });
  const firstToken = parsePfEnableToken(first.output);
  assert.equal(first.pfLoaded, true, first.output);
  assert.equal(first.hostsUpdated, true, first.output);
  assert.match(firstToken, /^\d+$/);
  assert.match(rules(), /block return out quick .*udp .*port = (443|https)/);
  assert.match(readHosts(), /gateway|discord\.com/);

  // The app is gone now, the kernel still has everything. The next launch.
  const record = path.join(dir, 'mac-pf-session.json');
  createPfSession(record).save({ rules: true, token: firstToken });
  const leftover = createPfSession(record).load();
  assert.deepEqual(leftover, { rules: true, token: firstToken });
  const second = await runMacConnect({ pfConfPath, staleToken: leftover.token }, { sudoExec });
  const secondToken = parsePfEnableToken(second.output);
  assert.equal(second.pfLoaded, true, second.output);
  assert.notEqual(secondToken, firstToken);
  assert.ok(!references().includes(firstToken), 'the token of the crashed session is released');

  // A ruleset pf refuses must not be reported as a working block.
  const broken = path.join(dir, 'broken.conf');
  fs.writeFileSync(broken, 'not a rule\n');
  assert.equal((await runMacConnect({ pfConfPath: broken }, { sudoExec })).pfLoaded, false);

  const current = readHosts();
  const plan = planHostsRemoval(current, MARKER, HOSTS_DATA);
  assert.equal(plan.changed, true);
  const cleanup = await runMacCleanup({ quicBlockEnabled: true, pfEnableToken: secondToken,
    hostsCleanup: { hostsPath: '/etc/hosts', original: current, next: plan.next } }, { execSync, sudoExec });
  assert.equal(cleanup.ok, true, cleanup.error);
  assert.equal(rules(), originalRules, 'the original pf rules are back');
  assert.ok(!references().includes(secondToken), 'pf is released');
  assert.equal(readHosts().trimEnd(), originalHosts.trimEnd(), 'hosts is back');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('pf rules, the enable token and hosts were applied, recovered after a crash and removed');
})().catch((error) => { console.error(error); process.exit(1); });
