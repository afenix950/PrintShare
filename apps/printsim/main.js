'use strict';
/**
 * PrintSim 1.1 — printer emulator for Windows.
 * The printer itself (RAW port, paper, toner, faults, speed, stored prints) is the Rust engine
 * printsim-engine.exe; this process is the window, the tray, previews and the Windows printer setup.
 *
 * Автор: zyrvane · Сделано с помощью Claude AI
 */
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, Notification, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const winprinter = require('./src/winprinter');
const { EngineClient } = require('./src/engine');
const log = require('./src/log');

const OVERLAY = { color: '#17191e', symbolColor: '#c9ced8', height: 44 };
const STATUS_TEXT = {
  ready: 'Готов',
  printing: 'Печатает',
  receiving: 'Приём данных',
  off: 'Выключен',
  door: 'Открыта крышка',
  jam: 'Замятие бумаги',
  paperout: 'Нет бумаги',
  notoner: 'Нет тонера',
};

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let snap = null;
let jobsDir = '';
let printer = { installed: false, checking: true };

if (!app.requestSingleInstanceLock()) app.quit();
else app.on('second-instance', () => show());

app.setAppUserModelId('uz.zyrvane.printsim');
process.on('uncaughtException', (e) => log.error('Uncaught:', e));
process.on('unhandledRejection', (e) => log.error('Unhandled rejection:', e));

const setupDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'setup') : path.join(__dirname, 'setup'));

function engineExe() {
  if (process.env.PRINTSIM_ENGINE) return process.env.PRINTSIM_ENGINE;
  const exe = process.platform === 'win32' ? 'printsim-engine.exe' : 'printsim-engine';
  if (app.isPackaged) return path.join(process.resourcesPath, 'engine', exe);
  const root = path.join(__dirname, '..', '..', 'engine', 'target');
  const c = [path.join(root, 'release', exe), path.join(root, 'x86_64-pc-windows-gnu', 'release', exe), path.join(root, 'debug', exe)];
  return c.find((p) => fs.existsSync(p)) || c[0];
}

function send(ch, data) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data);
}

function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const act = (name, arg) => engine.call('action', { name, arg }).catch((e) => log.warn('Action:', e.message));

