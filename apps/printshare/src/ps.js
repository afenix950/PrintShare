'use strict';
/**
 * PowerShell runner for the Windows settings PrintShare changes (sharing, firewall, drivers, network).
 * Printing, queues and the network services live in the Rust engine; this is only the admin side.
 *
 * Fast mode: a pool of persistent powershell.exe workers. Each worker connects back to a
 * private TCP socket on 127.0.0.1 (not stdin — Windows PowerShell 5.1 handles redirected
 * console input unreliably) and runs commands sent as base64 lines. Warm calls take ~50 ms.
 *
 * Safe mode: if a worker cannot start or connect, every call falls back to a fresh
 * powershell.exe -EncodedCommand process (1–2 s per call, but always works).
 */
const { spawn } = require('child_process');
const net = require('net');
const crypto = require('crypto');

const POOL_SIZE = 3;
const MARK = '@@PS@@';
const CONNECT_TIMEOUT_MS = 20000;
// PRINTSHARE_PS lets the test-suite run everything with pwsh on Linux/macOS
const EXE = process.env.PRINTSHARE_PS || windowsPowerShell();
const BASE_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function windowsPowerShell() {
  // absolute path: a broken PATH must not break the app
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = require('path').join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (require('fs').existsSync(full)) return full;
  } catch {}
  return 'powershell.exe';
}

let logger = { info() {}, warn() {}, error() {} };
function setLogger(l) {
  logger = l || logger;
}

/** Quote a value as a PowerShell single-quoted string literal. */
function q(value) {
  const s = value === undefined || value === null ? '' : String(value);
  // PowerShell treats typographic single quotes as quote characters too.
  return "'" + s.replace(/['\u2018\u2019\u201A\u201B]/g, (m) => m + m) + "'";
}

function cleanError(text) {
  if (!text) return '';
  let t = String(text).replace(/^\uFEFF/, '');
  if (t.includes('#< CLIXML')) {
    const parts = [...t.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => m[1]);
    t = parts.join('').replace(/_x000D__x000A_/g, '\n');
  }
  return t.trim().split(/\r?\n/).filter(Boolean).slice(0, 6).join('\n');
}

function bootScript(port, token) {
  return `
$ProgressPreference = 'SilentlyContinue'
$u8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::OutputEncoding = $u8 } catch {}
$client = New-Object System.Net.Sockets.TcpClient
$client.NoDelay = $true
$client.Connect('127.0.0.1', ${port})
$stream = $client.GetStream()
$reader = New-Object System.IO.StreamReader($stream, $u8)
$writer = New-Object System.IO.StreamWriter($stream, $u8)
$writer.AutoFlush = $true
$writer.WriteLine('HELLO ${token}')
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  $sp = $line.IndexOf(' ')
  if ($sp -lt 1) { continue }
  $id = $line.Substring(0, $sp)
  $ok = $true
  $out = ''
  try {
    $code = $u8.GetString([Convert]::FromBase64String($line.Substring($sp + 1)))
    $sb = [ScriptBlock]::Create($code)
    $out = (@(& $sb) | ForEach-Object { [string]$_ }) -join "\`n"
  } catch {
    $ok = $false
    $out = $_.Exception.Message
  }
  $res = ConvertTo-Json -Compress -InputObject @{ id = $id; ok = $ok; out = [string]$out }
  $writer.WriteLine('${MARK}' + [Convert]::ToBase64String($u8.GetBytes($res)))
}
$client.Close()
`;
}

// ------------------------------------------------------------------ one-shot (safe mode)

function runOnce(script, timeout) {
  return new Promise((resolve, reject) => {
    const full =
      "$ProgressPreference = 'SilentlyContinue'\n$ErrorActionPreference = 'Stop'\n" +
      '$__u8 = New-Object System.Text.UTF8Encoding $false\ntry { [Console]::OutputEncoding = $__u8 } catch {}\n' +
      `try {\n${script}\n} catch {\n  [Console]::Error.WriteLine($_.Exception.Message)\n  exit 1\n}\n`;
    const child = spawn(EXE, [...BASE_ARGS, '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')], {
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Windows не ответил вовремя (превышено время ожидания)'));
    }, timeout);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Не удалось запустить PowerShell: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.replace(/^\uFEFF/, '').trim());
      else reject(new Error(cleanError(err) || `PowerShell завершился с кодом ${code}`));
    });
  });
}

