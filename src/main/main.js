const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, clipboard, shell } = require('electron');
const path = require('path');
const { spawn, exec, execFile, execFileSync, execSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');
const os = require('os');
const { pipeline } = require('stream');
const { probeGateway } = require('./discord-gateway');
const sudo = require('@vscode/sudo-prompt');
const { isMachOBinary, isMachOBinaryRunnable } = require('./binary-format');
const {
  collectBlockHostnames,
  hasCurrentBlock,
  buildHostsUpdateScript,
  isSafeHostsRewrite,
  parsePfEnableToken,
  planHostsRemoval,
  replaceMarkedBlock
} = require('./system-files');
const { copyFileResilient } = require('./safe-copy');
const { inspectProtectedWindowsRuntime, systemPowerShellPath } = require('./windows-protected-runtime');
const { setWindowsAutostart } = require('./windows-autostart');
const { relaunchElevated, shouldStartHere } = require('./windows-elevation');
const { runMacCleanup, runMacConnect } = require('./macos-cleanup');
const { createMacNetworkSettings, listNetworkServices, networkSetup, selectFallbackDns } = require('./mac-network-settings');
const { createPfSession } = require('./mac-pf-session');
const { DEFAULT_PROXY_PORT, normalizeProxyPort, resolveProxyPort } = require('./proxy-port');
const { appendLogLine, buildLogReport, readLogTail } = require('./log-report');
const {
  describeIntegrityFailure,
  repairRuntimeFromReference,
  verifyRuntimeAgainstReference
} = require('./runtime-integrity');
const {
  createRuntimeCrashGuard,
  describeChildExit,
  hasExited,
  terminateChild,
  waitForPortState,
  waitForStartupWindow
} = require('./process-lifecycle');
const { probeSocksRuntime } = require('./mac-runtime');
const { buildMirrorUrls } = require('./mirror-urls');
const { buildStrategySweepBatch, parseSweepResult } = require('./windows-batch');
const { runServiceProbes } = require('./service-probe-run');
const { createMediaProbe } = require('./youtube-media');
const { normalizeTargetUrl, buildTargetOutcome, includeTargetInLists, targetHost } = require('./custom-target');
const { HOSTS_DATA } = require('./hosts-data');
const { legacyBlockData } = require('./hosts-legacy');
const { TPWS_PATCHES, ZAPRET_MACOS_ARCHIVE_URL, ZAPRET_MACOS_COMMIT } = require('./zapret-source');
const {
  BODY_SAMPLE_BYTES,
  PROBE_TIMEOUTS,
  PATIENT_TIMEOUTS,
  buildPowerShellProbeScript,
  describeCurlFailure,
  probeRequest,
  validateProbe
} = require('./connectivity-probes');
const {
  MAX_PARTIAL_RETRIES,
  buildOutcome,
  describeOutcome,
  describeTally,
  isAcceptable,
  isBestPossible,
  takeBestPartial,
  tallyFailures
} = require('./strategy-outcome');
const {
  FLOWSEAL_BUNDLE_MARKER,
  FLOWSEAL_BUNDLE_SHA256,
  FLOWSEAL_BUNDLE_URL,
  FLOWSEAL_BUNDLE_VERSION,
  FLOWSEAL_REQUIRED_WINDOWS_FILES,
  installBundledFlowsealBundle,
  isFlowsealBundleCurrent
} = require('./flowseal-bundle');
const {
  FLOWSEAL_AUTO_ORDER,
  buildFlowsealStrategies
} = require('./flowseal-strategies');

dns.setDefaultResultOrder('ipv4first');
const ipv4Lookup = (host, opts, cb) => dns.lookup(host, { family: 4 }, cb);
const { autoUpdater } = require('electron-updater');
const { resolveUpdateMode } = require('./update-mode');

let mainWindow;
let tray;
let proxyProcess = null;
// Incremented for every spawn attempt. A process that dies after the loop has
// moved on must not touch shared state that now belongs to a newer attempt.
let proxyGeneration = 0;
// Makes probe temp-file names unique across concurrent probes.
let probeCounter = 0;
// What stopped the latest SOCKS probe. Read right after a custom target, which
// is probed alone.
let lastProbeFailure = null;
// A strategy search owns the bypass process, the SOCKS port and the system proxy
// for minutes at a time. Two searches running at once fight over all three: each
// kills the other's process and can credit a strategy for traffic the other one
// carried. The generation token cannot help there — both loops share it.
let isSearching = false;
let stopPromise = null;
let searchCompletion = null;
let cleanupFailed = false;
let quitRequested = false;
// Set when the user asks to disconnect or quit while a search is running. The
// loop yields on every probe, so without this it would keep spawning processes
// (or commit a "working" strategy, re-enabling the system proxy) after the user
// has already left.
let cancelRequested = false;
let activeTargetUrl = '';
let elevatedCancelFile = null;
// How long winws gets to install its WinDivert filters before it counts as up.
const WINWS_STARTUP_MS = 3000;
let warnedAboutBundledArch = false;
// Read from the settings when a connection starts and fixed for its duration.
let tpwsPort = DEFAULT_PROXY_PORT;
let isConnected = false;
let isDownloading = false;
let currentStrategy = null;
// What the connected strategy actually unblocks. Non-null and partial means the
// user is connected but one of the services could not be fixed on this ISP.
let currentOutcome = null;
let lastError = null;
let lastErrorCode = null;
let disconnectReason = null;
let connectedSince = null; // timestamp when connected
let strategyProgress = null; // { current: N, total: M, name: '...' }
let logEntries = []; // strategy testing log for UI
let hostListsDir = null; // directory with host list files for strategies

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;

// ============= SETTINGS =============

const settingsPath = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    if (fs.existsSync(settingsPath)) {
      return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    }
  } catch (e) {}
  return { autoStart: false, autoConnect: false, selectedStrategy: 'auto', lastWorkingStrategy: null, autoUpdate: true };
}

function saveSettings(settings) {
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  } catch (e) {}
}

// The startup pass and the switch must not race for the same Windows task.
let autoStartQueue = Promise.resolve();

function applyAutoStart(enabled) {
  if (isDev) return Promise.resolve({ ok: true }); // Don't set login items in dev mode
  if (process.platform !== 'win32') {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: true
    });
    return Promise.resolve({ ok: true });
  }
  autoStartQueue = autoStartQueue.then(async () => {
    const result = await setWindowsAutostart({ enabled, executablePath: process.execPath });
    // Versions up to 2.0.35 wrote a Run entry, which Windows never starts for
    // an app that requires administrator rights.
    if (result.ok) app.setLoginItemSettings({ openAtLogin: false });
    return result;
  }).catch((e) => ({ ok: false, error: e.message }));
  return autoStartQueue;
}

// The macOS runtime is compiled from a pinned zapret commit — see
// src/main/zapret-source.js for why. Resolving "releases/latest" at runtime
// meant the strategy list was validated against one tpws and users could be
// running another.

function getResourcePath() {
  if (isDev) {
    return path.join(__dirname, '..', '..', 'bin', process.platform);
  }
  // Use writable userData directory instead of app bundle Resources.
  // On macOS, App Translocation makes the .app bundle read-only when
  // the app is downloaded and quarantined, so we can't write to
  // process.resourcesPath. Using userData (~/.../UnblockPro/) is always writable.
  return path.join(app.getPath('userData'), 'bin', process.platform);
}

function getBinDir() {
  if (isDev) {
    return path.join(__dirname, '..', '..', 'bin');
  }
  return path.join(app.getPath('userData'), 'bin');
}

function getBinaryPath() {
  const binDir = getResourcePath();
  
  if (process.platform === 'darwin') {
    // Require a slice for this CPU, not just a valid Mach-O header. A bundle
    // built for the other architecture would otherwise be selected and then
    // fail at exec time with a null exit code.
    if (app.isPackaged) {
      const bundledBinary = path.join(process.resourcesPath, 'bin', 'tpws');
      if (isMachOBinaryRunnable(bundledBinary)) return bundledBinary;
      // getBinaryPath() runs on every status update, so warn only once.
      if (!warnedAboutBundledArch && isMachOBinary(bundledBinary)) {
        warnedAboutBundledArch = true;
        sendLog({
          type: 'warning',
          message: `Встроенный tpws собран под другую архитектуру (нужна ${process.arch}) — пересоберу локально`
        });
      }
    }

    // Fall back to a previously downloaded or development binary.
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const archBinary = path.join(binDir, `tpws_${arch}`);
    if (isMachOBinaryRunnable(archBinary)) return archBinary;
    const binary = path.join(binDir, 'tpws');
    if (isMachOBinaryRunnable(binary)) return binary;
    return path.join(binDir, 'tpws');
  } else if (process.platform === 'win32') {
    if (app.isPackaged) return path.join(process.resourcesPath, 'bin', 'winws.exe');
    return path.join(binDir, 'winws.exe');
  }
  
  return null;
}

function isWindowsBundleCurrent(platformDir = getResourcePath()) {
  if (process.platform !== 'win32') return true;
  return isFlowsealBundleCurrent(platformDir);
}

// The trusted copy of the Windows runtime: the one inside the installed
// application. The installer is perMachine, so it sits under Program Files where
// an unprivileged process cannot write — unlike the runtime directory in
// %APPDATA% that the engine is actually launched from.
function getRuntimeReferenceDir() {
  if (process.platform !== 'win32' || !app.isPackaged) return null;

  // The portable build unpacks its resources into a temp directory the user can
  // write to, so the "reference" there is exactly as forgeable as the runtime it
  // would be vouching for. Better to report that no check is possible than to
  // compare a copy against itself and call it verified.
  if (process.env.PORTABLE_EXECUTABLE_DIR) return null;

  return path.join(process.resourcesPath, 'bin');
}

// Runs before every elevated launch. Returns { ok } or { ok: false, error }.
async function ensureWindowsRuntimeIntegrity() {
  if (app.isPackaged) {
    if (!isRunningAsAdmin()) return { ok: false, error: 'Перезапустите установленное приложение с правами администратора. Запуск скрипта из временного каталога запрещён.' };
    const protectedRuntime = inspectProtectedWindowsRuntime({
      resourcesPath: process.resourcesPath, executablePath: process.execPath,
      requiredFiles: FLOWSEAL_REQUIRED_WINDOWS_FILES
    });
    if (protectedRuntime.ok) return protectedRuntime;
    // Installers before 2.0.24 kept whatever ACL an existing folder had, so
    // reinstalling did not help (#73); now the installer pins the ACL itself.
    // A parent outside the install folder is this PC's setting, not ours.
    const aclPath = (/^(?:Unprivileged write access|Untrusted owner): (.+?)(?: \(SID|$)/.exec(protectedRuntime.error) || [])[1];
    const installDir = path.dirname(process.execPath).toLowerCase();
    let advice = 'Установите приложение в Program Files через установщик; portable-подключение отключено.';
    if (aclPath && aclPath.toLowerCase().startsWith(installDir)) {
      advice = 'Обычные пользователи могут изменять папку приложения. Запустите установщик UnblockPro поверх текущей версии — он заново выставит права на папку.';
    } else if (aclPath) {
      advice = `Обычные пользователи могут изменять системную папку ${aclPath} — на этом компьютере изменены её стандартные права, переустановка UnblockPro этого не исправит.`;
    }
    return {
      ok: false,
      error: `Не удалось подтвердить защиту каталога движка. ${advice} ${protectedRuntime.error}`
    };
  }
  const runtimeDir = getResourcePath();
  const referenceDir = getRuntimeReferenceDir();

  const result = verifyRuntimeAgainstReference(runtimeDir, referenceDir, FLOWSEAL_REQUIRED_WINDOWS_FILES);

  if (!result.hasReference) {
    // Portable build or a dev checkout: there is no admin-only copy to compare
    // against. Say that plainly instead of implying the check passed.
    sendLog({
      type: 'warning',
      message: 'Проверка целостности движка недоступна в этой сборке — эталонной копии нет'
    });
    return { ok: true };
  }

  if (result.ok) return { ok: true };

  sendLog({
    type: 'warning',
    message: `Файлы движка не совпадают с эталоном (${describeIntegrityFailure(result)}) — восстанавливаю из приложения`
  });

  const { failed } = await repairRuntimeFromReference(
    runtimeDir,
    referenceDir,
    FLOWSEAL_REQUIRED_WINDOWS_FILES,
    { copyFile: (src, dest) => copyFileResilient(src, dest) }
  );

  const after = verifyRuntimeAgainstReference(runtimeDir, referenceDir, FLOWSEAL_REQUIRED_WINDOWS_FILES);
  if (after.ok) {
    sendLog({ type: 'success', message: 'Движок восстановлен из встроенной копии' });
    return { ok: true };
  }

  // Refuse rather than run an unverified binary as administrator.
  const detail = describeIntegrityFailure(after) || (failed[0] && failed[0].error) || 'причина неизвестна';
  return {
    ok: false,
    error: `Файлы движка не совпадают с эталоном и восстановить их не удалось (${detail}). Подключение отменено — переустановите приложение.`
  };
}

// ============= HOST LISTS & PATTERN FILES =============

const { HOST_LIST_GENERAL, HOST_LIST_GOOGLE, HOST_LIST_EXCLUDE } = require('./flowseal-lists');

// Discord-only list: apply gentler desync to Discord TLS first, syndata for the rest
const HOST_LIST_DISCORD = [
  'discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discord.media',
  'discord.co', 'discord.gift', 'discord.gifts', 'discord.new', 'discord.store', 'discord.status',
  'discord.app', 'discord.design', 'discord.dev', 'discord-activities.com', 'discordactivities.com',
  'discordcdn.com', 'discordmerch.com', 'discordpartygames.com', 'discordsays.com', 'discordsez.com',
  'discordstatus.com', 'dis.gd', 'gateway.discord.gg', 'cdn.discordapp.com', 'dl.discordapp.net',
  'updates.discord.com', 'discord-attachments-uploads-prd.storage.googleapis.com',
  'media.discordapp.net', 'images-ext-1.discordapp.net', 'images-ext-2.discordapp.net',
  'router.discordapp.net'
].join('\n');



// Private/reserved IP ranges to exclude from processing
const IPSET_EXCLUDE = [
  '0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '172.16.0.0/12',
  '192.168.0.0/16', '169.254.0.0/16', '224.0.0.0/4', '100.64.0.0/10',
  '::1', 'fc00::/7', 'fe80::/10'
].join('\n');

// IPSet for IP-based fallback rules (dummy IP = "none" mode, like reference default)
const IPSET_ALL = '203.0.113.113/32';

function ensureHostLists() {
  hostListsDir = path.join(app.getPath('userData'), 'lists');
  fs.mkdirSync(hostListsDir, { recursive: true });

  const settings = loadSettings();
  const customInclude = (settings.customIncludeDomains || []).filter(d => d.trim()).join('\n');
  const customExclude = (settings.customExcludeDomains || []).filter(d => d.trim()).join('\n');

  const generalWithCustom = customInclude
    ? HOST_LIST_GENERAL + '\n' + customInclude
    : HOST_LIST_GENERAL;
  const excludeWithCustom = customExclude
    ? HOST_LIST_EXCLUDE + '\n' + customExclude
    : HOST_LIST_EXCLUDE;

  const lists = includeTargetInLists({
    'list-general.txt': generalWithCustom,
    'list-google.txt': HOST_LIST_GOOGLE,
    'list-discord.txt': HOST_LIST_DISCORD,
    'list-exclude.txt': excludeWithCustom,
    'list-all.txt': generalWithCustom + '\n' + HOST_LIST_GOOGLE + '\n' + HOST_LIST_DISCORD
  }, activeTargetUrl || settings.customTargetUrl || '');
  for (const [name, content] of Object.entries(lists)) fs.writeFileSync(path.join(hostListsDir, name), content, 'utf8');
  fs.writeFileSync(path.join(hostListsDir, 'ipset-exclude.txt'), IPSET_EXCLUDE, 'utf8');
  fs.writeFileSync(path.join(hostListsDir, 'ipset-all.txt'), IPSET_ALL, 'utf8');

  return hostListsDir;
}

// Generate fake QUIC initial packet (standard QUIC Initial packet for google.com)
// This is what Flowseal ships as quic_initial_www_google_com.bin
function generateFakeQuicInitial() {
  // QUIC Initial packet header: long header form, version 1
  // This is a minimal valid-looking QUIC Initial packet
  const buf = Buffer.alloc(256);
  let offset = 0;
  
  // Flags: Long Header, Initial packet type (0xc0)
  buf[offset++] = 0xc3;
  // Version: QUIC v1 (0x00000001)
  buf.writeUInt32BE(0x00000001, offset); offset += 4;
  // DCID Length + DCID (8 bytes random)
  buf[offset++] = 0x08;
  for (let i = 0; i < 8; i++) buf[offset++] = Math.floor(Math.random() * 256);
  // SCID Length + SCID (0 bytes)
  buf[offset++] = 0x00;
  // Token Length (0)
  buf[offset++] = 0x00;
  // Length (2 bytes, remaining)
  const remaining = 256 - offset - 2;
  buf.writeUInt16BE(0x4000 | remaining, offset); offset += 2;
  // Packet Number (4 bytes)
  buf.writeUInt32BE(0x00000001, offset); offset += 4;
  // Fill rest with random data to look like encrypted payload
  for (let i = offset; i < 256; i++) buf[i] = Math.floor(Math.random() * 256);
  
  return buf;
}

// Generate fake TLS ClientHello packet
function generateFakeTlsClientHello(sni = 'www.google.com') {
  // Minimal TLS 1.2 ClientHello with SNI extension
  const sniBytes = Buffer.from(sni, 'ascii');
  
  // Build SNI extension
  const sniExtension = Buffer.alloc(9 + sniBytes.length);
  let off = 0;
  // Extension type: server_name (0x0000)
  sniExtension.writeUInt16BE(0x0000, off); off += 2;
  // Extension data length
  sniExtension.writeUInt16BE(5 + sniBytes.length, off); off += 2;
  // Server Name List Length
  sniExtension.writeUInt16BE(3 + sniBytes.length, off); off += 2;
  // Server Name Type: host_name (0)
  sniExtension[off++] = 0x00;
  // Server Name Length
  sniExtension.writeUInt16BE(sniBytes.length, off); off += 2;
  // Server Name
  sniBytes.copy(sniExtension, off);
  
  // Build ClientHello
  const random = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) random[i] = Math.floor(Math.random() * 256);
  
  // Cipher suites (common ones)
  const cipherSuites = Buffer.from([
    0x00, 0x04, // length: 2 suites
    0x13, 0x01, // TLS_AES_128_GCM_SHA256
    0x13, 0x02  // TLS_AES_256_GCM_SHA384
  ]);
  
  // Compression methods
  const compression = Buffer.from([0x01, 0x00]); // 1 method: null
  
  // Extensions length + data
  const extensionsLen = Buffer.alloc(2);
  extensionsLen.writeUInt16BE(sniExtension.length, 0);
  
  // ClientHello body
  const clientHelloBody = Buffer.concat([
    Buffer.from([0x03, 0x03]), // TLS 1.2
    random,
    Buffer.from([0x00]), // Session ID length: 0
    cipherSuites,
    compression,
    extensionsLen,
    sniExtension
  ]);
  
  // Handshake header
  const handshake = Buffer.alloc(4 + clientHelloBody.length);
  handshake[0] = 0x01; // ClientHello
  handshake[1] = 0x00;
  handshake.writeUInt16BE(clientHelloBody.length, 2);
  clientHelloBody.copy(handshake, 4);
  
  // TLS record
  const record = Buffer.alloc(5 + handshake.length);
  record[0] = 0x16; // Handshake
  record.writeUInt16BE(0x0301, 1); // TLS 1.0 (record layer)
  record.writeUInt16BE(handshake.length, 3);
  handshake.copy(record, 5);
  
  return record;
}

