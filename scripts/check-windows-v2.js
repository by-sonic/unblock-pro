'use strict';
// Validate packaged command lines only on a disposable Windows build runner.
// The upstream dry run exits without opening the packet driver. It does
// not exercise the Lua VM, Telegram, Discord or real video playback.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { verifyFlowseal2 } = require('../src/main/flowseal2-bundle');
const { buildV2Strategies, enginePath, hostLists } = require('../src/main/windows-engine');

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
const base = path.resolve(__dirname,'../bin/win32');
const exe = enginePath(base,'v2');
assert(verifyFlowseal2(path.join(base,'v2')));
const lists = path.resolve(__dirname,'../lists');
const source = hostLists('v2');
for (const [key, name] of [['general','GENERAL'], ['google','GOOGLE'], ['exclude','EXCLUDE']]) {
  fs.writeFileSync(path.join(lists,'list-'+key+'.txt'),source['HOST_LIST_'+name]);
}
const profiles = buildV2Strategies(path.dirname(exe),lists);
assert.equal(profiles.length,24);
for (const profile of profiles) {
  const r=spawnSync(exe,['--dry-run',...profile.args],{
    cwd:path.dirname(exe),encoding:'utf8',timeout:12000,windowsHide:true,maxBuffer:1024*1024
  });
  const log = (r.stdout||'')+'\n'+(r.stderr||'');
  if (r.status !== 0 || r.error || r.signal || !/command line parameters verified/i.test(log)) {
    throw new Error(profile.name+' validation failed: '+(r.error?.message||r.status)+' '+log.slice(-1200));
  }
}
console.log('Flowseal 2.0.0:',profiles.length,'profiles passed dry-run validation.');