function refreshTray() {
  if (!tray || !snap) return;
  const s = snap;
  const st = STATUS_TEXT[s.status] || s.status;
  tray.setToolTip(`PrintSim — ${st}\nБумага: ${s.state.paper}, тонер: ${Math.round(s.state.toner)}%`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Открыть PrintSim', click: show },
      { label: `Состояние: ${st}`, enabled: false },
      { type: 'separator' },
      { label: 'Включён', type: 'checkbox', checked: s.state.power, click: () => act('power') },
      { label: 'Загрузить бумагу', click: () => act('loadPaper') },
      { label: 'Замятие бумаги', type: 'checkbox', checked: s.state.jam, click: () => act('jam') },
      { type: 'separator' },
      { label: 'Папка с отпечатками', click: () => shell.openPath(jobsDir) },
      {
        label: 'Выход',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
}

async function checkPrinter() {
  if (process.platform !== 'win32') {
    printer = { installed: false, checking: false, error: 'Не Windows' };
    send('printer:update', printer);
    return printer;
  }
  printer = { ...printer, checking: true };
  send('printer:update', printer);
  try {
    printer = { ...(await winprinter.status()), checking: false };
  } catch (e) {
    printer = { installed: false, checking: false, error: e.message };
  }
  send('printer:update', printer);
  return printer;
}

function handle(ch, fn) {
  ipcMain.handle(ch, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      log.warn(`IPC ${ch}:`, (err && err.message) || String(err));
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

/** Text from "Generic / Text Only" comes in UTF-8, ANSI (1251) or OEM (866) — pick the readable one. */
function decodeText(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  const score = (s) => (s.match(/[а-яё]/gi) || []).length - (s.match(/[╗╝║═│┤╡]/g) || []).length * 3;
  const a = new TextDecoder('windows-1251').decode(buf);
  const b = new TextDecoder('ibm866').decode(buf);
  return score(b) > score(a) ? b : a;
}

function hexdump(buf) {
  const lines = [];
  for (let i = 0; i < buf.length; i += 16) {
    const row = buf.subarray(i, i + 16);
    const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
    const txt = [...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '·')).join('');
    lines.push(`${i.toString(16).padStart(6, '0')}  ${hex}  ${txt}`);
  }
  return lines.join('\n');
}

async function jobFile(id) {
  const file = await engine.call('jobs.path', { jobId: id });
  if (!file || !fs.existsSync(file)) throw new Error('Файл задания не найден');
  return file;
}

async function jobPreview(id) {
  const job = await engine.call('jobs.get', { jobId: id });
  const file = await jobFile(id);
  if (job.format === 'pdf') return { kind: 'pdf', url: pathToFileURL(file).href + '#toolbar=0&view=FitH' };
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(Math.min(fs.statSync(file).size, 96 * 1024));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  if (job.format === 'text') return { kind: 'text', text: decodeText(buf) };
  if (job.format === 'ps') return { kind: 'code', text: buf.toString('latin1').slice(0, 40000) };
  return { kind: 'hex', text: hexdump(buf.subarray(0, 4096)) };
}

function registerIpc() {
  handle('sim:get', async () => ({
    ...(await engine.call('get')),
    printer,
    jobsDir,
    version: app.getVersion(),
    engineVersion: engine.version,
    platformOk: process.platform === 'win32',
  }));
  handle('sim:action', (name, arg) => engine.call('action', { name, arg }));
  handle('sim:settings', async (patch) => {
    const before = snap && snap.settings.port;
    const r = await engine.call('settings', { patch });
    // the Windows queue must follow the emulator's port
    if (patch.port && Number(patch.port) !== before && printer.installed) {
      winprinter.setPort(setupDir(), Number(patch.port)).then(checkPrinter, (e) => log.warn('Port change:', e.message));
    }
    return r;
  });
  handle('jobs:preview', (id) => jobPreview(id));
  handle('jobs:open', async (id) => {
    const r = await shell.openPath(await jobFile(id));
    if (r) throw new Error(r);
  });
  handle('jobs:reveal', async (id) => shell.showItemInFolder(await jobFile(id)));
  handle('jobs:delete', (id) => engine.call('jobs.delete', { jobId: id }));
  handle('jobs:clear', () => engine.call('jobs.clear'));
  handle('jobs:folder', () => shell.openPath(jobsDir));
  handle('printer:status', () => checkPrinter());
  handle('printer:install', async () => {
    const r = await winprinter.install(setupDir(), (snap && snap.settings.port) || 9200);
    log.info('Printer install:', r);
    await checkPrinter();
    return r;
  });
  handle('printer:remove', async () => {
    const r = await winprinter.remove(setupDir());
    log.info('Printer remove:', r);
    await checkPrinter();
    return r;
  });
  handle('printer:testPage', () => winprinter.testPage());
  handle('printer:openSettings', () => shell.openExternal('ms-settings:printers'));
  handle('app:openLog', () => shell.openPath(log.path() || app.getPath('userData')));
  handle('app:openUrl', (url) => {
    if (!/^https?:\/\//.test(url)) throw new Error('Недопустимый адрес');
    return shell.openExternal(url);
  });
  handle('ui:overlay', (color) => {
    if (!/^#[0-9a-f]{6}$/i.test(String(color))) throw new Error('bad color');
    if (win && !win.isDestroyed() && typeof win.setTitleBarOverlay === 'function') {
      try {
        win.setTitleBarOverlay({ color, symbolColor: OVERLAY.symbolColor });
      } catch {}
    }
    return true;
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 1020,
    minHeight: 640,
    show: false,
    title: 'PrintSim',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: OVERLAY.color,
    titleBarStyle: 'hidden',
    titleBarOverlay: OVERLAY,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true, // built-in PDF viewer for previews
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  const hidden = process.argv.includes('--hidden');
  win.once('ready-to-show', () => !hidden && win.show());
  setTimeout(() => !hidden && win && !win.isDestroyed() && !win.isVisible() && win.show(), 3000);
  win.webContents.on('did-finish-load', () => {
    setTimeout(async () => {
      if (!win || win.isDestroyed()) return;
      let ready = false;
      try {
        ready = await win.webContents.executeJavaScript("document.documentElement.dataset.ready === '1'");
      } catch {}
      if (!ready) {
        log.error('Renderer did not start');
        dialog.showErrorBox('PrintSim', 'Интерфейс программы не запустился.\n\nПодробности в журнале:\n' + (log.path() || ''));
      }
    }, 8000);
  });
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) log.warn('Renderer:', e.message);
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log.error('Renderer gone:', d.reason);
    if (d.reason !== 'clean-exit') setTimeout(() => win && !win.isDestroyed() && win.reload(), 500);
  });
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
      if (!app.trayHintShown && tray && process.platform === 'win32') {
        app.trayHintShown = true;
        try {
          tray.displayBalloon({ title: 'PrintSim работает в трее', content: 'Принтер продолжает принимать задания. Выход — правой кнопкой по значку.' });
        } catch {}
      }
    }
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

async function startEngine() {
  const tz = -new Date().getTimezoneOffset();
  engine = new EngineClient({ exe: engineExe(), args: ['--data', app.getPath('userData'), '--tz', String(tz)], log, name: 'printsim-engine' });
  engine.on('update', (s) => {
    snap = s;
    send('sim:update', s);
    refreshTray();
  });
  engine.on('done', (job) => {
    if (Notification.isSupported() && (!win || !win.isVisible() || !win.isFocused())) {
      try {
        new Notification({ title: 'PrintSim: напечатано', body: `${job.title} — ${job.pages} стр.`, silent: true }).show();
      } catch {}
    }
  });
  const hello = await engine.start();
  jobsDir = hello.jobsDir;
  snap = await engine.call('get');
  refreshTray();
}

app.whenReady().then(async () => {
  log.init(app.getPath('userData'), 'printsim.log');
  log.info(`PrintSim ${app.getVersion()} starting`);
  registerIpc();
  createWindow();
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')));
  tray.on('click', show);
  try {
    await startEngine();
  } catch (e) {
    log.error('Engine start:', e.message);
    dialog.showErrorBox('PrintSim', `Не удалось запустить движок принтера:\n${e.message}`);
  }
  checkPrinter();
});

app.on('before-quit', () => {
  quitting = true;
  if (engine) engine.stop();
});
app.on('window-all-closed', () => {});
