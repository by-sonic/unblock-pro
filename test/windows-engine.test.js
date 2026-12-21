'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const test = require('node:test');
const {engineId, switchEngine, enginePath, buildV2Strategies, hostLists} = require('../src/main/windows-engine');
const { FLOWSEAL2_FILES } = require('../src/main/flowseal2-bundle');
const source=fs.readFileSync(path.join(__dirname,'../src/main/main.js'),'utf8').replace(/\r\n/g,'\n');

test('only the installed pair of programs is selectable and profiles remain separate', () => {
  const root = path.resolve('example path');
  assert.equal(enginePath(root,'v1'),path.join(root,'winws.exe'));
  assert.equal(enginePath(root,'v2'),path.join(root,'v2','bin','winws2.exe'));
  assert.throws(()=>enginePath(root,'../winws'));
  assert.equal(engineId({}), 'v1');
  assert.throws(()=>switchEngine({},'arbitrary'));
  const orig={selectedStrategy:'ALT',lastWorkingStrategy:'ALT10',customTargetUrl:'https://example.org/',customIncludeDomains:['test.org']};
  const next=switchEngine(orig,'v2');
  assert.equal(next.selectedStrategy,'auto');
  assert.equal(next.lastWorkingStrategy,null);
  assert.deepEqual(next.customIncludeDomains,orig.customIncludeDomains);
  const reverted=switchEngine({...next,selectedStrategy:'ALT8',lastWorkingStrategy:'ALT3'},'v1');
  assert.equal(reverted.selectedStrategy,'ALT');
  assert.equal(reverted.lastWorkingStrategy,'ALT10');
  assert.equal(switchEngine(reverted,'v2').lastWorkingStrategy,'ALT3');
  assert.equal(reverted.customTargetUrl,orig.customTargetUrl);
});

test('all pinned profiles resolve packaged files with spaces, no script or shell placeholders',()=>{
  const bin=path.resolve('Program Files','UnblockPro Beta','resources','bin','v2','bin');
  const lists=path.resolve('user test','lists');
  const profiles=buildV2Strategies(bin,lists);
  assert.equal(new Set(profiles.map(s=>s.name)).size,24);
  const lua=new Set();
  for (const {args} of profiles) {
    assert.ok(args.length>50);
    assert.ok(args.some(a=>a.includes('GooglevideoWS')));
    for (const a of args) {
      assert.ok(a.startsWith('--'));
      assert.doesNotMatch(a,/[{}%]|\.bat\b|-user\.txt/i);
      if(a.includes('.lua')){
        const basename=path.basename(a);
        assert.ok(a.endsWith(path.join(bin,'..','lua',basename)));
        assert.ok(FLOWSEAL2_FILES.includes('lua/'+basename));
        lua.add(basename);
      }
      if(a.includes('.txt'))assert.ok(a.includes(lists+path.sep));
    }
  }
  assert.equal(lua.size,6);
  assert.equal(hostLists('v2').HOST_LIST_GOOGLE.split('\n').length,22);
});

test('main rejects busy or invalid IPC, does not change engine if persisting fails',()=>{
  let set; let saved;
  const ctx={ipcMain:{ handle:(name,cb)=>{set=cb;} },process:{platform:'win32'},
    isConnected:false,isSearching:false,isDownloading:false,proxyProcess:null,stopPromise:null,cleanupFailed:false,quitRequested:false,
    settingsPath:'fake',fs:{writeFileSync:(_p,data)=>{saved=JSON.parse(data);}},windowsEngine:'v1',
    loadSettings:()=>({selectedStrategy:'ALT'}),switchEngine,clearError(){},sendStatus(){}};
  vm.runInNewContext(source.slice(source.indexOf("ipcMain.handle('set-windows-engine'"),source.indexOf("ipcMain.handle('get-strategies'")),ctx);
  for(const key of ['isConnected','isSearching','isDownloading','proxyProcess','stopPromise','cleanupFailed','quitRequested']){
    ctx[key]=true; assert.equal(set(null,'v2').success,false); ctx[key]=false;
  }
  assert.equal(set(null,'../bad').success,false);
  assert.equal(saved,undefined);
  assert.equal(set(null,'v2').success,true);
  assert.equal(saved.windowsEngine,'v2');
  ctx.fs.writeFileSync=()=>{throw Error('disk error');};
  assert.equal(set(null,'v1').success,false);
  assert.equal(ctx.windowsEngine,'v2');
});

test('process environment excludes external Lua initialization and search paths',()=>{
  const {engineEnvironment} = require('../src/main/windows-engine');
  const env = {SystemRoot:'OS', Lua_Init:'file', LUA_CPATH_5_1:'file', LUA_PATH:'lib', EXEDIR:'tmp'};
  assert.deepEqual(engineEnvironment(env),{SystemRoot:'OS'});
  assert.equal(env.Lua_Init,'file');
});

test('beta avoids system-wide process termination and stable updater',()=>{
  assert.doesNotMatch(source,/taskkill|Add-MpPreference|setLoginItemSettings|autoUpdater\.checkForUpdates|autoUpdater\.quitAndInstall/i);
  assert.match(source,/verifyFlowseal2\(path.join\(protectedRuntime.runtimeDir, 'v2'\)\)/);
});
