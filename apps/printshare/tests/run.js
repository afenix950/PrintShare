'use strict';
/**
 * Window-side tests (no Windows needed): engine protocol with the real engine binary,
 * settings, INF parsing, automatic setup logic, PowerShell pool (when PRINTSHARE_PS points at pwsh).
 * Run: npm test   (build the engine first: cd ../../engine && cargo build -p printshare-engine)
 */
const assert = require('assert');
const net = require('net');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { q } = require('../src/ps');
const { merge, Config, JobLog } = require('../src/store');
const { decodeText } = require('../src/fileprint');
const { EngineClient } = require('../src/engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-test-'));
let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log('  ✓', name);
};
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await fn()) return true;
    await wait(30);
  }
  return false;
};

function engineBinary() {
  const root = path.join(__dirname, '..', '..', '..', 'engine', 'target');
  const exe = process.platform === 'win32' ? 'printshare-engine.exe' : 'printshare-engine';
  return [path.join(root, 'debug', exe), path.join(root, 'release', exe)].find((p) => fs.existsSync(p));
}

(async () => {
  await test('PowerShell quoting', () => {
    assert.strictEqual(q("it's"), "'it''s'");
    assert.strictEqual(q('a\u2019b'), "'a\u2019\u2019b'");
    assert.strictEqual(q(null), "''");
  });

  await test('config merge and persistence', () => {
    const m = merge({ web: { port: 1, pin: '' }, raw: {} }, { web: { pin: '12' } });
    assert.deepStrictEqual(m, { web: { port: 1, pin: '12' }, raw: {} });
    const c = new Config(tmp);
    c.update({ web: { port: 9000 } });
    c.set('raw', { A: { enabled: true, port: 9100 } });
    const c2 = new Config(tmp);
    assert.strictEqual(c2.get().web.port, 9000);
    assert.strictEqual(c2.get().web.enabled, true);
    assert.deepStrictEqual(c2.get().raw, { A: { enabled: true, port: 9100 } });
  });

  await test('job log upsert', () => {
    const l = new JobLog(tmp, 3);
    l.add({ id: 'x', status: 'printing' });
    l.add({ id: 'x', status: 'ok' });
    assert.strictEqual(l.list().length, 1);
    assert.strictEqual(l.list()[0].status, 'ok');
    for (let i = 0; i < 5; i++) l.add({ id: 'n' + i });
    assert.strictEqual(l.list().length, 3);
    l.flush();
  });

  await test('text decoding (UTF-8 / Windows-1251)', () => {
    assert.strictEqual(decodeText(Buffer.from('Привет', 'utf8')), 'Привет');
    assert.strictEqual(decodeText(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])), 'Привет');
  });

  await test('drivers: driver.json and INF parsing', () => {
    const drivers = require('../src/drivers');
    drivers.setRoot(path.join(__dirname, '..', 'drivers'));
    const b = drivers.bundled().find((x) => x.id === 'canon-mf3010');
    assert.ok(b, 'Canon MF3010 entry present');
    assert.strictEqual(b.printerDriverName, 'Canon MF3010');
    if (b.complete) {
      // private build with the vendor files
      const inf = drivers.inspectInf(b.printerInf);
      assert.strictEqual(inf.class, 'Printer');
      assert.deepStrictEqual(inf.models.map((m) => m.name), ['Canon MF3010']);
      assert.ok(inf.models[0].hardwareIds.includes('USBPRINT\\CanonMF3010EFB9'));
      assert.strictEqual(drivers.matchBundled('Canon i-SENSYS MF3010 (BUX)').id, 'canon-mf3010');
    } else {
      assert.ok(b.downloadUrl.startsWith('https://'), 'public build points to the vendor site');
      assert.strictEqual(drivers.matchBundled('Canon MF3010'), null, 'nothing to install without files');
    }
    const text = '[Version]\r\nClass=Printer\r\nProvider=%P%\r\n[Manufacturer]\r\n%M% = Models,NTamd64\r\n[Models.NTamd64]\r\n%Name% = Inst, USBPRINT\\ACME100 ; comment\r\n"Acme 200" = Inst, ACME200\r\n[Strings]\r\nP="Acme"\r\nM="Acme"\r\nName="Acme 100 Series"\r\n';
    const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const parsed = drivers.parseInf(drivers.decodeInf(u16));
    assert.deepStrictEqual(parsed.models.map((m) => m.name), ['Acme 100 Series', 'Acme 200']);
    assert.strictEqual(parsed.provider, 'Acme');
  });

  await test('autosetup: client connects peer printers', async () => {
    const autosetup = require('../src/autosetup');
    const drivers = require('../src/drivers');
    const client = require('../src/client');
    const orig = { installed: drivers.installedDrivers, install: drivers.installBundled, match: drivers.matchBundled, raw: client.connectRaw, share: client.connectShared };
    const calls = [];
    const local = [{ name: 'Microsoft Print to PDF', port: 'PORTPROMPT:', driver: 'Microsoft Print To PDF' }];
    drivers.installedDrivers = async () => [{ name: 'Microsoft Print To PDF' }];
    drivers.matchBundled = (n) => (/mf3010/i.test(n || '') ? { id: 'canon-mf3010', printerDriverName: 'Canon MF3010' } : null);
    drivers.installBundled = async (id) => (calls.push(['driver', id]), { driver: 'Canon MF3010' });
    client.connectRaw = async (o) => {
      calls.push(['raw', o.host, o.port, o.driver]);
      local.push({ name: o.name, port: `PS_${o.host}_${o.port}`, driver: o.driver });
    };
    client.connectShared = async (u) => (calls.push(['share', u]), u);
    const ctx = {
      log: { warn() {}, info() {} },
      printers: async () => local,
      announce() {},
      peers: () => [
        {
          host: 'BUX', address: '192.168.1.15',
          printers: [
            { name: 'Canon MF3010', driver: 'Canon MF3010', raw: 9100, share: 'MF3010' },
            { name: 'Kyocera FS', driver: 'Kyocera FS-1040', raw: 9101, share: 'Kyocera' },
            { name: 'Epson', driver: 'Epson X', raw: null, share: null },
          ],
        },
      ],
    };
    const events = [];
    const res = await autosetup.run('client', ['connect'], ctx, (e) => events.push(e));
    assert.deepStrictEqual(calls, [
      ['driver', 'canon-mf3010'],
      ['raw', '192.168.1.15', 9100, 'Canon MF3010'],
      ['share', '\\\\192.168.1.15\\Kyocera'],
    ]);
    assert.strictEqual(res[0].status, 'ok');
    assert.match(res[0].message, /Не удалось: Epson/);
    assert.deepStrictEqual(events.map((e) => e.status), ['running', 'ok']);
    const again = await autosetup.run('client', ['connect'], { ...ctx, printers: async () => local.concat([{ name: '\\\\192.168.1.15\\Kyocera', port: 'x' }]) }, () => {});
    assert.strictEqual(again[0].status, 'ok');
    assert.match(again[0].message, /Уже были: 2/);
    assert.strictEqual(calls.length, 3, 'nothing reconnected');
    Object.assign(drivers, { installedDrivers: orig.installed, installBundled: orig.install, matchBundled: orig.match });
    Object.assign(client, { connectRaw: orig.raw, connectShared: orig.share });
  });

  const exe = engineBinary();
  if (!exe) {
    console.log('    (движок не собран — тест протокола пропущен: cargo build -p printshare-engine)');
  } else {
    await test('engine process: configure, RAW job, phone page, host call, queue', async () => {
      process.env.PRINTSHARE_MOCK_PRINTERS = 'HP LaserJet 1018;Canon LBP';
      const texts = [];
      const eng = new EngineClient({
        exe,
        hostCalls: { printText: async (a) => (texts.push(a), null) },
      });
      const events = [];
      eng.on('event', (n, d) => events.push([n, d]));
      const hello = await eng.start();
      assert.ok(hello.version);
      const rawPort = await freePort();
      const webPort = await freePort();
      fs.mkdirSync(path.join(tmp, 'web'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'web', 'index.html'), '<!doctype html><title>t</title>');
      await eng.call('configure', {
        raw: { 'HP LaserJet 1018': { enabled: true, port: rawPort } },
        web: { enabled: true, port: webPort, pin: '', maxMb: 5, printers: ['Canon LBP'] },
        onlyLan: true, discovery: false, host: 'TEST-PC',
        webRoot: path.join(tmp, 'web'), assetsRoot: tmp, tmpDir: path.join(tmp, 'engine-tmp'),
      });
      assert.ok(await until(async () => {
        const st = await eng.call('status');
        return st.raw[0] && st.raw[0].listening && st.web.running;
      }), 'servers listening');
      const list = await eng.call('printers.list');
      assert.strictEqual(list.printers.length, 2);

      await new Promise((resolve) => {
        const s = net.connect(rawPort, '127.0.0.1', () => s.end(Buffer.from('@PJL JOB NAME = "Счёт.pdf"\r\n' + 'A'.repeat(50000))));
        s.on('close', resolve);
      });
      assert.ok(await until(() => events.some(([n, d]) => n === 'job' && d.status === 'ok' && d.document === 'Счёт.pdf')), 'RAW job printed');

      // phone page: text upload goes back to the window through printText
      const boundary = '----t';
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="printer"\r\n\r\nCanon LBP\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="заметка.txt"\r\n\r\nПривет\r\n--${boundary}--\r\n`),
      ]);
      const status = await new Promise((resolve, reject) => {
        const req = http.request(
          { port: webPort, method: 'POST', path: '/api/print', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        req.end(body);
      });
      assert.strictEqual(status, 200);
      assert.strictEqual(texts.length, 1);
      assert.strictEqual(texts[0].printer, 'Canon LBP');

      const jobs = await eng.call('jobs.list', { printer: 'HP LaserJet 1018' });
      assert.strictEqual(jobs.length, 1);
      await eng.call('jobs.cancel', { printer: 'HP LaserJet 1018', jobId: jobs[0].id });
      assert.strictEqual((await eng.call('jobs.list', { printer: 'HP LaserJet 1018' })).length, 0);
      await assert.rejects(eng.call('nope'), /Неизвестная команда/);

      // crash -> automatic restart
      const restarted = new Promise((r) => eng.once('restarted', r));
      eng.child.kill('SIGKILL');
      await restarted;
      assert.ok((await eng.call('hello')).version);
      await eng.stop();
      assert.strictEqual(eng.running, false);
    });
  }

  if (process.env.PRINTSHARE_PS) {
    await test('persistent PowerShell workers (pwsh)', async () => {
      const ps = require('../src/ps');
      assert.strictEqual(await ps.run("'ок ' + (2 + 3)"), 'ок 5');
      await wait(2500);
      const t = Date.now();
      await ps.run("'warm'");
      assert.ok(Date.now() - t < 800, 'warm call must be fast');
      const j = await ps.json(`ConvertTo-Json -Compress -InputObject @{ n = ${ps.q("Отчёт's")}; a = @(1) }`);
      assert.deepStrictEqual(j, { n: "Отчёт's", a: [1] });
      await assert.rejects(ps.run("throw 'Принтер не найден'"), /Принтер не найден/);
      const par = await Promise.all([1, 2, 3, 4].map((i) => ps.run(`Start-Sleep -Milliseconds 150; ${i}`)));
      assert.deepStrictEqual(par, ['1', '2', '3', '4']);
      ps.shutdown();
    });
  }

  console.log(`\n${passed} tests passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
