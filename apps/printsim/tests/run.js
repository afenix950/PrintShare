'use strict';
/**
 * PrintSim window-side test: the real printsim-engine through the JSON protocol.
 * Build the engine first: cd ../../engine && cargo build -p printsim-engine
 */
const assert = require('assert');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EngineClient } = require('../src/engine');

const root = path.join(__dirname, '..', '..', '..', 'engine', 'target');
const exe = ['debug', 'release'].map((d) => path.join(root, d, process.platform === 'win32' ? 'printsim-engine.exe' : 'printsim-engine')).find((p) => fs.existsSync(p));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

(async () => {
  if (!exe) {
    console.log('движок не собран — пропуск (cargo build -p printsim-engine)');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printsim-test-'));
  const eng = new EngineClient({ exe, args: ['--data', dir, '--tz', '300'] });
  const updates = [];
  eng.on('update', (s) => updates.push(s));
  const done = [];
  eng.on('done', (j) => done.push(j));
  const hello = await eng.start();
  assert.ok(hello.jobsDir.startsWith(dir));
  const port = await freePort();
  await eng.call('settings', { patch: { port, ppm: 120 } });
  await wait(300);
  let s = await eng.call('get');
  assert.strictEqual(s.listening, true);
  assert.strictEqual(s.status, 'ready');

  // a text job from "Windows"
  await new Promise((ok) => {
    const c = net.connect(port, '127.0.0.1', () => c.end('Привет, PrintSim!\r\nВторая строка\f'));
    c.on('close', ok);
  });
  for (let i = 0; i < 100 && !done.length; i++) await wait(50);
  assert.strictEqual(done.length, 1, 'job printed');
  s = await eng.call('get');
  assert.strictEqual(s.jobs[0].format, 'text');
  assert.strictEqual(s.jobs[0].status, 'done');
  const file = await eng.call('jobs.path', { jobId: s.jobs[0].id });
  assert.ok(fs.readFileSync(file, 'utf8').includes('Привет'));
  assert.ok(updates.length > 0, 'updates streamed');

  // faults
  await eng.call('action', { name: 'emptyToner' });
  assert.strictEqual((await eng.call('get')).status, 'notoner');
  await eng.call('action', { name: 'toner' });
  await eng.call('action', { name: 'jam', arg: true });
  assert.strictEqual((await eng.call('get')).status, 'jam');
  await eng.call('action', { name: 'jam', arg: false });
  await eng.call('action', { name: 'testPage' });
  for (let i = 0; i < 100 && done.length < 2; i++) await wait(50);
  assert.strictEqual(done.length, 2, 'test page');
  await assert.rejects(eng.call('action', { name: 'explode' }), /Неизвестное действие/);

  await eng.call('jobs.clear');
  assert.strictEqual((await eng.call('get')).jobs.length, 0);
  await eng.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('✓ PrintSim engine protocol: RAW text job, faults, test page, clear');
})().catch((e) => {
  console.error('✗ FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
