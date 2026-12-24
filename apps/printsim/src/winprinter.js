'use strict';
/**
 * The Windows side of PrintSim: the "PrintSim Virtual Printer" queue on a built-in Microsoft driver
 * and a Standard TCP/IP RAW port 127.0.0.1:<port>. Installation needs administrator rights,
 * so the setup scripts are started elevated (one UAC prompt).
 */
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const PRINTER = 'PrintSim Virtual Printer';

function powershellExe() {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  const p = path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(p) ? p : 'powershell.exe';
}

function ps(script, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const full = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`;
    const enc = Buffer.from(full, 'utf16le').toString('base64');
    execFile(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' ')));
      resolve(stdout.trim());
    });
  });
}

async function status() {
  const out = await ps(`
$p = Get-Printer -Name '${PRINTER}' -ErrorAction SilentlyContinue
if (-not $p) { '{"installed":false}'; exit }
$port = Get-PrinterPort -Name $p.PortName -ErrorAction SilentlyContinue
[pscustomobject]@{ installed = $true; name = $p.Name; driver = $p.DriverName; port = $p.PortName;
  host = $port.PrinterHostAddress; portNumber = $port.PortNumber; status = [string]$p.PrinterStatus;
  jobs = @(Get-PrintJob -PrinterName $p.Name -ErrorAction SilentlyContinue).Count } | ConvertTo-Json -Compress`);
  return JSON.parse(out || '{"installed":false}');
}

/** Runs a setup script elevated and waits for it; the script writes its result to a temp file. */
function runElevated(script, args) {
  const result = path.join(require('os').tmpdir(), `printsim-${Date.now()}.txt`);
  const argList = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `"${script}"`, ...args, '-ResultFile', `"${result}"`].map((a) => `'${a.replace(/'/g, "''")}'`).join(',');
  return ps(
    `$p = Start-Process -FilePath '${powershellExe()}' -ArgumentList ${argList} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; $p.ExitCode`,
    5 * 60 * 1000
  ).then(
    (code) => {
      let text = '';
      try {
        text = fs.readFileSync(result, 'utf8').replace(/^\uFEFF/, '').trim();
        fs.unlinkSync(result);
      } catch {}
      if (String(code).trim() !== '0') throw new Error(text || `Код завершения ${code}`);
      return text;
    },
    (e) => {
      if (/canceled|отмен/i.test(e.message)) throw new Error('Запрос прав администратора отклонён');
      throw e;
    }
  );
}

function install(setupDir, port) {
  return runElevated(path.join(setupDir, 'install-printer.ps1'), ['-Port', String(port || 9200)]);
}

function remove(setupDir) {
  return runElevated(path.join(setupDir, 'remove-printer.ps1'), []);
}

function testPage() {
  return ps(`$p = Get-CimInstance Win32_Printer -Filter "Name='${PRINTER}'"; if (-not $p) { throw 'Принтер не установлен' }; $r = Invoke-CimMethod -InputObject $p -MethodName PrintTestPage; if ($r.ReturnValue -ne 0) { throw "Ошибка $($r.ReturnValue)" }`);
}

/** Changes the TCP port of the Windows queue (after the port is changed in the emulator). */
function setPort(setupDir, port) {
  return install(setupDir, port);
}

module.exports = { PRINTER, status, install, remove, testPage, setPort, powershellExe };
