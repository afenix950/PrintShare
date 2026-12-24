'use strict';
/**
 * PrintShare 2 — Electron main process.
 *
 * The window and Windows settings (sharing, firewall, drivers, automatic setup) live here.
 * Everything that has to keep running — RAW ports, the phone page, discovery, queues, the
 * spooler — is the Rust engine (printshare-engine.exe), started and supervised from here.
 *
 * Автор: zyrvane · Сделано с помощью Claude AI
 */
const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, shell, nativeImage, Notification, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const QRCode = require('qrcode');
const { execFile, spawn } = require('child_process');

const printers = require('./src/printers');
const system = require('./src/system');
const client = require('./src/client');
const fileprint = require('./src/fileprint');
const drivers = require('./src/drivers');
const autosetup = require('./src/autosetup');
const { EngineClient } = require('./src/engine');
const { Config, JobLog } = require('./src/store');
const { lanIps } = require('./src/netutil');
const ps = require('./src/ps');
const log = require('./src/log');

const DISCOVERY_PORT = 45454;
const TMP_DIR = path.join(os.tmpdir(), 'PrintShare');
const START_HIDDEN = process.argv.includes('--hidden');
const OVERLAY = { color: '#1a1d23', symbolColor: '#c9ced8', height: 44 };

let win = null;
let tray = null;
let quitting = false;
let cfg;
let joblog;
let engine;
let setupRunning = false;

