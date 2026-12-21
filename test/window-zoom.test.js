'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { guardWindowZoom } = require('../src/main/window-zoom');

function fixture(level) {
  const win = new EventEmitter();
  const contents = win.webContents = new EventEmitter();
  contents.getZoomLevel = () => level;
  contents.getZoomFactor = () => 1.2 ** level;
  contents.setZoomFactor = (factor) => {
    assert.equal(factor, 1);
    level = 0;
  };
  guardWindowZoom(win);
  const blocked = (input) => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault: () => { prevented = true; } },
      { type: 'keyDown', control: true, ...input });
    return prevented;
  };
  return { win, contents, blocked };
}

test('loading or restoring from the tray repairs reduced zoom and keeps magnification', () => {
  for (const initial of [-3, 0, 2]) {
    for (const event of ['dom-ready', 'show']) {
      const { win, contents } = fixture(initial);
      (event === 'show' ? win : contents).emit(event);
      assert.equal(contents.getZoomLevel(), Math.max(0, initial));
    }
  }
});

test('Ctrl+minus cannot shrink the UI below 100% and ordinary editing stays available', () => {
  const { blocked, contents } = fixture(0.25);
  assert.equal(blocked({ key: '-' }), true);
  assert.equal(contents.getZoomLevel(), 0);
  assert.equal(blocked({ code: 'NumpadSubtract' }), true);
  assert.equal(blocked({ code: 'Minus', isAutoRepeat: true }), true);
  assert.equal(blocked({ key: '-', control: false }), false);
  assert.equal(blocked({ key: '-', alt: true }), false);
  assert.equal(blocked({ key: '0' }), false);
  assert.equal(blocked({ key: '+' }), false);
  assert.equal(fixture(0.5).blocked({ key: '-' }), false);
});
