'use strict';
/* PrintSim — interface. Talks to the main process through window.bridge (see preload.js). */
(() => {
  const $ = (s) => document.querySelector(s);
  const bridge = window.bridge;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const OVERLAY = { normal: '#17191e', dimmed: '#0e0f13' };

  let S = null; // last snapshot
  let printer = { checking: true };
  let selected = null;
  let previewFor = null;

  // ------------------------------------------------------------ helpers
  function toast(text, bad) {
    const t = $('#toast');
    t.textContent = text;
    t.className = 'toast show' + (bad ? ' bad' : '');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => (t.className = 'toast'), 3200);
  }
  async function call(ch, ...args) {
    try {
      return await bridge.invoke(ch, ...args);
    } catch (e) {
      toast(e.message, true);
      throw e;
    }
  }
  const setDim = (on) => bridge.invoke('ui:overlay', on ? OVERLAY.dimmed : OVERLAY.normal).catch(() => {});
  function confirmBox(title, text, okText, danger) {
    return new Promise((resolve) => {
      $('#modalTitle').textContent = title;
      $('#modalText').textContent = text;
      const btns = $('#modalBtns');
      btns.innerHTML = `<button class="btn ghost" data-r="0">Отмена</button><button class="btn ${danger ? 'danger' : 'primary'}" data-r="1">${esc(okText)}</button>`;
      $('#modal').classList.remove('hidden');
      setDim(true);
      btns.onclick = (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        $('#modal').classList.add('hidden');
        setDim(false);
        resolve(b.dataset.r === '1');
      };
    });
  }
  function size(n) {
    if (n < 1024) return `${n} Б`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
    return `${(n / 1024 / 1024).toFixed(1)} МБ`;
  }
  function plural(n, a, b, c) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return a;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return b;
    return c;
  }
  function when(t) {
    const d = new Date(t);
    if (isNaN(d)) return String(t || '');
    const pad = (x) => String(x).padStart(2, '0');
    const today = new Date().toDateString() === d.toDateString();
    return today ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const LABEL = { pdf: 'PDF', text: 'Текст', ps: 'PostScript', pcl: 'PCL', pclxl: 'PCL XL', xps: 'XPS', raw: 'RAW' };
  const label = (j) => j.label || LABEL[j.format] || 'RAW';

  // ------------------------------------------------------------ device picture
  function deviceSvg(st) {
    const attn = ['jam', 'door', 'paperout', 'notoner'].includes(st);
    const jam = st === 'jam';
    const sheet = st === 'paperout' ? '' : `
      <g class="sheet">
        <rect x="100" y="150" width="160" height="78" rx="2" fill="${jam ? '#ffd5d5' : '#f4f5f7'}" stroke="${jam ? '#ff6b6b' : 'none'}" stroke-width="2"/>
        <rect x="116" y="164" width="96" height="4" rx="2" fill="#22d3ee"/>
        <rect x="116" y="178" width="128" height="3" rx="1.5" fill="#a3aab6"/>
        <rect x="116" y="190" width="112" height="3" rx="1.5" fill="#a3aab6"/>
        <rect x="116" y="204" width="76" height="4" rx="2" fill="#ec4899"/>
      </g>`;
    return `<svg viewBox="0 0 360 240">
      <rect x="92" y="8" width="176" height="60" rx="3" fill="#e9ebef"/>
      <rect x="98" y="14" width="164" height="50" fill="#f6f7f9"/>
      <path d="M40 58 Q40 46 52 46 H308 Q320 46 320 58 V74 H40 Z" fill="#3b404c"/>
      <rect x="10" y="68" width="340" height="104" rx="14" fill="#454b58"/>
      <rect x="10" y="140" width="340" height="18" fill="#3a3f4b"/>
      <rect x="10" y="150" width="340" height="22" rx="14" fill="#3a3f4b"/>
      <rect x="34" y="96" width="110" height="18" rx="4" fill="#2a2108"/>
      <rect x="42" y="103" width="70" height="4" rx="2" fill="${st === 'off' ? '#3a3420' : '#f5b942'}"/>
      <circle cx="292" cy="104" r="5" fill="${st === 'off' ? '#3a3f4a' : '#34d399'}"/>
      <circle cx="312" cy="104" r="5" fill="${st === 'printing' || st === 'receiving' ? '#38bdf8' : '#3a3f4a'}"/>
      <circle cx="332" cy="104" r="5" fill="${attn ? '#f5b942' : '#3a3f4a'}"/>
      <rect x="72" y="140" width="216" height="8" rx="4" fill="#15171c"/>
      ${sheet}
      <rect x="96" y="226" width="168" height="6" rx="3" fill="#d7dae0"/>
      ${attn ? '<g transform="translate(318 30)"><path d="M14 0 L28 24 H0 Z" fill="#f5b942"/><rect x="12.6" y="8" width="2.8" height="9" rx="1.4" fill="#17191e"/><circle cx="14" cy="20.5" r="1.6" fill="#17191e"/></g>' : ''}
    </svg>`;
  }

  // ------------------------------------------------------------ panel
  function lcdLines(s) {
    const cur = s.current;
    const port = `127.0.0.1:${s.settings.port}`;
    const left = s.queued ? `В ПАМЯТИ ЕЩЁ ${s.queued}` : '';
    const stopped = cur ? `ОСТАНОВЛЕНО НА ${cur.printed}/${cur.pages}` : left;
    switch (s.status) {
      case 'off':
        return ['', '', ''];
      case 'printing':
        return [`ПЕЧАТЬ ${cur.printed}/${cur.pages}`, cur.title, left];
      case 'receiving': {
        const r = s.receiving[0] || {};
        return ['ПРИЁМ ДАННЫХ', `От ${r.from || '—'}`, size(r.bytes || 0).toUpperCase()];
      }
      case 'jam':
        return ['ЗАМЯТИЕ БУМАГИ', 'Уберите лист и выключите «Замятие»', stopped];
      case 'door':
        return ['ОТКРЫТА КРЫШКА', 'Закройте крышку, чтобы продолжить', stopped];
      case 'paperout':
        return ['НЕТ БУМАГИ', 'Загрузите бумагу в лоток', stopped];
      case 'notoner':
        return ['НЕТ ТОНЕРА', 'Замените картридж', stopped];
      default:
        return s.listening ? ['ГОТОВ', `Порт ${s.settings.lan ? '*' : '127.0.0.1'}:${s.settings.port}`, `СЧЁТЧИК ${s.state.counter}`] : ['ОШИБКА ПОРТА', s.listenError || `Порт ${port} занят`, 'ИЗМЕНИТЕ ПОРТ В НАСТРОЙКАХ'];
    }
  }

  function renderPanel(s) {
    const st = s.status;
    const dev = $('#device');
    dev.className = 'device ' + st;
    if (dev.dataset.st !== st) {
      dev.innerHTML = deviceSvg(st);
      dev.dataset.st = st;
    }
    const [a, b, c] = lcdLines(s);
    $('#lcd').classList.toggle('off', st === 'off');
    $('#lcd1').textContent = a;
    $('#lcd2').textContent = b;
    $('#lcd3').textContent = c;
    const attn = ['jam', 'door', 'paperout', 'notoner'].includes(st);
    $('#ledReady').className = 'led r' + (st !== 'off' && !attn ? ' on' : '');
    $('#ledData').className = 'led d' + (st === 'printing' || st === 'receiving' ? ' on blink' : '');
    $('#ledAttn').className = 'led a' + (attn ? ' on blink' : '');
    $('#keyPower').classList.toggle('on', s.state.power);
    $('#keyDoor').classList.toggle('warn', s.state.door);

    const cap = s.settings.paperCapacity;
    $('#paperText').textContent = `${s.state.paper} из ${cap}`;
    $('#paperBar').style.width = `${Math.min(100, (s.state.paper / cap) * 100)}%`;
    $('#paperBar').parentElement.classList.toggle('low', s.state.paper < cap * 0.1);
    const toner = Math.round(s.state.toner);
    $('#tonerText').textContent = `${toner}%`;
    $('#tonerBar').style.width = `${toner}%`;
    $('#tonerBar').parentElement.classList.toggle('low', toner < 10);

    $('#fJam').checked = s.state.jam;
    $('#fDoor').checked = s.state.door;
    $('#fToner').checked = s.state.toner <= 0;

    const set = s.settings;
    for (const [id, v] of [['#sPort', set.port], ['#sPpm', set.ppm], ['#sKbps', set.kbps], ['#sCap', set.paperCapacity]]) {
      const el = $(id);
      if (document.activeElement !== el) el.value = v;
    }
    $('#sLan').checked = set.lan;
    $('#listenText').textContent = s.listening ? `Слушает ${set.lan ? 'все адреса' : '127.0.0.1'}:${set.port}` : s.listenError || (s.state.power ? 'Порт не открыт' : 'Принтер выключен');
    $('#counterText').textContent = `Счётчик: ${s.state.counter} ${plural(s.state.counter, 'страница', 'страницы', 'страниц')}`;
  }

  // ------------------------------------------------------------ Windows printer
  function renderWin() {
    const t = $('#winText');
    const b = $('#winBtns');
    if (S && !S.platformOk) {
      t.textContent = 'Принтер Windows создаётся только в Windows 10/11. Эмулятор при этом работает: печатайте на порт RAW.';
      b.innerHTML = '';
      return;
    }
    if (printer.checking) {
      t.textContent = 'Проверка…';
      b.innerHTML = '';
      return;
    }
    if (printer.installed) {
      const mismatch = S && Number(printer.portNumber) && Number(printer.portNumber) !== S.settings.port;
      t.innerHTML = `«${esc(printer.name)}» установлен.<br>Драйвер: <b>${esc(printer.driver)}</b><br>Порт: <b>${esc(printer.host)}:${esc(printer.portNumber)}</b>${printer.jobs ? `<br>В очереди Windows: ${printer.jobs}` : ''}` +
        (mismatch ? `<br><span style="color:var(--attn)">Порт не совпадает с эмулятором (${S.settings.port}) — нажмите «Переустановить».</span>` : '');
      b.innerHTML = '<button class="btn" data-w="testPage">Пробная страница Windows</button><button class="btn" data-w="openSettings">Принтеры Windows</button><button class="btn ghost" data-w="install">Переустановить</button><button class="btn ghost danger" data-w="remove">Удалить</button>';
    } else {
      t.innerHTML = 'Принтер «PrintSim Virtual Printer» не установлен. Без него эмулятор принимает печать только по сети (RAW).' + (printer.error ? `<br><span class="muted">${esc(printer.error)}</span>` : '');
      b.innerHTML = '<button class="btn primary" data-w="install">Установить принтер в Windows</button>';
    }
  }

  // ------------------------------------------------------------ jobs
  function jobStatus(j) {
    switch (j.status) {
      case 'printing':
        return `<div class="st printing">Печатается ${j.printed}/${j.pages}</div>`;
      case 'queued':
        return `<div class="st">Ждёт в памяти принтера ${j.printed}/${j.pages}</div>`;
      case 'paused':
        return `<div class="st paused">Остановлено на ${j.printed}/${j.pages}</div>`;
      case 'cancelled':
        return `<div class="st cancelled">Отменено на ${j.printed}/${j.pages}</div>`;
      default:
        return '';
    }
  }
  function renderJobs(s) {
    $('#jobCount').textContent = s.jobs.length;
    const box = $('#jobs');
    if (!s.jobs.length) {
      box.innerHTML = '<div class="empty-list">Отпечатков пока нет</div>';
      return;
    }
    box.innerHTML = s.jobs
      .map((j) => {
        const active = j.status === 'printing' || j.status === 'queued' || j.status === 'paused';
        const pct = j.pages ? Math.round((j.printed / j.pages) * 100) : 0;
        return `<div class="job${j.id === selected ? ' active' : ''}" data-id="${esc(j.id)}">
          <div class="doc">${esc(label(j) === 'PostScript' ? 'PS' : label(j))}</div>
          <div class="info">
            <div class="title">${esc(j.title)}</div>
            <div class="meta">${j.pages} ${plural(j.pages, 'страница', 'страницы', 'страниц')}${j.estimated ? ' (примерно)' : ''} · ${size(j.size)} · ${esc(when(j.time))}</div>
            ${active ? `<div class="prog"><i style="width:${pct}%"></i></div>` : ''}
            ${jobStatus(j)}
          </div>
        </div>`;
      })
      .join('');
  }

  async function showPreview(id) {
    const j = S && S.jobs.find((x) => x.id === id);
    const box = $('#preview');
    if (!j) {
      selected = null;
      previewFor = null;
      box.innerHTML = '<div class="empty"><b>Выберите отпечаток</b></div>';
      return;
    }
    previewFor = id;
    box.innerHTML = `<div class="pv-head"><h3>${esc(j.title)}</h3>
        <div class="pv-tools"><span class="chip">${esc(label(j))}</span>
        <div class="btns"><button class="btn" data-j="open">Открыть</button><button class="btn" data-j="reveal">В папке</button><button class="btn danger" data-j="delete">Удалить</button></div></div></div>
      <div class="pv-meta"><span>Формат <b>${esc(label(j))}</b></span><span>Страниц <b>${j.pages}</b></span><span>Размер <b>${size(j.size)}</b></span>
        <span>Откуда <b>${esc(j.from || '—')}</b></span>${j.user ? `<span>Пользователь <b>${esc(j.user)}</b></span>` : ''}<span>Получено <b>${esc(when(j.time))}</b></span></div>
      <div class="pv-body" id="pvBody"><div class="muted">Загрузка…</div></div>`;
    try {
      const p = await bridge.invoke('jobs:preview', id);
      if (previewFor !== id) return;
      const body = $('#pvBody');
      if (p.kind === 'pdf') {
        body.classList.add('pdf');
        body.innerHTML = `<iframe src="${esc(p.url)}"></iframe>`;
      } else if (p.kind === 'text') {
        const pages = p.text.split('\f').filter((x, i, a) => x.trim() || i < a.length - 1);
        body.innerHTML = pages.map((t) => `<div class="sheet-page">${esc(t.replace(/^\r?\n/, ''))}</div>`).join('');
      } else {
        body.innerHTML = `<div class="code-page">${esc(p.text)}</div>`;
      }
    } catch (e) {
      if (previewFor === id) $('#pvBody').innerHTML = `<div class="muted">${esc(e.message)}</div>`;
    }
  }

  function render(s) {
    S = { ...S, ...s };
    renderPanel(S);
    renderJobs(S);
    if (selected && !S.jobs.some((j) => j.id === selected)) showPreview(null);
  }

  // ------------------------------------------------------------ events
  function bind() {
    document.body.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-act]');
      if (a) {
        call('sim:action', a.dataset.act).catch(() => {});
        if (a.dataset.act === 'testPage') toast('Пробная страница отправлена в принтер');
        return;
      }
      const w = e.target.closest('[data-w]');
      if (w) {
        const what = w.dataset.w;
        if (what === 'remove' && !(await confirmBox('Удалить принтер Windows?', '«PrintSim Virtual Printer» и его порт будут удалены. Эмулятор останется.', 'Удалить', true))) return;
        w.disabled = true;
        try {
          const r = await call('printer:' + what);
          if (typeof r === 'string' && r) toast(r);
          else if (what === 'testPage') toast('Windows отправила пробную страницу');
        } catch {}
        w.disabled = false;
        return;
      }
      const job = e.target.closest('.job');
      if (job) {
        selected = job.dataset.id;
        document.querySelectorAll('.job').forEach((n) => n.classList.toggle('active', n === job));
        showPreview(selected);
        return;
      }
      const jb = e.target.closest('[data-j]');
      if (jb && previewFor) {
        const id = previewFor;
        if (jb.dataset.j === 'delete') {
          await call('jobs:delete', id).catch(() => {});
          showPreview(null);
        } else call('jobs:' + jb.dataset.j, id).catch(() => {});
      }
    });

    $('#fJam').addEventListener('change', (e) => call('sim:action', 'jam', e.target.checked).catch(() => {}));
    $('#fDoor').addEventListener('change', (e) => call('sim:action', 'door', e.target.checked).catch(() => {}));
    $('#fToner').addEventListener('change', (e) => call('sim:action', e.target.checked ? 'emptyToner' : 'toner').catch(() => {}));
    $('#sLan').addEventListener('change', (e) => call('sim:settings', { lan: e.target.checked }).catch(() => {}));
    for (const [id, key] of [['#sPort', 'port'], ['#sPpm', 'ppm'], ['#sKbps', 'kbps'], ['#sCap', 'paperCapacity']]) {
      $(id).addEventListener('change', (e) => {
        const v = Number(e.target.value);
        if (!Number.isFinite(v)) return;
        call('sim:settings', { [key]: v }).then(() => toast('Сохранено'), () => {});
      });
    }
    $('#openFolder').addEventListener('click', () => call('jobs:folder').catch(() => {}));
    $('#clearJobs').addEventListener('click', async () => {
      if (await confirmBox('Очистить отпечатки?', 'Все сохранённые задания и их файлы будут удалены.', 'Очистить', true)) {
        await call('jobs:clear').catch(() => {});
        showPreview(null);
      }
    });
    $('#openGithub').addEventListener('click', () => call('app:openUrl', 'https://github.com/zyrvane/PrintShare').catch(() => {}));
    $('#openLog').addEventListener('click', () => call('app:openLog').catch(() => {}));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) $('#modalBtns [data-r="0"]').click();
    });

    bridge.on('sim:update', (s) => render(s));
    bridge.on('printer:update', (p) => {
      printer = p;
      renderWin();
    });
  }

  async function init() {
    bind();
    document.documentElement.dataset.ready = '1';
    for (let i = 0; i < 20; i++) {
      try {
        const s = await bridge.invoke('sim:get');
        printer = s.printer || printer;
        $('#appVersion').textContent = s.version ? `v${s.version}` : '';
        $('#engineVersion').textContent = s.engineVersion ? `v${s.engineVersion}` : '';
        render(s);
        renderWin();
        return;
      } catch (e) {
        $('#lcd1').textContent = 'ЗАПУСК…';
        $('#lcd2').textContent = e.message;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  init();
})();
