'use strict';
// TEMPORARY, test branch only. Says whether the app behaved under this account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
const list = (value) => [].concat(value ?? []);
const conditions = {
  'uac-off': [0, 'type=Default elevated=1'],
  administrator: [1, 'type=Default elevated=1'],
  'split-token': [1, 'type=Limited elevated=0'],
  standard: [1, 'type=Default elevated=0']
};
function runs(facts, main) {
  assert.deepEqual(list(facts.main).map((s) => s.trim()), [main]);
  assert.ok(list(facts.children).includes('renderer') && list(facts.children).includes('gpu-process'));
  assert.equal(facts.sandboxOff, false);
}
assert.ok(r.done, r.error);
assert.deepEqual([r.enableLUA, r.desktopToken], conditions[r.scenario]);
if (r.scenario === 'standard') {
  assert.equal(r.opened.prompt, true);
  assert.deepEqual(list(r.opened.children), []);
  assert.deepEqual([r.afterDecline.prompt, r.afterDecline.processes], [false, 0]);
  assert.equal(r.approved.prompt, false);
  runs(r.approved, '--elevated-relaunch type=Full elevated=1');
} else {
  const token = r.scenario === 'split-token' ? 'type=Full elevated=1' : 'type=Default elevated=1';
  runs(r.opened, token);
  if (r.scenario === 'split-token') runs(r.relaunched, `--elevated-relaunch ${token}`);
}
console.log(`${r.scenario}: as expected`);
