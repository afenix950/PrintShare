'use strict';
/**
 * Client for the Rust engine process (printshare-engine.exe / printsim-engine.exe).
 *
 * Protocol: JSON lines over the child's stdin/stdout (see engine/crates/ipc).
 *   call(cmd, args)      -> {"id", "cmd", ...args}      answered with {"id", ok, data|error}
 *   'event' emits         <- {"event": name, "data"}
 *   host calls            <- {"req", "call", "args"}    answered with {"reply", ok, data|error}
 *
 * If the engine exits unexpectedly it is restarted (1 s, 2 s, 5 s, then every 10 s)
 * and 'restarted' is emitted so the caller can send its configuration again.
 */
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');

class EngineClient extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.exe      path to the engine binary
   * @param {string[]} [o.args] command line arguments
   * @param {object} [o.log]    logger with info/warn/error
   * @param {Record<string,(args:any)=>Promise<any>>} [o.hostCalls] what the engine may ask the window to do
   * @param {string} [o.name]   name for log lines
   */
  constructor({ exe, args = [], log, hostCalls = {}, name = 'engine' }) {
    super();
    this.exe = exe;
    this.args = args;
    this.log = log || { info() {}, warn() {}, error() {} };
    this.hostCalls = hostCalls;
    this.name = name;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.stopping = false;
    this.restarts = 0;
    this.version = null;
    this.lastError = null;
  }

  get running() {
    return !!this.child;
  }

  async start() {
    this.stopping = false;
    if (!fs.existsSync(this.exe)) {
      this.lastError = `Не найден движок: ${this.exe}`;
      throw new Error(this.lastError);
    }
    const child = spawn(this.exe, this.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this._onLine(line);
      }
    });
    let errTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-2000);
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      this.lastError = `Движок не запустился: ${e.message}`;
      this.log.error(`[${this.name}]`, this.lastError);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      const err = new Error(this.stopping ? 'Движок остановлен' : `Движок завершился (код ${code ?? signal})`);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      if (this.stopping) return;
      this.lastError = `${err.message}${errTail ? ': ' + errTail.trim().split('\n').pop() : ''}`;
      this.log.error(`[${this.name}]`, this.lastError);
      this.emit('exit', this.lastError);
      const delay = [1000, 2000, 5000][this.restarts] || 10000;
      this.restarts++;
      setTimeout(() => {
        if (this.stopping || this.child) return;
        this.start()
          .then(() => this.emit('restarted'))
          .catch((e) => this.log.error(`[${this.name}] restart:`, e.message));
      }, delay);
    });
    const hello = await this.call('hello', {}, 15000);
    this.version = hello && hello.version;
    this.restarts = 0;
    this.lastError = null;
    this.log.info(`[${this.name}] ${this.exe} v${this.version} pid ${hello && hello.pid}`);
    return hello;
  }

  _write(obj) {
    if (!this.child) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log.warn(`[${this.name}] bad line:`, line.slice(0, 200));
      return;
    }
    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || 'Ошибка движка'));
      return;
    }
    if (msg.event) {
      if (msg.event === 'log') {
        const d = msg.data || {};
        const fn = d.level === 'error' ? 'error' : d.level === 'warn' ? 'warn' : 'info';
        this.log[fn](`[${this.name}]`, d.message);
      }
      this.emit('event', msg.event, msg.data);
      this.emit(msg.event, msg.data);
      return;
    }
    if (msg.req !== undefined && msg.call) {
      const fn = this.hostCalls[msg.call];
      const reply = (ok, data, error) => this._write({ reply: msg.req, ok, data, error });
      if (!fn) return reply(false, null, `Окно не умеет «${msg.call}»`);
      Promise.resolve()
        .then(() => fn(msg.args || {}))
        .then((data) => reply(true, data === undefined ? null : data))
        .catch((e) => reply(false, null, (e && e.message) || String(e)));
    }
  }

  call(cmd, args = {}, timeout = 60000) {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(new Error(this.lastError || 'Движок не запущен'));
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Движок не ответил на «${cmd}»`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      if (!this._write({ ...args, id, cmd })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Нет связи с движком'));
      }
    });
  }

  /** Ask the engine to exit; kill it if it does not within 1.5 s. */
  stop() {
    this.stopping = true;
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        resolve();
      }, 1500);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      this._write({ id: 0, cmd: 'shutdown' });
      try {
        child.stdin.end();
      } catch {}
    });
  }
}

module.exports = { EngineClient };