function ensureBinPatternFiles(platformDir) {
  const files = {
    'quic_initial_www_google_com.bin': () => generateFakeQuicInitial(),
    'tls_clienthello_www_google_com.bin': () => generateFakeTlsClientHello('www.google.com'),
    'tls_clienthello_4pda_to.bin': () => generateFakeTlsClientHello('4pda.to'),
    'tls_clienthello_max_ru.bin': () => generateFakeTlsClientHello('max.ru')
  };
  
  // Ensure the directory exists before writing pattern files
  try { fs.mkdirSync(platformDir, { recursive: true }); } catch (e) {}
  
  for (const [filename, generator] of Object.entries(files)) {
    const filePath = path.join(platformDir, filename);
    if (!fs.existsSync(filePath)) {
      try {
        fs.writeFileSync(filePath, generator());
      } catch (e) {
        // Non-critical: some strategies just won't use pattern files
      }
    }
  }
}

// Build strategy args with resolved bin/list paths
// NOTE: paths are NOT quoted here — spawn() handles quoting automatically.
// The batch-file elevated path also handles quoting via its own logic.
//
// Architecture: every strategy follows Flowseal's 8-rule structure:
//   Rule 1: UDP 443 + hostlist-general + exclude (QUIC)
//   Rule 2: UDP 19294-19344,50000-50100 + L7=discord,stun (voice)
//   Rule 3: TCP 2053,2083,2087,2096,8443 + hostlist-domains=discord.media (media)
//   Rule 4: TCP 443 + hostlist-google + ip-id=zero (YouTube)
//   Rule 5: TCP 80,443 + hostlist-general + exclude (Discord web/API)
//   Rule 6: UDP 443 + ipset-all + exclude (QUIC IP fallback)
//   Rule 7: TCP 80,443 + ipset-all + exclude (TCP IP fallback)
//   Rule 8: UDP game + ipset-all + any-protocol=1 (catch-all)
function buildWin32Strategies(binDir, listsDir) {
  const q = (f) => path.join(binDir, f);  // bin file path
  const l = (f) => path.join(listsDir, f); // list file path

  const WF_FULL = ['--wf-tcp=80,443,2053,2083,2087,2096,8443', '--wf-udp=443,19294-19344,50000-50100'];

  // Rule 1: UDP 443 QUIC — hostlist-general with exclude
  function rule1_udpQuic(quicRepeats = 6) {
    return [
      '--filter-udp=443', `--hostlist=${l('list-general.txt')}`,
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=fake', `--dpi-desync-repeats=${quicRepeats}`,
      `--dpi-desync-fake-quic=${q('quic_initial_www_google_com.bin')}`, '--new'
    ];
  }

  // Rule 2: UDP Discord voice + STUN
  function rule2_udpDiscordVoice() {
    return [
      '--filter-udp=19294-19344,50000-50100', '--filter-l7=discord,stun',
      '--dpi-desync=fake', '--dpi-desync-repeats=6', '--new'
    ];
  }

  // Rule 3: TCP Discord media ports with hostlist-domains=discord.media
  function rule3_discordMedia(method, extraArgs = []) {
    return [
      '--filter-tcp=2053,2083,2087,2096,8443', '--hostlist-domains=discord.media',
      `--dpi-desync=${method}`, ...extraArgs, '--new'
    ];
  }

  // Rule 4: TCP 443 Google/YouTube with ip-id=zero
  function rule4_google(method, extraArgs = []) {
    return [
      '--filter-tcp=443', `--hostlist=${l('list-google.txt')}`, '--ip-id=zero',
      `--dpi-desync=${method}`, ...extraArgs, '--new'
    ];
  }

  // Rule 5: TCP 80,443 general hostlist with exclude
  function rule5_generalTcp(method, extraArgs = []) {
    return [
      '--filter-tcp=80,443', `--hostlist=${l('list-general.txt')}`,
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      `--dpi-desync=${method}`, ...extraArgs, '--new'
    ];
  }

  // Rule 6: UDP 443 IP-based fallback (QUIC for IPs not in hostlist)
  function rule6_ipsetUdpFallback(quicRepeats = 6) {
    return [
      '--filter-udp=443', `--ipset=${l('ipset-all.txt')}`,
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=fake', `--dpi-desync-repeats=${quicRepeats}`,
      `--dpi-desync-fake-quic=${q('quic_initial_www_google_com.bin')}`, '--new'
    ];
  }

  // Rule 7: TCP IP-based fallback
  function rule7_ipsetTcpFallback(method, extraArgs = []) {
    return [
      '--filter-tcp=80,443', `--ipset=${l('ipset-all.txt')}`,
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      `--dpi-desync=${method}`, ...extraArgs, '--new'
    ];
  }

  // Rule 8: UDP game catch-all with any-protocol
  function rule8_gameUdp(repeats = 12, cutoff = 'n2') {
    return [
      '--filter-udp=12', `--ipset=${l('ipset-all.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=fake', `--dpi-desync-repeats=${repeats}`, '--dpi-desync-any-protocol=1',
      `--dpi-desync-fake-unknown-udp=${q('quic_initial_www_google_com.bin')}`,
      `--dpi-desync-cutoff=${cutoff}`
    ];
  }

  // Discord-only TCP 443 rule — for combo strategies that split Discord/YouTube methods
  function discordTcp443Rule(method, extraArgs = []) {
    return [
      '--filter-tcp=443', `--hostlist=${l('list-discord.txt')}`,
      `--dpi-desync=${method}`, ...extraArgs, '--new'
    ];
  }

  // Helper: build a standard 8-rule strategy (Rules 3-5 + 7 share the same method)
  function std8(method, r3extra, r4extra, r5extra, r7extra, opts = {}) {
    const quicR = opts.quicRepeats || 6;
    const gameR = opts.gameRepeats || 12;
    const cutoff = opts.cutoff || 'n2';
    return [
      ...WF_FULL,
      ...rule1_udpQuic(quicR),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia(method, r3extra),
      ...rule4_google(method, r4extra),
      ...rule5_generalTcp(method, r5extra),
      ...rule6_ipsetUdpFallback(quicR),
      ...rule7_ipsetTcpFallback(method, r7extra),
      ...rule8_gameUdp(gameR, cutoff)
    ];
  }

  const tlsG = q('tls_clienthello_www_google_com.bin');
  const tls4 = q('tls_clienthello_4pda_to.bin');
  const tlsM = q('tls_clienthello_max_ru.bin');

  const legacyStrategies = [
    // ========== Flowseal reference strategies (8-rule architecture) ==========

    // general.bat (Flowseal default) — multisplit 681/568 with pattern
    { name: 'general', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      { cutoff: 'n2' })
    },

    // ALT — fake,fakedsplit ts + TLS pattern
    { name: 'ALT', args: std8('fake,fakedsplit',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n3' })
    },

    // ALT2 — multisplit 652 pos=2 + pattern
    { name: 'ALT2', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      { cutoff: 'n2' })
    },

    // ALT3 — fake,hostfakesplit with TLS mod rnd,dupsid,sni
    { name: 'ALT3', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=ts']),
      ...rule4_google('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=ts']),
      ...rule5_generalTcp('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=ya.ru',
        '--dpi-desync-hostfakesplit-mod=host=ya.ru,altorder=1', '--dpi-desync-fooling=ts', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(6),
      ...rule7_ipsetTcpFallback('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=ya.ru',
        '--dpi-desync-hostfakesplit-mod=host=ya.ru,altorder=1', '--dpi-desync-fooling=ts', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(10, 'n4')
    ]},

    // ALT4 — fake,multisplit badseq increment=1000 + TLS pattern
    { name: 'ALT4', args: std8('fake,multisplit',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=1000', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=1000', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=1000', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=1000', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // ALT5 — syndata,multidisorder (NOT RECOMMENDED but works for some)
    { name: 'ALT5', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      '--filter-l3=ipv4', '--filter-tcp=443,2053,2083,2087,2096,8443',
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=syndata,multidisorder', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(14, 'n3')
    ]},

    // ALT6 — multisplit 681 pos=1 + pattern (same as general but 681 everywhere)
    { name: 'ALT6', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      { cutoff: 'n2' })
    },

    // ALT7 — fake badseq increment=2 (simple, wide compat)
    { name: 'ALT7', args: std8('fake',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // ALT8 — fake badseq increment=10000000
    { name: 'ALT8', args: std8('fake',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=10000000', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=10000000', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=10000000', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=10000000', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // ALT10 — multisplit 652 pos=2 (no pattern, unlike ALT2)
    { name: 'ALT10', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=652', '--dpi-desync-split-pos=2'],
      { cutoff: 'n2' })
    },

    // ALT11 — fake,multisplit 681 ts repeats=8 + TLS pattern
    { name: 'ALT11', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multisplit', [
        '--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1',
        '--dpi-desync-fooling=ts', '--dpi-desync-repeats=8',
        `--dpi-desync-split-seqovl-pattern=${tlsG}`, `--dpi-desync-fake-tls=${tlsG}`]),
      ...rule4_google('fake,multisplit', [
        '--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1',
        '--dpi-desync-fooling=ts', '--dpi-desync-repeats=8',
        `--dpi-desync-split-seqovl-pattern=${tlsG}`, `--dpi-desync-fake-tls=${tlsG}`]),
      ...rule5_generalTcp('fake,multisplit', [
        '--dpi-desync-split-seqovl=664', '--dpi-desync-split-pos=1',
        '--dpi-desync-fooling=ts', '--dpi-desync-repeats=8',
        `--dpi-desync-split-seqovl-pattern=${tlsM}`, `--dpi-desync-fake-tls=${tlsM}`, `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multisplit', [
        '--dpi-desync-split-seqovl=664', '--dpi-desync-split-pos=1',
        '--dpi-desync-fooling=ts', '--dpi-desync-repeats=8',
        `--dpi-desync-split-seqovl-pattern=${tlsM}`, `--dpi-desync-fake-tls=${tlsM}`, `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(10, 'n4')
    ]},

    // SIMPLE FAKE — fake ts + TLS pattern (simple, for lenient ISPs)
    { name: 'SIMPLE FAKE', args: std8('fake',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n3' })
    },

    // SIMPLE FAKE ALT — fake,fakedsplit ts
    { name: 'SIMPLE FAKE ALT', args: std8('fake,fakedsplit',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=ts', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n3' })
    },

    // SIMPLE FAKE ALT2 — fake badseq increment=2
    { name: 'SIMPLE FAKE ALT2', args: std8('fake',
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n3' })
    },

    // FAKE TLS AUTO — fake,multidisorder with TLS mod rnd,dupsid,sni=www.google.com
    { name: 'FAKE TLS AUTO', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(10, 'n2')
    ]},

    // FAKE TLS AUTO ALT — same structure, slightly different params
    { name: 'FAKE TLS AUTO ALT', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // FAKE TLS AUTO ALT2 — with fake-tls-mod=rnd,dupsid,sni + badseq increment=2
    { name: 'FAKE TLS AUTO ALT2', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-badseq-increment=2',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-badseq-increment=2',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-badseq-increment=2',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-badseq-increment=2',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // FAKE TLS AUTO ALT3 — with ts,badseq fooling variant
    { name: 'FAKE TLS AUTO ALT3', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // ========== Combo strategies (Discord-first + syndata for YouTube) ==========

    // COMBO: Discord badseq + syndata YouTube
    { name: 'combo:syndata+badseq', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake', ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2']),
      ...discordTcp443Rule('fake', ['--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--dpi-desync-badseq-increment=2']),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=fake', '--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(12, 'n2')
    ]},

    // COMBO: Discord multisplit + syndata YouTube
    { name: 'combo:syndata+multisplit', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('multisplit', ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1']),
      ...discordTcp443Rule('multisplit', ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1']),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=multisplit', '--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(12, 'n2')
    ]},

    // ========== Additional strategies for ISPs with updated DPI (2025-2026) ==========

    // syndata-only — bypasses newest TSPU for YouTube without needing TLS patterns
    { name: 'syndata-only', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      '--filter-l3=ipv4', '--filter-tcp=443,2053,2083,2087,2096,8443',
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', `--hostlist=${l('list-general.txt')}`,
      `--hostlist-exclude=${l('list-exclude.txt')}`, `--ipset-exclude=${l('ipset-exclude.txt')}`,
      '--dpi-desync=fake', '--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(14, 'n3')
    ]},

    // fake,multidisorder + TLS mod (proven for MGTS, Rostelecom 2025+)
    { name: 'fake-multidisorder-tlsmod', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=ts,badseq', '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=ts,badseq', '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=ts,badseq', '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=ya.ru', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=ts,badseq', '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=ya.ru', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // multisplit with higher seqovl values (works on providers that block 681)
    { name: 'multisplit-900', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=900', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=900', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=900', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      ['--dpi-desync-split-seqovl=900', '--dpi-desync-split-pos=1', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      { cutoff: 'n2' })
    },

    // fake+multisplit with ts fooling (effective for dom.ru, beeline 2025+)
    { name: 'fake+multisplit-ts', args: std8('fake,multisplit',
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', '--dpi-desync-fooling=ts', '--dpi-desync-repeats=6', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=1', '--dpi-desync-fooling=ts', '--dpi-desync-repeats=6', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=1', '--dpi-desync-fooling=ts', '--dpi-desync-repeats=6', `--dpi-desync-fake-tls=${tls4}`, `--dpi-desync-split-seqovl-pattern=${tls4}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=1', '--dpi-desync-fooling=ts', '--dpi-desync-repeats=6', `--dpi-desync-fake-tls=${tls4}`, `--dpi-desync-split-seqovl-pattern=${tls4}`],
      { cutoff: 'n3' })
    },

    // COMBO: syndata YouTube + hostfakesplit Discord (for providers where multisplit stopped working)
    { name: 'combo:syndata+hostfakesplit', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=ts']),
      ...discordTcp443Rule('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=ts']),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=fake,hostfakesplit', '--dpi-desync-fooling=ts',
      '--dpi-desync-hostfakesplit-mod=host=ya.ru,altorder=1', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(12, 'n2')
    ]},

    // COMBO: syndata YouTube + fake TLS AUTO Discord
    { name: 'combo:syndata+faketls', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      ...discordTcp443Rule('fake,multidisorder', [
        '--dpi-desync-split-pos=1,midsld', '--dpi-desync-repeats=11', '--dpi-desync-fooling=badseq',
        '--dpi-desync-fake-tls=0x00000000', '--dpi-desync-fake-tls=!',
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com']),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=fake', '--dpi-desync-repeats=6', '--dpi-desync-fooling=badseq', '--new',
      ...rule6_ipsetUdpFallback(11),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // ========== TSPU-optimized strategies (SNI filtering with silent drop) ==========

    // md5sig fooling — bypasses TSPU connection tracker (proven Feb 2026)
    { name: 'fake-md5sig', args: std8('fake',
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // md5sig + badseq double fooling — for ISPs that detect single fooling method
    { name: 'fake-md5sig+badseq', args: std8('fake',
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig,badseq', '--dpi-desync-badseq-increment=1', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig,badseq', '--dpi-desync-badseq-increment=1', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig,badseq', '--dpi-desync-badseq-increment=1', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig,badseq', '--dpi-desync-badseq-increment=1', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // disorder-only — pure packet reorder without fake (low overhead, fast)
    { name: 'disorder-midsld', args: std8('multidisorder',
      ['--dpi-desync-split-pos=1,midsld'],
      ['--dpi-desync-split-pos=1,midsld'],
      ['--dpi-desync-split-pos=1,midsld'],
      ['--dpi-desync-split-pos=1,midsld'],
      { cutoff: 'n2' })
    },

    // Very low seqovl — minimal overlap, effective when DPI has simple reassembly
    { name: 'multisplit-seqovl-2', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=2', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=2', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=2', '--dpi-desync-split-pos=2'],
      ['--dpi-desync-split-seqovl=2', '--dpi-desync-split-pos=2'],
      { cutoff: 'n2' })
    },

    // fake,disorder with TLS mod + midsld split (latest TSPU bypass, Feb 2026)
    { name: 'fake-disorder-tlsmod', args: [
      ...WF_FULL,
      ...rule1_udpQuic(11),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,multidisorder', [
        '--dpi-desync-split-pos=midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=md5sig', '--dpi-desync-fake-tls-mod=rnd,sni=www.google.com']),
      ...rule4_google('fake,multidisorder', [
        '--dpi-desync-split-pos=midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=md5sig', '--dpi-desync-fake-tls-mod=rnd,sni=www.google.com']),
      ...rule5_generalTcp('fake,multidisorder', [
        '--dpi-desync-split-pos=midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=md5sig', '--dpi-desync-fake-tls-mod=rnd,sni=ya.ru', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule6_ipsetUdpFallback(11),
      ...rule7_ipsetTcpFallback('fake,multidisorder', [
        '--dpi-desync-split-pos=midsld', '--dpi-desync-repeats=11',
        '--dpi-desync-fooling=md5sig', '--dpi-desync-fake-tls-mod=rnd,sni=ya.ru', `--dpi-desync-fake-http=${tlsM}`]),
      ...rule8_gameUdp(11, 'n2')
    ]},

    // COMBO: Discord md5sig + YouTube syndata (optimized for TSPU Feb 2026)
    { name: 'combo:syndata+md5sig', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake', ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`]),
      ...discordTcp443Rule('fake', ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', `--dpi-desync-fake-tls=${tlsG}`]),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=fake', '--dpi-desync-repeats=6', '--dpi-desync-fooling=md5sig', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(12, 'n2')
    ]},

    // fake,fakedsplit with md5sig — alternative to ts fooling
    { name: 'fakedsplit-md5sig', args: std8('fake,fakedsplit',
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=md5sig', '--dpi-desync-fakedsplit-pattern=0x00', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n3' })
    },

    // Triple fooling: ts + badseq + md5sig for most aggressive TSPU evasion
    { name: 'fake-triple-fooling', args: std8('fake',
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq,md5sig', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq,md5sig', `--dpi-desync-fake-tls=${tlsG}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq,md5sig', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      ['--dpi-desync-repeats=11', '--dpi-desync-fooling=ts,badseq,md5sig', `--dpi-desync-fake-tls=${tlsG}`, `--dpi-desync-fake-http=${tlsM}`],
      { cutoff: 'n2' })
    },

    // COMBO: Discord hostfakesplit+md5sig + YouTube syndata
    { name: 'combo:syndata+hostfake-md5sig', args: [
      ...WF_FULL,
      ...rule1_udpQuic(6),
      ...rule2_udpDiscordVoice(),
      ...rule3_discordMedia('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=md5sig']),
      ...discordTcp443Rule('fake,hostfakesplit', [
        '--dpi-desync-fake-tls-mod=rnd,dupsid,sni=www.google.com',
        '--dpi-desync-hostfakesplit-mod=host=www.google.com,altorder=1', '--dpi-desync-fooling=md5sig']),
      '--filter-l3=ipv4', '--filter-tcp=443', '--dpi-desync=syndata,multidisorder', '--new',
      '--filter-tcp=80', '--dpi-desync=fake,hostfakesplit', '--dpi-desync-fooling=md5sig',
      '--dpi-desync-hostfakesplit-mod=host=ya.ru,altorder=1', '--new',
      ...rule6_ipsetUdpFallback(6),
      ...rule8_gameUdp(12, 'n2')
    ]},

    // multisplit with midsld position — splits exactly at SLD boundary
    { name: 'multisplit-midsld', args: std8('multisplit',
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=midsld', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=681', '--dpi-desync-split-pos=midsld', `--dpi-desync-split-seqovl-pattern=${tlsG}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=midsld', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      ['--dpi-desync-split-seqovl=568', '--dpi-desync-split-pos=midsld', `--dpi-desync-split-seqovl-pattern=${tls4}`],
      { cutoff: 'n2' })
    },
  ];

  const flowsealStrategies = buildFlowsealStrategies(binDir, listsDir);
  const flowsealNames = new Set(flowsealStrategies.map((strategy) => strategy.name));
  return [
    ...flowsealStrategies,
    ...legacyStrategies.filter((strategy) => !flowsealNames.has(strategy.name))
  ];
}

// DPI bypass strategies — based on Flowseal/zapret-discord-youtube (22k+ stars)
// Both platforms now use dynamic strategy builders that reference runtime host list paths.
// macOS: tpws SOCKS proxy with --hostlist for targeted DPI bypass
// Windows: winws driver-level interception with host lists and pattern files
function buildDarwinStrategies(listsDir) {
  const la = path.join(listsDir, 'list-all.txt');
  const le = path.join(listsDir, 'list-exclude.txt');

  const BASE = ['--port', String(tpwsPort), '--socks'];
  const HL = [`--hostlist=${la}`, `--hostlist-exclude=${le}`];

  const lg = path.join(listsDir, 'list-general.txt');
  const ld = path.join(listsDir, 'list-discord.txt');
  const HLG = [`--hostlist=${lg}`, `--hostlist-exclude=${le}`];
  const HLD = [`--hostlist=${ld}`];

  return [
    // === TIER 1: Multi-profile TLS+HTTP (best for Discord+YouTube combo) ===
    { name: 'multi:disorder+tlsrec', args: [...BASE, ...HL,
      '--filter-l7=tls', '--split-pos=1,midsld', '--disorder', '--tlsrec=sni',
      '--new', ...HL, '--filter-l7=http', '--hostcase', '--methodeol', '--split-pos=1', '--disorder'] },
    { name: 'multi:oob-tls+hostcase-http', args: [...BASE, ...HL,
      '--filter-l7=tls', '--split-pos=1,midsld', '--oob',
      '--new', ...HL, '--filter-l7=http', '--hostcase', '--hostdot', '--split-pos=1', '--disorder'] },
    { name: 'multi:split-sniext+methodeol', args: [...BASE, ...HL,
      '--filter-l7=tls', '--split-pos=1,sniext', '--disorder', '--tlsrec=sni',
      '--new', ...HL, '--filter-l7=http', '--methodeol', '--hostcase', '--split-pos=2', '--disorder'] },

    // === TIER 2: Split+Disorder basics (proven, wide ISP compat) ===
    { name: 'split+disorder', args: [...BASE, '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'split-midsld+disorder', args: [...BASE, '--split-pos=1,midsld', '--disorder', '--hostcase', ...HL] },
    { name: 'split2+disorder', args: [...BASE, '--split-pos=2', '--disorder', '--hostcase', ...HL] },
    { name: 'split-host+disorder', args: [...BASE, '--split-pos=host', '--disorder', '--hostcase', ...HL] },
    { name: 'split-endhost+disorder', args: [...BASE, '--split-pos=endhost', '--disorder', '--hostcase', ...HL] },

    // === TIER 3: TLS record manipulation (effective against TSPU for YouTube) ===
    { name: 'tlsrec+split+disorder', args: [...BASE, '--tlsrec=sni', '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'tlsrec+split-midsld+disorder', args: [...BASE, '--tlsrec=sni', '--split-pos=1,midsld', '--disorder', '--hostcase', ...HL] },
    { name: 'tlsrec-sniext+disorder', args: [...BASE, '--tlsrec=sniext', '--split-pos=1', '--disorder', '--hostcase', ...HL] },

    // === TIER 4: OOB — out-of-band data injection ===
    // tpws refuses --oob together with --disorder outside Linux ("guaranteed to
    // fail"), so on macOS every OOB profile goes without disorder.
    { name: 'oob+split', args: [...BASE, '--oob', '--split-pos=1', ...HL] },
    { name: 'oob+split-midsld', args: [...BASE, '--oob', '--split-pos=1,midsld', ...HL] },
    { name: 'oob+tlsrec+split', args: [...BASE, '--oob', '--tlsrec=sni', '--split-pos=1', '--hostcase', ...HL] },
    { name: 'oob-tls+split', args: [...BASE, '--oob=tls', '--split-pos=1,midsld', '--hostcase', ...HL] },
    { name: 'oob-0x01+split', args: [...BASE, '--oob', '--oob-data=0x01', '--split-pos=1', ...HL] },

    // === TIER 5: Multi-profile with Discord-specific rules ===
    { name: 'multi:discord-split+general-disorder', args: [...BASE,
      ...HLD, '--filter-l7=tls', '--split-pos=1,midsld', '--disorder', '--tlsrec=sni',
      '--new', ...HLD, '--filter-l7=http', '--hostcase', '--split-pos=1', '--disorder',
      '--new', ...HLG, '--filter-l7=tls', '--split-pos=1', '--disorder',
      '--new', ...HLG, '--filter-l7=http', '--hostcase', '--methodeol', '--split-pos=1'] },
    { name: 'multi:discord-oob+general-split', args: [...BASE,
      ...HLD, '--split-pos=1,midsld', '--oob',
      '--new', ...HLG, '--split-pos=1', '--disorder', '--hostcase'] },

    // === TIER 6: Host header manipulation ===
    { name: 'methodeol+split', args: [...BASE, '--methodeol', '--split-pos=1', '--hostcase', ...HL] },
    { name: 'hostdot+split+disorder', args: [...BASE, '--hostdot', '--split-pos=1,midsld', '--disorder', ...HL] },
    { name: 'hostpad+split+disorder', args: [...BASE, '--hostpad=256', '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'domcase+split+disorder', args: [...BASE, '--domcase', '--split-pos=1,midsld', '--disorder', ...HL] },

    // === TIER 7: Combined aggressive strategies ===
    { name: 'combined-v1', args: [...BASE, '--split-pos=1,midsld', '--disorder', '--hostcase', '--methodeol', ...HL] },
    { name: 'combined-v2', args: [...BASE, '--oob', '--methodeol', '--split-pos=1,midsld', '--hostcase', '--hostdot', ...HL] },
    { name: 'combined-v3', args: [...BASE, '--tlsrec=sni', '--hostpad=256', '--split-pos=2', '--disorder', '--hostcase', ...HL] },
    { name: 'oob+methodeol+split', args: [...BASE, '--oob', '--methodeol', '--split-pos=1', '--hostcase', ...HL] },
    { name: 'combined-v4', args: [...BASE, '--oob', '--hostpad=256', '--split-pos=1,midsld', '--hostcase', '--methodeol', ...HL] },
    { name: 'combined-v5', args: [...BASE, '--tlsrec=sni', '--methodeol', '--hostdot', '--split-pos=2', '--disorder', '--hostcase', ...HL] },
    { name: 'combined-v6', args: [...BASE, '--oob=tls', '--tlsrec=sni', '--split-pos=1,midsld', '--hostcase', ...HL] },
    { name: 'combined-v7', args: [...BASE, '--domcase', '--oob', '--split-pos=host', ...HL] },

    // === TIER 8: Multi-profile split-any-protocol (for edge cases) ===
    { name: 'multi:splitany+disorder', args: [...BASE, ...HL,
      '--split-pos=1,midsld', '--split-any-protocol', '--disorder',
      '--new', ...HL, '--filter-l7=http', '--hostcase', '--methodeol'] },
    { name: 'split-any+oob', args: [...BASE, '--split-pos=1', '--split-any-protocol', '--oob', ...HL] },

    // === TIER 9: Extended split positions ===
    { name: 'split3+disorder', args: [...BASE, '--split-pos=3', '--disorder', '--hostcase', ...HL] },
    { name: 'split-sniext+disorder', args: [...BASE, '--split-pos=1,sniext', '--disorder', '--hostcase', ...HL] },
    { name: 'split-sld+disorder', args: [...BASE, '--split-pos=sld', '--disorder', '--hostcase', ...HL] },
    { name: 'split-endsld+disorder', args: [...BASE, '--split-pos=endsld', '--disorder', '--hostcase', ...HL] },

    // === TIER 10: Host header variants ===
    { name: 'hosttab+split+disorder', args: [...BASE, '--hosttab', '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'hostnospace+split+disorder', args: [...BASE, '--hostnospace', '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'hostpad512+split+disorder', args: [...BASE, '--hostpad=512', '--split-pos=1', '--disorder', '--hostcase', ...HL] },
    { name: 'hostpad1024+split', args: [...BASE, '--hostpad=1024', '--split-pos=1,midsld', '--hostcase', ...HL] },
    { name: 'unixeol+split+disorder', args: [...BASE, '--unixeol', '--split-pos=1', '--disorder', '--hostcase', ...HL] },

    // === TIER 11: TLS record + OOB variants ===
    { name: 'tlsrec+disorder', args: [...BASE, '--tlsrec=sni', '--disorder', '--hostcase', ...HL] },
    { name: 'tlsrec+oob+split', args: [...BASE, '--tlsrec=sni', '--oob', '--split-pos=1', '--hostcase', ...HL] },

    // === TIER 12: Multi-profile tamper-cutoff (reduce false positives) ===
    { name: 'multi:cutoff-tls+cutoff-http', args: [...BASE, ...HL,
      '--filter-l7=tls', '--split-pos=1,midsld', '--disorder', '--tlsrec=sni', '--tamper-cutoff=n5',
      '--new', ...HL, '--filter-l7=http', '--hostcase', '--methodeol', '--split-pos=1', '--tamper-cutoff=n3'] },

    // === TIER 13: Minimal (last resort with hostlist) ===
    { name: 'split-only', args: [...BASE, '--split-pos=1', ...HL] },
    { name: 'disorder-only', args: [...BASE, '--disorder', ...HL] },

    // === TIER 14: Fallback without hostlist ===
    { name: 'split+disorder-nohl', args: [...BASE, '--split-pos=1', '--disorder', '--hostcase'] },
    { name: 'split-midsld+disorder-nohl', args: [...BASE, '--split-pos=1,midsld', '--disorder', '--hostcase'] },
    { name: 'tlsrec+split+disorder-nohl', args: [...BASE, '--tlsrec=sni', '--split-pos=1', '--disorder', '--hostcase'] },
    { name: 'oob+split-nohl', args: [...BASE, '--oob', '--split-pos=1'] },
    { name: 'multi:disorder+tlsrec-nohl', args: [...BASE,
      '--filter-l7=tls', '--split-pos=1,midsld', '--disorder', '--tlsrec=sni',
      '--new', '--filter-l7=http', '--hostcase', '--methodeol', '--split-pos=1', '--disorder'] },
  ];
}

// Proven strategies ordered by speed (tested Feb 2026 on TSPU SNI-filtering DPI).
// Auto-select tries them in order, so fastest/most reliable go first.
const WIN32_PRIORITY_ORDER = [
  ...FLOWSEAL_AUTO_ORDER,
  'multisplit-seqovl-2', 'disorder-midsld', 'combo:syndata+md5sig',
  'combo:syndata+hostfake-md5sig', 'ALT10', 'syndata-only',
  'combo:syndata+badseq', 'combo:syndata+multisplit', 'ALT5',
];

function reorderStrategies(strategies) {
  const byName = new Map(strategies.map(s => [s.name, s]));
  const ordered = [];
  for (const name of WIN32_PRIORITY_ORDER) {
    const s = byName.get(name);
    if (s) { ordered.push(s); byName.delete(name); }
  }
  for (const s of strategies) {
    if (byName.has(s.name)) ordered.push(s);
  }
  return ordered;
}

// Get strategies for current platform (Windows strategies are built dynamically with paths)
function getStrategiesForPlatform() {
  if (process.platform === 'darwin') {
    const listsDir = ensureHostLists();
    return buildDarwinStrategies(listsDir);
  } else if (process.platform === 'win32') {
    const binDir = app.isPackaged ? path.dirname(getBinaryPath()) : getResourcePath();
    const listsDir = ensureHostLists();
    if (!app.isPackaged) ensureBinPatternFiles(binDir);
    return reorderStrategies(buildWin32Strategies(binDir, listsDir));
  }
  return [];
}

function sendStatus(extra = {}) {
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('status', { 
      connected: isConnected,
      outcome: currentOutcome,
      downloading: isDownloading,
      strategy: currentStrategy,
      binaryExists: fs.existsSync(getBinaryPath() || ''),
      error: lastError,
      errorCode: lastErrorCode,
      disconnectReason: disconnectReason,
      connectedSince: connectedSince,
      strategyProgress: strategyProgress,
      // The window may not know about a search at all: auto-connect and the tray
      // start it too, and the password dialog comes before the first strategy.
      searching: isSearching && !isConnected,
      ...extra
    });
  }
}

// Where the log lives on disk. userData is writable without elevation on both
// platforms and survives an app update.
function getLogFilePath() {
  return path.join(app.getPath('userData'), 'unblockpro.log');
}

// os.release() reports the Darwin kernel version on macOS ("24.6.0"), which is
// not what a user or a bug report means by "версия macOS".
function describeOsVersion() {
  if (process.platform === 'darwin') {
    try {
      return execSync('sw_vers -productVersion', { encoding: 'utf8', stdio: 'pipe', timeout: 2000 }).trim();
    } catch (e) {
      return os.release();
    }
  }
  return os.release();
}

function buildCurrentLogReport() {
  const platformNames = { darwin: 'macOS', win32: 'Windows' };
  return buildLogReport({
    fileText: readLogTail(getLogFilePath()),
    entries: logEntries,
    systemInfo: {
      appVersion: app.getVersion(),
      osName: platformNames[process.platform] || process.platform,
      osVersion: describeOsVersion(),
      arch: process.arch,
      strategy: currentStrategy
    }
  });
}

function sendLog(entry) {
  // entry: { type: 'info'|'success'|'error'|'warning', message: string, timestamp: number }
  console.log(`[${entry.type}] ${entry.message}`);
  const logEntry = { ...entry, timestamp: Date.now() };
  logEntries.push(logEntry);
  // The window keeps a short tail; the file keeps the whole sweep, which is the
  // only copy that outlives a restart and can be attached to an issue.
  appendLogLine(getLogFilePath(), logEntry);
  // Keep only last 100 entries
  if (logEntries.length > 100) logEntries.shift();
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('log-entry', logEntry);
  }
}

function clearError() {
  lastError = null;
  lastErrorCode = null;
  disconnectReason = null;
}

function updateTrayMenu() {
  if (!tray) return;
  
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Открыть', click: () => mainWindow.show() },
    { type: 'separator' },
    {
      // A partial connection says so here too — the tray is the only status many
      // users ever look at.
      label: isConnected
        ? (currentOutcome && currentOutcome.level === 'partial'
          ? `● Подключено частично (${describeOutcome(currentOutcome)})`
          : '● Подключено')
        : (isSearching ? '◌ Подбор стратегии…' : '○ Отключено'),
      enabled: false
    },
    // Disabled while a search runs: the search owns the bypass process, the port
    // and the system proxy for minutes, and a second one would fight it for all
    // three. The renderer guards its own button, but the tray is a separate path.
    {
      label: 'Подключить',
      click: () => { startProxy().catch((e) => sendLog({ type: 'error', message: `Ошибка подключения: ${e.message}` })); },
      enabled: !isConnected && !isDownloading && !isSearching
    },
    {
      label: isSearching && !isConnected ? 'Отменить подбор' : 'Отключить',
      click: () => stopProxy({ byUser: true }),
      enabled: isConnected || isSearching
    },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() }
  ]);
  
  tray.setContextMenu(contextMenu);
}

// ============= BINARY DOWNLOAD =============

function downloadFileDirect(url, dest, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let file;
    try {
      file = fs.createWriteStream(dest);
    } catch (err) {
      reject(new Error(`Cannot write to ${dest}: ${err.message}`));
      return;
    }
    
    // A broken connection reaches us through the file as well as the response.
    // The code goes into the message: downloadFile() decides by it whether to
    // retry, and the user sees the matching explanation.
    let failed = false;
    const fail = (err) => {
      // Only once: by the time a second error arrives, a retry may already be
      // writing to the same path.
      if (failed) return;
      failed = true;
      file.close();
      try { fs.unlinkSync(dest); } catch (e) {}
      const interrupted = ['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(err.code);
      reject(interrupted ? new Error(`ECONNRESET: соединение оборвалось (${err.message})`) : err);
    };
    file.on('error', fail);
    
    const request = https.get(url, { family: 4, lookup: ipv4Lookup }, (response) => {
      if (response.statusCode === 302 || response.statusCode === 301) {
        file.close();
        try { fs.unlinkSync(dest); } catch (e) {}
        downloadFileDirect(response.headers.location, dest, timeoutMs).then(resolve).catch(reject);
        return;
      }
      
      if (response.statusCode !== 200) {
        file.close();
        try { fs.unlinkSync(dest); } catch (e) {}
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      
      const totalSize = parseInt(response.headers['content-length'], 10);
      let downloadedSize = 0;
      
      response.on('data', (chunk) => {
        downloadedSize += chunk.length;
        const percent = totalSize ? Math.round((downloadedSize / totalSize) * 100) : 0;
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send('download-progress', { percent, downloaded: downloadedSize, total: totalSize });
        }
      });
      
      // Not pipe(): when the connection breaks mid-body it neither finishes the
      // file nor reports an error, and the download would wait forever.
      pipeline(response, file, (err) => { if (err) fail(err); else resolve(); });
    });
    
    request.on('error', fail);
    
    request.setTimeout(timeoutMs, () => {
      fail(new Error('Timeout'));
      request.destroy();
    });
  });
}

async function downloadFile(url, dest) {
  const MAX_RETRIES = 3;
  const TIMEOUTS = [120000, 180000, 300000];
  // If GitHub is blocked by the ISP (ECONNRESET), fall back to public GitHub
  // proxies. The bundle is SHA256-verified after download, so a bad mirror
  // response cannot result in installing tampered binaries.
  const candidates = buildMirrorUrls(url);
  let lastError;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const viaMirror = i > 0;
    if (viaMirror) {
      sendLog({ type: 'info', message: `GitHub недоступен напрямую — пробуем зеркало (${i}/${candidates.length - 1})...` });
    }

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        if (attempt > 0) {
          const delaySec = attempt * 3;
          sendLog({ type: 'info', message: `Повторная попытка скачивания (${attempt + 1}/${MAX_RETRIES}) через ${delaySec}с...` });
          await new Promise(r => setTimeout(r, delaySec * 1000));
        }
        try { fs.unlinkSync(dest); } catch (e) {}
        await downloadFileDirect(candidate, dest, TIMEOUTS[attempt] || 300000);
        return;
      } catch (err) {
        lastError = err;
        const retryable = ['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'Timeout', 'socket hang up'].some(s => (err.message || '').includes(s));
        // Stop retrying THIS url if the error isn't transient; move to the next
        // candidate (mirror) instead.
        if (!retryable) break;
      }
    }
    // This candidate exhausted — try the next mirror, if any.
  }

  throw lastError;
}

async function downloadAndExtractBinaries() {
  if (isDownloading) return { success: false, error: 'Already downloading' };
  
  isDownloading = true;
  sendStatus();
  
  const binDir = getBinDir();
  const platformDir = getResourcePath();
  const tempDir = path.join(app.getPath('temp'), 'unblock-pro-temp');
  
  try {
    // Clean up any leftover temp files from previous attempts (fixes EPERM on Windows)
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
    
    // Create directories
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(platformDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      throw new Error(`Unsupported platform: ${process.platform}`);
    }
    
    // Windows strategies are audited against the pinned Flowseal bundle.
    // macOS compiles the reviewed, pinned zapret source for tpws.
    const downloadUrl = process.platform === 'win32'
      ? FLOWSEAL_BUNDLE_URL
      : ZAPRET_MACOS_ARCHIVE_URL;
    
    const zipPath = path.join(tempDir, 'zapret.zip');
    
    // Remove stale zip if it exists (Windows file locking)
    try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) {}
    
    // Download
    await downloadFile(downloadUrl, zipPath);

    if (process.platform === 'win32') {
      const archiveHash = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
      if (archiveHash !== FLOWSEAL_BUNDLE_SHA256) {
        throw new Error(`Flowseal bundle checksum mismatch: ${archiveHash}`);
      }
    }
    
    // Extract
    if (process.platform === 'win32') {
      execSync(`powershell -command "Expand-Archive -Path '${zipPath}' -DestinationPath '${tempDir}' -Force"`, { stdio: 'pipe' });
      
      // Archive has windows-x86_64/ (WinDivert64.sys) and windows-x86/ (WinDivert32.sys).
      // On 64-bit Windows we MUST use x86_64 — otherwise WinDivert64.sys is missing.
      const candidates = [];
      const findWinws = (dir) => {
        if (!fs.existsSync(dir)) return;
        const files = fs.readdirSync(dir);
        for (const file of files) {
          const fullPath = path.join(dir, file);
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) findWinws(fullPath);
          else if (file === 'winws.exe') candidates.push(fullPath);
        }
      };
      findWinws(tempDir);
      // Prefer path containing x86_64 (64-bit driver)
      const winwsPath = candidates.find(p => path.dirname(p).toLowerCase().includes('x86_64'))
        || candidates.find(p => path.dirname(p).toLowerCase().includes('x64'))
        || candidates[0];
      
      if (winwsPath) {
        // Release the WinDivert driver before overwriting its files. If the
        // engine (winws.exe) is still running, WinDivert64.sys at the
        // destination is locked and copying it throws EBUSY. Best-effort: the
        // driver auto-unloads once winws exits, and copyFileResilient retries
        // through the brief unload window.
        try { execSync('taskkill /F /IM winws.exe', { stdio: 'pipe', timeout: 3000 }); } catch (e) {}

        await copyFileResilient(winwsPath, path.join(platformDir, 'winws.exe'));

        // Copy ALL required files from the same directory as winws.exe:
        // - WinDivert driver files (WinDivert.dll, WinDivert64.sys, WinDivert32.sys)
        // - Cygwin runtime DLLs (cygwin1.dll, cygstdc++-6.dll, cyggcc_s-seh-1.dll, etc.)
        const winwsDir = path.dirname(winwsPath);
        const dirFiles = fs.readdirSync(winwsDir);

        for (const file of dirFiles) {
          if (file === 'winws.exe') continue; // already copied
          const src = path.join(winwsDir, file);
          const stat = fs.statSync(src);
          if (stat.isFile()) {
            // Resilient against the WinDivert-driver-locked case: the pinned
            // bundle's destination files are byte-identical, so a locked-but-
            // identical WinDivert64.sys is skipped instead of failing.
            await copyFileResilient(src, path.join(platformDir, file));
          }
        }
        
        // Unblock all files — Windows marks downloaded files with Zone.Identifier ADS
        // which prevents kernel drivers (WinDivert64.sys) from loading
        try {
          execSync(`powershell -command "Get-ChildItem -Path '${platformDir}' | Unblock-File"`, { stdio: 'pipe' });
        } catch (e) {
          // Non-critical: unblock may fail if not needed
        }
        
        // Verify WinDivert files were copied
        const driverExists = fs.existsSync(path.join(platformDir, 'WinDivert64.sys'));
        const dllExists = fs.existsSync(path.join(platformDir, 'WinDivert.dll'));
        if (!driverExists || !dllExists) {
          sendLog({ type: 'warning', message: `WinDivert файлы: driver=${driverExists}, dll=${dllExists}` });
        }
        
        // Extract .bin pattern files from zapret archive (files/fake/ directory)
        const extractBinPatterns = (dir) => {
          if (!fs.existsSync(dir)) return;
          const items = fs.readdirSync(dir);
          for (const item of items) {
            const fullPath = path.join(dir, item);
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) {
              // Look inside 'fake' or 'files' subdirectories
              if (item === 'fake' || item === 'files') extractBinPatterns(fullPath);
            } else if (item.endsWith('.bin')) {
              const destFile = path.join(platformDir, item);
              if (!fs.existsSync(destFile)) {
                try { fs.copyFileSync(fullPath, destFile); } catch(e) {}
              }
            }
          }
        };
        extractBinPatterns(tempDir);
        
        // Generate any missing pattern files
        ensureBinPatternFiles(platformDir);

        const missingFiles = FLOWSEAL_REQUIRED_WINDOWS_FILES.filter(
          (file) => !fs.existsSync(path.join(platformDir, file))
        );
        if (missingFiles.length > 0) {
          throw new Error(`Flowseal bundle is incomplete: ${missingFiles.join(', ')}`);
        }
        fs.writeFileSync(
          path.join(platformDir, FLOWSEAL_BUNDLE_MARKER),
          `${FLOWSEAL_BUNDLE_VERSION}\n`,
          'utf8'
        );
      } else {
        throw new Error('winws.exe not found in archive');
      }
      
    } else if (process.platform === 'darwin') {
      execSync(`unzip -o "${zipPath}" -d "${tempDir}"`, { stdio: 'pipe' });
      
      // The pinned archive expands to zapret-<commit>/. Requiring the commit in
      // the name is the integrity check: it fails loudly if the download was not
      // the source we intend to compile.
      const zapretDirs = fs.readdirSync(tempDir).filter(f =>
        f.startsWith('zapret-') && fs.statSync(path.join(tempDir, f)).isDirectory()
      );
      const pinnedDir = zapretDirs.find(f => f.includes(ZAPRET_MACOS_COMMIT));
      if (!pinnedDir) {
        throw new Error(
          `Скачанный архив не соответствует закреплённому коммиту ${ZAPRET_MACOS_COMMIT.slice(0, 12)} ` +
          `(получено: ${zapretDirs.join(', ') || 'ничего'})`
        );
      }
      const zapretDir = path.join(tempDir, pinnedDir);

      // Upstream prebuilt aarch64/x86_64 files are Linux ELF binaries. Always
      // compile the dedicated universal macOS target instead of copying them.
      const tpwsSrcDir = path.join(zapretDir, 'tpws');
      const compiledPath = path.join(tpwsSrcDir, 'tpws');
      // Same patches CI applies. Fed on stdin: inside app.asar the file is
      // readable only through Electron's fs, not by an external `patch`.
      for (const patchFile of TPWS_PATCHES) {
        try {
          execSync('patch -p1 --forward', { cwd: zapretDir, input: fs.readFileSync(patchFile), stdio: 'pipe', timeout: 30000 });
        } catch (e) {
          const output = `${e.stdout || ''}${e.stderr || ''}`.trim().split('\n').pop() || e.message;
          throw new Error(`Не удалось применить ${path.basename(patchFile)} к исходникам tpws: ${output}`);
        }
      }
      sendLog({ type: 'info', message: `Собираю tpws из zapret ${ZAPRET_MACOS_COMMIT.slice(0, 12)}...` });
      try {
        execSync('make mac', {
          cwd: tpwsSrcDir,
          stdio: 'pipe',
          timeout: 300000,
          env: { ...process.env, OPTIMIZE: '-O2' }
        });
      } catch (e) {
        // Do not flatten every cause into "install Xcode". A missing toolchain, a
        // real compile error and a timeout need different actions from the user,
        // and the previous message hid all three.
        const stderr = (e.stderr ? e.stderr.toString() : '').trim();
        const lastLine = stderr.split('\n').filter(Boolean).pop() || '';
        const looksLikeMissingToolchain =
          /make: (command )?not found|xcode-select|no developer tools|clang: (command )?not found/i.test(stderr);
        throw new Error(
          looksLikeMissingToolchain
            ? 'Не найдены инструменты сборки. Установите их командой: xcode-select --install'
            : `Сборка tpws не удалась: ${lastLine || e.message}`
        );
      }

      if (!isMachOBinaryRunnable(compiledPath)) {
        throw new Error('tpws binary not found and compilation failed. Please install Xcode Command Line Tools.');
      }
      const destination = path.join(platformDir, 'tpws');
      fs.copyFileSync(compiledPath, destination);
      fs.chmodSync(destination, '755');
    }
    
    // Cleanup
    fs.rmSync(tempDir, { recursive: true, force: true });
    
    isDownloading = false;
    sendStatus();
    return { success: true };
    
  } catch (error) {
    isDownloading = false;
    
    let errorMsg = error.message;
    if (error.message.includes('ETIMEDOUT') || error.message.includes('Timeout')) {
      errorMsg = 'Таймаут при скачивании — GitHub может быть недоступен. Попробуйте позже или включите VPN для первой загрузки';
    } else if (error.message.includes('ECONNRESET') || error.message.includes('socket hang up')) {
      errorMsg = 'Соединение сброшено — провайдер мог заблокировать GitHub. Попробуйте через VPN или мобильный интернет';
    } else if (error.message.includes('ENOTFOUND') || error.message.includes('getaddrinfo')) {
      errorMsg = 'Нет доступа к серверу — проверьте интернет-соединение';
    } else if (error.message.includes('EBUSY') || error.code === 'EBUSY') {
      errorMsg = 'Файл драйвера WinDivert занят. Отключите обход (кнопка «Стоп»), закройте другие приложения обхода блокировок, затем повторите';
    } else if (error.message.includes('EPERM') || error.message.includes('EACCES')) {
      errorMsg = 'Нет прав для записи файлов — запустите от администратора';
    } else if (error.message.includes('Cannot write')) {
      errorMsg = 'Файл заблокирован. Проверьте журнал защиты Windows и целостность установки.';
    } else if (error.message.includes('not found')) {
      errorMsg = 'Бинарник не найден в архиве';
    }
    
    sendLog({ type: 'error', message: `Ошибка скачивания: ${errorMsg}` });
    sendStatus();
    
    // Cleanup on error
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
    
    return { success: false, error: errorMsg };
  }
}

