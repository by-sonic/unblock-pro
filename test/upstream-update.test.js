'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectFlowsealRelease, orderWindowsFiles } = require('../scripts/update-upstream');

test('Flowseal 2.0 does not block a stable 1.x maintenance release or admit a preview', async () => {
  const current = { tag_name: '2.0.0' };
  const stable = { tag_name: '1.10.4', published_at: '2026-10-20' };
  const selected = await selectFlowsealRelease(current, async () => [
    current, { tag_name: '1.11.0', draft: true }, { tag_name: '1.11.0', prerelease: true },
    { tag_name: '1.9.9d', published_at: '2026-07-04' }, stable
  ]);
  assert.equal(selected, stable);
  assert.equal(await selectFlowsealRelease(stable, () => assert.fail('unexpected request')), stable);
});

test('scan older releases if necessary and leave the pin unchanged without a compatible result', async () => {
  const current = { tag_name: '2.0.0' };
  const pages = [];
  const result = await selectFlowsealRelease(current, async (page) => {
    pages.push(page);
    return page === 1 ? Array(100).fill(current) : [{ tag_name: '1.2.3-rc' }];
  });
  assert.equal(result, null);
  assert.deepEqual(pages, [1, 2]);
});

test('reject an incompatible replacement even when the archive has the same driver files', () => {
  assert.throws(() => orderWindowsFiles(['winws2.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll']), /missing winws.exe/);
});

test('manifest generation accepts current filenames and rejects paths, quotes and Windows duplicates', () => {
  const { FLOWSEAL_REQUIRED_WINDOWS_FILES: files } = require('../src/main/flowseal-bundle');
  assert.equal(orderWindowsFiles(files).length, files.length);
  for (const extra of ["a'b.bin", 'folder/file.bin', '..\\file.bin', 'WINWS.EXE', 'script.lua']) {
    assert.throws(() => orderWindowsFiles([...files, extra]), /filename/);
  }
});
