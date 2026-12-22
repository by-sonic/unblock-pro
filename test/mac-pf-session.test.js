'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPfSession, currentBootId } = require('../src/main/mac-pf-session');

function fixture(t, boot = 'boot-1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unblock-pf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'pf.json');
  return { file, session: createPfSession(file, { bootId: () => boot }) };
}

test('pf rules left by a crashed process are known to the next launch', (t) => {
  const { file, session } = fixture(t);
  assert.equal(session.load(), null);
  session.save({ rules: true, token: '18446744073709551615' });
  const relaunched = createPfSession(file, { bootId: () => 'boot-1' });
  assert.deepEqual(relaunched.load(), { rules: true, token: '18446744073709551615' });
});

test('a reboot clears pf itself, so an older record must not ask for a password', (t) => {
  const { file, session } = fixture(t);
  session.save({ rules: true, token: '5' });
  assert.equal(createPfSession(file, { bootId: () => 'boot-2' }).load(), null);
});

test('a finished cleanup removes the record, an unfinished one keeps what is left', (t) => {
  const { file, session } = fixture(t);
  session.save({ rules: false, token: '5' });
  assert.deepEqual(session.load(), { rules: false, token: '5' });
  session.save({ rules: false, token: null });
  assert.equal(fs.existsSync(file), false);
});

test('a damaged record or token never reaches the root command', (t) => {
  const { file, session } = fixture(t);
  session.save({ rules: true, token: '5' });
  for (const text of ['', 'null', '[]', '{"boot":"boot-1","rules":true,"token":"1; rm -rf /"}', '{"boot":"boot-1"}']) {
    fs.writeFileSync(file, text);
    assert.equal(session.load(), null, text);
  }
});

test('an unreadable boot id is never treated as the same boot', (t) => {
  const { file } = fixture(t);
  const session = createPfSession(file, { bootId: () => '' });
  session.save({ rules: true, token: '5' });
  assert.equal(session.load(), null);
});

test('macOS reports a stable boot id without elevation', { skip: process.platform !== 'darwin' }, () => {
  assert.match(currentBootId(), /^[0-9A-F-]{36}$/i);
  assert.equal(currentBootId(), currentBootId());
});