// ============= UDP BLOCKING (macOS) =============
// tpws is a TCP-only SOCKS proxy, so all UDP traffic bypasses it entirely.
// We use pf (packet filter) to block specific UDP traffic, forcing TCP fallback:
//  - UDP 443 (QUIC): forces YouTube/browsers to use TCP/TLS through tpws
//  - UDP 19294-19344, 50000-50100 (Discord Voice): forces Discord to use
//    TCP WebSocket for voice, which goes through tpws and gets DPI-bypassed

let quicBlockEnabled = false;
// `pfctl -E` hands out a reference token and refuses to disable pf until every
// token is released with `pfctl -X`. Without releasing ours, pf stayed enabled
// after disconnect and kept interfering with other networking tools.
let pfEnableToken = null;
// The same two facts on disk: the kernel keeps both after a crash.
const macPfSession = process.platform === 'darwin'
  ? createPfSession(path.join(app.getPath('userData'), 'mac-pf-session.json'))
  : null;

// Writes the pf ruleset. Returns the path to load, or null when there is nothing
// to load: the rules are already in the system config, or the file failed.
function writeQuicBlockConfig() {
  const pfConfPath = path.join(app.getPath('userData'), 'pf-quic-block.conf');
  try {
    let existingConf = '';
    try { existingConf = fs.readFileSync('/etc/pf.conf', 'utf8'); } catch (e) {}
    const rules = [
      'block return out quick proto udp from any to any port 443',
      'block return out quick proto udp from any to any port 19294:19344',
      'block return out quick proto udp from any to any port 50000:50100'
    ];
    const alreadyHasAll = rules.every(r => existingConf.includes(r));
    if (alreadyHasAll) {
      quicBlockEnabled = true;
      return null;
    }
    const newRules = rules.filter(r => !existingConf.includes(r));
    fs.writeFileSync(pfConfPath, existingConf.trimEnd() + '\n' + newRules.join('\n') + '\n');
    return pfConfPath;
  } catch (e) {
    sendLog({ type: 'warning', message: 'Не удалось создать конфиг для блокировки UDP' });
    return null;
  }
}

