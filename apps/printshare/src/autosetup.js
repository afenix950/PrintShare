'use strict';
/**
 * One-click setup of a computer for printer sharing.
 *
 *  server — this PC has the printer: network, services, firewall, driver for a plugged-in printer,
 *           Windows sharing + RAW port + web printing for every physical printer, 0x11b fix, autostart
 *  client — this PC prints to another one: network, services, firewall, 0x709 fix, bundled drivers,
 *           connects every printer announced by PrintShare on other PCs
 */
const system = require('./system');
const drivers = require('./drivers');
const client = require('./client');

const STEP = {
  network: { title: 'Сделать сеть частной', hint: 'В общедоступной сети Windows прячет компьютер от других' },
  services: { title: 'Запустить службы общего доступа', hint: 'Диспетчер печати, сервер SMB, обнаружение в сети' },
  firewall: { title: 'Открыть брандмауэр', hint: 'Общий доступ к принтерам, обнаружение сети и порты PrintShare' },
  drivers: { title: 'Установить драйверы для подключённых принтеров', hint: 'Встроенный драйвер Canon MF3010 и другие из PrintShare' },
  share: { title: 'Общий доступ Windows ко всем принтерам', hint: 'Путь вида \\\\ИМЯ-ПК\\Принтер' },
  raw: { title: 'RAW-порт для каждого принтера', hint: 'Печать по IP без логина и пароля, без ошибок 0x11b' },
  web: { title: 'Веб-печать с телефона', hint: 'Страница печати и QR-код' },
  compat: {
    title: 'Исправить ошибки 0x0000011b и 0x00000709',
    hint: 'Снижает защиту RPC службы печати — только для доверенной сети',
  },
  clientDrivers: { title: 'Установить встроенные драйверы', hint: 'Чтобы печатать на эти модели по IP' },
  connect: { title: 'Подключить принтеры других компьютеров', hint: 'Все, что видны в сети через PrintShare' },
  autostart: { title: 'Запускать PrintShare вместе с Windows', hint: 'Серверы печати поднимаются после перезагрузки' },
};

const MODES = {
  server: ['network', 'services', 'firewall', 'drivers', 'share', 'raw', 'web', 'compat', 'autostart'],
  client: ['network', 'services', 'firewall', 'compat', 'clientDrivers', 'connect', 'autostart'],
};

