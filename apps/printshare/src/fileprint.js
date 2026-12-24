'use strict';
/**
 * What the window still does for printing:
 *   - finds SumatraPDF (bundled in the pdf-to-printer package) and tells the engine where it is
 *   - prints plain text on the engine's request: Chromium lays the page out in any language
 * PDF, images, Office files and RAW jobs are printed by the Rust engine.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

let sumatraCache;

function findInDir(dir, depth) {
  if (depth < 0 || !fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (/^SumatraPDF.*\.exe$/i.test(name)) return full;
    try {
      if (fs.statSync(full).isDirectory()) {
        const hit = findInDir(full, depth - 1);
        if (hit) return hit;
      }
    } catch {}
  }
  return null;
}

function findSumatra() {
  if (sumatraCache !== undefined) return sumatraCache;
  const candidates = [];
  try {
    candidates.push(path.dirname(require.resolve('pdf-to-printer')));
  } catch {}
  candidates.push(path.join(__dirname, '..', 'node_modules', 'pdf-to-printer', 'dist'));
  let found = null;
  for (const c of candidates) {
    const dir = c.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    found = findInDir(dir, 2);
    if (found) break;
  }
  if (!found) {
    const local = process.env.LOCALAPPDATA || '';
    for (const p of [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'SumatraPDF', 'SumatraPDF.exe'),
      path.join(local, 'SumatraPDF', 'SumatraPDF.exe'),
    ]) {
      if (fs.existsSync(p)) {
        found = p;
        break;
      }
    }
  }
  sumatraCache = found;
  return found;
}

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** Print a text file through a hidden Chromium window (called by the engine). */
async function printText(file, printer, copies = 1) {
  // Electron is required lazily so the module stays testable outside Electron.
  const { BrowserWindow } = require('electron');
  const text = decodeText(fs.readFileSync(file));
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 12mm; }
    body { margin: 0; font: 10pt Consolas, "Courier New", monospace; color: #000; }
    pre { white-space: pre-wrap; word-wrap: break-word; margin: 0; font: inherit; }
  </style></head><body><pre>${escapeHtml(text)}</pre></body></html>`;
  const tmp = path.join(os.tmpdir(), 'PrintShare', `text-${Date.now()}.html`);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, html, 'utf8');
  const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  try {
    await win.loadFile(tmp);
    await new Promise((resolve, reject) => {
      win.webContents.print(
        { silent: true, deviceName: printer, copies: Math.min(50, Math.max(1, copies | 0)), printBackground: false },
        (ok, reason) => (ok ? resolve() : reject(new Error('Ошибка печати: ' + (reason || 'неизвестно'))))
      );
    });
  } finally {
    win.destroy();
    fs.unlink(tmp, () => {});
  }
}

module.exports = { findSumatra, decodeText, printText };