const state = {
  isAdmin: false,
  printers: [],
  defaultPrinter: null,
  printersAt: 0,
  pending: null,
  autostart: null, // null = unknown yet
  peers: [],
  engineStatus: { raw: [], web: { running: false, port: 0, error: null }, discovery: { running: false } },
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

app.setAppUserModelId('uz.zyrvane.printshare');

let errorShown = false;
process.on('uncaughtException', (e) => {
  log.error('Uncaught:', e);
  if (!errorShown && app.isReady()) {
    errorShown = true;
    dialog.showErrorBox('PrintShare — ошибка', `${e.message}\n\nПодробности в журнале:\n${log.path() || ''}`);
  }
});
process.on('unhandledRejection', (e) => log.error('Unhandled rejection:', e));

// ---------------------------------------------------------------- helpers

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function webUrls() {
  const c = cfg.get().web;
  return lanIps().map((ip) => `http://${ip}:${c.port}/`);
}

function engineExe() {
  if (process.env.PRINTSHARE_ENGINE) return process.env.PRINTSHARE_ENGINE;
  const exe = process.platform === 'win32' ? 'printshare-engine.exe' : 'printshare-engine';
  if (app.isPackaged) return path.join(process.resourcesPath, 'engine', exe);
  const root = path.join(__dirname, '..', '..', 'engine', 'target');
  const candidates = [path.join(root, 'release', exe), path.join(root, 'x86_64-pc-windows-gnu', 'release', exe), path.join(root, 'debug', exe)];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

/** Everything the engine needs to know, sent on start and after every settings change. */
function engineConfig() {
  const c = cfg.get();
  return {
    raw: c.raw,
    web: { enabled: c.web.enabled, port: c.web.port, pin: c.web.pin || '', maxMb: Number(c.web.maxMb) || 50, printers: c.web.printers || [] },
    onlyLan: c.onlyLan,
    discovery: c.discovery,
    discoveryPort: DISCOVERY_PORT,
    host: os.hostname(),
    webRoot: path.join(__dirname, 'web'),
    assetsRoot: path.join(__dirname, 'assets'),
    tmpDir: TMP_DIR,
    sumatra: fileprint.findSumatra() || '',
  };
}

async function configureEngine() {
  if (!engine || !engine.running) return state.engineStatus;
  state.engineStatus = await engine.call('configure', engineConfig());
  return state.engineStatus;
}

async function refreshPrinters() {
  if (state.pending) return state.pending;
  state.pending = engine
    .call('printers.list')
    .then((data) => {
      state.printers = data.printers;
      state.defaultPrinter = data.default;
      state.printersAt = Date.now();
      return data;
    })
    .finally(() => {
      state.pending = null;
    });
  return state.pending;
}

function webPrinterNames() {
  return new Set(cfg.get().web.printers || []);
}

function firewallPorts() {
  const c = cfg.get();
  const ports = Object.values(c.raw)
    .filter((r) => r && r.enabled)
    .map((r) => Number(r.port));
  if (c.web.enabled) ports.push(Number(c.web.port));
  return [...new Set(ports)].sort((a, b) => a - b);
}

/** Opens the firewall for our ports; runs only when the port set changed. */
async function ensureFirewall(force = false) {
  if (!state.isAdmin) return false;
  const ports = firewallPorts();
  const signature = `v1:${ports.join(',')}`;
  if (!force && cfg.get().firewallSignature === signature) return true;
  try {
    await system.configureFirewall(ports, DISCOVERY_PORT);
    cfg.update({ firewallSignature: signature });
    return true;
  } catch (e) {
    log.error('Firewall:', e.message);
    return false;
  }
}

function notify(title, body) {
  if (!cfg.get().notifications || !Notification.isSupported()) return;
  try {
    new Notification({ title, body, icon: path.join(__dirname, 'assets', 'icon.png'), silent: true }).show();
  } catch {}
}

function recordJob(entry) {
  const stored = joblog.add(entry);
  send('log:new', stored);
  if (entry.status === 'ok') {
    notify('Напечатано', `${stored.document || 'Документ'} → ${stored.printer} (${stored.ip || 'локально'})`);
  } else if (entry.status === 'error') {
    notify('Ошибка печати', `${stored.document || 'Документ'}: ${stored.message || ''}`);
  }
  refreshTray();
}

function nextFreeRawPort() {
  const used = new Set(
    Object.values(cfg.get().raw)
      .filter((r) => r && r.enabled)
      .map((r) => Number(r.port))
  );
  let p = 9100;
  while (used.has(p)) p++;
  return p;
}

/** Turn the RAW port of a printer on/off. Returns the port number. */
async function setRawFor(name, opts = { enabled: true }) {
  const c = cfg.get();
  const raw = { ...c.raw };
  let port = null;
  if (opts.enabled !== false) {
    port = Number(opts.port) || (raw[name] && raw[name].port) || nextFreeRawPort();
    const clash = Object.entries(raw).find(([n, r]) => n !== name && r.enabled && Number(r.port) === port);
    if (clash) throw new Error(`Порт ${port} уже используется принтером «${clash[0]}»`);
    if (port < 1 || port > 65535) throw new Error('Неверный номер порта');
    if (c.web.enabled && Number(c.web.port) === port) throw new Error(`Порт ${port} занят веб-печатью`);
    raw[name] = { enabled: true, port };
  } else if (raw[name]) {
    raw[name] = { ...raw[name], enabled: false };
  }
  cfg.set('raw', raw);
  await configureEngine();
  await ensureFirewall();
  refreshTray();
  return port;
}

async function setWebFor(name, enabled) {
  const set = webPrinterNames();
  if (enabled) set.add(name);
  else set.delete(name);
  cfg.update({ web: { printers: [...set] } });
  await configureEngine();
}

async function enableWebServer() {
  if (!cfg.get().web.enabled) {
    cfg.update({ web: { enabled: true } });
    await configureEngine();
    await ensureFirewall();
    refreshTray();
  }
  return webUrls()[0] || '';
}

/** Connect a RAW printer, installing a bundled driver first when this PC lacks it. */
async function connectRawWithDriver(opts) {
  const have = await client.drivers();
  if (!have.some((d) => d.toLowerCase() === String(opts.driver || '').toLowerCase())) {
    const b = drivers.matchBundled(opts.driver);
    if (!b) throw new Error(`На этом компьютере нет драйвера «${opts.driver}». Установите его во вкладке «Драйверы»`);
    log.info('Installing bundled driver before connecting:', b.printerDriverName);
    await drivers.installBundled(b.id, { scanner: false });
    opts = { ...opts, driver: b.printerDriverName };
  }
  await client.connectRaw(opts);
  await refreshPrinters();
}

function autostartArgs() {
  return app.isPackaged ? '--hidden' : `"${app.getAppPath()}" --hidden`;
}

async function setAutostart(enable) {
  if (!state.isAdmin) throw new Error('Нужны права администратора');
  await system.setAutostart(!!enable, process.execPath, autostartArgs());
  state.autostart = !!enable;
  cfg.update({ autostartInitialized: true });
  refreshTray();
  send('state:changed', { autostart: state.autostart });
  return state.autostart;
}

/**
 * First packaged run: autostart is switched on by default.
 * Later runs: re-register the task so it always points at the current .exe (after updates/reinstall).
 */
async function initAutostart() {
  try {
    state.autostart = await system.autostartStatus();
  } catch {
    state.autostart = false;
  }
  if (!state.isAdmin || !app.isPackaged) return;
  try {
    if (!cfg.get().autostartInitialized) await setAutostart(true);
    else if (state.autostart) await system.setAutostart(true, process.execPath, autostartArgs());
  } catch (e) {
    log.error('Autostart:', e.message);
  }
  refreshTray();
  send('state:changed', { autostart: state.autostart });
}

/** Admin check without PowerShell: "net session" succeeds only in an elevated process. */
function isAdminFast() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('net', ['session'], { windowsHide: true, timeout: 8000 }, (err) => resolve(!err));
  });
}