function steps(mode) {
  return (MODES[mode] || []).map((id) => ({ id, ...STEP[id] }));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function isVirtual(p) {
  if (/^PRINTSIM_/i.test(p.port || '')) return false;
  return (
    /^(PORTPROMPT:|nul:|XPSPort:|SHRFAX:|FILE:)$/i.test(p.port || '') ||
    /OneNote|Print to PDF|XPS Document|Fax|PDF24|Send To/i.test(`${p.name} ${p.driver}`)
  );
}
const isNetwork = (p) => p.type === 'Connection' || /^\\\\/.test(p.name) || /^PS_/.test(p.port || '');
const physical = (list) => list.filter((p) => !isVirtual(p) && !isNetwork(p));

/**
 * @param {'server'|'client'} mode
 * @param {string[]} selected step ids
 * @param {object} ctx  functions from main.js (printers, share, setRaw, setWeb, enableWeb, firewall, autostart, peers, log)
 * @param {(e:{id:string,status:string,message?:string})=>void} progress
 */
async function run(mode, selected, ctx, progress) {
  const ids = (MODES[mode] || []).filter((id) => selected.includes(id));
  const results = [];
  for (const id of ids) {
    progress({ id, status: 'running' });
    try {
      const message = await IMPL[id](ctx);
      results.push({ id, status: 'ok', message });
      progress({ id, status: 'ok', message });
    } catch (e) {
      const message = (e && e.message) || String(e);
      ctx.log.warn(`Autosetup ${id}:`, message);
      results.push({ id, status: 'error', message });
      progress({ id, status: 'error', message });
    }
  }
  return results;
}

const IMPL = {
  async network() {
    const changed = await system.setAllNetworksPrivate();
    return changed.length ? `Стала частной: ${changed.join(', ')}` : 'Все сети уже частные';
  },

  async services() {
    const list = await system.ensureSharingServices();
    const bad = list.filter((s) => !s.running);
    const critical = bad.filter((s) => ['Spooler', 'LanmanServer'].includes(s.name));
    if (critical.length) {
      throw new Error(`Не запустились: ${critical.map((s) => `${s.display} (${s.error || 'остановлена'})`).join('; ')}`);
    }
    return bad.length
      ? `Работают ${list.length - bad.length} из ${list.length}. Не запустились необязательные: ${bad.map((s) => s.display).join(', ')}`
      : `Все ${list.length} служб работают`;
  },

  async firewall(ctx) {
    const ok = await ctx.firewall();
    if (!ok) throw new Error('Windows не разрешила изменить правила брандмауэра — подробности в журнале');
    return 'Правила включены для частных сетей';
  },

  async drivers(ctx) {
    const devices = await drivers.devicesWithoutDriver();
    if (!devices.length) return 'Все подключённые принтеры уже с драйверами';
    const done = [];
    const missing = [];
    const ids = [...new Set(devices.filter((d) => d.bundled).map((d) => d.bundled.id))];
    for (const id of ids) {
      const r = await drivers.installBundled(id, { scanner: true });
      done.push(r.driver);
    }
    for (const d of devices.filter((x) => !x.bundled)) missing.push(d.name);
    if (done.length) {
      // Windows creates the printer for the USB device a few seconds after the driver arrives
      for (let i = 0; i < 10; i++) {
        await wait(2000);
        const list = await ctx.printers();
        if (done.every((n) => list.some((p) => p.driver === n))) break;
      }
    }
    const parts = [];
    if (done.length) parts.push(`Установлен драйвер: ${done.join(', ')}`);
    if (missing.length) parts.push(`Нет драйвера в PrintShare для: ${missing.join(', ')} — установите драйвер производителя`);
    if (!done.length && missing.length) throw new Error(parts.join('. '));
    return parts.join('. ');
  },

  async share(ctx) {
    const list = physical(await ctx.printers());
    if (!list.length) throw new Error('Нет физических принтеров. Подключите принтер и установите драйвер');
    const out = [];
    for (const p of list) out.push(p.shared ? p.shareName : await ctx.share(p.name));
    return out.map((sn) => `\\\\${ctx.hostname}\\${sn}`).join(', ');
  },

  async raw(ctx) {
    const list = physical(await ctx.printers());
    if (!list.length) throw new Error('Нет физических принтеров');
    const out = [];
    for (const p of list) out.push(`${p.name}: порт ${await ctx.setRaw(p.name)}`);
    return out.join(', ');
  },

  async web(ctx) {
    const list = physical(await ctx.printers());
    if (!list.length) throw new Error('Нет физических принтеров');
    const url = await ctx.enableWeb();
    for (const p of list) await ctx.setWeb(p.name, true);
    return url ? `Адрес для телефона: ${url}` : 'Включено';
  },

  async compat() {
    if (await system.compatStatus()) return 'Уже применено';
    await system.compatFix(true);
    return 'Применено, служба печати перезапущена';
  },

  async clientDrivers() {
    const list = (await drivers.bundledStatus()).filter((d) => d.complete);
    if (!list.length) return 'Встроенных драйверов в этой сборке нет';
    const done = [];
    for (const d of list) {
      if (d.installed) continue;
      await drivers.installBundled(d.id, { scanner: false });
      done.push(d.printerDriverName);
    }
    return done.length ? `Установлен: ${done.join(', ')}` : `Уже установлены: ${list.map((d) => d.printerDriverName).join(', ')}`;
  },

  async connect(ctx) {
    let peers = ctx.peers();
    for (let i = 0; i < 8 && !peers.length; i++) {
      ctx.announce();
      await wait(1000);
      peers = ctx.peers();
    }
    if (!peers.length) {
      throw new Error('Компьютеры с PrintShare не найдены. Запустите PrintShare на компьютере с принтером (в той же сети) и повторите');
    }
    const installed = new Set((await drivers.installedDrivers()).map((d) => d.name.toLowerCase()));
    let local = await ctx.printers();
    const done = [];
    const skipped = [];
    const failed = [];
    for (const peer of peers) {
      for (const pr of peer.printers) {
        const label = `${pr.name} (${peer.host})`;
        const already = local.some(
          (p) =>
            (pr.raw && p.port === `PS_${peer.address}_${pr.raw}`) ||
            (pr.share && [`\\\\${peer.address}\\${pr.share}`, `\\\\${peer.host}\\${pr.share}`].some((u) => u.toLowerCase() === p.name.toLowerCase()))
        );
        if (already) {
          skipped.push(label);
          continue;
        }
        try {
          if (pr.raw) {
            let driver = pr.driver && installed.has(pr.driver.toLowerCase()) ? pr.driver : null;
            if (!driver) {
              const b = drivers.matchBundled(pr.driver) || drivers.matchBundled(pr.name);
              if (b) {
                await drivers.installBundled(b.id, { scanner: false });
                installed.add(b.printerDriverName.toLowerCase());
                driver = b.printerDriverName;
              }
            }
            if (driver) {
              let name = label;
              for (let n = 2; local.some((p) => p.name === name); n++) name = `${label} ${n}`;
              await client.connectRaw({ host: peer.address, port: pr.raw, name, driver });
              done.push(`${name} — по IP`);
              local = await ctx.printers();
              continue;
            }
          }
          if (pr.share) {
            await client.connectShared(`\\\\${peer.address}\\${pr.share}`);
            done.push(`${label} — общий доступ`);
            local = await ctx.printers();
            continue;
          }
          failed.push(`${label}: нет драйвера «${pr.driver}» и не открыт общий доступ`);
        } catch (e) {
          failed.push(`${label}: ${e.message}`);
        }
      }
    }
    if (!done.length && !skipped.length && failed.length) throw new Error(failed.join('; '));
    const parts = [];
    if (done.length) parts.push(`Подключено: ${done.join(', ')}`);
    if (skipped.length) parts.push(`Уже были: ${skipped.length}`);
    if (failed.length) parts.push(`Не удалось: ${failed.join('; ')}`);
    return parts.join('. ') || 'На других компьютерах нет открытых принтеров';
  },

  async autostart(ctx) {
    return ctx.autostart();
  },
};

module.exports = { steps, run, MODES, isVirtual, isNetwork };
