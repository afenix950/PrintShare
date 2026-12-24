'use strict';
/**
 * Printer drivers: the ones bundled with PrintShare (drivers/<id>/driver.json),
 * drivers from any .INF the user picks, and USB devices that are plugged in without a driver.
 *
 * Installation path used everywhere:
 *   pnputil /add-driver <inf> /install   -> driver package goes into the Windows driver store
 *   Add-PrinterDriver -Name <model>      -> the printer driver becomes available to printers
 *   pnputil /scan-devices                -> a plugged-in USB printer picks the driver up
 *
 * The public build ships driver.json without the vendor files (their licence forbids redistribution):
 * such an entry is shown with a download link instead of an install button.
 */
const fs = require('fs');
const path = require('path');
const ps = require('./ps');
const { q, arr } = ps;

// pnputil: 0 ok, 259 nothing to update (device absent), 3010 ok but reboot recommended
const PNP_OK = [0, 259, 3010];

let driversRoot = path.join(__dirname, '..', 'drivers');
function setRoot(dir) {
  driversRoot = dir;
}
function root() {
  return driversRoot;
}

function bundled() {
  const list = [];
  if (!fs.existsSync(driversRoot)) return list;
  for (const id of fs.readdirSync(driversRoot)) {
    const file = path.join(driversRoot, id, 'driver.json');
    if (!fs.existsSync(file)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      const dir = path.join(driversRoot, id);
      const abs = (p) => (p ? path.join(dir, p) : null);
      list.push({
        ...d,
        id: d.id || id,
        dir,
        printerInf: abs(d.printerInf),
        scannerInf: abs(d.scannerInf),
        setup: abs(d.setup),
        license: abs(d.license),
        complete: !!(d.printerInf && fs.existsSync(abs(d.printerInf))),
      });
    } catch {}
  }
  return list;
}

function findBundled(id) {
  const d = bundled().find((x) => x.id === id);
  if (!d) throw new Error('Встроенный драйвер не найден: ' + id);
  if (!d.complete) {
    throw new Error(`Файлы драйвера «${d.title}» не входят в эту сборку. Скачайте драйвер с сайта производителя и установите его из файла .INF`);
  }
  return d;
}

/** Bundled driver suitable for a printer driver / model name (e.g. what a remote PC announces). */
function matchBundled(nameOrDriver) {
  const s = String(nameOrDriver || '').toLowerCase();
  if (!s) return null;
  return (
    bundled().find(
      (d) =>
        d.complete &&
        (s === String(d.printerDriverName).toLowerCase() || (d.match && s.includes(String(d.match).toLowerCase())))
    ) || null
  );
}

// ------------------------------------------------------------------ INF parsing

function decodeInf(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.subarray(2));
    sw.swap16();
    return sw.toString('utf16le');
  }
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  const u = buf.toString('utf8');
  return u.includes('\uFFFD') ? buf.toString('latin1') : u;
}

function stripComment(line) {
  let out = '';
  let inq = false;
  for (const ch of line) {
    if (ch === '"') inq = !inq;
    if (ch === ';' && !inq) break;
    out += ch;
  }
  return out.trim();
}

/** Reads an INF: device class and the model names it installs (with %string% tokens resolved). */
function parseInf(text) {
  const sections = new Map();
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = stripComment(raw);
    if (!line) continue;
    const m = line.match(/^\[(.+)\]$/);
    if (m) {
      cur = m[1].trim().toLowerCase();
      if (!sections.has(cur)) sections.set(cur, []);
      continue;
    }
    if (cur) sections.get(cur).push(line);
  }
  const strings = {};
  for (const [name, lines] of sections) {
    if (name !== 'strings' && !name.startsWith('strings.')) continue;
    for (const l of lines) {
      const m = l.match(/^([^=]+?)\s*=\s*(.*)$/);
      if (m && !(m[1].toLowerCase() in strings)) strings[m[1].toLowerCase()] = m[2].replace(/^"(.*)"$/, '$1');
    }
  }
  const resolve = (v) =>
    String(v || '')
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .replace(/%([^%]+)%/g, (all, k) => (k.toLowerCase() in strings ? strings[k.toLowerCase()] : all))
      .replace(/^"(.*)"$/, '$1');

  const version = {};
  for (const l of sections.get('version') || []) {
    const m = l.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (m) version[m[1].trim().toLowerCase()] = resolve(m[2]);
  }
  const models = new Map();
  for (const l of sections.get('manufacturer') || []) {
    const m = l.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (!m) continue;
    const [base, ...decorations] = m[2].split(',').map((x) => x.trim());
    const names = [base, ...decorations.map((d) => `${base}.${d}`)].map((x) => resolve(x).toLowerCase());
    for (const sec of names) {
      for (const ml of sections.get(sec) || []) {
        const mm = ml.match(/^([^=]+?)\s*=\s*([^,]+)(?:,(.*))?$/);
        if (!mm) continue;
        const name = resolve(mm[1]);
        const ids = (mm[3] || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (!name) continue;
        const prev = models.get(name) || { name, hardwareIds: [] };
        for (const id of ids) if (!prev.hardwareIds.includes(id)) prev.hardwareIds.push(id);
        models.set(name, prev);
      }
    }
  }
  return {
    class: (version.class || '').trim(),
    provider: version.provider || '',
    driverVer: version.driverver || '',
    models: [...models.values()],
  };
}

