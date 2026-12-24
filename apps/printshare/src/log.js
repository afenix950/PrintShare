'use strict';
/** Tiny file logger: <userData>/printshare.log, rotated at 1 MB. */
const fs = require('fs');
const path = require('path');

let file = null;
const recent = [];

function init(dir, name = 'printshare.log') {
  try {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, name);
    if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.old');
  } catch {
    file = null;
  }
  return file;
}

function write(level, args) {
  const text = args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  const line = `${new Date().toISOString()} [${level}] ${text}`;
  recent.push(line);
  if (recent.length > 200) recent.shift();
  if (level === 'ERROR') console.error(line);
  if (!file) return;
  try {
    fs.appendFileSync(file, line + '\n');
  } catch {}
}

module.exports = {
  init,
  info: (...a) => write('INFO', a),
  warn: (...a) => write('WARN', a),
  error: (...a) => write('ERROR', a),
  recent: () => recent.slice(),
  path: () => file,
};
