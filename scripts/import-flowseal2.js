'use strict';

// Import the pinned upstream defaults as data. No BAT, shell evaluation,
// remote downloads or user-provided command lines in the installed app.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { FLOWSEAL2_BUNDLE_VERSION, FLOWSEAL2_BUNDLE_SHA256 } = require('../src/main/flowseal2-bundle');

async function importProfiles(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== FLOWSEAL2_BUNDLE_SHA256) throw Error('Unexpected Flowseal archive');
  const { files } = await require('unzipper').Open.buffer(bytes);
  const prefix = 'zapret-discord-youtube-' + FLOWSEAL2_BUNDLE_VERSION + '/';
  const read = async (name) => (await files.find(f => f.path === prefix + name).buffer()).toString('utf8').replace(/\r/g, '');
  const svc = await read('service.bat');
  const mode = svc.match(/if not exist "%YoutubeWSFile%" set "YoutubeWSRequestedMode=([\w-]+)"/)[1];
  const defaults = svc.split('\n').find(s => s.startsWith('call :youtube_ws_mode ' + mode + ' ')).split('"');
  if (defaults.length !== 3) throw Error('Review changed defaults');
  const options = svc.match(/^set "YoutubeWSOptions=(--.*)"$/m)[1].replaceAll('..\\lua\\', '%LUA%');
  const profile = svc.match(/^set "YoutubeWSProfile=(--.*)"$/m)[1].replace('%YoutubeWSActions%', defaults[1]);
  const names = files.map(f => f.path.slice(prefix.length)).filter(n => /^general(?: \([\w -]+\))?\.bat$/.test(n)).sort();
  if (names.length !== 24) throw Error('Unexpected profile count');
  const strategies = [];
  for (const file of names) {
    const text = await read(file);
    const command = text.split(/start [^\n]*?"%BIN%winws2\.exe"\s+/i)[1];
    if (!command) throw Error('Missing executable in ' + file);
    const args = command.replace(/\^\s*\n/g, ' ').split('\n')[0]
      .replace('%YoutubeWSOptions%',options).replace('%YoutubeWSProfile%',profile)
      .replace(/%GameFilter(?:TCP|UDP)%/gi, '12')
      .replaceAll('%BIN%','{BIN}/').replaceAll('%LISTS%','{LISTS}/').replaceAll('%LUA%','{LUA}/')
      .replaceAll('^!','!').trim().match(/(?:[^\s"]+|"[^"]*")+/g)
      .map(a => a.replaceAll('"',''))
      .filter(s => !/-user\.txt$/i.test(s));
    if (args.some(a => !a.startsWith('--') || /[%^&|<>]/.test(a))) throw Error('Unresolved option in ' + file);
    strategies.push({name: file === 'general.bat' ? 'general' : file.slice(9,-5), file, args});
  }
  const lists = {};
  for (const name of ['list-general.txt','list-google.txt','list-exclude.txt']) {
    lists[name]=(await read('lists/'+name)).trim().split('\n').filter(Boolean);
  }
  return {version:FLOWSEAL2_BUNDLE_VERSION, mode, lists, strategies};
}
module.exports = { importProfiles };
if (require.main === module) {
  importProfiles(fs.readFileSync(process.argv[2])).then(snapshot => {
    const p = path.join(__dirname,'../src/main/flowseal2-profiles.json');
    if (process.argv.includes('--check')) require('node:assert/strict').deepEqual(snapshot,require(p));
    else fs.writeFileSync(p,JSON.stringify(snapshot,null,2)+'\n');
    console.log('Verified profiles:',snapshot.strategies.length,'mode:',snapshot.mode);
  }).catch(e=>{console.error(e.message);process.exitCode=1;});
}
