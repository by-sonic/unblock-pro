'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const installer = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
const commands = installer.split(/\r?\n/).filter((line) => line.trim().startsWith('nsExec::'));

test('installer pins inheritable grants on the folder only, never recursively (#79)', () => {
  // icacls drops (OI)(CI) ACEs on files; combined with /inheritance:r and /T
  // that left every installed file with an empty DACL.
  const grants = commands.filter((line) => line.includes('/grant'));
  assert.equal(grants.length, 1);
  assert.match(grants[0], /\/inheritance:r/);
  assert.doesNotMatch(grants[0], /\s\/T\b/);
  assert.ok(commands.some((line) => line.includes('icacls "$INSTDIR\\*" /reset /T')), 'children must inherit the folder ACL');
});

test('beta installer refuses to overwrite or repair the stable directory', () => {
  const init = /!macro customInit([\s\S]*?)!macroend/.exec(installer);
  assert.ok(init, 'customInit runs in .onInit, before uninstallOldVersion');
  assert.ok(init[1].includes('$INSTDIR != "$PROGRAMFILES64\\UnblockPro Beta"'));
  assert.match(init[1], /SetErrorLevel 1\s+Abort/);
  assert.doesNotMatch(init[1], /icacls/);
});

test('beta uses a separate per-machine identity and does not ship or invoke hosts cleanup', () => {
  const { name, build } = require('../package.json');
  assert.equal(name, 'unblock-pro-beta');
  assert.equal(build.productName, 'UnblockPro Beta');
  assert.ok(build.appId && build.appId !== 'com.sonic.unblockpro');
  assert.equal(build.nsis.oneClick, true);
  assert.equal(build.nsis.perMachine, true);
  assert.equal(build.nsis.runAfterFinish, false);
  assert.doesNotMatch(JSON.stringify(build.extraResources), /uninstall-clean-hosts/i);
  assert.doesNotMatch(installer, /!macro customUnInstall|uninstall-clean-hosts/i);
});
