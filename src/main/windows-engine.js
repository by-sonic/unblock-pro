'use strict';
const path = require('node:path');
const profiles = require('./flowseal2-profiles.json');
const { FLOWSEAL2_BUNDLE_VERSION, FLOWSEAL2_FILES } = require('./flowseal2-bundle');
const { FLOWSEAL_AUTO_ORDER } = require('./flowseal-strategies');

const engines = Object.freeze(['v1', 'v2']);
function engineId(settings) {
  return settings.windowsEngine === 'v2' ? 'v2' : 'v1';
}

function switchEngine(settings, next) {
  if (!engines.includes(next)) throw new Error('Неизвестный движок');
  const old = engineId(settings);
  if (old === next) return settings;
  const store = { ...settings.engineSelections };
  const fields = ['selectedStrategy', 'lastWorkingStrategy', 'lastWorkingTargetUrl'];
  store[old] = Object.fromEntries(fields.map(field => [field, settings[field]]));
  const result = { ...settings, windowsEngine: next, engineSelections: store };
  for (const field of fields) result[field] = store[next]?.[field] ?? (field === 'selectedStrategy' ? 'auto' : null);
  return result;
}

function enginePath(root, engine) {
  if (!engines.includes(engine)) throw new Error('Неизвестный движок');
  return engine === 'v2' ? path.join(root, 'v2', 'bin', 'winws2.exe') : path.join(root, 'winws.exe');
}

function buildV2Strategies(bin, lists) {
  if (profiles.version !== FLOWSEAL2_BUNDLE_VERSION) throw new Error('Не совпадает версия профилей');
  const rank = new Map(FLOWSEAL_AUTO_ORDER.map((name,index)=>[name,index]));
  return profiles.strategies.map(({name,file,args}) => ({
    name, source: 'Flowseal ' + profiles.version, sourceFile: file,
    args: args.map(arg => arg.replace(/\{(LUA|LISTS)\}\/([\w.-]+)/g, (_match,key,base) => {
      if (!/^[\w-]+\.(?:txt|lua)$/.test(base)) throw Error('Invalid filename');
      if (key === 'LISTS') return path.join(lists,base);
      if (!FLOWSEAL2_FILES.includes('lua/'+base)) throw Error('Unexpected Lua file');
      return path.join(bin,'..','lua',base);
    }))
  })).sort((a,b) => (rank.get(a.name) ?? 99) - (rank.get(b.name) ?? 99));
}

function hostLists(engine, original) {
  if (engine !== 'v2') return original;
  const read = id => profiles.lists['list-' + id + '.txt'].join('\n');
  return { HOST_LIST_GENERAL: read('general'), HOST_LIST_EXCLUDE: read('exclude'), HOST_LIST_GOOGLE: read('google') };
}

// Never allow a parent shell to select extra Lua code or module directories.
function engineEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:LUA_(?:INIT|C?PATH).*|EXEDIR|LUAJIT.*)$/i.test(key)));
}

module.exports = { engineEnvironment, engineId, switchEngine, enginePath, buildV2Strategies, hostLists };
