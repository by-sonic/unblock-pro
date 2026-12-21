'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// SHA-256 covers the original release bytes, including the Lua line endings.
const FLOWSEAL2_BUNDLE_VERSION = '2.0.0';
const FLOWSEAL2_SOURCE_TREE = '7c8937de28e0cf6534e565f2ee3820450018e7f0';
const FLOWSEAL2_BUNDLE_SHA256 = 'd684dd566ff286a4c4fc5615e06455058859f01e98142e2853468a9509ac3d70';
const FLOWSEAL2_BUNDLE_URL = `https://github.com/Flowseal/zapret-discord-youtube/releases/download/${FLOWSEAL2_BUNDLE_VERSION}/zapret-discord-youtube-${FLOWSEAL2_BUNDLE_VERSION}.zip`;
const hashes = Object.freeze(require('./flowseal2-bundle.json'));
const FLOWSEAL2_FILES = Object.freeze(Object.keys(hashes));
const folders = ['bin', 'lua'];

if (FLOWSEAL2_FILES.length !== 37 || !FLOWSEAL2_FILES.includes('bin/winws2.exe') ||
    new Set(FLOWSEAL2_FILES.map((name) => name.toLowerCase())).size !== FLOWSEAL2_FILES.length ||
    FLOWSEAL2_FILES.some((name) =>
      !/^(?:bin\/[a-zA-Z0-9_-]+\.(?:bin|exe|sys|dll)|lua\/[a-zA-Z0-9_-]+\.lua)$/.test(name) ||
      !/^[a-f0-9]{64}$/.test(hashes[name]))) {
  throw new Error('Invalid Flowseal 2 runtime manifest');
}

function exactDirectory(dir, expected) {
  if (!fs.lstatSync(dir).isDirectory()) return false; // Reject symlinks and junctions.
  const actual = fs.readdirSync(dir);
  return actual.length === expected.length && actual.every((entry) => expected.includes(entry));
}

// Check the entire private v2 tree. The packaged app separately checks the
// protected installation's ancestors and ACLs before starting the runtime.
function verifyFlowseal2(dir) {
  try {
    if (!exactDirectory(dir, folders)) return false;
    for (const folder of folders) {
      const names = FLOWSEAL2_FILES.filter((file) => file.startsWith(folder + '/'))
        .map((file) => file.slice(folder.length + 1));
      if (!exactDirectory(path.join(dir, folder), names)) return false;
    }
    for (const name of FLOWSEAL2_FILES) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) return false;
      if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hashes[name]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  FLOWSEAL2_BUNDLE_VERSION, FLOWSEAL2_BUNDLE_URL, FLOWSEAL2_BUNDLE_SHA256,
  FLOWSEAL2_SOURCE_TREE, FLOWSEAL2_FILES, verifyFlowseal2
};