// Everything connecting needs root for, behind a single password dialog.
async function prepareMacSystem() {
  const pfConfPath = writeQuicBlockConfig();
  const hosts = planHostsUpdateMacOS();
  const result = await runMacConnect({ pfConfPath, hostsUpdate: hosts.update, staleToken: pfEnableToken }, {
    sudoExec: sudo.exec.bind(sudo)
  });

  if (pfConfPath) {
    if (result.pfLoaded) {
      // `-E` writes its token to stderr, so both streams are in the output.
      pfEnableToken = parsePfEnableToken(result.output);
      quicBlockEnabled = true;
      macPfSession.save({ rules: true, token: pfEnableToken });
      sendLog({ type: 'info', message: 'UDP заблокирован (QUIC + Discord Voice) — трафик идёт через TCP' });
    } else {
      sendLog({ type: 'warning', message: 'UDP блокировка не установлена — Discord голос и YouTube могут не работать' });
    }
  }
  if (hosts.update) {
    if (result.hostsUpdated) {
      sendLog({ type: 'info', message: 'Hosts обновлён (Discord, Telegram, GitHub)' });
    } else {
      sendLog({ type: 'warning', message: 'Не удалось обновить hosts — голос Discord может не работать' });
    }
  }
}

// Undoes the macOS system changes that need root: the pf ruleset and the hosts
// block. Both go into one command on purpose — each elevated call is a password
// dialog, and disconnecting should cost at most one.
//
// When there is nothing to undo, no command runs at all, so a disconnect that
// changed nothing never prompts.
async function disableQuicBlock(hostsCleanup = null) {
  if (process.platform !== 'darwin') return { ok: true };
  const result = await runMacCleanup({ quicBlockEnabled, pfEnableToken, hostsCleanup }, {
    execSync, sudoExec: sudo.exec.bind(sudo)
  });
  if (result.pfRestored) quicBlockEnabled = false;
  if (result.tokenReleased) pfEnableToken = null;
  macPfSession.save({ rules: quicBlockEnabled, token: pfEnableToken });
  if (hostsCleanup && result.hostsRestored) sendLog({ type: 'info', message: 'Записи приложения убраны из hosts' });
  if (!result.ok) sendLog({ type: 'warning', message: `Очистка системных настроек не завершена: ${result.error}` });
  return result;
}

// ============= SYSTEM PROXY (macOS) =============

const macNetworkSettings = process.platform === 'darwin'
  ? createMacNetworkSettings(path.join(app.getPath('userData'), 'mac-network-restore.json'))
  : null;

function getActiveNetworkServices() {
  if (process.platform !== 'darwin') return [];
  try {
    const allServices = listNetworkServices().filter(line => !line.startsWith('*'));
    
    const active = [];
    for (const service of allServices) {
      try {
        const info = networkSetup('-getinfo', service);
        // Service is active if it has a real IP address
        if (/IP address:\s*\d+\.\d+\.\d+\.\d+/.test(info)) {
          active.push(service);
        }
      } catch (e) {}
    }
    return active.length > 0 ? active : allServices.filter(s => /wi-fi|ethernet|usb/i.test(s));
  } catch (e) {
    return ['Wi-Fi'];
  }
}

function enableSystemProxy(port) {
  const services = getActiveNetworkServices();
  const { applied } = macNetworkSettings.setProxy(services, port);
  if (applied < services.length) {
    sendLog({ type: 'warning', message: 'Не для всех активных служб удалось настроить SOCKS-прокси' });
  }
  return applied > 0;
}

function logPendingNetworkRestore(result) {
  if (result?.pendingService) {
    sendLog({ type: 'warning', message: 'Сетевая служба с сохранёнными настройками SOCKS-прокси или DNS недоступна. Если она была переименована, верните исходное имя и повторите отключение' });
  }
  if (result?.pendingLocation) {
    sendLog({ type: 'warning', message: 'Для восстановления SOCKS-прокси или DNS выберите исходное сетевое размещение и повторите отключение' });
  }
}

