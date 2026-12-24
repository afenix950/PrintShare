'use strict';
/** Settings (config.json) and job history (jobs.json) in the app's userData folder. */
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  raw: {}, // printerName -> { enabled, port }
  web: { enabled: true, port: 8631, pin: '', printers: [], maxMb: 50 },
  discovery: true,
  onlyLan: true,
  notifications: true,
  firewallSignature: '',
};

function isObj(x) {
  return x && typeof x === 'object' && !Array.isArray(x);
}

function merge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

class Config {
  constructor(dir) {
    this.file = path.join(dir, 'config.json');
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.data = merge(DEFAULTS, saved);
  }
  get() {
    return this.data;
  }
  update(patch) {
    this.data = merge(this.data, patch);
    writeAtomic(this.file, JSON.stringify(this.data, null, 2));
    return this.data;
  }
  /** Replace a whole sub-key (for maps where removed keys must disappear). */
  set(key, value) {
    this.data = { ...this.data, [key]: value };
    writeAtomic(this.file, JSON.stringify(this.data, null, 2));
    return this.data;
  }
}

class JobLog {
  constructor(dir, limit = 500) {
    this.file = path.join(dir, 'jobs.json');
    this.limit = limit;
    this.items = [];
    this.timer = null;
    try {
      this.items = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(this.items)) this.items = [];
    } catch {}
  }
  /** Insert or update by id; returns the stored entry. */
  add(entry) {
    const e = { time: new Date().toISOString(), ...entry };
    if (!e.id) e.id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const i = this.items.findIndex((x) => x.id === e.id);
    if (i >= 0) this.items[i] = { ...this.items[i], ...e, time: this.items[i].time };
    else this.items.unshift(e);
    if (this.items.length > this.limit) this.items.length = this.limit;
    this._save();
    return i >= 0 ? this.items[i] : e;
  }
  list() {
    return this.items;
  }
  clear() {
    this.items = [];
    this._save();
  }
  _save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try {
        writeAtomic(this.file, JSON.stringify(this.items));
      } catch {}
    }, 500);
  }
  flush() {
    clearTimeout(this.timer);
    try {
      writeAtomic(this.file, JSON.stringify(this.items));
    } catch {}
  }
}

module.exports = { Config, JobLog, DEFAULTS, merge };
