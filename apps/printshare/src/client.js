'use strict';
/** Connecting this PC to printers shared by other computers. */
const ps = require('./ps');
const { q, arr } = ps;

/** Windows "point and print" connection: \\HOST\Share */
async function connectShared(unc) {
  const path = String(unc || '').trim().replace(/\//g, '\\');
  if (!/^\\\\[^\\]+\\[^\\]+$/.test(path)) throw new Error('Путь должен быть вида \\\\КОМПЬЮТЕР\\Принтер');
  await ps.run(`Add-Printer -ConnectionName ${q(path)}`, { timeout: 5 * 60 * 1000 });
  return path;
}

/** Standard TCP/IP RAW port + local driver (PrintShare RAW server, JetDirect, network printers). */
async function connectRaw({ host, port, name, driver }) {
  const h = String(host || '').trim();
  const p = Number(port) || 9100;
  if (!/^[A-Za-z0-9.\-:]+$/.test(h)) throw new Error('Некорректный адрес');
  if (!name || !driver) throw new Error('Укажите имя и драйвер');
  const portName = `PS_${h}_${p}`;
  await ps.run(`
if (Get-Printer -Name ${q(name)} -ErrorAction SilentlyContinue) { throw 'Принтер с таким именем уже существует' }
if (-not (Get-PrinterPort -Name ${q(portName)} -ErrorAction SilentlyContinue)) {
  Add-PrinterPort -Name ${q(portName)} -PrinterHostAddress ${q(h)} -PortNumber ${p}
}
try {
  $tp = Get-CimInstance Win32_TCPIPPrinterPort | Where-Object { $_.Name -eq ${q(portName)} }
  if ($tp -and $tp.SNMPEnabled) { Set-CimInstance -InputObject $tp -Property @{ SNMPEnabled = $false } }
} catch {}
Add-Printer -Name ${q(name)} -DriverName ${q(driver)} -PortName ${q(portName)}`, { timeout: 5 * 60 * 1000 });
}

async function drivers() {
  const data = await ps.json(`
$d = @(Get-PrinterDriver | ForEach-Object { [string]$_.Name } | Sort-Object -Unique)
ConvertTo-Json -Compress -InputObject $d`);
  return arr(data);
}

async function removePrinter(name) {
  await ps.run(`Remove-Printer -Name ${q(name)}`);
}

module.exports = { connectShared, connectRaw, drivers, removePrinter };
