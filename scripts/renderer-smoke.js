'use strict';

// Run with: npx electron scripts/renderer-smoke.js
// Tests real Chromium layout and renderer event handling without loading main.js.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { guardWindowZoom } = require('../src/main/window-zoom');

const errors = [];
const measurements = [];
const tick = async (win) => {
  await new Promise(resolve => setTimeout(resolve, 100));
  await win.webContents.executeJavaScript('document.body.getBoundingClientRect().height');
};
let win;
app.whenReady().then(async () => {
  if (process.platform === 'win32') {
    const { systemPowerShellPath } = require('../src/main/windows-protected-runtime');
    assert.ok(fs.existsSync(systemPowerShellPath()), 'Electron exposes loaded Windows KnownDLL paths');
  }
  win = new BrowserWindow({
    show: false, width: 420, height: 680, useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      preload: path.join(__dirname, 'renderer-smoke-preload.js') }
  });
  win.webContents.on('console-message', (_event, ...args) => {
    const detail = args[0];
    if (detail && typeof detail === 'object' && detail.level === 'error') errors.push(detail.message);
    else if (detail === 3) errors.push(args[1]);
  });
  // Simulate a reduced page zoom at navigation, independently of screen DPI.
  win.webContents.once('dom-ready', () => win.webContents.setZoomFactor(0.5));
  guardWindowZoom(win);
  await win.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  await tick(win);
  assert.equal(win.webContents.getZoomFactor(), 1);
  assert.equal(await win.webContents.executeJavaScript('document.querySelector("#platformBadge").textContent'), 'macOS');

  for (const height of [560, 600, 680, 900]) {
    win.setContentSize(420, height);
    for (const expanded of [false, true]) {
      await win.webContents.executeJavaScript(`
        for (const [body, toggle] of [['domainsBody','domainsToggle'], ['logsBody','logsToggle']]) {
          if ((document.getElementById(body).style.display !== 'none') !== ${expanded}) document.getElementById(toggle).click();
        }
      `);
      win.webContents.send('fixture-update', { status: 'manual-available', version: '99.0.0' });
      win.webContents.send('fixture-status', { connected: false, binaryExists: true,
        errorCode: 'PROCESS_CRASHED', error: 'Диагностическое сообщение '.repeat(18) });
      await tick(win);
      const geometry = await win.webContents.executeJavaScript(`(() => {
        const main = document.querySelector('.main-content');
        const domains = document.getElementById('domainsCard');
        const logs = document.getElementById('logsCard');
        domains.scrollIntoView({block:'center'});
        const header = document.getElementById('domainsToggle').getBoundingClientRect();
        const pane = main.getBoundingClientRect();
        const point = document.elementFromPoint(header.x + header.width / 2, Math.max(pane.top + 1, header.top + 10));
        return { height: innerHeight, expanded: ${expanded}, domains: domains.getBoundingClientRect().height,
          logs: logs.getBoundingClientRect().height, scrollHeight: main.scrollHeight,
          clientHeight: main.clientHeight, horizontal: main.scrollWidth > main.clientWidth,
          headerReachable: !!point && document.getElementById('domainsToggle').contains(point) };
      })()`);
      assert.ok(geometry.domains >= (expanded ? 200 : 40), JSON.stringify(geometry));
      assert.ok(geometry.logs >= (expanded ? 100 : 40), JSON.stringify(geometry));
      assert.equal(geometry.horizontal, false, JSON.stringify(geometry));
      assert.equal(geometry.headerReachable, true, JSON.stringify(geometry));
      measurements.push(geometry);
    }
  }
  win.webContents.send('fixture-status', { connected: true, binaryExists: true,
    outcome: { level: 'partial', services: { youtube: true, discord: false } } });
  await tick(win);
  const readServiceStatus = () => win.webContents.executeJavaScript(`({
    text: document.getElementById('statusText').textContent,
    partial: document.getElementById('statusIndicator').classList.contains('partial'),
    discord: document.getElementById('badgeDiscord').classList.contains('is-blocked'),
    youtube: document.getElementById('badgeYoutube').classList.contains('is-blocked'),
    badgesVisible: document.getElementById('serviceBadges').checkVisibility(),
    noteVisible: document.getElementById('partialNote').checkVisibility(),
    note: document.getElementById('partialNote').textContent
  })`);
  const partial = await readServiceStatus();
  assert.equal(partial.text, 'Защита частичная');
  assert.equal(partial.partial, true);
  assert.equal(partial.discord, true);
  assert.equal(partial.youtube, false);
  win.webContents.send('fixture-status', { connected: true, binaryExists: true,
    outcome: { level: 'partial', media: 'unknown', services: { youtube: true, discord: true } } });
  await tick(win);
  const unknownMedia = await readServiceStatus();
  assert.deepEqual(unknownMedia, {
    text: 'Защита частичная', partial: true, discord: false, youtube: false,
    badgesVisible: true, noteVisible: true,
    note: 'Страница YouTube и Discord доступны. Видеосервер YouTube не проверен.'
  });
  win.webContents.send('fixture-status', { connected: true, binaryExists: true,
    outcome: { targetUrl: 'https://example.com/path', level: 'full', services: { youtube: null, discord: null, target: true } } });
  await tick(win);
  const targetState = await win.webContents.executeJavaScript(`({
    badges: getComputedStyle(document.getElementById('serviceBadges')).display,
    note: document.getElementById('partialNote').textContent
  })`);
  assert.equal(targetState.badges, 'none');
  assert.match(targetState.note, /YouTube и Discord не проверялись/);
  win.webContents.send('fixture-status', { connected: false, binaryExists: true });
  await tick(win);
  const saved = await win.webContents.executeJavaScript(`(async () => {
    document.getElementById('targetUrl').value = 'https://example.com/path';
    document.getElementById('saveTargetBtn').click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return document.getElementById('targetMessage').textContent;
  })()`);
  assert.ok(saved.length > 0, 'custom target save reports its result');
  assert.equal(await win.webContents.executeJavaScript(`(async () => {
    document.getElementById('logsCopy').click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return document.getElementById('logsCopyLabel').textContent;
  })()`), 'Скопировано');
  // Auto-connect and the tray start a search the window did not ask for, and the
  // password dialog precedes the first strategy: it must be cancellable already.
  win.webContents.send('fixture-status', { connected: false, binaryExists: true, searching: true });
  await tick(win);
  assert.deepEqual(await win.webContents.executeJavaScript(`[
    document.getElementById('statusText').textContent,
    document.querySelector('#connectBtn .btn-text').textContent,
    document.getElementById('savePortBtn').disabled]`), ['Поиск стратегии...', 'Отменить подбор', true]);
  win.webContents.send('fixture-status', { connected: false, binaryExists: true });

  const banner = () => win.webContents.executeJavaScript(`({
    visible: document.getElementById('updateBanner').checkVisibility(),
    text: document.getElementById('updateText').textContent,
    button: document.getElementById('updateBtn').checkVisibility() ? document.getElementById('updateBtn').textContent : null,
    enabled: !document.getElementById('updateBtn').disabled, opened: window.api.openedUrl() })`);
  const clickUpdate = async () => {
    await win.webContents.executeJavaScript(`document.getElementById('updateBtn').click()`);
    await tick(win);
    return banner();
  };
  const releases = 'https://github.com/by-sonic/unblock-pro/releases/latest';
  // GitHub is blocked on many of these networks: a broken download must not
  // keep saying that it is still loading.
  win.webContents.send('fixture-update', { status: 'available', version: '99.0.0' });
  await tick(win);
  assert.match((await banner()).text, /загружается/);
  win.webContents.send('fixture-update', { status: 'error' });
  await tick(win);
  const updateError = await banner();
  assert.deepEqual([updateError.text, updateError.button, updateError.enabled], ['Не удалось загрузить обновление', 'Скачать', true]);
  assert.equal((await clickUpdate()).opened, releases);
  // The app stays open when cleanup fails before an update; say why.
  win.webContents.send('fixture-update', { status: 'downloaded', version: '99.0.0' });
  win.webContents.send('fixture-install-result', { ok: false, error: 'пароль не введён' });
  await tick(win);
  const refused = await clickUpdate();
  assert.deepEqual([refused.text, refused.button, refused.enabled], ['Обновление не установлено: пароль не введён', 'Повторить', true]);
  win.webContents.send('fixture-install-result', { ok: false, manual: true, url: releases });
  await tick(win);
  assert.deepEqual([(await clickUpdate()).button, (await clickUpdate()).opened], ['Скачать', releases]);
  assert.deepEqual(errors, []);
  fs.mkdirSync(path.join(__dirname, '../temp'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '../temp/renderer-smoke.json'), JSON.stringify({ electron: process.versions.electron, measurements, partial, unknownMedia, targetState, saved, errors }, null, 2));
  console.log(JSON.stringify({ ok: true, electron: process.versions.electron, layouts: measurements.length, partial, errors }));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
