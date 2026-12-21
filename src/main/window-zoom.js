'use strict';

// Page zoom is independent of Windows display scaling. A frameless window
// has no visible View menu to undo an accidental Ctrl+- (issue #91).
function guardWindowZoom(win) {
  const contents = win.webContents;
  const restoreMinimum = () => {
    if (contents.getZoomFactor() < 1) contents.setZoomFactor(1);
  };
  contents.on('dom-ready', restoreMinimum);
  win.on('show', restoreMinimum);

  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
    if (input.key !== '-' && input.code !== 'Minus' && input.code !== 'NumpadSubtract') return;
    // Electron 43's default zoom-out accelerator subtracts half a level. Keep larger
    // accessibility settings and let Ctrl+0 and Ctrl++ work as usual.
    if (contents.getZoomLevel() < 0.5) {
      event.preventDefault();
      contents.setZoomFactor(1);
    }
  });
}

module.exports = { guardWindowZoom };