function flushDnsCache() {
  if (process.platform !== 'darwin') return;
  try { execSync('dscacheutil -flushcache', { stdio: 'pipe' }); } catch (e) {}
  try { execSync('killall -HUP mDNSResponder 2>/dev/null; exit 0', { stdio: 'pipe', shell: '/bin/sh' }); } catch (e) {}
}

// Reads at most `limit` bytes so a multi-megabyte page cannot blow up memory.
function readBodySample(filePath, limit = BODY_SAMPLE_BYTES) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(limit);
      const read = fs.readSync(fd, buf, 0, limit, 0);
      return buf.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return Buffer.alloc(0);
  }
}

// The body goes to a temp file rather than stdout: it keeps memory bounded and
// leaves the status code as the only thing on stdout, so there is nothing to
// mis-parse.
function testSingleConnection(port, timeoutSec, url) {
  return new Promise((resolve) => {
    const bodyFile = path.join(
      app.getPath('temp'),
      `unblock-probe-${process.pid}-${probeCounter++}.bin`
    );
    const cleanup = () => { try { fs.unlinkSync(bodyFile); } catch (e) {} };
    // curl keeps the URL's host as SNI when Host is overridden, which is what
    // the googlevideo volume probe needs. It always reads the whole body.
    const { requestHost } = probeRequest(url);

    execFile(
      'curl',
      [
        // NO_PROXY or a personal ~/.curlrc would send the probe past the strategy
        // and make the direct connection count as a working bypass.
        '-q', '--noproxy', '',
        '--socks5-hostname', `127.0.0.1:${port}`,
        '--connect-timeout', String(timeoutSec),
        '--max-time', String(timeoutSec + 5),
        '-s', '-o', bodyFile,
        '-w', '%{http_code}',
        ...(requestHost ? ['-H', `Host: ${requestHost}`] : []),
        url
      ],
      { timeout: (timeoutSec + 8) * 1000 },
      (error, stdout) => {
        lastProbeFailure = error ? describeCurlFailure(error.killed ? 28 : error.code) : null;
        if (error) { cleanup(); resolve(false); return; }
        const status = parseInt(String(stdout).trim(), 10);
        lastProbeFailure = `ответ сайта HTTP ${status}`;
        const body = readBodySample(bodyFile);
        cleanup();
        if (!Number.isFinite(status)) { resolve(false); return; }
        resolve(validateProbe(url, status, body.toString('utf8'), body.subarray(0, 16).toString('hex')));
      }
    );
  });
}

async function testProxyConnection(port = tpwsPort, timeouts = PROBE_TIMEOUTS, mediaProbe = createMediaProbe()) {
  const { screenTimeoutSec, fullTimeoutSec } = timeouts;
  return runServiceProbes({
    targetUrl: activeTargetUrl,
    shouldAbort: () => cancelRequested,
    screen: (url) => testSingleConnection(port, screenTimeoutSec, url),
    full: (url) => testSingleConnection(port, fullTimeoutSec, url),
    youtubeExtra: () => mediaProbe({ port, seconds: screenTimeoutSec, pageSeconds: fullTimeoutSec, shouldAbort: () => cancelRequested }),
    discordExtra: async () => (await probeGateway({ port, timeoutMs: fullTimeoutSec * 1000 })).ok,
    targetReason: () => lastProbeFailure,
    log: sendLog
  });
}

// ============= DIRECT CONNECTION TEST (Windows) =============

function testSingleDirectConnection(url, timeoutSec = 10) {
  return new Promise((resolve) => {
    let settled = false;
    let req;
    const deadline = setTimeout(() => { finish(false); if (req) req.destroy(); }, timeoutSec * 1000);
    const finish = (ok) => { if (!settled) { settled = true; clearTimeout(deadline); resolve(ok); } };

    try {
      const urlObj = new URL(url);
      const { requestHost, wholeBody } = probeRequest(url);
      const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' };
      if (requestHost) headers.Host = requestHost;
      req = https.get({
        hostname: urlObj.hostname,
        // Node takes the SNI from a Host header when there is one; the volume
        // probe needs it from the URL.
        servername: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        family: 4, lookup: ipv4Lookup,
        timeout: timeoutSec * 1000,
        headers
      }, (res) => {
        // Read a bounded sample so the body can be validated, then stop early —
        // a status code alone does not prove the real service answered. A
        // volume probe keeps reading to the end: the volume is what it checks.
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (size >= BODY_SAMPLE_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= BODY_SAMPLE_BYTES && !wholeBody) {
            res.destroy();
          }
        });
        const done = () => {
          if (wholeBody && !res.complete) { finish(false); return; }
          const body = Buffer.concat(chunks);
          finish(validateProbe(
            url,
            res.statusCode,
            body.toString('utf8'),
            body.subarray(0, 16).toString('hex')
          ));
        };
        res.on('end', done);
        res.on('close', done);
        res.on('error', () => finish(false));
      });
      req.on('error', () => finish(false));
      req.on('timeout', () => { req.destroy(); finish(false); });
    } catch (e) {
      finish(false);
    }
  });
}

async function testDirectConnection(timeouts = PROBE_TIMEOUTS, mediaProbe = createMediaProbe()) {
  const { screenTimeoutSec, fullTimeoutSec } = timeouts;
  // winws works at driver level — test with direct HTTPS requests (no SOCKS proxy).
  
  // Discord media — test TLS on the voice/media ports that DPI often blocks
  const discordMediaEndpoints = [
    'https://discord.media:443/',
    'https://discord.gg/'
  ];

  // Same per-service evaluation as the macOS path: screen both services cheaply,
  // then spend the expensive probes only on the ones still alive, and report
  // what each service ended up with instead of one all-or-nothing boolean.
  const result = await runServiceProbes({
    targetUrl: activeTargetUrl,
    shouldAbort: () => cancelRequested,
    screen: (url) => testSingleDirectConnection(url, screenTimeoutSec),
    full: (url) => testSingleDirectConnection(url, fullTimeoutSec),
    youtubeExtra: () => mediaProbe({ seconds: screenTimeoutSec, pageSeconds: fullTimeoutSec, shouldAbort: () => cancelRequested }),
    discordExtra: async () => (await probeGateway({ timeoutMs: fullTimeoutSec * 1000 })).ok,
    log: sendLog
  });

  // Informational only — voice/media never decided acceptance and still does not.
  if (result.outcome.services.discord) {
    for (const url of discordMediaEndpoints) {
      if (cancelRequested) break;
      if (await testSingleDirectConnection(url, fullTimeoutSec)) {
        sendLog({ type: 'info', message: 'Discord media: доступен' });
        break;
      }
    }
  }

  return result;
}

// ============= WINDOWS ELEVATION & MONITORING =============

let winwsMonitorInterval = null;

function isRunningAsAdmin() {
  if (process.platform !== 'win32') return true;
  try {
    // net session also fails for administrators with the Server service off.
    const script = '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)';
    return execFileSync(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 10000
    }).trim() === 'True';
  } catch (e) {
    return false;
  }
}

function startWinwsMonitor() {
  stopWinwsMonitor();
  winwsMonitorInterval = setInterval(() => {
    try {
      const output = execSync('tasklist /FI "IMAGENAME eq winws.exe" /NH', { encoding: 'utf8', stdio: 'pipe' });
      if (!output.includes('winws.exe')) {
        stopWinwsMonitor();
        if (isConnected) {
          isConnected = false;
          const prevStrategy = currentStrategy;
          currentStrategy = null;
          currentOutcome = null;
          connectedSince = null;
          disconnectReason = 'PROCESS_CRASHED';
          lastError = 'Процесс обхода завершился неожиданно';
          lastErrorCode = 'PROCESS_CRASHED';
          sendLog({ type: 'error', message: `Стратегия ${prevStrategy} прекратила работу` });
          void handleConnectedProcessExit(lastError);
        }
      }
    } catch (e) {}
  }, 5000);
}

function stopWinwsMonitor() {
  if (winwsMonitorInterval) {
    clearInterval(winwsMonitorInterval);
    winwsMonitorInterval = null;
  }
}

// PowerShell script to test Discord gateway WebSocket handshake (used by elevated batch)
const PS_TEST_GATEWAY_WS = [
  '$hostname = "gateway.discord.gg"; $port = 443; $timeoutMs = 12000',
  'try {',
  '  $tcp = New-Object System.Net.Sockets.TcpClient',
  '  $ar = $tcp.BeginConnect($hostname, $port, $null, $null)',
  '  if (-not $ar.AsyncWaitHandle.WaitOne($timeoutMs)) { $tcp.Close(); exit 1 }',
  '  $tcp.EndConnect($ar)',
  '  $stream = $tcp.GetStream()',
  '  $ssl = New-Object System.Net.Security.SslStream($stream, $false, { $true })',
  '  $ssl.ReadTimeout = $timeoutMs; $ssl.WriteTimeout = $timeoutMs',
  '  $ssl.AuthenticateAsClient($hostname)',
  '  $key = [Convert]::ToBase64String((1..16 | ForEach-Object { Get-Random -Maximum 256 -Minimum 0 }) -as [byte[]])',
  "  $req = \"GET /?v=10&encoding=json HTTP/1.1`r`nHost: $hostname`r`nUpgrade: websocket`r`nConnection: Upgrade`r`nSec-WebSocket-Key: $key`r`nSec-WebSocket-Version: 13`r`n`r`n\"",
  '  $buf = [System.Text.Encoding]::UTF8.GetBytes($req)',
  '  $ssl.Write($buf, 0, $buf.Length)',
  '  $readBuf = New-Object byte[] 512',
  '  $read = $ssl.Read($readBuf, 0, 512)',
  '  $ssl.Close(); $tcp.Close()',
  '  $resp = [System.Text.Encoding]::UTF8.GetString($readBuf, 0, $read)',
  '  if ($resp -match "101") { exit 0 }',
  '} catch {}',
  'exit 1'
].join('\r\n');

async function startProxyWindowsElevated(finalBinaryPath, strategies, totalStrategies, firstIsPreferred = false) {
  const binDirectory = path.dirname(finalBinaryPath);
  const tempDir = app.getPath('temp');
  const resultFile = path.join(tempDir, 'unblock-result.txt');
  const progressFile = path.join(tempDir, 'unblock-progress.txt');
  const batchFile = path.join(tempDir, 'unblock-test.bat');
  const wsTestScript = path.join(tempDir, 'unblock-test-ws.ps1');
  const probeScript = path.join(tempDir, 'unblock-test-probe.ps1');
  const cancelFile = path.join(tempDir, `unblock-cancel-${process.pid}.txt`);
  try { fs.unlinkSync(cancelFile); } catch (e) {}
  elevatedCancelFile = cancelFile;

  // Clean old temp files
  try { fs.unlinkSync(resultFile); } catch(e) {}
  try { fs.unlinkSync(progressFile); } catch(e) {}
  try { fs.unlinkSync(wsTestScript); } catch(e) {}
  try { fs.unlinkSync(probeScript); } catch(e) {}
  fs.writeFileSync(wsTestScript, PS_TEST_GATEWAY_WS, 'utf8');
  // ASCII-only by construction, so no BOM is needed for PowerShell 5.1 to parse it.
  fs.writeFileSync(probeScript, buildPowerShellProbeScript(), 'ascii');

  const hostsUpdateScript = path.join(tempDir, 'unblock-pro-update-hosts.ps1');

  // Generated in windows-batch.js so the control flow is testable without a UAC
  // prompt — it now has to decide per service and retry a partial candidate.
  const bat = buildStrategySweepBatch({
    strategies,
    binaryPath: finalBinaryPath,
    binDirectory,
    resultFile,
    progressFile,
    hostsUpdateScript,
    probeScript,
    wsTestScript,
    totalStrategies,
    firstIsPreferred,
    targetUrl: activeTargetUrl,
    cancelFile
  });

  fs.writeFileSync(batchFile, bat, { encoding: 'utf8' });

  // Poll progress file to update UI
  let lastProgress = '';
  const progressInterval = setInterval(() => {
    try {
      const content = fs.readFileSync(progressFile, 'utf8').trim();
      if (content && content !== lastProgress) {
        lastProgress = content;
        const match = content.match(/^(\d+)\/(\d+):(.+)$/);
        if (match) {
          const current = parseInt(match[1]);
          const total = parseInt(match[2]);
          const name = match[3];
          strategyProgress = { current, total, name };
          sendStatus({ searching: true });
          sendLog({ type: 'info', message: `[${current}/${total}] Тестирование: ${name}` });
        }
      }
    } catch (e) {}
  }, 1500);

  sendLog({ type: 'info', message: 'Запуск с повышением прав (UAC)...' });

  // Run elevated batch — single UAC dialog for all strategies
  const result = await new Promise((resolve) => {
    sudo.exec(`"${batchFile}"`, { name: 'UnblockPro' }, (error) => {
      clearInterval(progressInterval);

      // Permission denied?
      if (error && error.message && (
        error.message.includes('canceled') ||
        error.message.includes('cancelled') ||
        error.message.includes('User did not grant')
      )) {
        resolve({ success: false, error: 'Требуются права администратора для обхода DPI', errorCode: 'PERMISSION_DENIED' });
        return;
      }

      // Read result file
      try {
        const parsed = parseSweepResult(fs.readFileSync(resultFile, 'utf8'));
        if (parsed.found) {
          resolve({ success: true, strategy: parsed.strategy, outcome: parsed.target ? buildTargetOutcome(activeTargetUrl, true) : buildOutcome(parsed.services, parsed.services.youtube ? 'unknown' : undefined) });
        } else {
          resolve({ success: false, error: 'Ни одна стратегия не сработала', errorCode: 'ALL_STRATEGIES_FAILED' });
        }
      } catch (e) {
        resolve({ success: false, error: error ? error.message : 'Не удалось прочитать результат', errorCode: 'READ_ERROR' });
      }
    });
  });

  // Cleanup temp files
  try { fs.unlinkSync(batchFile); } catch(e) {}
  try { fs.unlinkSync(progressFile); } catch(e) {}
  try { fs.unlinkSync(resultFile); } catch(e) {}
  try { fs.unlinkSync(probeScript); } catch(e) {}
  try { fs.unlinkSync(wsTestScript); } catch(e) {}

  elevatedCancelFile = null;
  try { fs.unlinkSync(cancelFile); } catch (e) {}
  if (cancelRequested) {
    await killStrayWinws();
    sendStatus({ searching: false });
    return { success: false, cancelled: true };
  }

  if (result.success) {
    commitConnectedStrategy(result.strategy, result.outcome);
    sendStatus({ searching: false });
    // Monitor winws.exe since we can't track the elevated process directly
    startWinwsMonitor();
    return { success: true, strategy: result.strategy, outcome: result.outcome };
  } else {
    lastError = result.error;
    lastErrorCode = result.errorCode || 'ALL_STRATEGIES_FAILED';
    strategyProgress = null;
    sendLog({ type: 'error', message: result.error });
    sendStatus({ searching: false });
    return { success: false, error: result.error };
  }
}

// ============= PROXY CONTROL =============

// Ad-hoc signing is the standard remedy when Apple Silicon refuses to run a
// binary the app compiled or downloaded itself. Only attempted after an actual
// SIGKILL, never pre-emptively.
async function adHocSignBinary(binaryPath) {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', binaryPath], {
      stdio: 'pipe',
      timeout: 20000
    });
    return true;
  } catch (e) {
    return false;
  }
}

// Kill tpws instances this app left behind (previous crash, or a strategy that
// ignored SIGTERM). `pkill -x` matches the executable name exactly, so it can
// never hit an unrelated process that merely has "tpws" somewhere in its
// command line.
async function killStrayTpws() {
  if (process.platform !== 'darwin') return;
  try { execSync('pkill -x tpws 2>/dev/null; exit 0', { stdio: 'pipe', shell: '/bin/sh' }); } catch (e) {}
  await new Promise(resolve => setTimeout(resolve, 300));
  try { execSync('pkill -9 -x tpws 2>/dev/null; exit 0', { stdio: 'pipe', shell: '/bin/sh' }); } catch (e) {}
}