function inspectInf(file) {
  if (!file || !fs.existsSync(file)) throw new Error('Файл не найден: ' + file);
  if (!/\.inf$/i.test(file)) throw new Error('Нужен файл драйвера с расширением .inf');
  const info = parseInf(decodeInf(fs.readFileSync(file)));
  const cats = fs.readdirSync(path.dirname(file)).filter((f) => /\.cat$/i.test(f));
  return { ...info, file, signedCatalog: cats.length > 0 };
}

// ------------------------------------------------------------------ Windows side

async function installedDrivers() {
  const data = await ps.json(`
$used = @{}
Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { $used[[string]$_.DriverName] = 1 + [int]$used[[string]$_.DriverName] }
$d = @(Get-PrinterDriver -ErrorAction SilentlyContinue | ForEach-Object {
  [pscustomobject]@{
    name         = [string]$_.Name
    manufacturer = [string]$_.Manufacturer
    version      = $(if ($_.DriverVersion) { $v = [uint64]$_.DriverVersion; '{0}.{1}.{2}.{3}' -f (($v -shr 48) -band 0xffff), (($v -shr 32) -band 0xffff), (($v -shr 16) -band 0xffff), ($v -band 0xffff) } else { '' })
    environment  = [string]$_.PrinterEnvironment
    usedBy       = [int]$used[[string]$_.Name]
  }
})
ConvertTo-Json -Compress -Depth 3 -InputObject $d`);
  return arr(data).sort((a, b) => a.name.localeCompare(b.name));
}

/** USB devices Windows sees but could not install (no driver), printers first. */
async function devicesWithoutDriver() {
  const data = await ps.json(`
$d = @(Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object {
  $_.ConfigManagerErrorCode -ne 0 -and ([string]$_.PNPDeviceID -like 'USB*')
} | ForEach-Object {
  [pscustomobject]@{
    name = [string]$_.Name
    id   = [string]$_.PNPDeviceID
    code = [int]$_.ConfigManagerErrorCode
    hw   = @($_.HardwareID | ForEach-Object { [string]$_ })
  }
})
ConvertTo-Json -Compress -Depth 4 -InputObject $d`);
  const list = arr(data).map((d) => ({ ...d, hw: arr(d.hw) }));
  const drivers = bundled();
  return list
    .map((d) => {
      const ids = [d.id, ...d.hw].map((x) => String(x).toLowerCase());
      const match = drivers.find(
        (b) =>
          b.complete &&
          ((b.hardwareIds || []).some((h) => ids.some((i) => i.includes(String(h).toLowerCase()))) ||
            (b.match && String(d.name).toLowerCase().includes(String(b.match).toLowerCase())))
      );
      const printerLike = /^usbprint\\/i.test(d.id) || /print|принтер|mf\d|lbp|laserjet|pixma|epson|xerox|kyocera|brother/i.test(d.name);
      return { ...d, printer: printerLike || !!match, bundled: match ? { id: match.id, title: match.title } : null };
    })
    .filter((d) => d.printer)
    .sort((a, b) => Number(!!b.bundled) - Number(!!a.bundled));
}