// ------------------------------------------------------------------ persistent workers (fast mode)

let seq = 0;

class Worker {
  constructor(pool) {
    this.pool = pool;
    this.job = null;
    this.dead = false;
    this.ready = false;
    this.sock = null;
    this.buf = '';
    this.token = crypto.randomBytes(12).toString('hex');
    this.readyPromise = new Promise((res, rej) => {
      this._ready = res;
      this._fail = rej;
    });
    this.connectTimer = setTimeout(() => this._die(new Error('PowerShell не подключился к PrintShare')), CONNECT_TIMEOUT_MS);
    const encoded = Buffer.from(bootScript(pool.port, this.token), 'utf16le').toString('base64');
    this.child = spawn(EXE, [...BASE_ARGS, '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.stderr = '';
    this.child.stdout.on('data', () => {});
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      if (this.stderr.length < 4000) this.stderr += d;
    });
    this.child.on('error', (e) => this._die(new Error(`Не удалось запустить PowerShell: ${e.message}`)));
    this.child.on('exit', (code) => this._die(new Error(`PowerShell завершился (код ${code}) ${cleanError(this.stderr)}`.trim())));
  }

  attach(sock) {
    clearTimeout(this.connectTimer);
    this.sock = sock;
    this.ready = true;
    sock.setEncoding('utf8');
    sock.on('data', (d) => this._onData(d));
    sock.on('error', () => {});
    sock.on('close', () => this._die(new Error('Связь с PowerShell прервалась')));
    this._ready();
  }

  get busy() {
    return !!this.job;
  }

  exec(script, timeout) {
    return new Promise((resolve, reject) => {
      const id = String(++seq);
      const body = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n" + script;
      const timer = setTimeout(() => {
        this.job = null;
        reject(new Error('Windows не ответил вовремя (превышено время ожидания)'));
        this.kill();
      }, timeout);
      this.job = { id, resolve, reject, timer };
      this.sock.write(`${id} ${Buffer.from(body, 'utf8').toString('base64')}\n`);
    });
  }

  _onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith(MARK) || !this.job) continue;
      let res;
      try {
        res = JSON.parse(Buffer.from(line.slice(MARK.length), 'base64').toString('utf8'));
      } catch {
        continue;
      }
      if (res.id !== this.job.id) continue;
      const job = this.job;
      this.job = null;
      clearTimeout(job.timer);
      if (res.ok) job.resolve(String(res.out || '').replace(/^\uFEFF/, '').trim());
      else job.reject(new Error(cleanError(res.out) || 'Ошибка PowerShell'));
      this.pool.next();
    }
  }

  _die(err) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.connectTimer);
    if (!this.ready) this._fail(err);
    if (this.job) {
      clearTimeout(this.job.timer);
      this.job.reject(err);
      this.job = null;
    }
    try {
      this.child.kill();
    } catch {}
    try {
      this.sock && this.sock.destroy();
    } catch {}
    this.pool.onDead(this, err);
  }

  kill() {
    this._die(new Error('PowerShell остановлен'));
  }
}

