'use strict';
/**
 * Windows sharing of a printer and the Windows test page (PowerShell PrintManagement / CIM).
 * Printer list, queues, pause/resume and RAW jobs are handled by the Rust engine (winspool).
 */
const ps = require('./ps');
const { q } = ps;

const FIND_CIM = (name) => `
$cim = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq ${q(name)} } | Select-Object -First 1
if (-not $cim) { throw 'Принтер не найден: ' + ${q(name)} }`;

function sanitizeShareName(name) {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|,;=\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || 'Printer';
}

async function share(name, shareName) {
  const sn = sanitizeShareName(shareName || name);
  await ps.run(`Set-Printer -Name ${q(name)} -Shared $true -ShareName ${q(sn)}`);
  return sn;
}

async function unshare(name) {
  await ps.run(`Set-Printer -Name ${q(name)} -Shared $false`);
}

async function cimMethod(name, method) {
  await ps.run(`${FIND_CIM(name)}
$r = Invoke-CimMethod -InputObject $cim -MethodName ${method}
if ($r.ReturnValue -ne 0) { throw ('Windows вернул код ошибки ' + $r.ReturnValue) }`);
}

const testPage = (name) => cimMethod(name, 'PrintTestPage');

module.exports = {
  share,
  unshare,
  sanitizeShareName,
  testPage,
};