// Windows counterpart. `taskkill` returns before the image is actually gone, and
// WinDivert filters belonging to a not-yet-dead winws make the next strategy look
// broken — the same false "не запустился" the macOS side had, from a different
// cause. Wait for the process list to confirm it left.
async function killStrayWinws(timeoutMs = 5000) {
  if (process.platform !== 'win32') return;
  try { execSync('taskkill /F /IM winws.exe', { stdio: 'pipe', timeout: 5000 }); } catch (e) {}

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let stillRunning = false;
    try {
      const listed = execSync('tasklist /FI "IMAGENAME eq winws.exe" /NH', {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000
      }).toString();
      stillRunning = /winws\.exe/i.test(listed);
    } catch (e) {
      // Cannot tell — do not spin on an unavailable tasklist.
      return;
    }
    if (!stillRunning || Date.now() >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

// Public entry point: holds the "one search at a time" lock and always releases
// it. The search itself lives in runProxyStartAttempt().
// Commits a strategy the sweep accepted. Partial results are committed too, but
// only on the retry pass and never silently: the user is told which service is
// still blocked, and a partial is not remembered as `lastWorkingStrategy` — the
// next connect should look for something better rather than pin the half-fix.
function commitConnectedStrategy(strategyName, outcome) {
  isConnected = true;
  currentStrategy = strategyName;
  currentOutcome = outcome;
  connectedSince = Date.now();
  strategyProgress = null;
  clearError();

  if (outcome.level === 'full') {
    const s = loadSettings();
    s.lastWorkingStrategy = strategyName;
    s.lastWorkingTargetUrl = activeTargetUrl;
    saveSettings(s);
    sendLog({ type: 'success', message: `Стратегия ${strategyName}: ${describeOutcome(outcome)}` });
  } else {
    sendLog({
      type: 'warning',
      message: `Стратегия ${strategyName}: ${describeOutcome(outcome)}. Подключаю частично — это лучшее, что нашлось у вашего провайдера.`
    });
  }

  updateTrayMenu();
}

async function startProxy() {
  if (quitRequested) return { success: false, error: 'Приложение завершает работу' };
  if (stopPromise || cleanupFailed) {
    const cleanup = await (stopPromise || stopProxy());
    if (!cleanup.success) return cleanup;
  }
  if (quitRequested) return { success: false, error: 'Приложение завершает работу' };
  if (isSearching) {
    lastError = 'Подбор стратегии уже идёт';
    lastErrorCode = 'SEARCH_IN_PROGRESS';
    sendStatus();
    return { success: false, error: lastError };
  }

  isSearching = true;
  let finishSearch;
  searchCompletion = new Promise(resolve => { finishSearch = resolve; });
  cancelRequested = false;
  updateTrayMenu();
  sendStatus();
  try {
    activeTargetUrl = normalizeTargetUrl(loadSettings().customTargetUrl || '');
    tpwsPort = resolveProxyPort(loadSettings().proxyPort);
    return await runProxyStartAttempt();
  } catch (e) {
    await stopProxy();
    lastError = e.message;
    lastErrorCode = 'START_FAILED';
    sendLog({ type: 'error', message: e.message });
    return { success: false, error: e.message };
  } finally {
    // A cancelled search may still have an outstanding elevation callback.
    try {
      if (!isConnected && (cancelRequested || quicBlockEnabled || pfEnableToken !== null ||
          macNetworkSettings?.hasPending() || prepareHostsRemoval())) {
        const error = lastError;
        const errorCode = lastErrorCode;
        const cleanup = await stopProxy();
        if (cleanup.success) { lastError = error; lastErrorCode = errorCode; }
      }
    } finally {
      isSearching = false;
      finishSearch();
      searchCompletion = null;
      updateTrayMenu();
      sendStatus();
    }
  }
}

async function runProxyStartAttempt() {
  if (isConnected || proxyProcess) {
    lastError = 'Подключение уже активно';
    lastErrorCode = 'ALREADY_RUNNING';
    sendStatus();
    return { success: false, error: 'Already running' };
  }

  // Clear previous errors
  clearError();
  strategyProgress = null;
  const macCrashGuard = createRuntimeCrashGuard();
  const failMacRuntime = async (reason) => {
    await stopProxy();
    lastError = `Ошибка runtime tpws: ${reason}. Подбор остановлен. Для определения причины нужен отчёт tpws .ips из ~/Library/Logs/DiagnosticReports или /Library/Logs/DiagnosticReports.`;
    lastErrorCode = 'BINARY_RUNTIME_FAILED';
    strategyProgress = null;
    sendLog({ type: 'error', message: lastError });
    sendStatus({ searching: false });
    return { success: false, error: lastError };
  };
  sendLog({ type: 'info', message: 'Начало подключения...' });

  // Validate the installed runtime before any download, script or system write.
  if (process.platform === 'win32' && app.isPackaged) {
    const integrity = await ensureWindowsRuntimeIntegrity();
    if (!integrity.ok) {
      lastError = integrity.error;
      lastErrorCode = 'RUNTIME_INTEGRITY';
      sendLog({ type: 'error', message: lastError });
      return { success: false, error: lastError };
    }
  }

  const binaryPath = getBinaryPath();

  const binaryMissing = !binaryPath || !fs.existsSync(binaryPath);
  const windowsBundleStale = process.platform === 'win32' && !app.isPackaged && !isWindowsBundleCurrent();
  const macBinaryInvalid = process.platform === 'darwin' && !isMachOBinaryRunnable(binaryPath);

  // Refresh existing Windows installs too: older runtimes do not include the
  // Discord/STUN payload used by the current Flowseal strategies.
  if (binaryMissing || windowsBundleStale || macBinaryInvalid) {
    const downloadMessage = windowsBundleStale
      ? `Обновляю Windows runtime до Flowseal ${FLOWSEAL_BUNDLE_VERSION}...`
      : 'Бинарник не найден, начинаю скачивание...';
    sendLog({ type: 'info', message: downloadMessage });
    const downloadResult = await downloadAndExtractBinaries();
    if (!downloadResult.success) {
      lastError = `Не удалось скачать бинарники: ${downloadResult.error}`;
      lastErrorCode = 'DOWNLOAD_FAILED';
      sendLog({ type: 'error', message: lastError });
      sendStatus();
      return { success: false, error: lastError };
    }
    sendLog({ type: 'success', message: 'Бинарники скачаны успешно' });
  }
  
  // Verify binary exists after download
  const finalBinaryPath = getBinaryPath();
  if (!finalBinaryPath || !fs.existsSync(finalBinaryPath)) {
    lastError = 'Бинарник не найден после скачивания';
    lastErrorCode = 'NO_BINARY';
    sendLog({ type: 'error', message: lastError });
    sendStatus();
    return { success: false, error: lastError };
  }

  // Check network availability on macOS
  if (process.platform === 'darwin') {
    const services = getActiveNetworkServices();
    if (services.length === 0) {
      lastError = 'Не обнаружено активных сетевых подключений';
      lastErrorCode = 'NETWORK_UNAVAILABLE';
      sendLog({ type: 'error', message: lastError });
      sendStatus();
      return { success: false, error: lastError };
    }
    // A crash or forced quit can leave tpws holding its port, which would make
    // every strategy in this run fail to bind.
    await killStrayTpws();

    // --help does not enter the event loop. Exercise a real SOCKS listener and
    // loopback CONNECT request before touching system DNS, proxy or pf settings.
    const runCheck = await probeSocksRuntime(finalBinaryPath);
    if (cancelRequested) return { success: false, error: 'Отменено' };
    if (!runCheck.ok) return await failMacRuntime(runCheck.reason);

    // For a custom target only its own name matters. A private name stays on the
    // system resolver: public servers do not know it and fail the check.
    const servers = await selectFallbackDns(activeTargetUrl ? { hosts: [targetHost(activeTargetUrl)] } : {});
    if (cancelRequested) return { success: false, error: 'Отменено' };
    if (servers?.length) {
      const dnsSettings = macNetworkSettings.setDns(services, { servers, automaticOnly: true });
      if (dnsSettings.changed) sendLog({ type: 'info', message: `Временно включены резервные DNS (${servers.join(', ')})` });
      if (dnsSettings.applied < services.length) {
        sendLog({ type: 'warning', message: 'Системный DNS не находит нужные сайты или подменяет адреса, но на части сетевых служб оставлен как есть: серверы, заданные вручную, приложение не меняет. Проверьте DNS в настройках сети.' });
      }
    } else if (servers) {
      sendLog({ type: 'warning', message: 'Системный DNS не находит нужные сайты или подменяет адреса. Резервные серверы тоже не подошли, настройки сохранены.' });
    } else {
      sendLog({ type: 'info', message: 'Используется системный DNS без изменений' });
    }
    // Block QUIC (UDP 443) so YouTube uses TCP which goes through tpws, and put
    // the hosts block in place: one password dialog for both.
    await prepareMacSystem();
  }

  sendStatus({ searching: true });

  const allStrategies = getStrategiesForPlatform();
  
  // Check if user selected a specific strategy
  const settings = loadSettings();
  let strategies = allStrategies;
  let singleStrategy = false;
  // True when strategies[0] is a deliberate choice — the user's pick, or the one
  // that worked last time — rather than just the head of the default list. Those
  // get the generous probe budget; the rest get the impatient one.
  let firstIsPreferred = false;

  if (settings.selectedStrategy && settings.selectedStrategy !== 'auto') {
    const selected = allStrategies.find(s => s.name === settings.selectedStrategy);
    if (selected) {
      strategies = [selected];
      singleStrategy = true;
      firstIsPreferred = true;
      sendLog({ type: 'info', message: `Выбрана стратегия: ${selected.name}` });
    }
  } else if (settings.lastWorkingStrategy && (settings.lastWorkingTargetUrl || '') === activeTargetUrl) {
    // Try last working strategy first, then all others
    const lastWorking = allStrategies.find(s => s.name === settings.lastWorkingStrategy);
    if (lastWorking) {
      const rest = allStrategies.filter(s => s.name !== settings.lastWorkingStrategy);
      strategies = [lastWorking, ...rest];
      firstIsPreferred = true;
      sendLog({ type: 'info', message: `Сначала пробуем последнюю рабочую: ${lastWorking.name}` });
    }
  }
  
  const totalStrategies = strategies.length;

  // Windows: the engine is about to be run with administrator rights out of a
  // directory the user can write to. Check it against the copy shipped inside
  // the installation before that happens, not only once at download time.
  if (process.platform === 'win32') {
    const integrity = await ensureWindowsRuntimeIntegrity();
    if (!integrity.ok) {
      lastError = integrity.error;
      lastErrorCode = 'RUNTIME_INTEGRITY';
      sendLog({ type: 'error', message: integrity.error });
      sendStatus({ searching: false });
      return { success: false, error: integrity.error };
    }
  }

  sendLog({ type: 'info', message: `Начинаю перебор ${totalStrategies} стратегий...` });

  if (process.platform === 'darwin') {
    // Flush DNS cache so new hosts entries and any fallback DNS take effect immediately
    flushDnsCache();
    sendLog({ type: 'info', message: 'DNS кэш очищен' });

    // Clear Discord Electron cache on macOS (like we do on Windows)
    try {
      const discordBase = path.join(process.env.HOME || '', 'Library', 'Application Support', 'discord');
      for (const d of ['Cache', 'Code Cache', 'GPUCache']) {
        const full = path.join(discordBase, d);
        if (fs.existsSync(full)) fs.rmSync(full, { recursive: true });
      }
      sendLog({ type: 'info', message: 'Кэш Discord очищен' });
    } catch (e) {}
  }

  // Windows: update hosts and clear Discord cache at each connection start, then check admin
  if (process.platform === 'win32') {
    const tempDir = app.getPath('temp');
    if (isRunningAsAdmin()) {
      const hostsResult = updateHostsWindowsDirect();
      if (!hostsResult.success) sendLog({ type: 'warning', message: `Hosts не обновлён: ${hostsResult.error}` });
      const discordBase = path.join(process.env.APPDATA || '', 'discord');
      for (const d of ['Cache', 'Code Cache', 'GPUCache']) {
        try {
          const full = path.join(discordBase, d);
          if (fs.existsSync(full)) fs.rmSync(full, { recursive: true });
        } catch (e) {}
      }
      sendLog({ type: 'info', message: 'Hosts и кэш Discord обновлены' });
    }
    // If not running as admin, use elevated batch approach (single UAC prompt)
    if (!isRunningAsAdmin()) {
      await prepareHostsUpdateForBatch(tempDir);
      sendLog({ type: 'info', message: 'Нет прав администратора — запуск через UAC...' });
      return await startProxyWindowsElevated(finalBinaryPath, strategies, totalStrategies, firstIsPreferred);
    }

    try {
      execSync('taskkill /F /IM winws.exe', { stdio: 'pipe' });
      await new Promise(resolve => setTimeout(resolve, 1500));
      sendLog({ type: 'info', message: 'Завершён предыдущий процесс winws.exe' });
    } catch (e) {
      // No existing process — that's fine
    }

    // Pre-flight check: verify WinDivert driver files exist
    const binDirectory = path.dirname(finalBinaryPath);
    const driverFile = path.join(binDirectory, 'WinDivert64.sys');
    const dllFile = path.join(binDirectory, 'WinDivert.dll');
    if (!fs.existsSync(driverFile) || !fs.existsSync(dllFile)) {
      if (app.isPackaged) {
        lastError = 'Файлы установленного движка отсутствуют. Переустановите приложение.';
        lastErrorCode = 'RUNTIME_INTEGRITY';
        return { success: false, error: lastError };
      }
      sendLog({ type: 'warning', message: 'WinDivert файлы отсутствуют, перекачиваю бинарники...' });
      try { fs.unlinkSync(finalBinaryPath); } catch(e) {}
      const dlResult = await downloadAndExtractBinaries();
      if (!dlResult.success) {
        lastError = 'Не удалось скачать WinDivert. Проверьте соединение и целостность установки.';
        lastErrorCode = 'WINDIVERT_MISSING';
        sendLog({ type: 'error', message: lastError });
        strategyProgress = null;
        sendStatus({ searching: false });
        return { success: false, error: lastError };
      }
      if (!fs.existsSync(driverFile)) {
        lastError = 'Не удалось найти WinDivert64.sys. Проверьте целостность установки.';
        lastErrorCode = 'WINDIVERT_BLOCKED';
        sendLog({ type: 'error', message: lastError });
        strategyProgress = null;
        sendStatus({ searching: false });
        return { success: false, error: lastError };
      }
    }
  }

  // A strategy that fixes only one of the two services is remembered instead of
  // discarded. If the whole list runs out without a full match, the best partial
  // is queued once more and accepted — otherwise an ISP that simply cannot be
  // beaten on Discord leaves the user with nothing, YouTube included (#59).
  const queue = [...strategies];
  const mediaProbe = createMediaProbe();
  const probeFailures = {};
  const partials = [];
  let partialRetries = 0;
  let acceptPartial = false;

  // Filtering that comes and goes can take down a fallback minutes after it
  // passed, so a failed retry moves on to the next best one. Bounded: each
  // retry waits with the patient timeouts.
  const queueRetry = () => {
    if (cancelRequested || partialRetries >= MAX_PARTIAL_RETRIES) return false;
    const next = takeBestPartial(partials);
    if (!next) return false;
    partialRetries++;
    acceptPartial = true;
    queue.push(next.strategy);
    sendLog({
      type: 'info',
      message: `Полностью рабочей стратегии нет. Возвращаюсь к ${next.strategy.name} — ${describeOutcome(next.outcome)}`
    });
    return true;
  };

  for (let i = 0; i < queue.length || queueRetry(); i++) {
    const strategy = queue[i];
    // Only the deliberately-preferred first strategy waits the long budget. For
    // the rest, a hung probe used to cost 15s each — over ~50 strategies that was
    // most of a quarter-hour spent waiting on answers that never come. The retry
    // pass gets it too: it is a deliberate pick, and losing it to one impatient
    // probe would drop the user back to nothing.
    const timeouts = ((i === 0 && firstIsPreferred) || acceptPartial) ? PATIENT_TIMEOUTS : PROBE_TIMEOUTS;

    if (cancelRequested) break;

    // Update strategy progress. On the retry pass the index runs past the list,
    // so clamp it rather than showing "53/52".
    strategyProgress = { current: Math.min(i + 1, totalStrategies), total: totalStrategies, name: strategy.name };
    sendStatus({ searching: true });
    sendLog({
      type: 'info',
      message: acceptPartial
        ? `Повторный запуск запасной стратегии: ${strategy.name}`
        : `[${i + 1}/${totalStrategies}] Тестирование: ${strategy.name}`
    });
    
    // Stop any previous test process and wait for it to be reaped. Returning
    // early here used to leave an orphan holding the port, which made every
    // later strategy look like it "failed to start".
    if (proxyProcess) {
      const previous = proxyProcess;
      proxyProcess = null;
      await terminateChild(previous);
    }

    try {
      if (process.platform === 'darwin') {
        // The port must be free before spawning, otherwise tpws cannot bind and
        // the probe below would succeed against a leftover listener instead.
        if (!(await waitForPortState(tpwsPort, false, 5000))) {
          await killStrayTpws();
          if (!(await waitForPortState(tpwsPort, false, 3000))) {
            // A foreign listener on the port will not free itself, so trying the
            // remaining strategies would spend ~8s each to arrive at the same
            // wall and then report the misleading "ни одна стратегия не
            // сработала". Name the real obstacle instead.
            lastError = `Порт ${tpwsPort} занят другим процессом (возможно, другой VPN или прокси) — закройте его или выберите другой порт в настройках`;
            lastErrorCode = 'PORT_IN_USE';
            sendLog({ type: 'error', message: lastError });
            strategyProgress = null;
            sendStatus({ searching: false });
            return { success: false, error: lastError };
          }
        }

        // macOS - run tpws as SOCKS proxy
        const generation = ++proxyGeneration;
        const child = spawn(finalBinaryPath, strategy.args, {
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        proxyProcess = child;

        let stderrTail = '';
        child.stdout.on('data', () => {});
        child.stderr.on('data', (data) => {
          stderrTail = (stderrTail + data.toString()).slice(-500);
        });
        child.on('error', () => {});

        child.on('close', (code, signal) => {
          // A process from an earlier attempt must not clear the handle that now
          // belongs to a newer one.
          if (generation !== proxyGeneration) return;
          proxyProcess = null;
          if (isConnected) {
            isConnected = false;
            const prevStrategy = currentStrategy;
            currentStrategy = null;
            currentOutcome = null;
            connectedSince = null;
            disconnectReason = code === 0 ? 'PROCESS_EXITED' : 'PROCESS_CRASHED';
            const exitDetail = code === null ? `сигнал: ${signal || 'неизвестен'}` : `код: ${code}`;
            lastError = code === 0
              ? 'Процесс обхода завершился'
              : `Процесс обхода завершился с ошибкой (${exitDetail})`;
            lastErrorCode = 'PROCESS_CRASHED';
            sendLog({ type: 'error', message: `Стратегия ${prevStrategy} прекратила работу (${exitDetail})` });
            void handleConnectedProcessExit(lastError);
          }
        });

        // Wait for tpws to bind, instead of hoping 2s was enough. Aborts the
        // moment the process dies, so an instantly-failing binary costs
        // milliseconds per strategy rather than the full timeout.
        const listening = await waitForPortState(tpwsPort, true, 8000, {
          shouldAbort: () => hasExited(child)
        });

        if (cancelRequested) {
          await terminateChild(child);
          break;
        }

        if (hasExited(child)) {
          const repeatedCrash = macCrashGuard.record(child);
          sendLog({
            type: 'warning',
            message: `${strategy.name}: процесс не запустился — ${describeChildExit(child, stderrTail)}`
          });
          if (generation === proxyGeneration) proxyProcess = null;
          if (repeatedCrash) return await failMacRuntime(`процесс аварийно завершился в двух последовательных попытках (${describeChildExit(child, stderrTail)})`);
          continue; // Process died, try next strategy
        }

        if (!listening) {
          macCrashGuard.record(child);
          sendLog({ type: 'warning', message: `${strategy.name}: порт ${tpwsPort} не доступен` });
          proxyProcess = null;
          await terminateChild(child);
          continue; // tpws not listening, skip this strategy
        }

        // The probes use the local SOCKS port directly. Update system proxy
        // preferences once, when the candidate is ready to carry user traffic.
        const { outcome, failed } = await testProxyConnection(tpwsPort, timeouts, mediaProbe);
        // The retry pass repeats strategies that are already in the tally.
        if (!acceptPartial) tallyFailures(probeFailures, failed);

        // The probes above take seconds; the user may have disconnected or quit
        // in the meantime. Committing now would switch the system proxy back on
        // behind their back.
        if (cancelRequested) {
          proxyProcess = null;
          await terminateChild(child);
          break;
        }

        // A probe can succeed just before tpws crashes. Never accept that
        // outcome or save it for partial replay once its process is gone.
        const repeatedCrash = macCrashGuard.record(child);
        if (hasExited(child)) {
          if (generation === proxyGeneration) proxyProcess = null;
          const reason = describeChildExit(child, stderrTail);
          sendLog({ type: 'warning', message: `${strategy.name}: процесс завершился во время проверки — ${reason}` });
          if (repeatedCrash) return await failMacRuntime(`процесс аварийно завершился в двух последовательных попытках (${reason})`);
          continue;
        }

        if (isAcceptable(outcome, acceptPartial || isBestPossible(outcome, !mediaProbe.exhausted()))) {
          if (!enableSystemProxy(tpwsPort)) {
            const cleanup = await stopProxy();
            if (!cleanup.success) return cleanup;
            lastError = 'Не удалось настроить системный SOCKS-прокси для активного подключения';
            lastErrorCode = 'SYSTEM_PROXY_FAILED';
            sendLog({ type: 'error', message: lastError });
            return { success: false, error: lastError };
          }
          commitConnectedStrategy(strategy.name, outcome);
          sendStatus({ searching: false });
          return { success: true, strategy: strategy.name, outcome };
        } else {
          // Not (yet) good enough — clean up and try the next one. Wait for the
          // exit so the next iteration starts with a free port.
          if (outcome.level === 'partial') {
            sendLog({ type: 'info', message: `${strategy.name}: ${describeOutcome(outcome)} — запоминаю как запасной вариант` });
            partials.push({ strategy, outcome });
          } else {
            sendLog({ type: 'warning', message: `${strategy.name}: не прошла проверку соединения` });
          }
          proxyProcess = null;
          await terminateChild(child);
          continue;
        }

      } else if (process.platform === 'win32') {
        // Windows - winws.exe intercepts traffic at driver level via WinDivert
        // No proxy configuration needed — it modifies packets in-flight
        const binDirectory = path.dirname(finalBinaryPath);

        // Wait for any leftover winws to really be gone. Blindly firing taskkill
        // and pausing 500ms was the Windows twin of the macOS orphan bug.
        await killStrayWinws();

        // Start winws.exe directly (app runs as admin via manifest)
        const generation = ++proxyGeneration;
        let spawnError = null;
        let winwsStderr = '';
        let child;

        try {
          child = spawn(finalBinaryPath, strategy.args, {
            cwd: binDirectory,
            detached: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
          });
        } catch (e) {
          sendLog({ type: 'warning', message: `${strategy.name}: не удалось запустить — ${e.message}` });
          continue;
        }
        proxyProcess = child;

        child.stderr.on('data', (data) => { winwsStderr = (winwsStderr + data.toString()).slice(-500); });
        child.stdout.on('data', () => {});
        child.on('error', (err) => { spawnError = err; });

        // Let winws install its WinDivert filters, but stop waiting the moment it
        // dies: a strategy the driver rejects instantly used to cost the full 3s,
        // on every one of ~50 attempts.
        await waitForStartupWindow(child, WINWS_STARTUP_MS);

        if (spawnError || hasExited(child)) {
          const errMsg = spawnError
            ? spawnError.message
            : describeChildExit(child, winwsStderr);
          sendLog({ type: 'warning', message: `${strategy.name}: процесс не запустился — ${errMsg}` });
          if (generation === proxyGeneration) proxyProcess = null;
          continue;
        }

        // winws is running — test what the DPI bypass actually achieves.
        const { outcome, failed } = await testDirectConnection(timeouts, mediaProbe);
        // The retry pass repeats strategies that are already in the tally.
        if (!acceptPartial) tallyFailures(probeFailures, failed);

        if (cancelRequested) {
          proxyProcess = null;
          await terminateChild(child);
          await killStrayWinws();
          break;
        }

        // A response may arrive after the engine exited. A connection
        // through the default route cannot validate that strategy.
        if (generation !== proxyGeneration || spawnError || hasExited(child)) {
          if (generation === proxyGeneration) proxyProcess = null;
          sendLog({ type: 'warning', message: strategy.name + ': процесс завершился во время проверки' });
          continue;
        }

        if (isAcceptable(outcome, acceptPartial || isBestPossible(outcome, !mediaProbe.exhausted()))) {
          commitConnectedStrategy(strategy.name, outcome);

          // Set up close handler for the connected process. Generation-gated for
          // the same reason as the macOS handler: on a quick reconnect the old
          // process's close event would otherwise clear the handle that now
          // belongs to the new connection and report the live one as crashed.
          child.removeAllListeners('close');
          child.on('close', () => {
            if (generation !== proxyGeneration) return;
            proxyProcess = null;
            if (isConnected) {
              isConnected = false;
              const prevStrategy = currentStrategy;
              currentStrategy = null;
              currentOutcome = null;
              connectedSince = null;
              disconnectReason = 'PROCESS_CRASHED';
              // Not `код: ${code}`: a process killed by a signal has no exit code,
              // and printing the raw null is what made these reports unusable.
              lastError = `Процесс обхода завершился неожиданно (${describeChildExit(child, winwsStderr)})`;
              lastErrorCode = 'PROCESS_CRASHED';
              sendLog({ type: 'error', message: `Стратегия ${prevStrategy} прекратила работу` });
              void handleConnectedProcessExit(lastError);
            }
          });

          sendStatus({ searching: false });
          return { success: true, strategy: strategy.name, outcome };
        } else {
          // Wait for it to actually exit before the next one starts, so its
          // WinDivert filters cannot blame the successor.
          if (outcome.level === 'partial') {
            sendLog({ type: 'info', message: `${strategy.name}: ${describeOutcome(outcome)} — запоминаю как запасной вариант` });
            partials.push({ strategy, outcome });
          } else {
            sendLog({ type: 'warning', message: `${strategy.name}: не прошла проверку соединения` });
          }
          proxyProcess = null;
          await terminateChild(child);
          continue;
        }
      }

    } catch (error) {
      sendLog({ type: 'warning', message: `${strategy.name}: ошибка — ${error.message}` });
      // Strategy failed, try next
    }
  }

  if (cancelRequested) {
    await stopProxy();
    strategyProgress = null;
    sendLog({ type: 'info', message: 'Подбор стратегии отменён' });
    sendStatus({ searching: false });
    return { success: false, error: 'Отменено' };
  }

  // All strategies failed. Say what actually failed rather than only that
  // something did: "Discord API — 52 из 52" means the ISP blocks Discord and no
  // strategy can help, which is a different problem — and a different answer to
  // the user — than a couple of scattered failures.
  const tally = describeTally(probeFailures, totalStrategies);
  await stopProxy();
  lastError = tally
    ? `Ни одна стратегия не сработала. Чаще всего не проходило: ${tally}`
    : 'Ни одна стратегия не сработала. Попробуйте позже или обратитесь в поддержку';
  if (activeTargetUrl) {
    lastError += '. Проверялся только сайт из поля «Сайт для подбора». Чтобы подобрать стратегию для YouTube и Discord, очистите это поле.';
  }
  lastErrorCode = 'ALL_STRATEGIES_FAILED';
  strategyProgress = null;
  sendLog({ type: 'error', message: `Все ${totalStrategies} стратегий не сработали` });
  if (tally) sendLog({ type: 'error', message: `Не проходили проверки: ${tally}` });
  sendStatus({ searching: false });
  return { success: false, error: lastError };
}

function stopProxy(options) {
  if (stopPromise) return stopPromise;
  stopPromise = performStopProxy(options).finally(() => { stopPromise = null; });
  return stopPromise;
}

async function stopAndWaitForSearch() {
  const searching = searchCompletion;
  const result = await stopProxy({ byUser: true });
  if (searching) {
    await searching;
    return stopProxy();
  }
  return result;
}

async function performStopProxy({ byUser = false } = {}) {
  // Tell a running search to stand down. It yields on every probe, so without
  // this it would carry on spawning processes after the user disconnected or quit.
  cancelRequested = true;
  const wasActive = isConnected || isSearching;
  if (elevatedCancelFile) {
    try { fs.writeFileSync(elevatedCancelFile, 'cancel', 'ascii'); } catch (e) {}
  }

  // Restore the system proxy before killing its listener.
  const networkCleanup = macNetworkSettings?.restore() || { ok: true };

  // Take our Discord block back out of hosts. Prepared unelevated so that when
  // there is no block the elevated step below is skipped entirely.
  const hostsCleanup = prepareHostsRemoval();

  // Restore QUIC (remove pf block) — on macOS this also applies the hosts
  // cleanup, in the same elevated call, so a disconnect costs one prompt at most.
  const macCleanup = disableQuicBlock(hostsCleanup);
  const windowsCleanup = applyHostsRemovalWindows(hostsCleanup);

  // Stop winws monitor if running
  stopWinwsMonitor();
  
  // Invalidate pending close handlers so a shutting-down process cannot report
  // itself as an unexpected crash.
  proxyGeneration++;
  if (proxyProcess) {
    try { proxyProcess.kill('SIGTERM'); } catch (e) {}
    proxyProcess = null;
  }

  // Kill all related processes synchronously for reliable cleanup
  if (process.platform === 'darwin') {
    try { execSync('pkill -x tpws 2>/dev/null; exit 0', { stdio: 'pipe', shell: '/bin/sh' }); } catch (e) {}
  } else if (process.platform === 'win32') {
    try {
      execSync('taskkill /F /IM winws.exe', { stdio: 'pipe', timeout: 3000 });
    } catch (e) {
      // If direct kill fails (elevated process), try elevated taskkill
      try {
        execSync('powershell -command "Start-Process taskkill -ArgumentList \'/F\',\'/IM\',\'winws.exe\' -Verb RunAs -WindowStyle Hidden -Wait"', { stdio: 'pipe', timeout: 5000 });
      } catch (e2) {}
    }
  }

  isConnected = false;
  currentStrategy = null;
  currentOutcome = null;
  connectedSince = null;
  strategyProgress = null;
  const cleanup = await macCleanup;
  cleanupFailed = !cleanup.ok || !windowsCleanup.ok || !networkCleanup.ok;
  if (cleanupFailed) {
    lastError = cleanup.error || windowsCleanup.error || networkCleanup.error || 'Не удалось восстановить системные настройки';
    lastErrorCode = 'CLEANUP_FAILED';
    updateTrayMenu();
    sendStatus();
    return { success: false, error: lastError };
  }
  clearError();
  logPendingNetworkRestore(networkCleanup);
  updateTrayMenu();
  // Failed searches, crashes and a plain quit come through here too; blaming the
  // user for them made the logs in bug reports misleading.
  if (byUser && wasActive) sendLog({ type: 'info', message: 'Отключено пользователем' });
  sendStatus();
  
  return { success: true };
}

// A crash, a forced quit or a shutdown skips the cleanup a disconnect does. The
// proxy and DNS are restored at launch without asking; the pf rules and the
// hosts block need root on macOS, so there the user decides.
async function recoverInterruptedSession({ willReconnect = false } = {}) {
  const leftover = macPfSession && macPfSession.load();
  if (leftover) {
    // From here on any disconnect or quit removes them.
    quicBlockEnabled = leftover.rules;
    pfEnableToken = leftover.token;
  }
  const hostsCleanup = prepareHostsRemoval();
  if (!leftover && !hostsCleanup) return;
  // Connecting puts both in place again, and its disconnect takes them out.
  if (willReconnect) return;

  if (process.platform === 'win32') {
    const result = applyHostsRemovalWindows(hostsCleanup);
    if (!result.ok) sendLog({ type: 'warning', message: `Записи прошлого сеанса остались в hosts: ${result.error}` });
    return;
  }

  const left = [leftover && 'блокировка UDP', hostsCleanup && 'записи в hosts'].filter(Boolean).join(' и ');
  sendLog({ type: 'warning', message: `Прошлый сеанс завершился без очистки, остались: ${left}` });
  // On macOS the question is a sheet of the window, which opens a bit later.
  if (!mainWindow.isVisible()) await new Promise((resolve) => mainWindow.once('show', resolve));
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Убрать', 'Позже'],
    defaultId: 0,
    cancelId: 1,
    message: 'Прошлый сеанс завершился без очистки',
    detail: `В системе остались: ${left}. Они могут мешать VPN и Discord. Чтобы их убрать, понадобится пароль администратора.`
  });
  // The tray stays usable while the question is open.
  if (response === 0 && !isSearching && !isConnected) await stopProxy();
}

async function handleConnectedProcessExit(message) {
  const result = await stopProxy();
  if (result.success) {
    disconnectReason = 'PROCESS_CRASHED';
    lastError = message;
    lastErrorCode = 'PROCESS_CRASHED';
    sendLog({ type: 'error', message });
    sendStatus();
  }
}

// ============= WINDOW & TRAY =============

const { guardWindowZoom } = require('./window-zoom');

function createWindow() {
  const appIconPath = path.join(__dirname, 'icons', 'app-icon.png');
  const windowIcon = fs.existsSync(appIconPath) ? nativeImage.createFromPath(appIconPath) : undefined;

  mainWindow = new BrowserWindow({
    width: 420,
    // The promo card lives outside .main-content, so it permanently consumes
    // ~145px that never scrolls away. Measured in the real renderer: at 560px
    // the connect button itself ended up 8px below the fold, and "Свои домены"
    // 216px below it. 680/600 keeps the connect button and the domains header
    // visible at every allowed size.
    height: 680,
    minWidth: 380,
    minHeight: 600,
    frame: false,
    transparent: true,
    resizable: true,
    show: false,
    icon: windowIcon,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  if (process.platform === 'win32') guardWindowZoom(mainWindow);
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });
  const showTimeout = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 5000);
  mainWindow.once('show', () => clearTimeout(showTimeout));

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  const iconDir = path.join(__dirname, 'icons');
  let trayIcon;

  if (process.platform === 'darwin') {
    // macOS: a monochrome template image, which the system recolours for a light
    // or dark menu bar. A coloured icon looks foreign there, and one that ignores
    // the theme becomes invisible on one of the two.
    //
    // No resize(): createFromPath already picked up tray-16@2x.png for retina,
    // and resizing collapses the image to the single 1x representation, which is
    // what made the icon look soft on retina Macs.
    trayIcon = nativeImage.createFromPath(path.join(iconDir, 'tray-16.png'));
    trayIcon.setTemplateImage(true);
  } else {
    // Windows: 32x32 colored icon for system tray
    trayIcon = nativeImage.createFromPath(path.join(iconDir, 'tray-32.png'));
  }

  // Fallback: if PNG failed to load, create a simple canvas-based icon
  if (trayIcon.isEmpty()) {
    const size = process.platform === 'darwin' ? 16 : 32;
    trayIcon = nativeImage.createEmpty();
    try {
      const fallbackPng = path.join(iconDir, 'tray-64.png');
      if (fs.existsSync(fallbackPng)) {
        trayIcon = nativeImage.createFromPath(fallbackPng).resize({ width: size, height: size });
      }
    } catch (e) {}
  }

  tray = new Tray(trayIcon);
  tray.setToolTip('UnblockPro');

  updateTrayMenu();

  tray.on('click', () => {
    if (mainWindow) {
      mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
    }
  });
}

// ============= AUTO-UPDATER =============

// electron-updater reads both flags when it needs them, so a changed setting
// applies at once. Otherwise an update downloaded before the user opted out
// would still be installed on quit.
function applyUpdateMode() {
  if (isDev) return;
  const { manualInstall } = resolveUpdateMode({ platform: process.platform, autoUpdate: loadSettings().autoUpdate });
  autoUpdater.autoDownload = !manualInstall;
  autoUpdater.autoInstallOnAppQuit = !manualInstall;
}

function setupAutoUpdater() {
  if (isDev) return; // Don't check for updates in dev mode
  
  applyUpdateMode();
  
  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus('checking');
  });
  
  autoUpdater.on('update-available', (info) => {
    sendUpdateStatus(autoUpdater.autoDownload ? 'available' : 'manual-available', info.version);
  });
  
  autoUpdater.on('update-not-available', () => {
    sendUpdateStatus('not-available');
  });
  
  autoUpdater.on('download-progress', (progress) => {
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('update-download-progress', {
        percent: Math.round(progress.percent),
        transferred: progress.transferred,
        total: progress.total
      });
    }
  });
  
  autoUpdater.on('update-downloaded', (info) => {
    sendUpdateStatus('downloaded', info.version);
  });
  
  autoUpdater.on('error', () => {
    sendUpdateStatus('error');
  });
  
  // Check for updates after a short delay
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 5000);
}