const pool = {
  mode: 'starting', // starting | fast | safe
  locked: false, // safe mode chosen by the user stays on
  server: null,
  port: 0,
  workers: [],
  queue: [],
  failures: 0,
  listening: null,

  listen() {
    if (this.listening) return this.listening;
    this.listening = new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        let first = '';
        const onData = (d) => {
          first += d.toString('utf8');
          const nl = first.indexOf('\n');
          if (nl < 0) {
            if (first.length > 200) sock.destroy();
            return;
          }
          sock.removeListener('data', onData);
          const token = first.slice(0, nl).trim().replace(/^HELLO /, '');
          const w = this.workers.find((x) => x.token === token && !x.ready && !x.dead);
          if (!w) return sock.destroy();
          w.attach(sock);
          const rest = first.slice(nl + 1);
          if (rest) w._onData(rest);
        };
        sock.on('data', onData);
        sock.on('error', () => {});
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        resolve();
      });
    });
    return this.listening;
  },

  onDead(worker, err) {
    this.workers = this.workers.filter((x) => x !== worker);
    if (!worker.ready) {
      this.failures++;
      logger.warn('PowerShell worker failed to start:', err.message);
      if (this.failures >= 2 && this.mode !== 'fast') {
        this.mode = 'safe';
        logger.warn('Switching to safe PowerShell mode (one process per command)');
      }
    }
    setImmediate(() => this.next());
  },

  spawnWorker() {
    const w = new Worker(this);
    this.workers.push(w);
    w.readyPromise.then(
      () => {
        if (this.locked) return w.kill();
        if (this.mode !== 'fast') logger.info('PowerShell fast mode ready');
        this.mode = 'fast';
        this.failures = 0;
        this.next();
      },
      () => {}
    );
    return w;
  },

  next() {
    // until a persistent worker has connected, commands run as one-off processes,
    // so nothing ever waits for the fast mode to come up
    if (this.mode === 'starting' && this.failures < 2 && !this.workers.some((x) => !x.dead)) this.spawnWorker();
    while (this.queue.length) {
      if (this.mode !== 'fast') {
        const t = this.queue.shift();
        runOnce(t.script, t.timeout).then(t.resolve, t.reject);
        continue;
      }
      const alive = this.workers.filter((x) => !x.dead);
      const free = alive.find((x) => x.ready && !x.busy);
      if (free) {
        const t = this.queue.shift();
        free.exec(t.script, t.timeout).then(t.resolve, t.reject);
        continue;
      }
      if (alive.length < POOL_SIZE) this.spawnWorker();
      return;
    }
  },

  async run(script, timeout) {
    if (this.mode !== 'safe') {
      try {
        await this.listen();
      } catch (e) {
        logger.warn('Local socket for PowerShell failed:', e.message);
        this.mode = 'safe';
      }
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ script, timeout, resolve, reject });
      this.next();
    });
  },

  shutdown() {
    for (const w of this.workers) w.kill();
    this.workers = [];
    if (this.server) this.server.close();
  },
};

function run(script, { timeout = 120000 } = {}) {
  if (process.platform !== 'win32' && !process.env.PRINTSHARE_PS) {
    return Promise.reject(new Error('Эта функция работает только в Windows'));
  }
  return pool.run(script, timeout).catch((e) => {
    logger.error('PowerShell:', e.message);
    throw e;
  });
}

/** Start workers in the background so the first click is already fast. */
function warmUp() {
  if (process.platform !== 'win32' && !process.env.PRINTSHARE_PS) return;
  run('$null', { timeout: 30000 }).catch(() => {});
}

async function json(script, opts) {
  const out = await run(script, opts);
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    throw new Error('Некорректный ответ PowerShell: ' + out.slice(0, 200));
  }
}

/** Normalize PowerShell JSON (single object / null / array) to an array. */
function arr(x) {
  if (x === undefined || x === null) return [];
  return (Array.isArray(x) ? x : [x]).filter((v) => v !== null && v !== undefined);
}

/** Self-test for the diagnostics screen. */
async function diagnose() {
  const t = Date.now();
  const out = await run('$PSVersionTable.PSVersion.ToString() + "|" + [Environment]::OSVersion.VersionString', { timeout: 30000 });
  const [psVersion, os] = out.split('|');
  return { mode: pool.mode, ms: Date.now() - t, psVersion, os };
}

function forceSafeMode(on = true) {
  pool.locked = !!on;
  pool.mode = on ? 'safe' : 'starting';
  pool.failures = 0;
  if (on) for (const w of pool.workers) w.kill();
}

module.exports = {
  run,
  json,
  q,
  arr,
  cleanError,
  warmUp,
  diagnose,
  setLogger,
  forceSafeMode,
  mode: () => pool.mode,
  shutdown: () => pool.shutdown(),
  runOnce,
  bootScript,
};
