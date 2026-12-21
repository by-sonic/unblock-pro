'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  FLOWSEAL2_BUNDLE_URL, FLOWSEAL2_BUNDLE_VERSION, FLOWSEAL2_BUNDLE_SHA256,
  FLOWSEAL2_FILES, verifyFlowseal2
} = require('../src/main/flowseal2-bundle');
const { prepareFlowseal2 } = require('../scripts/prepare-flowseal2');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-v2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Load a separate copy with fixture hashes. Production callers cannot replace
// the trusted manifest, and tests don't require network access or real engines.
function fixture(t) {
  const root = workspace(t);
  const dir = path.join(root, 'v2');
  for (const folder of ['bin', 'lua']) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  const hashes = {};
  for (const name of FLOWSEAL2_FILES) {
    const data = Buffer.from('test-only: ' + name);
    fs.writeFileSync(path.join(dir, name), data);
    hashes[name] = createHash('sha256').update(data).digest('hex');
  }
  const verifier = path.join(root, 'flowseal2-bundle.js');
  fs.copyFileSync(require.resolve('../src/main/flowseal2-bundle'), verifier);
  fs.writeFileSync(path.join(root, 'flowseal2-bundle.json'), JSON.stringify(hashes));
  return { root, dir, verify: require(verifier).verifyFlowseal2 };
}

test('Flowseal 2 pins the release ZIP, executable, DLLs, driver, data and Lua only', () => {
  assert.equal(FLOWSEAL2_BUNDLE_VERSION, '2.0.0');
  assert.equal(FLOWSEAL2_BUNDLE_URL, 'https://github.com/Flowseal/zapret-discord-youtube/releases/download/2.0.0/zapret-discord-youtube-2.0.0.zip');
  assert.equal(FLOWSEAL2_BUNDLE_SHA256, 'd684dd566ff286a4c4fc5615e06455058859f01e98142e2853468a9509ac3d70');
  assert.equal(FLOWSEAL2_FILES.length, 37);
  assert.equal(FLOWSEAL2_FILES.filter((f) => f.endsWith('.lua')).length, 6);
  assert.deepEqual(FLOWSEAL2_FILES.filter((f) => !/\.(?:lua|bin)$/.test(f)).sort(),
    ['bin/WinDivert.dll', 'bin/WinDivert64.sys', 'bin/cygwin1.dll', 'bin/winws2.exe']);
});

test('verification rejects changed bytes in every file, missing files and extra content', (t) => {
  const { dir, verify } = fixture(t);
  assert.equal(verify(dir), true);
  assert.equal(verifyFlowseal2(dir), false, 'fixture bytes cannot match the production manifest');
  for (const name of FLOWSEAL2_FILES) {
    const file = path.join(dir, name);
    const data = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.alloc(data.length));
    assert.equal(verify(dir), false, name);
    fs.writeFileSync(file, data);
  }
  fs.writeFileSync(path.join(dir, 'service.bat'), '');
  assert.equal(verify(dir), false);
  fs.unlinkSync(path.join(dir, 'service.bat'));
  fs.mkdirSync(path.join(dir, 'lua', 'nested'));
  assert.equal(verify(dir), false);
  fs.rmdirSync(path.join(dir, 'lua', 'nested'));
  fs.unlinkSync(path.join(dir, 'bin', 'winws2.exe'));
  assert.equal(verify(dir), false);
});

test('identical content reached through a second link or directory junction is rejected', (t) => {
  const { dir, root, verify } = fixture(t);
  const link = path.join(root, 'copy');
  fs.linkSync(path.join(dir, 'bin', 'winws2.exe'), link);
  assert.equal(verify(dir), false);
  fs.unlinkSync(link);
  assert.equal(verify(dir), true);
  const lua = path.join(dir, 'lua');
  const elsewhere = path.join(root, 'elsewhere');
  fs.renameSync(lua, elsewhere);
  fs.symlinkSync(elsewhere, lua, 'junction');
  assert.equal(verify(dir), false);
  fs.symlinkSync(dir, link, 'junction');
  assert.equal(verify(link), false);
});

test('a bad archive never reaches extraction and an existing directory is left untouched', async (t) => {
  const root = workspace(t);
  const dest = path.join(root, 'bin', 'win32', 'v2');
  await assert.rejects(prepareFlowseal2(root, async () => Buffer.from('not a zip')), /checksum mismatch/);
  assert.equal(fs.existsSync(dest), false);
  fs.mkdirSync(dest);
  const keep = path.join(dest, 'do-not-delete.txt');
  fs.writeFileSync(keep, 'original');
  await assert.rejects(prepareFlowseal2(root, () => assert.fail('unexpected download')), /Refusing to replace/);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'original');
});