async function relaunchAsAdmin() {
  const exe = process.execPath;
  const args = app.isPackaged ? '' : `"${app.getAppPath()}"`;
  // free the ports and the single-instance lock for the elevated copy
  await engine.stop();
  app.releaseSingleInstanceLock();
  try {
    await system.relaunchElevated(exe, args);
  } catch (e) {
    // UAC cancelled: take everything back
    app.requestSingleInstanceLock();
    await startEngine().catch(() => {});
    throw e;
  }
  quitting = true;
  setTimeout(() => app.exit(0), 200);
}

// ---------------------------------------------------------------- engine

async function startEngine() {
  await engine.start();
  await configureEngine();
}

function createEngine() {
  engine = new EngineClient({
    exe: engineExe(),
    name: 'engine',
    log,
    hostCalls: {
      printText: ({ file, printer, copies }) => fileprint.printText(file, printer, copies),
    },
  });
  engine.on('job', (j) => recordJob(j));
  engine.on('peers', (p) => {
    state.peers = Array.isArray(p) ? p : [];
    send('peers:changed', state.peers);
  });
  engine.on('status', (st) => {
    state.engineStatus = st;
    send('state:changed', { engine: true });
    refreshTray();
  });
  engine.on('restarted', () => {
    log.warn('Engine restarted, sending configuration again');
    configureEngine().catch((e) => log.error('Engine configure:', e.message));
  });
  engine.on('exit', (why) => send('state:changed', { engineError: why }));
}