function pnputilScript(inf) {
  return `
$pnp = Join-Path $env:SystemRoot 'System32\\pnputil.exe'
$out = & $pnp /add-driver ${q(inf)} /install 2>&1 | Out-String
$code = $LASTEXITCODE
if (@(${PNP_OK.join(',')}) -notcontains $code) {
  $tail = (($out.Trim() -split "\`n") | Select-Object -Last 3) -join ' '
  throw ('pnputil вернул код ' + $code + ': ' + $tail)
}
$code`;
}

/** Make a printer driver from the driver store available; falls back to printui for old INFs. */
function addPrinterDriverScript(model, inf) {
  return `
$name = ${q(model)}
if (-not (Get-PrinterDriver -Name $name -ErrorAction SilentlyContinue)) {
  try { Add-PrinterDriver -Name $name -ErrorAction Stop }
  catch {
    $err = $_.Exception.Message
    $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\rundll32.exe') -ArgumentList @('printui.dll,PrintUIEntry', '/ia', '/m', ('"' + $name + '"'), '/f', ('"' + ${q(inf)} + '"'), '/q') -Wait -PassThru -WindowStyle Hidden
    if (-not (Get-PrinterDriver -Name $name -ErrorAction SilentlyContinue)) { throw ('Windows не добавила драйвер «' + $name + '»: ' + $err) }
  }
}
'ok'`;
}

const RESCAN = `try { & (Join-Path $env:SystemRoot 'System32\\pnputil.exe') /scan-devices | Out-Null } catch {}`;

async function installInf(inf, models, { rescan = true } = {}) {
  const info = inspectInf(inf);
  if (info.class && !/^printer$/i.test(info.class)) {
    // scanners, fax and others are only staged
    await ps.run(pnputilScript(inf), { timeout: 5 * 60 * 1000 });
    if (rescan) await ps.run(RESCAN, { timeout: 120000 }).catch(() => {});
    return { staged: true, added: [] };
  }
  const want = (models && models.length ? models : info.models.map((m) => m.name)).slice(0, 20);
  if (!want.length) throw new Error('В INF-файле не найдено ни одной модели принтера');
  await ps.run(pnputilScript(inf), { timeout: 5 * 60 * 1000 });
  const added = [];
  for (const m of want) {
    await ps.run(addPrinterDriverScript(m, inf), { timeout: 5 * 60 * 1000 });
    added.push(m);
  }
  if (rescan) await ps.run(RESCAN, { timeout: 120000 }).catch(() => {});
  return { staged: false, added };
}

async function installBundled(id, { scanner = true } = {}) {
  const d = findBundled(id);
  const res = await installInf(d.printerInf, [d.printerDriverName], { rescan: !scanner });
  let scannerOk = null;
  if (scanner && d.scannerInf && fs.existsSync(d.scannerInf)) {
    try {
      await installInf(d.scannerInf, null, { rescan: true });
      scannerOk = true;
    } catch (e) {
      scannerOk = e.message;
    }
  }
  return { driver: d.printerDriverName, added: res.added, scanner: scannerOk };
}

async function bundledStatus() {
  const list = bundled();
  if (!list.length) return [];
  let names = [];
  try {
    names = (await installedDrivers()).map((x) => x.name.toLowerCase());
  } catch {}
  return list.map((d) => ({
    id: d.id,
    title: d.title,
    vendor: d.vendor,
    version: d.version,
    printerDriverName: d.printerDriverName,
    note: d.note,
    missingNote: d.missingNote || '',
    downloadUrl: d.downloadUrl || '',
    complete: d.complete,
    hasSetup: !!(d.setup && fs.existsSync(d.setup)),
    hasScanner: !!(d.scannerInf && fs.existsSync(d.scannerInf)),
    installed: names.includes(String(d.printerDriverName).toLowerCase()),
  }));
}

async function removeDriver(name) {
  await ps.run(`
$n = ${q(name)}
$users = @(Get-Printer -ErrorAction SilentlyContinue | Where-Object { $_.DriverName -eq $n } | ForEach-Object { $_.Name })
if ($users.Count) { throw ('Драйвер используется принтерами: ' + ($users -join ', ') + '. Сначала удалите их.') }
Remove-PrinterDriver -Name $n -ErrorAction Stop`);
}

module.exports = {
  setRoot,
  root,
  bundled,
  findBundled,
  matchBundled,
  parseInf,
  decodeInf,
  inspectInf,
  installedDrivers,
  devicesWithoutDriver,
  installInf,
  installBundled,
  bundledStatus,
  removeDriver,
};