function sendUpdateStatus(status, version = null) {
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('update-status', { status, version });
  }
}

// ============= IPC HANDLERS =============

ipcMain.handle('start-proxy', async () => {
  return await startProxy();
});

ipcMain.handle('stop-proxy', () => {
  return stopAndWaitForSearch();
});

ipcMain.handle('download-binaries', async () => {
  return await downloadAndExtractBinaries();
});

ipcMain.handle('get-status', () => {
  return { 
    connected: isConnected,
    downloading: isDownloading,
    strategy: currentStrategy,
    outcome: currentOutcome,
    binaryExists: fs.existsSync(getBinaryPath() || ''),
    error: lastError,
    errorCode: lastErrorCode,
    disconnectReason: disconnectReason,
    connectedSince: connectedSince,
    strategyProgress: strategyProgress,
    searching: isSearching && !isConnected
  };
});

ipcMain.handle('get-logs', () => {
  return logEntries;
});

// Copying goes through the main process on purpose: the renderer would need a
// secure-context clipboard permission, and the report has to be assembled from
// the log file plus app/OS facts that only the main process holds.
ipcMain.handle('copy-logs', () => {
  try {
    const report = buildCurrentLogReport();
    clipboard.writeText(report);
    return { success: true, length: report.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('show-log-file', () => {
  try {
    const logFile = getLogFilePath();
    if (!fs.existsSync(logFile)) {
      // Nothing has been logged yet: reveal the folder rather than a dead path.
      shell.openPath(app.getPath('userData'));
      return { success: true, revealed: 'folder' };
    }
    shell.showItemInFolder(logFile);
    return { success: true, revealed: 'file' };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('clear-error', () => {
  clearError();
  sendStatus();
  return { success: true };
});

ipcMain.handle('minimize-window', () => mainWindow.minimize());
ipcMain.handle('close-window', () => mainWindow.hide());

ipcMain.handle('open-external', (event, url) => {
  const { shell } = require('electron');
  if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
    shell.openExternal(url);
  }
});

// The hosts block the app writes with elevated rights. The content is pinned and
// shipped (see hosts-data.js): it used to be fetched from a moving upstream
// branch at connect time, with no commit and no checksum, and written as root.
const HOSTS_MARKER = '# UnblockPro Discord/Telegram hosts';

// Discord keeps its Electron caches here; %APPDATA% does not exist on macOS.
function discordDataDir() {
  if (process.platform === 'darwin') return path.join(process.env.HOME || '', 'Library', 'Application Support', 'discord');
  return path.join(process.env.APPDATA || '', 'discord');
}

function getHostsPath() {
  if (process.platform === 'darwin') return '/etc/hosts';
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
}

// Prepares the removal of our hosts block, without touching the real file.
//
// The block pins Discord voice addresses, which is what the bypass needs while
// it runs — and exactly what breaks Discord once it stops: hosts wins over DNS,
// so a pinned address keeps being used with the bypass off, and even under a
// VPN (#60). The block therefore must not outlive the session.
//
// Returns a descriptor for the elevated step to consume, or null when there is
// nothing to do — that null is what keeps a plain disconnect prompt-free.
function prepareHostsRemoval() {
  const hostsPath = getHostsPath();

  let current = '';
  try {
    current = fs.readFileSync(hostsPath, 'latin1');
  } catch (e) {
    return null;
  }

  // The hostnames of an *old* block, not of the one we ship now: a block written
  // before the closing sentinel existed is delimited by walking its lines, and
  // the current list no longer contains the ~2800 voice entries those versions
  // wrote. Matching against it would strip the marker and leave the rest behind.
  const plan = planHostsRemoval(current, HOSTS_MARKER, legacyBlockData());
  if (!plan.changed) {
    if (plan.reason === 'unsafe') {
      sendLog({ type: 'warning', message: 'Пропускаю очистку hosts — проверка целостности не пройдена' });
    }
    return null;
  }

  return { hostsPath, original: current, next: plan.next };
}

// Windows counterpart of the macOS branch in disableQuicBlock(): the packaged app
// runs elevated by manifest, so the common case writes the file directly and
// nobody sees a prompt.
function applyHostsRemovalWindows(cleanup) {
  if (!cleanup || process.platform !== 'win32') return { ok: true };
  if (!isRunningAsAdmin()) return { ok: false, error: 'Для очистки hosts перезапустите приложение от администратора.' };
  try {
    if (fs.readFileSync(cleanup.hostsPath, 'latin1') !== cleanup.original) throw new Error('hosts изменился; повторите очистку');
    fs.copyFileSync(cleanup.hostsPath, cleanup.hostsPath + '.unblockpro.bak');
    fs.writeFileSync(cleanup.hostsPath, cleanup.next, 'latin1');
    sendLog({ type: 'info', message: 'Записи приложения убраны из hosts' });
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
}

function updateHostsWindowsDirect() {
  if (!isRunningAsAdmin()) return { success: false, error: 'Требуются права администратора' };
  const hostsPath = getHostsPath();
  try {
    const current = fs.readFileSync(hostsPath, 'latin1');
    const ownHostnames = collectBlockHostnames(legacyBlockData() + '\n' + HOSTS_DATA);
    const next = replaceMarkedBlock(current, HOSTS_MARKER, app.getVersion(), HOSTS_DATA, { ownHostnames });
    if (!isSafeHostsRewrite(current, next, HOSTS_MARKER, { ownHostnames })) throw new Error('unsafe hosts rewrite');
    if (next !== current) {
      fs.copyFileSync(hostsPath, hostsPath + '.unblockpro.bak');
      fs.writeFileSync(hostsPath, next, 'latin1');
    }
    return { success: true };
  } catch (error) { return { success: false, error: error.message }; }
}
async function prepareHostsUpdateForBatch(tempDir) {
  const tempFile = path.join(tempDir, 'unblock-pro-hosts-discord.txt');
  const psScriptPath = path.join(tempDir, 'unblock-pro-update-hosts.ps1');

  // latin1 round-trips arbitrary single-byte content unchanged, so a user's
  // existing hosts entries survive byte-for-byte. Everything we add is ASCII.
  let currentHosts = '';
  try {
    currentHosts = fs.readFileSync(getHostsPath(), 'latin1');
    if (hasCurrentBlock(currentHosts, HOSTS_MARKER, app.getVersion())) {
      return { success: true, psScriptPath: null };
    }
  } catch (e) {}

  const hostsData = HOSTS_DATA;
  const ownHostnames = collectBlockHostnames(legacyBlockData() + '\n' + hostsData);
  const nextHosts = replaceMarkedBlock(currentHosts, HOSTS_MARKER, app.getVersion(), hostsData, { ownHostnames });

  if (!isSafeHostsRewrite(currentHosts, nextHosts, HOSTS_MARKER, { ownHostnames })) {
    sendLog({ type: 'warning', message: 'Пропускаю обновление hosts — проверка целостности не пройдена' });
    return { success: false, psScriptPath: null };
  }

  try {
    fs.writeFileSync(tempFile, nextHosts, 'latin1');
    const script = buildHostsUpdateScript(getHostsPath(), tempFile);
    fs.writeFileSync(psScriptPath, script, 'utf8');
    return { success: true, psScriptPath };
  } catch (e) {
    return { success: false, psScriptPath: null };
  }
}
// What the hosts file needs: { update } with the replacement, { current: true }
// when the block is fresh, or { error }.
function planHostsUpdateMacOS() {
  const hostsPath = '/etc/hosts';
  let current = '';
  try {
    current = fs.readFileSync(hostsPath, 'latin1');
    // Version-aware: a block written by an older release is refreshed instead of
    // trusted forever. Discord voice IPs rotate, and a stale pinned address is
    // exactly what leaves voice stuck on "connecting".
    if (hasCurrentBlock(current, HOSTS_MARKER, app.getVersion())) {
      return { current: true };
    }
  } catch (e) {}

  const hostsData = HOSTS_DATA;

  const ownHostnames = collectBlockHostnames(legacyBlockData() + '\n' + hostsData);
  const nextHosts = replaceMarkedBlock(current, HOSTS_MARKER, app.getVersion(), hostsData, { ownHostnames });

  // Replacing the whole file is the only way to drop a stale block, so refuse
  // unless every system and user line provably survives.
  if (!isSafeHostsRewrite(current, nextHosts, HOSTS_MARKER, { ownHostnames })) {
    sendLog({ type: 'warning', message: 'Пропускаю обновление hosts — проверка целостности не пройдена' });
    return { error: 'unsafe hosts rewrite' };
  }
  return { update: { hostsPath, original: current, next: nextHosts } };
}

async function updateHostsMacOS() {
  const plan = planHostsUpdateMacOS();
  if (plan.current) return { success: true, alreadyExists: true };
  if (!plan.update) return { success: false, error: plan.error };

  const result = await runMacCleanup({ hostsCleanup: plan.update }, {
    execSync, sudoExec: sudo.exec.bind(sudo)
  });
  if (result.ok) sendLog({ type: 'success', message: 'Hosts обновлён для Discord/Telegram' });
  return { success: result.ok, error: result.error };
}

ipcMain.handle('clean-hosts', async () => {
  const cleanup = prepareHostsRemoval();
  if (!cleanup) return { success: true, removed: false };

  if (process.platform === 'win32') {
    const result = applyHostsRemovalWindows(cleanup);
    return { success: result.ok, removed: result.ok, error: result.error };
  }
  const result = await runMacCleanup({ hostsCleanup: cleanup }, { execSync, sudoExec: sudo.exec.bind(sudo) });
  return { success: result.ok, removed: result.hostsRestored, error: result.error };
});

ipcMain.handle('update-hosts-for-discord', async () => {
  // The block is only correct while the bypass runs; disconnect takes it out
  // again. Writing it while disconnected left pinned Discord addresses behind
  // that broke Discord even under a VPN until the app was uninstalled (#46).
  if (!isConnected) {
    return {
      success: false,
      notConnected: true,
      error: 'Записи в hosts нужны только пока обход включён: они добавляются при подключении и убираются при отключении. Подключитесь — hosts обновится сам.'
    };
  }
  if (process.platform === 'darwin') {
    return await updateHostsMacOS();
  }
  if (process.platform === 'win32' && app.isPackaged) return updateHostsWindowsDirect();
  const hostsPath = getHostsPath();

  // Goes through the same merge and the same integrity guard as the connect
  // path. It used to write the *downloaded body* over the hosts file wholesale:
  // the temp file handed to the elevated copy was the raw response, not the
  // merged result, so pressing this button replaced the user's entire hosts file
  // — localhost and all — with the upstream list.
  const prepared = await prepareHostsUpdateForBatch(app.getPath('temp'));
  if (!prepared.success) {
    return { success: false, error: 'Проверка целостности hosts не пройдена — файл не тронут' };
  }
  if (!prepared.psScriptPath) {
    return { success: true, hostsPath, alreadyExists: true };
  }

  const command = `powershell -ExecutionPolicy Bypass -NoProfile -File "${prepared.psScriptPath.replace(/\\/g, '\\\\')}"`;

  if (isRunningAsAdmin()) {
    try {
      execSync(command, { stdio: 'pipe' });
      sendLog({ type: 'success', message: 'Hosts обновлён для Discord/Telegram' });
      return { success: true, hostsPath };
    } catch (e) {
      return { success: false, error: e.message || 'Ошибка' };
    } finally {
      try { fs.unlinkSync(prepared.psScriptPath); } catch (e) {}
    }
  }

  sendLog({ type: 'info', message: 'Запрос прав для записи в hosts...' });
  return new Promise((resolve) => {
    sudo.exec(command, { name: 'UnblockPro update hosts' }, (err) => {
      try { fs.unlinkSync(prepared.psScriptPath); } catch (e) {}
      if (err && (err.message || '').toLowerCase().includes('cancel')) {
        resolve({ success: false, error: 'Отклонено' });
        return;
      }
      if (err) {
        resolve({ success: false, error: err.message || 'Ошибка' });
        return;
      }
      sendLog({ type: 'success', message: 'Hosts обновлён для Discord/Telegram' });
      resolve({ success: true, hostsPath });
    });
  });
});

ipcMain.handle('clear-discord-cache', () => {
  const discordBase = discordDataDir();
  const dirs = ['Cache', 'Code Cache', 'GPUCache'];
  let cleared = 0;
  for (const d of dirs) {
    const full = path.join(discordBase, d);
    try {
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true });
        cleared++;
      }
    } catch (e) {}
  }
  sendLog({ type: 'info', message: cleared ? `Очищен кэш Discord (${cleared} папок)` : 'Кэш Discord не найден или уже пуст' });
  return { success: true, cleared };
});

ipcMain.handle('get-system-info', () => ({
  platform: process.platform,
  arch: process.arch,
  version: app.getVersion(),
  binaryExists: fs.existsSync(getBinaryPath() || ''),
  binaryPath: getBinaryPath()
}));

ipcMain.handle('get-settings', () => {
  return loadSettings();
});

ipcMain.handle('install-update', async () => {
  if (isDev) {
    return { ok: false, error: 'В режиме разработки обновление недоступно' };
  }

  const updateSettings = loadSettings();
  const { manualInstall } = resolveUpdateMode({ platform: process.platform, autoUpdate: updateSettings.autoUpdate });
  if (manualInstall) {
    return {
      ok: false,
      manual: true,
      url: 'https://github.com/by-sonic/unblock-pro/releases/latest'
    };
  }

  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('update-status', { status: 'restarting' });
  }

  // Clean up proxy BEFORE triggering quit — prevents before-quit from blocking
  // with heavy execSync calls (taskkill, pkill, networksetup).
  quitRequested = true;
  const stopped = await stopAndWaitForSearch();
  if (!stopped.success) { quitRequested = false; return { ok: false, error: stopped.error }; }
  app.isQuitting = true;

  await new Promise(resolve => setTimeout(resolve, 300));

  try {
    // isSilent=true: don't show installer window on Windows (avoids second UAC)
    // isForceRunAfter=true: restart the app after installing
    autoUpdater.quitAndInstall(true, true);
  } catch (e) {
    console.error('quitAndInstall failed:', e);
    try {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('update-status', { status: 'error' });
      }
    } catch (e2) {}
    // Fallback: normal quit — autoInstallOnAppQuit=true will handle installation
    app.quit();
  }

  // Safety net: force exit if the app is still alive after 5 seconds
  setTimeout(() => { app.exit(0); }, 5000);

  return { ok: true };
});

ipcMain.handle('check-for-updates', () => {
  if (!isDev) autoUpdater.checkForUpdates().catch(() => {});
});

ipcMain.handle('set-auto-start', async (event, enabled) => {
  const result = await applyAutoStart(enabled);
  if (!result.ok) {
    sendLog({ type: 'error', message: `Не удалось ${enabled ? 'включить' : 'выключить'} автозапуск: ${result.error}` });
    return { success: false, error: result.error };
  }
  const settings = loadSettings();
  settings.autoStart = enabled;
  saveSettings(settings);
  return { success: true };
});

ipcMain.handle('set-auto-connect', (event, enabled) => {
  const settings = loadSettings();
  settings.autoConnect = enabled;
  saveSettings(settings);
  return { success: true };
});

ipcMain.handle('set-auto-update', (event, enabled) => {
  const settings = loadSettings();
  settings.autoUpdate = enabled;
  saveSettings(settings);
  applyUpdateMode();
  return { success: true };
});

ipcMain.handle('get-strategies', () => {
  try {
    const strategies = getStrategiesForPlatform();
    return strategies.map(s => s.name);
  } catch (e) {
    return ['auto'];
  }
});

ipcMain.handle('set-selected-strategy', (event, strategyName) => {
  const settings = loadSettings();
  settings.selectedStrategy = strategyName; // 'auto' or strategy name
  saveSettings(settings);
  return { success: true };
});

ipcMain.handle('set-proxy-port', (event, value) => {
  if (isSearching || isConnected) return { success: false, error: 'Сначала остановите подключение или отмените подбор' };
  try {
    const port = normalizeProxyPort(value);
    const settings = loadSettings();
    settings.proxyPort = port;
    saveSettings(settings);
    return { success: true, port };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('set-custom-target', (event, value) => {
  if (isSearching || isConnected) return { success: false, error: 'Сначала остановите подключение или отмените подбор' };
  try {
    const customTargetUrl = normalizeTargetUrl(value);
    const settings = loadSettings();
    settings.customTargetUrl = customTargetUrl;
    // Report persistence errors; silently losing a target would select the
    // default services next time while the user expects their own site.
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    activeTargetUrl = customTargetUrl;
    ensureHostLists();
    return { success: true, url: customTargetUrl };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('get-custom-domains', () => {
  const settings = loadSettings();
  return {
    include: settings.customIncludeDomains || [],
    exclude: settings.customExcludeDomains || []
  };
});

ipcMain.handle('set-custom-domains', (event, { include, exclude }) => {
  const settings = loadSettings();
  settings.customIncludeDomains = (include || []).map(d => d.trim().toLowerCase()).filter(Boolean);
  settings.customExcludeDomains = (exclude || []).map(d => d.trim().toLowerCase()).filter(Boolean);
  saveSettings(settings);
  ensureHostLists();
  return { success: true };
});

// ============= WINDOWS ADMINISTRATOR RIGHTS =============

// The installer lets only administrators write to the installed files.
function canWriteInstalledFiles() {
  try {
    fs.closeSync(fs.openSync(path.join(process.resourcesPath, 'uninstall-clean-hosts.ps1'), 'r+'));
    return true;
  } catch (e) {
    return false;
  }
}

const startHere = shouldStartHere({
  platform: process.platform,
  isPackaged: app.isPackaged,
  argv: process.argv,
  canWriteInstalledFiles,
  isRunningAsAdmin,
  relaunch: () => relaunchElevated({ executablePath: process.execPath })
});

// ============= SINGLE INSTANCE LOCK =============
// MUST be checked BEFORE any app.whenReady() or event handlers are registered.
// Otherwise app.quit() races with already-queued callbacks and the window
// briefly appears then disappears.

const gotTheLock = startHere && app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // ============= APP LIFECYCLE =============

  app.whenReady().then(async () => {
    // Interrupted sessions leave their original proxy and DNS values on disk.
    const recoveredNetwork = macNetworkSettings?.restore();
    
    createWindow();
    createTray();
    
    // Send initial status
    const binaryExists = fs.existsSync(getBinaryPath() || '');
    sendLog({ type: 'info', message: 'Приложение запущено' });
    if (recoveredNetwork && !recoveredNetwork.ok) {
      cleanupFailed = true;
      lastError = recoveredNetwork.error;
      lastErrorCode = 'CLEANUP_FAILED';
      sendLog({ type: 'warning', message: lastError });
    } else {
      logPendingNetworkRestore(recoveredNetwork);
    }
    sendStatus({ binaryExists });
    
    // Setup auto-updater
    setupAutoUpdater();
    
    // Apply saved auto-start setting
    const settings = loadSettings();
    applyAutoStart(settings.autoStart === true).then((result) => {
      if (!result.ok && settings.autoStart) {
        sendLog({ type: 'warning', message: `Автозапуск не настроен: ${result.error}` });
      }
    });

    recoverInterruptedSession({ willReconnect: settings.autoConnect === true }).catch((e) => {
      sendLog({ type: 'warning', message: `Не удалось проверить следы прошлого сеанса: ${e.message}` });
    });
    
    // Auto-connect if enabled
    if (settings.autoConnect) {
      setTimeout(() => {
        // Nothing awaits this one, so it must not be able to become an
        // unhandled rejection in the main process.
        startProxy().catch((e) => {
          sendLog({ type: 'error', message: `Автоподключение не удалось: ${e.message}` });
        });
      }, 1500);
    }
    
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      } else {
        mainWindow.show();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('will-quit', () => {
    emergencyCleanup();
  });

  app.on('before-quit', (event) => {
    if (app.isQuitting) {
      // Already cleaned up by install-update handler — skip heavy execSync calls
      // to avoid blocking the quit/update sequence.
      return;
    }
    event.preventDefault();
    quitRequested = true;
    stopAndWaitForSearch().then(result => {
      if (!result.success) {
        quitRequested = false;
        dialog.showErrorBox('Очистка не завершена', result.error + '\nПовторите отключение перед выходом.');
        return;
      }
      app.isQuitting = true;
      app.quit();
    }).catch(error => { quitRequested = false; dialog.showErrorBox('Очистка не завершена', error.message); });
  });

  // Ensure proxy cleanup on any exit scenario
  function emergencyCleanup() {
    try { macNetworkSettings?.restore(); } catch (e) {}
    // Normal quit awaits privileged cleanup in before-quit. The process exit
    // event cannot await a password dialog, so do not report false success here.
    try { stopWinwsMonitor(); } catch (e) {}
    try { if (proxyProcess) proxyProcess.kill(); } catch (e) {}
    if (process.platform === 'darwin') {
      try { execSync('pkill -x tpws 2>/dev/null; exit 0', { stdio: 'pipe', shell: '/bin/sh' }); } catch (e) {}
    } else if (process.platform === 'win32') {
      // Try normal taskkill first, then elevated if it fails (winws may be running as admin)
      try { execSync('taskkill /F /IM winws.exe', { stdio: 'pipe', timeout: 3000 }); } catch (e) {
        try {
          execSync('powershell -command "Start-Process taskkill -ArgumentList \'/F\',\'/IM\',\'winws.exe\' -Verb RunAs -WindowStyle Hidden -Wait"', { stdio: 'pipe', timeout: 5000 });
        } catch (e2) {}
      }
    }
  }

  process.on('exit', emergencyCleanup);
  process.on('SIGTERM', () => { stopAndWaitForSearch().finally(() => process.exit(0)); });
  process.on('SIGINT', () => { stopAndWaitForSearch().finally(() => process.exit(0)); });

} // end of gotTheLock else block
