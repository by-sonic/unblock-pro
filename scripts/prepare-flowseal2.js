#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  FLOWSEAL2_BUNDLE_URL, FLOWSEAL2_BUNDLE_SHA256, FLOWSEAL2_BUNDLE_VERSION,
  FLOWSEAL2_FILES, verifyFlowseal2
} = require('../src/main/flowseal2-bundle');

async function download() {
  let url = new URL(FLOWSEAL2_BUNDLE_URL);
  const allowed = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
  const signal = AbortSignal.timeout(60000);
  for (let hops = 0; hops <= 5; hops++) {
    if (url.protocol !== 'https:' || !allowed.includes(url.host) || url.username || url.password) {
      throw new Error('Unexpected Flowseal download host');
    }
    const response = await fetch(url, { signal, redirect: 'manual', headers: { 'User-Agent': 'UnblockPro' } });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
      await response.body?.cancel();
      url = new URL(response.headers.get('location'), url);
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Flowseal download failed with HTTP ${response.status}`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error('Flowseal ZIP is too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Too many Flowseal download redirects');
}

function ensureDirectory(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Expected a real directory: ${dir}`);
}

async function prepareFlowseal2(root = path.resolve(__dirname, '..'), getArchive = download) {
  const bin = path.join(root, 'bin');
  const windows = path.join(bin, 'win32');
  const destination = path.join(windows, 'v2');
  ensureDirectory(bin);
  ensureDirectory(windows);
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    if (verifyFlowseal2(destination)) return destination;
    throw new Error(`Refusing to replace an unverified directory: ${destination}`);
  }

  const bytes = await getArchive();
  if (createHash('sha256').update(bytes).digest('hex') !== FLOWSEAL2_BUNDLE_SHA256) {
    throw new Error('Flowseal 2 archive checksum mismatch');
  }
  // unzipper is already installed by the locked Windows build toolchain.
  // Never extract the archive's paths. Only write files named by our manifest.
  const { files } = await require('unzipper').Open.buffer(bytes);
  const prefix = `zapret-discord-youtube-${FLOWSEAL2_BUNDLE_VERSION}/`;
  const stage = fs.mkdtempSync(path.join(root, '.flowseal2-'));
  try {
    for (const folder of ['bin', 'lua']) fs.mkdirSync(path.join(stage, folder));
    for (const name of FLOWSEAL2_FILES) {
      const entries = files.filter((entry) => entry.path === prefix + name);
      if (entries.length !== 1 || entries[0].type !== 'File' ||
          (entries[0].externalFileAttributes >>> 28) === 10) {
        throw new Error(`Invalid Flowseal archive entry: ${name}`);
      }
      fs.writeFileSync(path.join(stage, name), await entries[0].buffer(), { flag: 'wx' });
    }
    if (!verifyFlowseal2(stage)) throw new Error('Flowseal 2 extracted runtime failed verification');
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Flowseal destination changed');
    fs.renameSync(stage, destination);
  } catch (error) {
    // Only the uniquely created staging directory is ours to clean up.
    fs.rmSync(stage, { force: true, recursive: true });
    throw error;
  }
  if (!verifyFlowseal2(destination)) throw new Error('Flowseal 2 installed runtime failed verification');
  return destination;
}

if (require.main === module) {
  prepareFlowseal2().then((dir) => {
    console.log(`Flowseal ${FLOWSEAL2_BUNDLE_VERSION} verified (${FLOWSEAL2_FILES.length} files): ${dir}`);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { prepareFlowseal2 };