// ---------------------------------------------------------------- window & tray

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 600,
    show: false,
    title: 'PrintShare',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: OVERLAY.color,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: OVERLAY,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    if (!START_HIDDEN) win.show();
  });
  // never stay invisible if the renderer is slow to paint (weak GPU, VM, remote desktop)
  setTimeout(() => {
    if (!START_HIDDEN && win && !win.isDestroyed() && !win.isVisible()) win.show();
  }, 3000);
  // if the interface script fails to start, say so instead of showing a dead window
  win.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      if (!win || win.isDestroyed()) return;
      let ready = false;
      try {
        ready = await win.webContents.executeJavaScript("document.documentElement.dataset.ready === '1'");
      } catch {}
      if (!ready) {
        log.error('Renderer did not start (see renderer errors above)');
        dialog.showErrorBox('PrintShare', 'Интерфейс программы не запустился.\n\nПодробности в журнале:\n' + (log.path() || ''));
      }
    }, 8000);
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log.error('Renderer gone:', d.reason, d.exitCode);
    if (d.reason !== 'clean-exit') setTimeout(() => win && !win.isDestroyed() && win.reload(), 500);
  });
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) log.warn('Renderer:', e.message);
  });
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function refreshTray() {
  if (!tray) return;
  const c = cfg.get();
  const urls = webUrls();
  const rawCount = (state.engineStatus.raw || []).filter((s) => s.listening).length;
  const shared = state.printers.filter((p) => p.shared).length;
  tray.setToolTip(`PrintShare — общих: ${shared}, RAW: ${rawCount}${c.web.enabled && urls[0] ? `\n${urls[0]}` : ''}`);
  const items = [
    { label: 'Открыть PrintShare', click: showWindow },
    { type: 'separator' },
    { label: `Общий доступ Windows: ${shared}`, enabled: false },
    { label: `RAW-порты: ${rawCount}`, enabled: false },
  ];
  if (c.web.enabled && urls[0]) {
    items.push({ label: `Веб-печать: ${urls[0]}`, click: () => shell.openExternal(urls[0]) });
    items.push({ label: 'Скопировать адрес веб-печати', click: () => clipboard.writeText(urls[0]) });
  }
  items.push(
    { type: 'separator' },
    {
      label: 'Запускать вместе с Windows',
      type: 'checkbox',
      checked: !!state.autostart,
      enabled: state.isAdmin,
      click: (item) =>
        setAutostart(item.checked).catch((e) => {
          notify('Автозапуск', e.message);
          refreshTray();
        }),
    },
    {
      label: 'Выход',
      click: () => {
        quitting = true;
        app.quit();
      },
    }
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.on('click', showWindow);
  refreshTray();
}

// ---------------------------------------------------------------- IPC

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      log.warn(`IPC ${channel}:`, (err && err.message) || String(err));
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

function printerView() {
  const c = cfg.get();
  const web = webPrinterNames();
  const raw = state.engineStatus.raw || [];
  return {
    default: state.defaultPrinter,
    printers: state.printers.map((p) => {
      const r = c.raw[p.name] || {};
      const live = raw.find((s) => s.printer === p.name);
      return {
        ...p,
        raw: { enabled: !!r.enabled, port: Number(r.port) || null, listening: !!(live && live.listening), error: live ? live.error : null },
        web: web.has(p.name),
      };
    }),
  };
}

const FORMATS = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tif', '.tiff', '.webp', '.txt', '.log', '.csv', '.ini', '.json', '.xml', '.md',
  '.doc', '.docx', '.rtf', '.odt', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp', '.prn', '.pcl', '.ps', '.pjl'];

function registerIpc() {
  handle('state:get', async () => ({
    hostname: os.hostname(),
    ips: lanIps(),
    isAdmin: state.isAdmin,
    version: app.getVersion(),
    engineVersion: engine.version,
    engineError: engine.running ? null : engine.lastError,
    config: cfg.get(),
    webUrls: webUrls(),
    web: state.engineStatus.web || { running: false },
    raw: state.engineStatus.raw || [],
    sumatra: !!fileprint.findSumatra(),
    formats: FORMATS,
    platformOk: process.platform === 'win32',
    autostart: state.autostart,
    packaged: app.isPackaged,
  }));

  handle('qr:make', (text) => QRCode.toDataURL(String(text), { margin: 1, width: 220 }));
  handle('ui:overlay', (color) => {
    if (!/^#[0-9a-f]{6}$/i.test(String(color))) throw new Error('bad color');
    if (win && !win.isDestroyed() && typeof win.setTitleBarOverlay === 'function') {
      try {
        win.setTitleBarOverlay({ color, symbolColor: OVERLAY.symbolColor });
      } catch {}
    }
    return true;
  });

  // ---- printers (engine: winspool)
  handle('printers:list', async () => {
    await refreshPrinters();
    return printerView();
  });
  handle('printers:view', async () => printerView());
  handle('printers:share', async (name, shareName) => {
    const sn = await printers.share(name, shareName);
    await ensureFirewall();
    await refreshPrinters();
    engine.call('announce').catch(() => {});
    refreshTray();
    return sn;
  });
  handle('printers:unshare', async (name) => {
    await printers.unshare(name);
    await refreshPrinters();
    engine.call('announce').catch(() => {});
    refreshTray();
  });
  handle('printers:test', (name) => printers.testPage(name));
  handle('printers:default', async (name) => {
    await engine.call('printer.setDefault', { printer: name });
    await refreshPrinters();
  });
  handle('printers:pause', (name) => engine.call('printer.pause', { printer: name }));
  handle('printers:resume', (name) => engine.call('printer.resume', { printer: name }));
  handle('printers:printFile', async (name) => {
    const r = await dialog.showOpenDialog(win, {
      title: `Печать на «${name}»`,
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Поддерживаемые файлы', extensions: FORMATS.map((e) => e.slice(1)) },
        { name: 'Все файлы', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { count: 0 };
    let count = 0;
    for (const file of r.filePaths) {
      const job = {
        id: `${Date.now()}-${count}`,
        source: 'Этот ПК',
        ip: '',
        printer: name,
        document: path.basename(file),
        size: fs.statSync(file).size,
        status: 'printing',
      };
      recordJob(job);
      try {
        await engine.call('print.file', { printer: name, file, name: path.basename(file), copies: 1 }, 6 * 60 * 1000);
        recordJob({ ...job, status: 'ok' });
        count++;
      } catch (e) {
        recordJob({ ...job, status: 'error', message: e.message });
        throw e;
      }
    }
    return { count };
  });
  handle('printers:setRaw', async (name, opts) => {
    await setRawFor(name, opts);
    return printerView();
  });
  handle('printers:setWeb', async (name, enabled) => {
    await setWebFor(name, enabled);
    return printerView();
  });

  // ---- queue (engine: EnumJobs / SetJob / SetPrinter)
  handle('jobs:list', (printer) => engine.call('jobs.list', { printer }));
  handle('jobs:cancel', (printer, id) => engine.call('jobs.cancel', { printer, jobId: id }));
  handle('jobs:pause', (printer, id) => engine.call('jobs.pause', { printer, jobId: id }));
  handle('jobs:resume', (printer, id) => engine.call('jobs.resume', { printer, jobId: id }));
  handle('jobs:clear', (printer) => engine.call('jobs.clear', { printer }));

  // ---- network (client side)
  handle('net:peers', async () => {
    try {
      state.peers = await engine.call('peers');
    } catch {}
    return state.peers;
  });
  handle('net:drivers', () => client.drivers());
  handle('net:driverOptions', async () => {
    const installed = await client.drivers();
    const low = new Set(installed.map((d) => d.toLowerCase()));
    const bundledNotInstalled = drivers
      .bundled()
      .filter((b) => b.complete && !low.has(String(b.printerDriverName).toLowerCase()))
      .map((b) => ({ id: b.id, name: b.printerDriverName, title: b.title }));
    return { installed, bundled: bundledNotInstalled };
  });
  handle('net:connectShared', async (unc) => {
    const r = await client.connectShared(unc);
    await refreshPrinters();
    return r;
  });
  handle('net:connectRaw', (opts) => connectRawWithDriver(opts));
  handle('net:remove', async (name) => {
    await client.removePrinter(name);
    const c = cfg.get();
    if (c.raw[name]) {
      const raw = { ...c.raw };
      delete raw[name];
      cfg.set('raw', raw);
      await configureEngine();
    }
    await refreshPrinters();
  });

  // ---- settings
  handle('settings:save', async (patch) => {
    const before = cfg.get();
    if (patch.web && patch.web.port !== undefined) {
      const port = Number(patch.web.port);
      if (!(port > 0 && port < 65536)) throw new Error('Неверный порт веб-печати');
      const rawClash = Object.values(before.raw).some((r) => r.enabled && Number(r.port) === port);
      if (rawClash) throw new Error('Этот порт уже занят RAW-сервером');
      patch.web.port = port;
    }
    if (patch.web && patch.web.pin !== undefined) {
      patch.web.pin = String(patch.web.pin).replace(/\D/g, '').slice(0, 8);
    }
    const after = cfg.update(patch);
    await configureEngine();
    if (before.web.enabled !== after.web.enabled || before.web.port !== after.web.port) await ensureFirewall();
    refreshTray();
    return after;
  });

  // ---- system
  handle('system:firewallStatus', () => system.firewallStatus());
  handle('system:firewallFix', () => ensureFirewall(true));
  handle('system:networkProfiles', () => system.networkProfiles());
  handle('system:setPrivate', (index) => system.setNetworkPrivate(index));
  handle('system:restartSpooler', async () => {
    await system.restartSpooler();
    await refreshPrinters();
  });
  handle('system:compatStatus', () => system.compatStatus());
  handle('system:compatFix', (enable) => system.compatFix(!!enable));
  handle('system:autostartStatus', async () => {
    state.autostart = await system.autostartStatus();
    return state.autostart;
  });
  handle('system:setAutostart', (enable) => setAutostart(enable));
  handle('app:relaunchAdmin', () => relaunchAsAdmin());

  // ---- drivers
  handle('drivers:status', async () => {
    const [bundled, installed, devices] = await Promise.all([
      drivers.bundledStatus(),
      drivers.installedDrivers(),
      drivers.devicesWithoutDriver().catch((e) => {
        log.warn('Devices:', e.message);
        return [];
      }),
    ]);
    return { bundled, installed, devices };
  });
  handle('drivers:devices', () => drivers.devicesWithoutDriver());
  handle('drivers:installBundled', async (id, opts) => {
    if (!state.isAdmin) throw new Error('Нужны права администратора');
    const r = await drivers.installBundled(id, opts || {});
    log.info('Bundled driver installed:', JSON.stringify(r));
    setTimeout(() => refreshPrinters().catch(() => {}), 4000);
    return r;
  });
  handle('drivers:runSetup', (id) => {
    const d = drivers.findBundled(id);
    if (!d.setup || !fs.existsSync(d.setup)) throw new Error('Установщик производителя не найден');
    const child = spawn(d.setup, [], { cwd: path.dirname(d.setup), detached: true, stdio: 'ignore' });
    child.on('error', (e) => log.error('Driver setup:', e.message));
    child.unref();
    return true;
  });
  handle('drivers:openLicense', async (id) => {
    const d = drivers.findBundled(id);
    const r = await shell.openPath(d.license || d.dir);
    if (r) throw new Error(r);
  });
  handle('drivers:pickInf', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Файл драйвера принтера (.inf)',
      properties: ['openFile'],
      filters: [{ name: 'Драйвер (INF)', extensions: ['inf'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return drivers.inspectInf(r.filePaths[0]);
  });
  handle('drivers:installInf', async (file, models) => {
    if (!state.isAdmin) throw new Error('Нужны права администратора');
    const r = await drivers.installInf(file, models);
    log.info('INF installed:', file, JSON.stringify(r));
    setTimeout(() => refreshPrinters().catch(() => {}), 4000);
    return r;
  });
  handle('drivers:remove', async (name) => {
    await drivers.removeDriver(name);
    return true;
  });

  // ---- automatic setup
  handle('setup:steps', (mode) => autosetup.steps(mode));
  handle('setup:run', async (mode, ids) => {
    if (!state.isAdmin) throw new Error('Нужны права администратора');
    if (setupRunning) throw new Error('Настройка уже выполняется');
    setupRunning = true;
    log.info(`Autosetup ${mode}:`, ids.join(','));
    try {
      const ctx = {
        log,
        hostname: os.hostname(),
        printers: async () => {
          await refreshPrinters();
          return state.printers;
        },
        share: async (name) => {
          const sn = await printers.share(name);
          await refreshPrinters();
          return sn;
        },
        setRaw: (name) => setRawFor(name, { enabled: true }),
        setWeb: (name, on) => setWebFor(name, on),
        enableWeb: () => enableWebServer(),
        firewall: () => ensureFirewall(true),
        peers: () => state.peers,
        announce: () => {
          if (!cfg.get().discovery) {
            cfg.update({ discovery: true });
            configureEngine().catch(() => {});
          }
          engine.call('announce').catch(() => {});
        },
        autostart: async () => {
          if (!app.isPackaged) return 'Пропущено: программа запущена не из установщика';
          await setAutostart(true);
          return 'Включено';
        },
      };
      const results = await autosetup.run(mode, ids, ctx, (e) => send('setup:progress', e));
      await refreshPrinters().catch(() => {});
      engine.call('announce').catch(() => {});
      refreshTray();
      send('state:changed', {});
      return results;
    } finally {
      setupRunning = false;
    }
  });

  // ---- diagnostics
  handle('diag:run', async () => {
    const res = { admin: state.isAdmin, logFile: log.path(), version: app.getVersion() };
    try {
      const h = await engine.call('hello', {}, 5000);
      res.engine = { version: h.version, pid: h.pid };
    } catch (e) {
      res.engineError = e.message;
    }
    try {
      res.ps = await ps.diagnose();
    } catch (e) {
      res.psError = e.message;
    }
    try {
      await refreshPrinters();
      res.printers = state.printers.length;
    } catch (e) {
      res.printersError = e.message;
    }
    res.raw = state.engineStatus.raw || [];
    res.web = state.engineStatus.web || { running: false };
    res.recent = log.recent().slice(-40);
    return res;
  });
  handle('diag:openLog', () => shell.openPath(log.path() || app.getPath('userData')));
  handle('diag:safeMode', (on) => {
    ps.forceSafeMode(!!on);
    cfg.update({ psSafeMode: !!on });
    return ps.mode();
  });

  // ---- log
  handle('log:list', () => joblog.list());
  handle('log:clear', () => joblog.clear());

  // ---- misc
  handle('app:openUrl', (url) => {
    if (!/^https?:\/\//.test(url)) throw new Error('Недопустимый адрес');
    return shell.openExternal(url);
  });
  handle('app:copy', (text) => clipboard.writeText(String(text)));
}

// ---------------------------------------------------------------- lifecycle

app.whenReady().then(async () => {
  if (process.platform !== 'win32') {
    dialog.showErrorBox('PrintShare', 'Программа работает только в Windows 10/11.');
    app.quit();
    return;
  }
  const dataDir = app.getPath('userData');
  log.init(dataDir);
  log.info(`PrintShare ${app.getVersion()} starting, packaged=${app.isPackaged}, args=${process.argv.slice(1).join(' ')}`);
  ps.setLogger(log);
  drivers.setRoot(app.isPackaged ? path.join(process.resourcesPath, 'drivers') : path.join(__dirname, 'drivers'));
  cfg = new Config(dataDir);
  joblog = new JobLog(dataDir);
  fs.mkdirSync(TMP_DIR, { recursive: true });

  if (cfg.get().psSafeMode) ps.forceSafeMode(true);
  ps.warmUp();
  state.isAdmin = await isAdminFast();
  log.info('Administrator:', state.isAdmin);

  createEngine();
  registerIpc();
  createWindow();
  createTray();

  try {
    await startEngine();
    await refreshPrinters();
    refreshTray();
  } catch (e) {
    log.error('Engine start:', e.message);
    send('state:changed', { engineError: e.message });
  }
  ensureFirewall().catch(() => {});
  initAutostart();
  setInterval(() => {
    refreshPrinters()
      .then(() => refreshTray())
      .catch(() => {});
  }, 30000);
});

app.on('before-quit', () => {
  quitting = true;
  try {
    engine && engine.stop();
    joblog && joblog.flush();
    ps.shutdown();
  } catch {}
});

app.on('window-all-closed', (e) => {
  // keep running in the tray: the print servers must stay up
  e.preventDefault();
});
