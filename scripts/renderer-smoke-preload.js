'use strict';

// Renderer-only fixture: no production main process, network or system changes.
const { contextBridge, ipcRenderer } = require('electron');
const noop = async () => ({ success: true });
const fixture = () => ipcRenderer.invoke('fixture-config');
contextBridge.exposeInMainWorld('api', {
  getSystemInfo: fixture,
  getStrategies: async () => {
    const { selectedStrategy } = await fixture();
    // Settings can arrive before the corresponding options.
    await new Promise(resolve => setTimeout(resolve, 15));
    return [selectedStrategy];
  },
  getStatus: async () => ({ connected: false, binaryExists: (await fixture()).binaryExists }),
  getSettings: fixture,
  setWindowsEngine: (id) => ipcRenderer.invoke('fixture-engine', id),
  getLogs: async () => [{ type: 'info', message: 'Renderer smoke fixture', timestamp: Date.now() }],
  getCustomDomains: async () => ({ include: [], exclude: [] }),
  startProxy: noop, stopProxy: noop, downloadBinaries: noop,
  minimizeWindow: noop, closeWindow: noop, setAutoStart: noop,
  setAutoConnect: noop, setSelectedStrategy: noop, installUpdate: noop,
  checkForUpdates: noop, setAutoUpdate: noop, copyLogs: noop,
  showLogFile: noop, clearError: noop, setCustomDomains: noop,
  openExternal: noop, updateHostsForDiscord: noop, cleanHosts: noop,
  clearDiscordCache: noop, setCustomTarget: async (url) => ({ success: true, url }),
  onStatus: (callback) => ipcRenderer.on('fixture-status', (_, data) => callback(data)),
  onUpdateStatus: (callback) => ipcRenderer.on('fixture-update', (_, data) => callback(data)),
  onDownloadProgress: () => {}, onUpdateDownloadProgress: () => {}, onLogEntry: () => {}
});
