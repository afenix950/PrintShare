'use strict';
/* PrintShare renderer — vanilla JS, talks to the main process through window.bridge */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// ------------------------------------------------------------------ api with visible progress

let pending = 0;
let progressTimer = null;
function setProgress() {
  clearTimeout(progressTimer);
  if (pending > 0) progressTimer = setTimeout(() => $('#progress').classList.add('on'), 250);
  else $('#progress').classList.remove('on');
}
const api = {
  async invoke(channel, ...args) {
    pending++;
    setProgress();
    try {
      return await window.bridge.invoke(channel, ...args);
    } finally {
      pending--;
      setProgress();
    }
  },
  on: (e, cb) => window.bridge.on(e, cb),
};

const S = {
  view: 'printers',
  info: null,
  printers: [],
  default: null,
  peers: [],
  log: [],
  logFilter: 'all',
  queuePrinter: null,
  jobs: [],
  queueBusy: false,
  drivers: null,
  loaded: false,
  qr: null,
  devices: [],
  setupMode: null,
  setupSteps: [],
  setupSelected: null,
  setupState: {},
  setupRunning: false,
  setupDone: false,
  drv: null,
};

const TITLES = {
  printers: ['Принтеры', 'Выберите, как другие устройства будут печатать на этом компьютере'],
  setup: ['Автонастройка', 'Всё для общего доступа — одной кнопкой'],
  queue: ['Очередь печати', 'Задания всех пользователей, обновляется каждые 3 секунды'],
  drivers: ['Драйверы', 'Встроенные драйверы, установка из файла, устройства без драйвера'],
  network: ['Сеть', 'Другие компьютеры и подключение к их принтерам'],
  log: ['Журнал', 'Кто, откуда и что печатал'],
  settings: ['Настройки', 'Запуск, веб-печать, брандмауэр и сеть'],
};

// ------------------------------------------------------------------ icons

const I = {
  share: '<svg viewBox="0 0 24 24"><path d="M4 12h16M12 4a12 12 0 0 1 0 16M12 4a12 12 0 0 0 0 16M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16z"/></svg>',
  raw: '<svg viewBox="0 0 24 24"><path d="M4 7h16v10H4zM8 11h.01M12 11h.01M16 11h.01M8 17v3M16 17v3"/></svg>',
  web: '<svg viewBox="0 0 24 24"><path d="M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 17v-6M9 14l3 3 3-3"/></svg>',
  pc: '<svg viewBox="0 0 24 24"><path d="M3 5h18v11H3zM8 20h8M12 16v4"/></svg>',
  power: '<svg viewBox="0 0 24 24"><path d="M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><path d="M9 9h10v10H9zM5 15V5h10"/></svg>',
  refresh: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14.8-4M4 4v4h4M4 13a8 8 0 0 0 14.8 4M20 20v-4h-4"/></svg>',
};

function illustration(kind, printing, virtual) {
  return `<svg class="ill ${kind} ${printing ? 'printing' : ''} ${virtual ? 'virtual' : ''}" viewBox="0 0 108 92" aria-hidden="true">
    <rect class="tray" x="30" y="4" width="48" height="26" rx="2"/>
    <line class="line" x1="38" y1="12" x2="70" y2="12"/><line class="line" x1="38" y1="18" x2="62" y2="18"/>
    <rect class="top" x="14" y="24" width="80" height="14" rx="6"/>
    <rect class="body" x="6" y="32" width="96" height="38" rx="10"/>
    <circle class="led" cx="88" cy="44" r="3.5"/>
    <rect class="slot" x="22" y="58" width="64" height="5" rx="2.5"/>
    <g class="out"><rect class="sheet" x="28" y="60" width="52" height="28" rx="2"/>
      <line class="line" x1="35" y1="70" x2="73" y2="70"/><line class="line" x1="35" y1="77" x2="62" y2="77"/></g>
  </svg>`;
}

// ------------------------------------------------------------------ formatting

const PRINTER_STATUS = {
  Normal: ['Готов', 'ok'], Printing: ['Печатает', 'info'], Paused: ['Приостановлен', 'warn'],
  Error: ['Ошибка', 'bad'], Offline: ['Не в сети', 'bad'], PaperOut: ['Нет бумаги', 'bad'],
  PaperJam: ['Замятие бумаги', 'bad'], PaperProblem: ['Проблема с бумагой', 'bad'], Busy: ['Занят', 'info'],
  Processing: ['Обработка', 'info'], Initializing: ['Инициализация', 'info'], WarmingUp: ['Прогрев', 'info'],
  TonerLow: ['Мало тонера', 'warn'], NoToner: ['Нет тонера', 'bad'], DoorOpen: ['Открыта крышка', 'bad'],
  UserIntervention: ['Нужно вмешательство', 'bad'], OutOfMemory: ['Нет памяти', 'bad'],
  NotAvailable: ['Недоступен', 'bad'], Waiting: ['Ожидание', 'info'], IOActive: ['Обмен данными', 'info'],
  PowerSave: ['Энергосбережение', ''], PendingDeletion: ['Удаляется', 'warn'], ManualFeed: ['Ручная подача', 'warn'],
  OutputBinFull: ['Лоток переполнен', 'warn'], ServerUnknown: ['Сервер неизвестен', 'bad'], PagePunt: ['Ошибка страницы', 'bad'],
};
const JOB_STATUS = {
  Normal: 'В очереди', Paused: 'Приостановлено', Error: 'Ошибка', Deleting: 'Удаляется', Spooling: 'Подготовка',
  Printing: 'Печатается', Offline: 'Принтер не в сети', PaperOut: 'Нет бумаги', Printed: 'Напечатано',
  Deleted: 'Удалено', Blocked: 'Заблокировано', UserIntervention: 'Нужно вмешательство', Restarted: 'Перезапущено',
  Complete: 'Завершено', Retained: 'Сохранено', RenderingLocally: 'Обработка на клиенте',
};

function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

function printerStatus(raw) {
  const parts = String(raw || 'Normal').split(/\s*,\s*/).filter(Boolean);
  const order = ['bad', 'warn', 'info', 'ok', ''];
  let kind = 'ok';
  const labels = parts.map((p) => {
    const [label, k] = PRINTER_STATUS[p] || [p, ''];
    if (order.indexOf(k) < order.indexOf(kind)) kind = k;
    return label;
  });
  return { label: labels.join(', '), kind };
}
const jobStatusLabel = (raw) =>
  String(raw || 'Normal').split(/\s*,\s*/).filter(Boolean).map((p) => JOB_STATUS[p] || p).join(', ');

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}
function fmtTime(iso, short = false) {
  const d = new Date(iso);
  if (isNaN(d)) return esc(iso || '');
  const t = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', ...(short ? {} : { second: '2-digit' }) });
  return new Date().toDateString() === d.toDateString() ? t : `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${t}`;
}
const srcClass = (s) => (s === 'RAW' ? 'raw' : s === 'Веб' ? 'web' : 'local');

function isVirtual(p) {
  if (/^PRINTSIM_/i.test(p.port || '')) return false; // PrintSim emulator behaves like a real printer
  return (
    /^(PORTPROMPT:|nul:|XPSPort:|SHRFAX:|FILE:)$/i.test(p.port || '') ||
    /OneNote|Print to PDF|XPS Document|Fax|PDF24|Send To/i.test(`${p.name} ${p.driver}`)
  );
}
const isNetwork = (p) => p.type === 'Connection' || /^\\\\/.test(p.name) || /^PS_/.test(p.port || '');
const sanitizeShare = (name) =>
  String(name || '').replace(/[\\/:*?"<>|,;=\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Printer';
const mainIp = () => (S.info && S.info.ips[0]) || (S.info && S.info.hostname) || '';
const webUrl = () => S.info && S.info.webUrls && S.info.webUrls[0];

// ------------------------------------------------------------------ ui helpers

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  while ($('#toasts').children.length > 4) $('#toasts').firstChild.remove();
  setTimeout(() => el.remove(), kind === 'bad' ? 9000 : 3800);
}

/** Run an async action: busy state on the control, toast on success/failure. */
async function act(el, fn, okMsg) {
  if (el) el.classList.add('busy');
  try {
    const r = await fn();
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
    return r;
  } catch (e) {
    toast(e.message, 'bad');
    throw e;
  } finally {
    if (el) el.classList.remove('busy');
  }
}
const quiet = (p) => p.catch(() => {});

/* The native min/max/close area is drawn by Windows; keep it the same colour as what is under it. */
const OVERLAY = { normal: '#1a1d23', dimmed: '#0f1115' };
let dimCount = 0;
function setDim(on) {
  dimCount = Math.max(0, dimCount + (on ? 1 : -1));
  try {
    window.bridge.invoke('ui:overlay', dimCount ? OVERLAY.dimmed : OVERLAY.normal).catch(() => {});
  } catch {}
}

function modal({ title, text = '', body = '', okText = 'OK', cancelText = 'Отмена', okClass = 'primary', onOk }) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
      <h3>${esc(title)}</h3>
      ${text ? `<p>${text}</p>` : ''}
      <div>${body}</div>
      <div class="modal-foot">
        ${cancelText ? `<button class="btn" data-x="cancel">${esc(cancelText)}</button>` : ''}
        <button class="btn ${okClass}" data-x="ok">${esc(okText)}</button>
      </div></div>`;
    const close = (v) => {
      back.remove();
      document.removeEventListener('keydown', onKey, true);
      setDim(false);
      resolve(v);
    };
    const ok = async () => {
      const btn = $('[data-x=ok]', back);
      if (!onOk) return close(true);
      btn.classList.add('busy');
      try {
        const v = await onOk(back);
        close(v === undefined ? true : v);
      } catch (e) {
        btn.classList.remove('busy');
        toast(e.message, 'bad');
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') ok();
    };
    back.addEventListener('mousedown', (e) => {
      if (e.target === back) close(null);
    });
    back.addEventListener('click', (e) => {
      const x = e.target.closest('[data-x]');
      if (x && x.dataset.x === 'cancel') close(null);
      if (x && x.dataset.x === 'ok') ok();
    });
    document.addEventListener('keydown', onKey, true);
    $('#modalRoot').appendChild(back);
    setDim(true);
    const first = $('input, select', back) || $('[data-x=ok]', back);
    setTimeout(() => first && first.focus(), 30);
  });
}
const confirmBox = (title, text, okText = 'Да', danger = true) =>
  modal({ title, text, okText, okClass: danger ? 'danger' : 'primary' });

/** Admin-only actions: explain and offer the restart instead of silently doing nothing. */
async function needAdmin(what) {
  if (S.info.isAdmin) return true;
  const go = await modal({
    title: 'Нужны права администратора',
    text: `${esc(what)} — это изменение настроек Windows. Перезапустите PrintShare от имени администратора, Windows покажет запрос.`,
    okText: 'Перезапустить',
    okClass: 'ink-y',
  });
  if (go) relaunchAdmin();
  return false;
}
async function relaunchAdmin(btn) {
  try {
    await act(btn, () => api.invoke('app:relaunchAdmin'));
  } catch {}
}

const userIsTyping = (c) => {
  const a = document.activeElement;
  return !!(a && c.contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName));
};
const sw = (attrs, checked, ink = '') =>
  `<label class="switch" ${ink ? `style="--ink:var(--${ink})"` : ''}><input type="checkbox" ${attrs} ${
    checked ? 'checked' : ''
  }><span></span></label>`;

// ------------------------------------------------------------------ shell

function setView(v) {
  S.view = v;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  $$('.view').forEach((el) => el.classList.toggle('hidden', el.id !== `view-${v}`));
  $('#viewTitle').textContent = TITLES[v][0];
  $('#viewSub').textContent = TITLES[v][1];
  if (v === 'printers') S.loaded ? renderPrinters() : loadPrinters();
  if (v === 'queue') renderQueue(true);
  if (v === 'setup') renderSetup();
  if (v === 'drivers') loadDrivers();
  if (v === 'network') renderNetwork();
  if (v === 'log') loadLog();
  if (v === 'settings') renderSettings();
}

function renderChrome() {
  if (!S.info) return;
  const c = S.info.config;
  const real = S.printers.filter((p) => !isVirtual(p));
  const shared = S.printers.filter((p) => p.shared).length;
  const raw = S.printers.filter((p) => p.raw && p.raw.enabled);
  const rawOk = raw.filter((p) => p.raw.listening).length;
  const web = S.info.web || {};
  const webCount = S.printers.filter((p) => p.web).length;
  const jobs = S.printers.reduce((a, p) => a + (p.jobs || 0), 0);

  $('#navPrinters').textContent = real.length || '';
  $('#navQueue').textContent = jobs || '';
  $('#navNet').textContent = S.peers.length || '';
  $('#channels').innerHTML = `
    <div class="channel c ${shared ? 'on' : ''}"><i></i>Общий доступ<b>${shared}</b></div>
    <div class="channel m ${rawOk ? 'on' : ''}" title="${raw.length !== rawOk ? 'Часть RAW-портов не запущена' : ''}"><i></i>RAW-порты<b>${rawOk}${
      raw.length !== rawOk ? `/${raw.length}` : ''
    }</b></div>
    <div class="channel y ${c.web.enabled && web.running && webCount ? 'on' : ''}"><i></i>Веб-печать<b>${
      c.web.enabled ? (web.running ? webCount : '!') : 'выкл'
    }</b></div>`;
  $('#sideFoot').innerHTML = `${S.info.isAdmin ? 'Администратор' : 'Обычные права'} · v${esc(S.info.version)}<br>zyrvane`;
  $('#adminBanner').classList.toggle('hidden', S.info.isAdmin);
  $('#engineBanner').classList.toggle('hidden', !S.info.engineError);
  $('#engineBannerText').textContent = S.info.engineError || '';
}

async function loadInfo() {
  S.info = await api.invoke('state:get');
  renderChrome();
}

// ------------------------------------------------------------------ printers view

async function loadPrinters(silent = false) {
  const view = $('#view-printers');
  if (!S.loaded) view.innerHTML = '<div class="empty"><span class="spinner"></span><p style="margin-top:14px">Получаю список принтеров…</p></div>';
  try {
    const r = await api.invoke('printers:list');
    S.printers = r.printers;
    S.default = r.default;
    S.loaded = true;
  } catch (e) {
    if (!silent) toast(e.message, 'bad');
    if (!S.loaded)
      view.innerHTML = `<div class="panel empty"><h3>Не удалось получить список принтеров</h3><p class="sel">${esc(e.message)}</p>
        <div class="row" style="justify-content:center"><button class="btn primary" data-act="refresh">Повторить</button>
        <button class="btn" data-act="diag">Диагностика</button></div></div>`;
    return;
  }
  if (S.view === 'printers' && !userIsTyping(view)) renderPrinters();
  renderChrome();
}

async function loadDevices() {
  try {
    S.devices = await api.invoke('drivers:devices');
  } catch {
    S.devices = [];
  }
  $('#navDrivers').textContent = S.devices.length || '';
  if (S.view === 'printers' && S.loaded && !userIsTyping($('#view-printers'))) renderPrinters();
}

function tile(p) {
  const st = printerStatus(p.status);
  const netw = isNetwork(p);
  const webOn = S.info.config.web.enabled;
  const sharePath = `\\\\${S.info.hostname}\\${p.shareName}`;
  const printing = p.jobs > 0 || /Printing|Processing|Busy|IOActive/.test(p.status);

  const shareSub = netw
    ? 'Сетевое подключение нельзя расшарить повторно'
    : p.shared
    ? esc(sharePath)
    : 'Подключение по пути \\\\ИМЯ-ПК\\Принтер';
  const rawSub = p.raw.enabled
    ? p.raw.error
      ? `<small class="err">${esc(p.raw.error)}</small>`
      : `<small class="sel">${esc(mainIp())}:${p.raw.port} — без пароля, драйвер ставится на клиенте</small>`
    : '<small>Подключение по IP, как к сетевому принтеру</small>';
  const webSub = !webOn ? 'Веб-сервер выключен в настройках' : p.web ? esc(webUrl() || '') : 'Файлы с телефона через браузер';

  return `<article class="tile" data-name="${esc(p.name)}">
    <div class="tile-head">
      ${illustration(st.kind, printing, false)}
      <div class="tile-title">
        <div class="tile-name">${esc(p.name)}</div>
        <div class="tile-meta" title="${esc(p.driver)} — ${esc(p.port)}">${esc(p.driver)} — ${esc(p.port)}</div>
        <div class="tile-tags">
          <span class="tag ${st.kind}"><i></i>${esc(st.label)}</span>
          ${p.name === S.default ? '<span class="tag">По умолчанию</span>' : ''}
          ${netw ? '<span class="tag">Сетевой</span>' : ''}
          ${p.jobs ? `<span class="tag m">${p.jobs} в очереди</span>` : ''}
        </div>
      </div>
    </div>
    <div class="inks">
      <div class="ink c ${p.shared ? 'on' : ''}">
        <span class="ink-dot">${I.share}</span>
        <div class="ink-text"><b>Общий доступ Windows</b><small class="sel">${shareSub}</small></div>
        ${p.shared ? `<button class="btn sm ghost" data-act="copyShare" title="Скопировать путь">${I.copy}</button>` : ''}
        ${netw ? '' : sw('data-act="share" aria-label="Общий доступ Windows"', p.shared, 'c')}
      </div>
      <div class="ink m ${p.raw.enabled && !p.raw.error ? 'on' : ''}">
        <span class="ink-dot">${I.raw}</span>
        <div class="ink-text"><b>RAW-порт</b>${rawSub}</div>
        <input class="port" type="number" min="1" max="65535" data-act="rawport" value="${p.raw.port || ''}" placeholder="9100" aria-label="Номер порта">
        ${sw('data-act="raw" aria-label="RAW-порт"', p.raw.enabled, 'm')}
      </div>
      <div class="ink y ${p.web && webOn ? 'on' : ''}">
        <span class="ink-dot">${I.web}</span>
        <div class="ink-text"><b>Веб-печать</b><small class="sel">${webSub}</small></div>
        ${sw(`data-act="web" aria-label="Веб-печать" ${webOn ? '' : 'disabled'}`, p.web, 'y')}
      </div>
    </div>
    <div class="tile-actions">
      <button class="btn sm primary" data-act="print">${I.file}Печать файла</button>
      <button class="btn sm" data-act="queue">Очередь${p.jobs ? ` · ${p.jobs}` : ''}</button>
      <button class="btn sm" data-act="test">Пробная страница</button>
      <span class="spacer"></span>
      ${p.name !== S.default ? '<button class="btn sm ghost" data-act="default">Сделать основным</button>' : ''}
      ${
        /Paused/.test(p.status)
          ? '<button class="btn sm ghost" data-act="resume">Возобновить</button>'
          : '<button class="btn sm ghost" data-act="pause">Пауза</button>'
      }
    </div>
  </article>`;
}

function hostPanel() {
  const c = S.info.config;
  const url = webUrl();
  return `<section class="panel host">
      <div class="host-label">Этот компьютер</div>
      <div class="host-name sel">${esc(S.info.hostname)}</div>
      <div class="host-ips">${S.info.ips.map((ip) => `<code>${esc(ip)}</code>`).join('') || '<span class="muted">Нет сети</span>'}</div>
      <div class="host-row">
        <div class="grow"><b>Запуск вместе с Windows</b><small>Серверы печати стартуют сами</small></div>
        ${sw('data-act="autostart" aria-label="Запуск вместе с Windows"', !!S.info.autostart)}
      </div>
      <div class="host-row">
        <div class="grow"><b>Настроить общий доступ</b><small>Сеть, брандмауэр, драйверы, принтеры — одной кнопкой</small></div>
        <button class="btn primary sm" data-act="autosetup">Автонастройка</button>
      </div>
      ${
        c.web.enabled && url
          ? `<div class="qrbox"><img alt="QR-код веб-печати" ${S.qr ? `src="${S.qr}"` : ''} data-qr>
              <div><a data-open="${esc(url)}">${esc(url.replace(/^http:\/\//, '').replace(/\/$/, ''))}</a>
              <small>Наведите камеру телефона, чтобы печатать с него</small></div></div>`
          : ''
      }
    </section>`;
}

function feedPanel() {
  const items = S.log.slice(0, 7);
  return `<section class="panel feed">
      <h2>Последние задания</h2>
      ${
        items.length
          ? items
              .map(
                (j) => `<div class="feed-item">
              <span class="feed-dot src-${srcClass(j.source)}"></span>
              <div class="grow"><b title="${esc(j.document)}">${esc(j.document || 'Документ')}</b>
                <small>${esc(j.ip || 'этот ПК')} → ${esc(j.printer)}${
                  j.status === 'error' ? ` · <span style="color:var(--bad)">ошибка</span>` : ''
                }</small></div>
              <span class="when">${fmtTime(j.time, true)}</span></div>`
              )
              .join('')
          : '<div class="feed-empty">Задания с других устройств появятся здесь.</div>'
      }
    </section>`;
}

function renderPrinters() {
  const view = $('#view-printers');
  const byName = (a, b) => a.name.localeCompare(b.name, 'ru');
  let real = S.printers.filter((p) => !isVirtual(p)).sort(byName);
  let virt = S.printers.filter(isVirtual).sort(byName);
  let note = '';
  if (!real.length && virt.length) {
    // nothing physical: show the virtual ones as normal printers so the app is still usable for tests
    note = `<div class="panel panel-pad" style="margin-bottom:18px"><h2>Физический принтер не найден</h2>
      <p class="lead" style="margin-bottom:0">Windows видит только виртуальные принтеры — они показаны ниже, на них тоже можно открыть доступ.
      Подключите принтер по USB и установите драйвер, или поставьте эмулятор PrintSim.</p></div>`;
    real = virt;
    virt = [];
  }
  const fixable = S.devices.filter((d) => d.bundled);
  const alertHtml = fixable.length
    ? `<div class="alert"><div class="grow"><b>Подключён ${esc(fixable[0].name)}, но у него нет драйвера</b>
        <small>В PrintShare есть подходящий драйвер — ${esc(fixable[0].bundled.title)}</small></div>
        <button class="btn ink-c" data-act="fixDriver" data-id="${esc(fixable[0].bundled.id)}">Установить драйвер</button></div>`
    : '';
  const main = real.length
    ? `${alertHtml}${note}<div class="tiles">${real.map(tile).join('')}</div>`
    : `${alertHtml}<div class="panel empty"><h3>Windows не вернула ни одного принтера</h3>
        <p>Проверьте, что служба «Диспетчер печати» запущена, затем обновите список. Если не помогает — откройте диагностику.</p>
        <div class="row" style="justify-content:center"><button class="btn primary" data-act="refresh">${I.refresh}Обновить список</button>
        <button class="btn" data-act="diag">Диагностика</button></div></div>`;
  view.innerHTML = `<div class="printers-layout">
      <div>
        ${main}
        ${
          virt.length
            ? `<details class="virtuals"><summary>Виртуальные принтеры (${virt.length})</summary><div class="vlist">${virt
                .map(
                  (p) => `<div class="vitem" data-name="${esc(p.name)}"><span title="${esc(p.name)}">${esc(p.name)}</span>
                  <button class="btn sm ghost" data-act="print">Печать</button></div>`
                )
                .join('')}</div></details>`
            : ''
        }
      </div>
      <aside class="aside">${hostPanel()}${feedPanel()}</aside>
    </div>`;
  loadQr();
}

async function loadQr() {
  const img = $('[data-qr]');
  const url = webUrl();
  if (!img || !url) return;
  if (S.qr && S.qrFor === url) {
    img.src = S.qr;
    return;
  }
  try {
    S.qr = await api.invoke('qr:make', url);
    S.qrFor = url;
    $$('[data-qr]').forEach((i) => (i.src = S.qr));
  } catch {}
}

async function toggleAutostart(input) {
  const want = input.checked;
  if (!(await needAdmin('Автозапуск'))) {
    input.checked = !want;
    return;
  }
  const box = input.closest('.switch');
  box.classList.add('busy');
  try {
    await act(null, () => api.invoke('system:setAutostart', want), want ? 'PrintShare будет запускаться вместе с Windows' : 'Автозапуск выключен');
    S.info.autostart = want;
  } catch {
    input.checked = !want;
  } finally {
    box.classList.remove('busy');
  }
}

function bindPrintersView() {
  const view = $('#view-printers');
  view.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const card = btn.closest('[data-name]');
    const name = card && card.dataset.name;
    const p = S.printers.find((x) => x.name === name);
    switch (btn.dataset.act) {
      case 'refresh':
        S.loaded = false;
        return quiet(act(btn, () => loadPrinters()));
      case 'diag':
        setView('settings');
        return runDiagnostics();
      case 'fixDriver':
        if (!(await needAdmin('Установка драйвера'))) return;
        await quiet(act(btn, () => api.invoke('drivers:installBundled', btn.dataset.id, { scanner: true }), 'Драйвер установлен. Принтер появится через несколько секунд'));
        S.devices = [];
        setTimeout(() => loadPrinters(true).then(loadDevices), 5000);
        return;
      case 'autosetup':
        return setView('setup');
      case 'copyShare':
        return quiet(act(null, () => api.invoke('app:copy', `\\\\${S.info.hostname}\\${p.shareName}`), 'Путь скопирован'));
      case 'print':
        await quiet(act(btn, () => api.invoke('printers:printFile', name), (r) => (r.count ? `Отправлено на печать: ${r.count}` : 'Файл не выбран')));
        return loadPrinters(true);
      case 'queue':
        S.queuePrinter = name;
        return setView('queue');
      case 'test':
        return quiet(act(btn, () => api.invoke('printers:test', name), 'Пробная страница отправлена'));
      case 'default':
        await quiet(act(btn, () => api.invoke('printers:default', name), 'Основной принтер изменён'));
        return loadPrinters(true);
      case 'pause':
        if (!(await needAdmin('Пауза принтера'))) return;
        await quiet(act(btn, () => api.invoke('printers:pause', name), 'Принтер приостановлен'));
        return loadPrinters(true);
      case 'resume':
        if (!(await needAdmin('Возобновление печати'))) return;
        await quiet(act(btn, () => api.invoke('printers:resume', name), 'Печать возобновлена'));
        return loadPrinters(true);
    }
  });

  view.addEventListener('change', async (e) => {
    const input = e.target.closest('input[data-act]');
    if (!input) return;
    const kind = input.dataset.act;
    if (kind === 'autostart') return toggleAutostart(input);

    const card = input.closest('.tile');
    const name = card.dataset.name;
    const p = S.printers.find((x) => x.name === name);

    if (kind === 'share') {
      const want = input.checked;
      input.checked = !want; // stays as it was until Windows confirms
      if (!(await needAdmin('Общий доступ'))) return;
      if (want) {
        const sn = await modal({
          title: 'Открыть общий доступ',
          text: `Другие компьютеры смогут подключить «${esc(name)}» по сетевому пути.`,
          body: `<div class="field"><label for="shareName">Сетевое имя принтера</label>
                 <input type="text" id="shareName" value="${esc(sanitizeShare(name))}" maxlength="80"></div>`,
          okText: 'Открыть доступ',
          okClass: 'ink-c',
          onOk: (root) => api.invoke('printers:share', name, sanitizeShare($('#shareName', root).value)),
        });
        if (sn) toast(`Доступ открыт: \\\\${S.info.hostname}\\${sn}`, 'ok');
      } else {
        const ok = await confirmBox('Закрыть общий доступ?', `Компьютеры, подключённые к «${esc(name)}», перестанут на нём печатать.`, 'Закрыть доступ');
        if (ok) await quiet(act(null, () => api.invoke('printers:unshare', name), 'Общий доступ закрыт'));
      }
      return loadPrinters(true);
    }

    if (kind === 'raw' || kind === 'rawport') {
      const enabled = kind === 'raw' ? input.checked : p.raw.enabled;
      if (kind === 'rawport' && !enabled) return;
      const port = Number($('input[data-act=rawport]', card).value) || undefined;
      const box = card.querySelector('[data-act=raw]').closest('.switch');
      box.classList.add('busy');
      try {
        const r = await act(null, () => api.invoke('printers:setRaw', name, { enabled, port }));
        S.printers = r.printers;
        const np = r.printers.find((x) => x.name === name);
        if (enabled && np) toast(`RAW-порт открыт: ${mainIp()}:${np.raw.port}`, 'ok');
        else if (!enabled) toast('RAW-порт закрыт', 'ok');
      } catch {}
      box.classList.remove('busy');
      if (document.activeElement) document.activeElement.blur();
      renderPrinters();
      renderChrome();
      return;
    }

    if (kind === 'web') {
      try {
        const r = await act(null, () => api.invoke('printers:setWeb', name, input.checked), input.checked ? 'Веб-печать включена' : 'Веб-печать выключена');
        S.printers = r.printers;
      } catch {}
      renderPrinters();
      renderChrome();
    }
  });
}

// ------------------------------------------------------------------ queue view

async function renderQueue(full = false) {
  const view = $('#view-queue');
  const list = S.printers;
  if (!S.queuePrinter || !list.some((p) => p.name === S.queuePrinter)) {
    const first = list.find((p) => p.jobs) || list.find((p) => !isVirtual(p)) || list[0];
    S.queuePrinter = first ? first.name : null;
  }
  if (!list.length) {
    view.innerHTML = '<div class="panel empty"><h3>Нет принтеров</h3></div>';
    return;
  }
  if (full || !$('#queueTable', view)) {
    const ordered = [...list].sort((a, b) => Number(isVirtual(a)) - Number(isVirtual(b)));
    view.innerHTML = `
      <div class="chips">${ordered
        .map(
          (p) => `<button class="chip ${p.name === S.queuePrinter ? 'active' : ''}" data-chip="${esc(p.name)}">${esc(p.name)}${
            p.jobs ? `<em>${p.jobs}</em>` : ''
          }</button>`
        )
        .join('')}</div>
      <div class="toolbar">
        <span class="note grow">Отменять чужие задания можно с правами администратора.</span>
        <button class="btn sm" data-q="refresh">${I.refresh}Обновить</button>
        <button class="btn sm" data-q="spooler">Перезапустить службу печати</button>
        <button class="btn sm danger" data-q="clear">Очистить очередь</button>
      </div>
      <div class="panel" id="queueTable"><div class="empty"><span class="spinner"></span></div></div>`;
  }
  await loadJobs();
}

async function loadJobs() {
  if (!S.queuePrinter || S.queueBusy) return;
  S.queueBusy = true;
  const printer = S.queuePrinter;
  try {
    S.jobs = await api.invoke('jobs:list', printer);
  } catch (e) {
    S.jobs = [];
    const t = $('#queueTable');
    if (t) t.innerHTML = `<div class="empty"><h3>Не удалось получить очередь</h3><p>${esc(e.message)}</p></div>`;
    return;
  } finally {
    S.queueBusy = false;
  }
  const t = $('#queueTable');
  if (!t || printer !== S.queuePrinter) return;
  if (!S.jobs.length) {
    t.innerHTML = '<div class="empty"><h3>Очередь пуста</h3><p>Новые задания появятся здесь сами.</p></div>';
    return;
  }
  t.innerHTML = `<table>
    <thead><tr><th>Документ</th><th>Отправитель</th><th>Состояние</th><th>Страницы</th><th class="num">Размер</th><th>Время</th><th></th></tr></thead>
    <tbody>${S.jobs
      .map((j) => {
        const paused = /Paused/.test(j.status);
        const pct = j.pages ? Math.round((j.printed / j.pages) * 100) : 0;
        return `<tr data-id="${j.id}">
          <td><div class="main sel">${esc(j.document)}</div></td>
          <td><div>${esc(j.user)}</div><div class="sub">${esc(j.computer)}</div></td>
          <td>${esc(jobStatusLabel(j.status))}</td>
          <td>${j.pages ? `<span class="meter"><i style="width:${pct}%"></i></span>${j.printed}/${j.pages}` : '—'}</td>
          <td class="num">${fmtSize(j.size)}</td>
          <td>${esc(String(j.submitted).slice(11) || j.submitted)}</td>
          <td class="actions">
            ${paused ? '<button class="btn sm" data-j="resume">Продолжить</button>' : '<button class="btn sm ghost" data-j="pause">Пауза</button>'}
            <button class="btn sm danger" data-j="cancel">Отменить</button>
          </td></tr>`;
      })
      .join('')}</tbody></table>`;
}

function bindQueueView() {
  const view = $('#view-queue');
  view.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      S.queuePrinter = chip.dataset.chip;
      $$('.chip', view).forEach((c) => c.classList.toggle('active', c === chip));
      $('#queueTable').innerHTML = '<div class="empty"><span class="spinner"></span></div>';
      return loadJobs();
    }
    const q = e.target.closest('[data-q]');
    const j = e.target.closest('[data-j]');
    const printer = S.queuePrinter;
    if (q) {
      if (q.dataset.q === 'refresh') return quiet(act(q, loadJobs));
      if (q.dataset.q === 'clear') {
        if (await confirmBox('Очистить очередь?', `Все задания принтера «${esc(printer)}» будут удалены.`, 'Очистить'))
          await quiet(act(q, () => api.invoke('jobs:clear', printer), 'Очередь очищена'));
        return loadJobs();
      }
      if (q.dataset.q === 'spooler') {
        if (!(await needAdmin('Перезапуск службы печати'))) return;
        if (await confirmBox('Перезапустить службу печати?', 'Печать на всех принтерах прервётся на несколько секунд. Помогает, когда задания «зависли».', 'Перезапустить', false))
          await quiet(act(q, () => api.invoke('system:restartSpooler'), 'Служба печати перезапущена'));
        return loadJobs();
      }
    }
    if (j) {
      const id = Number(j.closest('tr').dataset.id);
      const map = { cancel: ['jobs:cancel', 'Задание отменено'], pause: ['jobs:pause', 'Задание приостановлено'], resume: ['jobs:resume', 'Задание продолжено'] };
      await quiet(act(j, () => api.invoke(map[j.dataset.j][0], printer, id), map[j.dataset.j][1]));
      loadJobs();
    }
  });
}

// ------------------------------------------------------------------ network view

function connectedTo(peer, pr) {
  const names = pr.share ? [`\\\\${peer.address}\\${pr.share}`, `\\\\${peer.host}\\${pr.share}`].map((x) => x.toLowerCase()) : [];
  return S.printers.some((p) => names.includes(p.name.toLowerCase()) || (pr.raw && p.port === `PS_${peer.address}_${pr.raw}`));
}

function peerCard(peer, i) {
  const rows = peer.printers.length
    ? peer.printers
        .map((pr, k) => {
          const st = printerStatus(pr.status);
          const done = connectedTo(peer, pr);
          return `<div class="peer-printer">
            <div class="grow"><b>${esc(pr.name)}</b><small>${esc(pr.driver)}</small></div>
            <span class="tag ${st.kind}"><i></i>${esc(st.label)}</span>
            ${
              done
                ? '<span class="tag ok">Подключён</span>'
                : `${pr.share ? `<button class="btn sm ink-c" data-peer="${i}" data-pi="${k}" data-n="share">Подключить</button>` : ''}
                   ${pr.raw ? `<button class="btn sm" data-peer="${i}" data-pi="${k}" data-n="raw">По IP :${pr.raw}</button>` : ''}`
            }
          </div>`;
        })
        .join('')
    : '<div class="peer-printer muted">Доступ к принтерам не открыт</div>';
  return `<article class="panel peer">
    <div class="peer-head">
      <div class="peer-avatar">${I.pc}</div>
      <div class="grow"><div class="peer-name">${esc(peer.host)}</div><div class="muted sel" style="font-size:12.5px">${esc(peer.address)}</div></div>
      ${peer.webPort ? `<button class="btn sm ghost" data-open="http://${esc(peer.address)}:${peer.webPort}/">Веб-печать</button>` : ''}
    </div>${rows}</article>`;
}

async function driverOptions() {
  S.drvOpts = await api.invoke('net:driverOptions');
  return S.drvOpts;
}

/** Best driver for a remote printer: installed with the same name, else a bundled match. */
function pickDriver(opts, wanted, model) {
  const w = String(wanted || '').toLowerCase();
  const inst = opts.installed.find((d) => d.toLowerCase() === w);
  if (inst) return { name: inst, bundled: false };
  const keys = [w, String(model || '').toLowerCase()].filter(Boolean);
  const b = opts.bundled.find((x) => {
    const n = x.name.toLowerCase();
    const core = n.replace(/^\S+\s+/, ''); // "canon mf3010" -> "mf3010"
    return keys.some((k) => k === n || k.includes(core));
  });
  return b ? { name: b.name, bundled: true } : null;
}

async function rawConnectDialog({ host = '', port = 9100, name = '', driver = '', model = '' } = {}) {
  let opts;
  try {
    opts = await driverOptions();
  } catch (e) {
    return toast(e.message, 'bad');
  }
  const pick = pickDriver(opts, driver, model);
  const missing = driver && !pick;
  const ok = await modal({
    title: 'Подключить принтер по IP',
    text:
      'Будет создан «Стандартный порт TCP/IP». На этом компьютере нужен драйвер этой модели.' +
      (missing ? ` Драйвер «${esc(driver)}» не найден — установите его во вкладке «Драйверы» или с сайта производителя.` : '') +
      (pick && pick.bundled ? ' Драйвер встроен в PrintShare и установится автоматически.' : ''),
    body: `
      <div class="form-row" style="margin-bottom:14px"><div class="field grow"><label>Адрес</label><input type="text" id="rHost" value="${esc(host)}"></div>
      <div class="field"><label>Порт</label><input type="number" id="rPort" class="port" value="${port}"></div></div>
      <div class="field"><label>Имя принтера на этом ПК</label><input type="text" id="rName" value="${esc(name)}"></div>
      <div class="field"><label>Драйвер</label><select id="rDriver">
        ${opts.bundled.length ? `<optgroup label="Встроенные в PrintShare — установятся сами">${opts.bundled
          .map((b) => `<option value="${esc(b.name)}" ${pick && pick.name === b.name ? 'selected' : ''}>${esc(b.name)}</option>`)
          .join('')}</optgroup>` : ''}
        <optgroup label="Установленные на этом ПК">${opts.installed
          .map((d) => `<option value="${esc(d)}" ${pick && pick.name === d ? 'selected' : ''}>${esc(d)}</option>`)
          .join('')}</optgroup></select></div>`,
    okText: 'Подключить',
    onOk: (root) =>
      api.invoke('net:connectRaw', {
        host: $('#rHost', root).value.trim(),
        port: Number($('#rPort', root).value) || 9100,
        name: $('#rName', root).value.trim(),
        driver: $('#rDriver', root).value,
      }),
  });
  if (ok) {
    toast('Принтер подключён', 'ok');
    await loadPrinters(true);
    renderNetwork();
  }
}

function renderNetwork() {
  const view = $('#view-network');
  if (userIsTyping(view)) return;
  const disc = S.info.config.discovery;
  const netPrinters = S.printers.filter(isNetwork);
  const ip = mainIp();
  view.innerHTML = `<div class="stack">
    <section>
      ${
        S.peers.length
          ? `<div class="peers">${S.peers.map(peerCard).join('')}</div>`
          : `<div class="panel empty">${
              disc
                ? '<span class="spinner"></span><h3 style="margin-top:14px">Ищу компьютеры с PrintShare</h3><p>Запустите программу на компьютере с принтером — он появится здесь сам, обычно за 5 секунд.</p>'
                : '<h3>Обнаружение выключено</h3><p>Включите его в настройках, чтобы видеть другие компьютеры.</p>'
            }</div>`
      }
    </section>

    <div class="two">
      <section class="panel panel-pad">
        <h2>По сетевому пути</h2>
        <p class="lead">Общий доступ Windows. Драйвер загрузится с компьютера, где стоит принтер.</p>
        <div class="form-row">
          <div class="field grow"><label>Путь</label><input type="text" id="uncPath" placeholder="\\\\КОМПЬЮТЕР\\Принтер"></div>
          <button class="btn ink-c" data-n="unc">Подключить</button>
        </div>
      </section>
      <section class="panel panel-pad">
        <h2>По IP-адресу</h2>
        <p class="lead">RAW-порт PrintShare, сетевой принтер или принт-сервер. Пароль не нужен.</p>
        <div class="form-row">
          <div class="field grow"><label>IP-адрес</label><input type="text" id="ipHost" placeholder="192.168.1.10"></div>
          <div class="field"><label>Порт</label><input type="number" id="ipPort" class="port" value="9100"></div>
          <button class="btn ink-m" data-n="ip">Далее</button>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel-pad" style="padding-bottom:6px"><h2>Подключённые сетевые принтеры</h2></div>
      ${
        netPrinters.length
          ? `<table><thead><tr><th>Принтер</th><th>Порт</th><th>Состояние</th><th></th></tr></thead><tbody>${netPrinters
              .map((p) => {
                const st = printerStatus(p.status);
                return `<tr data-name="${esc(p.name)}"><td class="main">${esc(p.name)}</td><td><code>${esc(p.port)}</code></td>
                <td><span class="tag ${st.kind}"><i></i>${esc(st.label)}</span></td>
                <td class="actions"><button class="btn sm danger" data-n="remove">Удалить</button></td></tr>`;
              })
              .join('')}</tbody></table>`
          : '<p class="lead" style="padding:0 22px 16px;margin:0">Пока нет. Подключите принтер другого компьютера выше.</p>'
      }
    </section>

    <section class="panel panel-pad">
      <h2>Без PrintShare</h2>
      <p class="lead">Как подключиться к принтерам этого компьютера с других устройств.</p>
      <div class="howto">
        <div class="howto-card"><h3><span class="src raw"><i></i></span>Windows по IP</h3><ol>
          <li>Включите RAW-порт на карточке принтера.</li>
          <li>Параметры → Принтеры → Добавить → «Нужный принтер отсутствует в списке».</li>
          <li>«По TCP/IP-адресу»: <code>${esc(ip)}</code>, снимите «Опросить принтер».</li>
          <li>Тип «Особое» → RAW, порт с карточки, без SNMP. Выберите драйвер.</li></ol></div>
        <div class="howto-card"><h3><span class="src local"><i></i></span>Windows, общий доступ</h3><ol>
          <li>Включите общий доступ на карточке.</li>
          <li>Win + R → <code>\\\\${esc(S.info.hostname)}</code> → двойной щелчок по принтеру.</li>
          <li>При запросе — логин и пароль пользователя этого ПК.</li></ol></div>
        <div class="howto-card"><h3><span class="src web"><i></i></span>Телефон</h3><ol>
          <li>Включите веб-печать на карточке.</li>
          <li>Откройте <code>${esc(webUrl() || `http://${ip}:${S.info.config.web.port}/`)}</code> или QR-код на главной.</li></ol></div>
        <div class="howto-card"><h3>Linux и macOS</h3><ol><li>CUPS → адрес <code>socket://${esc(ip)}:9100</code></li></ol></div>
      </div>
    </section></div>`;
}

function bindNetworkView() {
  const view = $('#view-network');
  view.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-n]');
    if (!b) return;
    const kind = b.dataset.n;
    if (kind === 'share' || kind === 'raw') {
      const peer = S.peers[Number(b.dataset.peer)];
      const pr = peer && peer.printers[Number(b.dataset.pi)];
      if (!pr) return;
      if (kind === 'share') {
        await quiet(act(b, () => api.invoke('net:connectShared', `\\\\${peer.address}\\${pr.share}`), 'Принтер подключён'));
        await loadPrinters(true);
        return renderNetwork();
      }
      if (!(await needAdmin('Создание порта TCP/IP'))) return;
      const label = `${pr.name} (${peer.host})`;
      let opts;
      try {
        opts = await driverOptions();
      } catch (e) {
        return toast(e.message, 'bad');
      }
      const pick = pickDriver(opts, pr.driver, pr.name);
      if (pick && !S.printers.some((p) => p.name === label)) {
        // driver is here (or bundled): connect in one click
        await quiet(
          act(
            b,
            () => api.invoke('net:connectRaw', { host: peer.address, port: pr.raw, name: label, driver: pick.name }),
            pick.bundled ? `Драйвер ${pick.name} установлен, принтер подключён` : 'Принтер подключён'
          )
        );
        await loadPrinters(true);
        return renderNetwork();
      }
      return rawConnectDialog({ host: peer.address, port: pr.raw, name: label, driver: pr.driver, model: pr.name });
    }
    if (kind === 'unc') {
      const v = $('#uncPath').value.trim();
      if (!v) return toast('Введите путь вида \\\\КОМПЬЮТЕР\\Принтер', 'bad');
      await quiet(act(b, () => api.invoke('net:connectShared', v), 'Принтер подключён'));
      await loadPrinters(true);
      return renderNetwork();
    }
    if (kind === 'ip') {
      const h = $('#ipHost').value.trim();
      if (!h) return toast('Введите IP-адрес', 'bad');
      if (!(await needAdmin('Создание порта TCP/IP'))) return;
      return rawConnectDialog({ host: h, port: Number($('#ipPort').value) || 9100, name: `Принтер ${h}` });
    }
    if (kind === 'remove') {
      const name = b.closest('tr').dataset.name;
      if (await confirmBox('Удалить принтер?', `«${esc(name)}» будет удалён с этого компьютера.`, 'Удалить')) {
        await quiet(act(b, () => api.invoke('net:remove', name), 'Принтер удалён'));
        await loadPrinters(true);
        renderNetwork();
      }
    }
  });
}

// ------------------------------------------------------------------ log view

async function loadLog() {
  try {
    S.log = await api.invoke('log:list');
  } catch (e) {
    toast(e.message, 'bad');
  }
  renderLog();
}

function renderLog() {
  const view = $('#view-log');
  const filters = [
    ['all', 'Все'],
    ['raw', 'RAW-порт'],
    ['web', 'Веб'],
    ['local', 'Этот ПК'],
  ];
  const list = S.log.filter((j) => S.logFilter === 'all' || srcClass(j.source) === S.logFilter);
  const status = (j) =>
    ({
      ok: '<span class="tag ok"><i></i>Отправлено</span>',
      printing: '<span class="tag info"><i></i>Печать</span>',
      error: '<span class="tag bad"><i></i>Ошибка</span>',
      rejected: '<span class="tag warn"><i></i>Отклонено</span>',
    }[j.status] || esc(j.status));
  view.innerHTML = `
    <div class="toolbar">
      <div class="chips" style="margin:0">${filters
        .map(([k, l]) => `<button class="chip ${S.logFilter === k ? 'active' : ''}" data-f="${k}">${l}</button>`)
        .join('')}</div>
      <span class="grow"></span>
      <button class="btn sm danger" data-l="clear" ${S.log.length ? '' : 'disabled'}>Очистить журнал</button>
    </div>
    <div class="panel">${
      list.length
        ? `<table><thead><tr><th>Время</th><th>Канал</th><th>Откуда</th><th>Принтер</th><th>Документ</th><th class="num">Размер</th><th>Статус</th></tr></thead>
        <tbody>${list
          .map(
            (j) => `<tr>
          <td style="white-space:nowrap">${fmtTime(j.time)}</td>
          <td><span class="src ${srcClass(j.source)}"><i></i>${esc(j.source)}</span></td>
          <td class="sel">${esc(j.ip || '—')}${j.user ? `<div class="sub">${esc(j.user)}</div>` : ''}</td>
          <td>${esc(j.printer)}</td>
          <td class="sel"><div class="main">${esc(j.document || '—')}</div>${
              j.status === 'error' || j.status === 'rejected' ? `<div class="sub" style="color:var(--bad)">${esc(j.message)}</div>` : ''
            }</td>
          <td class="num">${j.size ? fmtSize(j.size) : '—'}</td>
          <td>${status(j)}</td></tr>`
          )
          .join('')}</tbody></table>`
        : '<div class="empty"><h3>Записей нет</h3><p>Здесь появятся задания, отправленные с других устройств.</p></div>'
    }</div>`;
}

function bindLogView() {
  $('#view-log').addEventListener('click', async (e) => {
    const f = e.target.closest('[data-f]');
    if (f) {
      S.logFilter = f.dataset.f;
      return renderLog();
    }
    const b = e.target.closest('[data-l]');
    if (!b) return;
    if (await confirmBox('Очистить журнал?', 'История заданий будет удалена.', 'Очистить')) {
      await quiet(act(b, () => api.invoke('log:clear'), 'Журнал очищен'));
      loadLog();
    }
  });
}

// ------------------------------------------------------------------ settings view

async function renderSettings() {
  const view = $('#view-settings');
  const c = S.info.config;
  view.innerHTML = `<div class="settings">
    <div class="stack">
      <section class="panel panel-pad">
        <h2>Запуск</h2>
        <p class="lead">Чтобы другие устройства могли печатать сразу после включения компьютера.</p>
        <div class="autostart-hero">
          ${I.power}
          <div class="set-text"><b>Запускать вместе с Windows</b><small>PrintShare стартует в трее при входе в систему, без окон и запросов</small></div>
          ${sw('data-act="autostart" aria-label="Запуск вместе с Windows"', !!S.info.autostart)}
        </div>
        <div class="set-row"><div class="set-text"><b>Уведомления о заданиях</b><small>Сообщение Windows, когда кто-то печатает</small></div>${sw('id="sNotify"', c.notifications)}</div>
      </section>

      <section class="panel panel-pad">
        <h2>Веб-печать</h2>
        <p class="lead">Страница, с которой телефоны и любые устройства отправляют файлы на печать.</p>
        <div class="set-row"><div class="set-text"><b>Веб-сервер</b><small>${
          S.info.web.running ? `Работает: ${esc(webUrl() || '')}` : esc(S.info.web.error || 'Остановлен')
        }</small></div>${sw('id="sWebOn"', c.web.enabled, 'y')}</div>
        <div class="set-row"><div class="set-text"><b>Порт</b><small>По умолчанию 8631</small></div><input type="number" id="sWebPort" class="port" value="${c.web.port}"></div>
        <div class="set-row"><div class="set-text"><b>PIN-код</b><small>Пусто — без PIN. До 8 цифр.</small></div>
          <input type="password" id="sWebPin" value="${esc(c.web.pin)}" style="width:130px" inputmode="numeric" maxlength="8"></div>
        <div class="set-row"><div class="set-text"><b>Размер файла, не больше</b><small>Мегабайт</small></div>
          <input type="number" id="sWebMax" class="port" value="${c.web.maxMb}" min="1" max="500"></div>
        <div class="set-row"><span class="grow"></span><button class="btn primary" id="sWebSave">Сохранить</button></div>
      </section>

      <section class="panel panel-pad">
        <h2>Сеть и безопасность</h2>
        <div class="set-row"><div class="set-text"><b>Видимость в сети</b><small>Другие копии PrintShare находят этот компьютер (UDP 45454)</small></div>${sw('id="sDisc"', c.discovery)}</div>
        <div class="set-row"><div class="set-text"><b>Только локальная сеть</b><small>Не принимать задания с внешних адресов</small></div>${sw('id="sLan"', c.onlyLan)}</div>
        <div class="set-row"><div class="set-text"><b>Печать PDF и фото</b><small>Модуль SumatraPDF</small></div>${
          S.info.sumatra ? '<span class="tag ok"><i></i>Готов</span>' : '<span class="tag bad"><i></i>Не найден — выполните npm install</span>'
        }</div>
      </section>
    </div>

    <div class="stack">
      <section class="panel panel-pad">
        <h2>Брандмауэр Windows</h2>
        <p class="lead">Общий доступ к принтерам, обнаружение сети и порты PrintShare — только для частных сетей.</p>
        <div id="fwBox"><span class="spinner"></span></div>
      </section>
      <section class="panel panel-pad">
        <h2>Тип сети</h2>
        <p class="lead">В общедоступной сети Windows прячет компьютер от других. Для дома и офиса нужна «Частная».</p>
        <div id="netBox"><span class="spinner"></span></div>
      </section>
      <section class="panel panel-pad">
        <h2>Совместимость общего доступа</h2>
        <p class="lead">Нужно, только если при подключении к общему принтеру Windows показывает ошибку 0x0000011b или 0x00000709. Исправление снижает защиту RPC службы печати — применяйте в доверенной сети, на этом компьютере и на клиентах. RAW-порт этих ошибок не имеет.</p>
        <div id="compatBox"><span class="spinner"></span></div>
      </section>
      <section class="panel panel-pad">
        <h2>Служба печати</h2>
        <div class="set-row"><div class="set-text"><b>Диспетчер печати</b><small>Перезапуск помогает, если задания зависли</small></div>
          <button class="btn" id="sSpooler">Перезапустить</button></div>
      </section>
      <section class="panel panel-pad" id="diagPanel">
        <h2>Диагностика</h2>
        <p class="lead">Если принтеры не появляются или кнопки не срабатывают — проверьте связь с Windows и пришлите журнал.</p>
        <div class="set-row"><div class="set-text"><b>Безопасный режим PowerShell</b><small>Медленнее, но работает, если быстрый режим блокирует антивирус</small></div>
          ${sw('id="sSafe"', !!c.psSafeMode)}</div>
        <div id="diagBox"></div>
        <div class="set-row"><span class="grow"></span>
          <button class="btn" id="diagLog">Открыть журнал</button>
          <button class="btn primary" id="diagRun">Проверить</button></div>
      </section>
      <section class="panel panel-pad about">
        <h2>О программе</h2>
        <div class="about-row">
          <img src="../assets/icon.png" alt="" width="52" height="52">
          <div>
            <div class="about-name">PrintShare ${esc(S.info.version)}</div>
            <div class="muted">Общий доступ к принтерам в локальной сети · движок на Rust</div>
          </div>
        </div>
        <div class="set-row"><div class="set-text"><b>Автор</b><small>zyrvane</small></div></div>
        <div class="set-row"><div class="set-text"><b>Сделано с помощью Claude AI</b><small>Anthropic</small></div></div>
        <div class="set-row"><div class="set-text"><b>Исходный код</b><small>github.com/zyrvane/PrintShare</small></div>
          <button class="btn sm" data-open="https://github.com/zyrvane/PrintShare">Открыть</button></div>
      </section>
    </div></div>`;
  fillFirewall();
  fillNetwork();
  fillCompat();
}

async function runDiagnostics() {
  const box = $('#diagBox');
  const btn = $('#diagRun');
  if (!box) return;
  box.innerHTML = '<div class="set-row"><span class="spinner"></span><span class="muted">Проверяю…</span></div>';
  if (btn) btn.classList.add('busy');
  try {
    const d = await api.invoke('diag:run');
    const row = (label, ok, sub) => `<div class="set-row"><div class="set-text"><b>${label}</b><small class="sel">${sub}</small></div>
      <span class="tag ${ok ? 'ok' : 'bad'}"><i></i>${ok ? 'OK' : 'Ошибка'}</span></div>`;
    const modes = { fast: 'быстрый', safe: 'безопасный', starting: 'запуск' };
    box.innerHTML =
      row('Права администратора', d.admin, d.admin ? 'Есть' : 'Нет — часть функций недоступна') +
      row('Движок (Rust)', !d.engineError, d.engineError ? esc(d.engineError) : `Версия ${esc(d.engine.version)}, процесс ${d.engine.pid}`) +
      row('PowerShell', !d.psError, d.psError ? esc(d.psError) : `Версия ${esc(d.ps.psVersion)}, режим ${modes[d.ps.mode] || d.ps.mode}, ответ за ${d.ps.ms} мс`) +
      row('Список принтеров', !d.printersError && d.printers > 0, d.printersError ? esc(d.printersError) : `Найдено: ${d.printers}`) +
      row('Веб-сервер', d.web.running || !S.info.config.web.enabled, d.web.running ? `Порт ${d.web.port}` : esc(d.web.error || 'Выключен')) +
      `<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">Последние записи журнала</summary>
        <pre class="sel" style="white-space:pre-wrap;font:12px/1.5 var(--mono);color:var(--muted);max-height:260px;overflow:auto">${esc(
          (d.recent || []).join('\n') || 'Пусто'
        )}</pre><p class="muted" style="font-size:12px">Файл: <code>${esc(d.logFile || '')}</code></p></details>`;
  } catch (e) {
    box.innerHTML = `<p class="lead">${esc(e.message)}</p>`;
  } finally {
    if (btn) btn.classList.remove('busy');
  }
}

async function fillFirewall() {
  const box = $('#fwBox');
  if (!box) return;
  try {
    const f = await api.invoke('system:firewallStatus');
    const ports = [].concat(f.ownPorts || []).filter(Boolean);
    const row = (label, ok, sub) => `<div class="set-row"><div class="set-text"><b>${label}</b><small>${sub}</small></div>
        <span class="tag ${ok ? 'ok' : 'bad'}"><i></i>${ok ? 'Разрешено' : 'Закрыто'}</span></div>`;
    box.innerHTML =
      row('Общий доступ к принтерам', f.fileSharing.enabled > 0, `Правил включено: ${f.fileSharing.enabled} из ${f.fileSharing.total}`) +
      row('Обнаружение сети', f.discovery.enabled > 0, `Правил включено: ${f.discovery.enabled} из ${f.discovery.total}`) +
      row('Порты PrintShare', f.ownRules >= 2, ports.length ? `TCP ${esc(ports.join(', '))}, UDP 45454` : 'Правила ещё не созданы') +
      '<div class="set-row"><span class="grow"></span><button class="btn primary" id="fwFix">Настроить автоматически</button></div>';
  } catch (e) {
    box.innerHTML = `<p class="lead">${esc(e.message)}</p>`;
  }
}

async function fillNetwork() {
  const box = $('#netBox');
  if (!box) return;
  try {
    const list = await api.invoke('system:networkProfiles');
    const names = { Private: 'Частная', Public: 'Общедоступная', DomainAuthenticated: 'Доменная' };
    box.innerHTML = list.length
      ? list
          .map(
            (n) => `<div class="set-row"><div class="set-text"><b>${esc(n.alias)}</b><small>${esc(n.name)}</small></div>
          <span class="tag ${n.category === 'Public' ? 'warn' : 'ok'}"><i></i>${esc(names[n.category] || n.category)}</span>
          ${n.category === 'Public' ? `<button class="btn sm" data-private="${n.index}">Сделать частной</button>` : ''}</div>`
          )
          .join('')
      : '<p class="lead">Нет активных подключений</p>';
  } catch (e) {
    box.innerHTML = `<p class="lead">${esc(e.message)}</p>`;
  }
}

async function fillCompat() {
  const box = $('#compatBox');
  if (!box) return;
  try {
    const on = await api.invoke('system:compatStatus');
    box.innerHTML = `<div class="set-row"><div class="set-text"><b>Исправление</b><small>${on ? 'Применено' : 'Не применено'}</small></div>
      <button class="btn ${on ? '' : 'primary'}" id="compatBtn" data-on="${on ? 1 : 0}">${on ? 'Отменить' : 'Применить'}</button></div>`;
  } catch (e) {
    box.innerHTML = `<p class="lead">${esc(e.message)}</p>`;
  }
}

async function saveSettings(patch, msg = 'Сохранено') {
  try {
    await act(null, () => api.invoke('settings:save', patch), msg);
    await loadInfo();
    return true;
  } catch {
    return false;
  }
}

function bindSettingsView() {
  const view = $('#view-settings');
  view.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.dataset.act === 'autostart') return toggleAutostart(t);
    if (t.id === 'sWebOn') {
      await saveSettings({ web: { enabled: t.checked } }, t.checked ? 'Веб-сервер запущен' : 'Веб-сервер остановлен');
      await loadPrinters(true);
      return renderSettings();
    }
    if (t.id === 'sNotify') return saveSettings({ notifications: t.checked });
    if (t.id === 'sDisc') return saveSettings({ discovery: t.checked });
    if (t.id === 'sLan') return saveSettings({ onlyLan: t.checked });
    if (t.id === 'sSafe') {
      await quiet(act(null, () => api.invoke('diag:safeMode', t.checked), t.checked ? 'Включён безопасный режим PowerShell' : 'Включён быстрый режим PowerShell'));
      return runDiagnostics();
    }
  });
  view.addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.id === 'diagRun') return runDiagnostics();
    if (t.id === 'diagLog') return quiet(act(t, () => api.invoke('diag:openLog')));
    if (t.id === 'sWebSave') {
      t.classList.add('busy');
      const ok = await saveSettings({
        web: {
          port: Number($('#sWebPort').value),
          pin: $('#sWebPin').value,
          maxMb: Math.min(500, Math.max(1, Number($('#sWebMax').value) || 50)),
        },
      });
      t.classList.remove('busy');
      if (ok) renderSettings();
      return;
    }
    if (t.id === 'fwFix') {
      if (!(await needAdmin('Настройка брандмауэра'))) return;
      await quiet(act(t, () => api.invoke('system:firewallFix'), 'Брандмауэр настроен'));
      return fillFirewall();
    }
    if (t.dataset.private) {
      if (!(await needAdmin('Смена типа сети'))) return;
      await quiet(act(t, () => api.invoke('system:setPrivate', Number(t.dataset.private)), 'Сеть стала частной'));
      return fillNetwork();
    }
    if (t.id === 'compatBtn') {
      if (!(await needAdmin('Исправление совместимости'))) return;
      const enable = t.dataset.on !== '1';
      if (enable && !(await confirmBox('Применить исправление?', 'Изменятся параметры реестра службы печати, и она перезапустится.', 'Применить', false))) return;
      await quiet(act(t, () => api.invoke('system:compatFix', enable), enable ? 'Исправление применено' : 'Исправление отменено'));
      return fillCompat();
    }
    if (t.id === 'sSpooler') {
      if (!(await needAdmin('Перезапуск службы печати'))) return;
      await quiet(act(t, () => api.invoke('system:restartSpooler'), 'Служба печати перезапущена'));
    }
  });
}

// ------------------------------------------------------------------ automatic setup view

const MODE_INFO = {
  server: {
    title: 'Этот компьютер раздаёт принтер',
    text: 'Принтер подключён сюда по USB. Другие компьютеры и телефоны будут печатать на нём.',
    icon: '<svg viewBox="0 0 24 24"><path d="M7 8V3h10v5M6 17H4a1 1 0 0 1-1-1v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1h-2M7 14h10v7H7z"/></svg>',
  },
  client: {
    title: 'Этот компьютер печатает на чужой принтер',
    text: 'Принтера здесь нет. PrintShare найдёт принтеры других компьютеров и подключит их.',
    icon: '<svg viewBox="0 0 24 24"><path d="M3 5h18v11H3zM8 20h8M12 16v4"/></svg>',
  },
};
const CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';

async function renderSetup() {
  const view = $('#view-setup');
  if (!S.setupMode) {
    const hasPhysical = S.printers.some((p) => !isVirtual(p) && !isNetwork(p)) || S.devices.some((d) => d.bundled);
    S.setupMode = hasPhysical ? 'server' : 'client';
  }
  if (!S.setupSteps.length || S.setupStepsFor !== S.setupMode) {
    try {
      S.setupSteps = await api.invoke('setup:steps', S.setupMode);
      S.setupStepsFor = S.setupMode;
      if (!S.setupRunning && !S.setupDone) S.setupSelected = new Set(S.setupSteps.map((x) => x.id));
    } catch (e) {
      view.innerHTML = `<div class="panel empty"><h3>Не удалось загрузить шаги</h3><p>${esc(e.message)}</p></div>`;
      return;
    }
  }
  const sel = S.setupSelected || new Set();
  const st = S.setupState;
  const ran = S.setupRunning || S.setupDone;
  const rows = S.setupSteps
    .map((x) => {
      const s = st[x.id];
      let mark;
      if (s && s.status === 'running') mark = '<span class="step-mark"><span class="spinner"></span></span>';
      else if (s && s.status === 'ok') mark = `<span class="step-mark ok">${CHECK}</span>`;
      else if (s && s.status === 'error') mark = `<span class="step-mark error">${CROSS}</span>`;
      else if (ran) mark = '<span class="step-mark"></span>';
      else mark = `<input type="checkbox" data-step="${x.id}" ${sel.has(x.id) ? 'checked' : ''} aria-label="${esc(x.title)}">`;
      const skipped = ran && !sel.has(x.id);
      return `<div class="step ${skipped ? 'skipped' : ''}">${mark}
        <div class="step-text"><b>${esc(x.title)}</b><small>${esc(x.hint || '')}</small>
        ${s && s.message ? `<div class="result ${s.status === 'error' ? 'error' : ''}">${esc(s.message)}</div>` : ''}</div></div>`;
    })
    .join('');
  const okCount = Object.values(st).filter((x) => x.status === 'ok').length;
  const errCount = Object.values(st).filter((x) => x.status === 'error').length;
  let foot;
  if (S.setupRunning) foot = '<span class="spinner"></span><span class="muted">Настраиваю… не закрывайте программу</span>';
  else if (S.setupDone)
    foot = `<span class="tag ${errCount ? 'warn' : 'ok'}"><i></i>${errCount ? `Готово с ошибками: ${errCount}` : 'Готово'}</span>
      <span class="muted grow">${okCount} шагов выполнено.${
        S.setupMode === 'server'
          ? ' Теперь на другом компьютере откройте PrintShare → Автонастройка → «печатает на чужой принтер».'
          : ' Принтеры появились в Windows — печатайте из любой программы.'
      }</span>
      <button class="btn" data-s="again">Настроить заново</button>`;
  else
    foot = `<button class="btn primary lg" data-s="run" ${sel.size ? '' : 'disabled'}>Настроить автоматически</button>
      <span class="muted">Нужны права администратора. Займёт до минуты.</span>`;

  view.innerHTML = `
    <div class="modes">${['server', 'client']
      .map(
        (m) => `<button class="mode ${S.setupMode === m ? 'active' : ''}" data-mode="${m}" ${ran ? 'disabled' : ''}>
          ${MODE_INFO[m].icon}<div><b>${MODE_INFO[m].title}</b><small>${MODE_INFO[m].text}</small></div></button>`
      )
      .join('')}</div>
    <section class="panel"><div class="steps">${rows}</div><div class="setup-foot">${foot}</div></section>`;
}

function bindSetupView() {
  const view = $('#view-setup');
  view.addEventListener('click', async (e) => {
    const m = e.target.closest('[data-mode]');
    if (m && !S.setupRunning && !S.setupDone) {
      S.setupMode = m.dataset.mode;
      S.setupSteps = [];
      S.setupState = {};
      return renderSetup();
    }
    const b = e.target.closest('[data-s]');
    if (!b) return;
    if (b.dataset.s === 'again') {
      S.setupDone = false;
      S.setupState = {};
      S.setupSelected = new Set(S.setupSteps.map((x) => x.id));
      return renderSetup();
    }
    if (b.dataset.s === 'run') {
      if (!(await needAdmin('Автонастройка'))) return;
      S.setupRunning = true;
      S.setupState = {};
      renderSetup();
      try {
        await api.invoke('setup:run', S.setupMode, [...S.setupSelected]);
      } catch (err) {
        toast(err.message, 'bad');
      }
      S.setupRunning = false;
      S.setupDone = true;
      renderSetup();
      await quiet(loadInfo());
      await loadPrinters(true);
      loadDevices();
    }
  });
  view.addEventListener('change', (e) => {
    const c = e.target.closest('[data-step]');
    if (!c) return;
    if (c.checked) S.setupSelected.add(c.dataset.step);
    else S.setupSelected.delete(c.dataset.step);
    const run = $('[data-s=run]', view);
    if (run) run.disabled = !S.setupSelected.size;
  });
  api.on('setup:progress', (ev) => {
    S.setupState[ev.id] = ev;
    if (S.view === 'setup') renderSetup();
  });
}

// ------------------------------------------------------------------ drivers view

const BOX = '<svg viewBox="0 0 24 24"><path d="M4 7l8-4 8 4-8 4zM4 7v10l8 4 8-4V7M12 11v10"/></svg>';

async function loadDrivers() {
  const view = $('#view-drivers');
  if (!S.drv) view.innerHTML = '<div class="empty"><span class="spinner"></span><p style="margin-top:14px">Проверяю драйверы…</p></div>';
  try {
    S.drv = await api.invoke('drivers:status');
    S.devices = S.drv.devices;
    $('#navDrivers').textContent = S.devices.length || '';
  } catch (e) {
    view.innerHTML = `<div class="panel empty"><h3>Не удалось получить драйверы</h3><p class="sel">${esc(e.message)}</p>
      <button class="btn primary" data-d="reload">Повторить</button></div>`;
    return;
  }
  renderDrivers();
}

function renderDrivers() {
  const view = $('#view-drivers');
  const d = S.drv;
  const bundled = d.bundled
    .map(
      (b) => `<section class="panel drv" data-id="${esc(b.id)}">
      <div class="drv-icon">${BOX}</div>
      <div class="drv-body">
        <div class="row"><span class="drv-title">${esc(b.title)}</span>
          ${b.installed ? '<span class="tag ok"><i></i>Установлен</span>' : '<span class="tag"><i></i>Не установлен</span>'}
          ${b.complete ? '' : '<span class="tag warn"><i></i>Файлы драйвера не входят в эту сборку</span>'}</div>
        <div class="drv-meta">Драйвер Windows «${esc(b.printerDriverName)}» · версия ${esc(b.version)} · ${esc(b.vendor)}</div>
        <div class="drv-note">${esc(b.complete ? b.note || '' : b.missingNote || b.note || '')}</div>
        <div class="drv-actions">
          ${
            b.complete
              ? `<button class="btn ${b.installed ? '' : 'primary'}" data-d="install">${b.installed ? 'Переустановить' : 'Установить драйвер'}</button>
                 ${b.hasSetup ? '<button class="btn" data-d="setup">Полная установка производителя (со сканером)</button>' : ''}
                 <button class="btn ghost" data-d="license">Лицензия</button>`
              : `${b.downloadUrl ? `<button class="btn primary" data-open="${esc(b.downloadUrl)}">Скачать с сайта производителя</button>` : ''}
                 <button class="btn" data-d="inf">Установить из файла .INF…</button>`
          }
        </div>
      </div></section>`
    )
    .join('');

  const devices = d.devices.length
    ? d.devices
        .map(
          (x) => `<div class="device-row"><div class="grow"><b>${esc(x.name || 'Неизвестное устройство')}</b><small class="sel">${esc(x.id)}</small></div>
          ${
            x.bundled
              ? `<button class="btn sm ink-c" data-d="fixDevice" data-id="${esc(x.bundled.id)}">Установить ${esc(x.bundled.title)}</button>`
              : '<span class="muted" style="font-size:12.5px">Драйвера нет в PrintShare — «Установить из файла .INF»</span>'
          }</div>`
        )
        .join('')
    : '<p class="lead" style="padding:0 22px 16px;margin:0">Все подключённые принтеры работают с драйверами.</p>';

  const installed = d.installed.length
    ? `<table><thead><tr><th>Драйвер</th><th>Производитель</th><th>Версия</th><th>Используют</th><th></th></tr></thead><tbody>${d.installed
        .map(
          (x) => `<tr data-name="${esc(x.name)}"><td class="main sel">${esc(x.name)}</td><td>${esc(x.manufacturer)}</td>
          <td>${esc(x.version)}</td><td>${x.usedBy ? `${x.usedBy} принт.` : '<span class="muted">—</span>'}</td>
          <td class="actions">${x.usedBy ? '' : '<button class="btn sm ghost danger" data-d="remove">Удалить</button>'}</td></tr>`
        )
        .join('')}</tbody></table>`
    : '<p class="lead" style="padding:0 22px 16px;margin:0">Нет установленных драйверов</p>';

  view.innerHTML = `<div class="stack">
    ${bundled || ''}
    <section class="panel">
      <div class="panel-pad" style="padding-bottom:8px"><div class="row"><h2 class="grow">Устройства без драйвера</h2>
        <button class="btn sm" data-d="reload">${I.refresh}Проверить</button></div>
        <p class="lead" style="margin-bottom:6px">USB-принтеры, которые Windows видит, но не смогла установить.</p></div>
      ${devices}
    </section>
    <section class="panel panel-pad">
      <div class="row"><div class="grow"><h2>Другой драйвер</h2>
        <p class="lead" style="margin-bottom:0">Скачайте драйвер с сайта производителя, распакуйте архив (7-Zip или WinRAR) и выберите файл .inf.</p></div>
        <button class="btn primary" data-d="inf">Установить из файла .INF…</button></div>
    </section>
    <section class="panel">
      <div class="panel-pad" style="padding-bottom:6px"><h2>Установленные драйверы принтеров</h2></div>
      ${installed}
    </section></div>`;
}

async function installInfDialog() {
  let info;
  try {
    info = await api.invoke('drivers:pickInf');
  } catch (e) {
    return toast(e.message, 'bad');
  }
  if (!info) return;
  const printer = !info.class || /^printer$/i.test(info.class);
  if (printer && !info.models.length) return toast('В этом файле нет моделей принтеров. Выберите другой .inf', 'bad');
  const many = info.models.length > 1;
  const ok = await modal({
    title: printer ? 'Установить драйвер принтера' : 'Установить драйвер устройства',
    text: `${esc(info.provider || 'Производитель не указан')} · ${esc(info.driverVer || '')}${
      info.signedCatalog ? '' : ' · <span style="color:var(--y)">без цифровой подписи — Windows может отказаться</span>'
    }${printer ? '' : `<br>Класс устройства: ${esc(info.class)} (например, сканер) — драйвер будет добавлен в систему.`}`,
    body: printer
      ? `${many ? '<div class="field"><label for="mFilter">Найти модель</label><input type="text" id="mFilter" placeholder="например, MF3010"></div>' : ''}
         <div class="model-list" id="mList">${info.models
           .map(
             (m, i) => `<label data-n="${esc(m.name.toLowerCase())}"><input type="checkbox" value="${i}" ${many ? '' : 'checked'}>${esc(m.name)}</label>`
           )
           .join('')}</div>`
      : '',
    okText: 'Установить',
    onOk: async (root) => {
      const models = printer ? [...root.querySelectorAll('#mList input:checked')].map((c) => info.models[+c.value].name) : [];
      if (printer && !models.length) throw new Error('Отметьте модель принтера');
      return api.invoke('drivers:installInf', info.file, models);
    },
  });
  if (ok) {
    toast(ok.added && ok.added.length ? `Установлено: ${ok.added.join(', ')}` : 'Драйвер добавлен в Windows', 'ok');
    S.drvOpts = null;
    loadDrivers();
  }
}

function bindDriversView() {
  const view = $('#view-drivers');
  document.addEventListener('input', (e) => {
    if (e.target.id !== 'mFilter') return;
    const v = e.target.value.trim().toLowerCase();
    $$('#mList label').forEach((l) => (l.style.display = !v || l.dataset.n.includes(v) ? '' : 'none'));
  });
  view.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-d]');
    if (!b) return;
    const card = b.closest('[data-id]');
    const id = (card && card.dataset.id) || b.dataset.id;
    switch (b.dataset.d) {
      case 'reload':
        return quiet(act(b, loadDrivers));
      case 'install':
      case 'fixDevice': {
        if (!(await needAdmin('Установка драйвера'))) return;
        const r = await quiet(act(b, () => api.invoke('drivers:installBundled', id, { scanner: true })));
        if (r) {
          toast(`Установлен драйвер «${r.driver}»${r.scanner === true ? ' и сканер' : ''}`, 'ok');
          if (typeof r.scanner === 'string') toast(`Сканер: ${r.scanner}`, 'bad');
        }
        S.drvOpts = null;
        await loadDrivers();
        setTimeout(() => loadPrinters(true), 4000);
        return;
      }
      case 'setup':
        if (!(await needAdmin('Установщик производителя'))) return;
        return quiet(act(b, () => api.invoke('drivers:runSetup', id), 'Открыт установщик производителя — следуйте его шагам'));
      case 'license':
        return quiet(act(b, () => api.invoke('drivers:openLicense', id)));
      case 'inf':
        if (!(await needAdmin('Установка драйвера'))) return;
        return installInfDialog();
      case 'remove': {
        const name = b.closest('tr').dataset.name;
        if (await confirmBox('Удалить драйвер?', `Драйвер «${esc(name)}» будет удалён из Windows.`, 'Удалить')) {
          await quiet(act(b, () => api.invoke('drivers:remove', name), 'Драйвер удалён'));
          loadDrivers();
        }
      }
    }
  });
}

// ------------------------------------------------------------------ init

function bindGlobal() {
  $('#nav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (b) setView(b.dataset.view);
  });
  $('#relaunchAdmin').addEventListener('click', (e) => relaunchAdmin(e.currentTarget));
  $('#engineDiag').addEventListener('click', () => {
    setView('settings');
    runDiagnostics();
  });
  document.addEventListener('click', (e) => {
    const o = e.target.closest('[data-open]');
    if (o && o.dataset.open) {
      e.preventDefault();
      quiet(api.invoke('app:openUrl', o.dataset.open));
    }
  });
  window.addEventListener('error', (e) => toast(`Ошибка интерфейса: ${e.message}`, 'bad'));
  window.addEventListener('unhandledrejection', (e) => toast(`Ошибка: ${(e.reason && e.reason.message) || e.reason}`, 'bad'));

  api.on('log:new', (entry) => {
    const i = S.log.findIndex((x) => x.id === entry.id);
    if (i >= 0) S.log[i] = entry;
    else S.log.unshift(entry);
    if (S.view === 'log') renderLog();
    if (S.view === 'printers' && S.loaded && !userIsTyping($('#view-printers'))) {
      const feed = $('#view-printers .feed');
      if (feed) feed.outerHTML = feedPanel();
    }
    if (S.view === 'queue') loadJobs();
  });
  api.on('peers:changed', (peers) => {
    S.peers = peers;
    renderChrome();
    if (S.view === 'network') renderNetwork();
  });
  let stateTimer = null;
  api.on('state:changed', () => {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(async () => {
      await quiet(loadInfo());
      try {
        const r = await window.bridge.invoke('printers:view');
        S.printers = r.printers;
        S.default = r.default;
      } catch {}
      renderChrome();
      if (S.view === 'printers' && S.loaded && !userIsTyping($('#view-printers'))) renderPrinters();
    }, 300);
  });
}

async function init() {
  bindGlobal();
  bindPrintersView();
  bindQueueView();
  bindNetworkView();
  bindLogView();
  bindSettingsView();
  bindSetupView();
  bindDriversView();
  document.documentElement.dataset.ready = '1';
  $('#viewSub').textContent = TITLES.printers[1];
  try {
    await loadInfo();
  } catch (e) {
    $('#view-printers').innerHTML = `<div class="empty"><h3>Ошибка запуска</h3><p>${esc(e.message)}</p></div>`;
    return;
  }
  quiet(api.invoke('net:peers').then((p) => (S.peers = p)));
  try {
    S.log = await api.invoke('log:list');
  } catch {}
  await loadPrinters();
  loadDevices();
  setInterval(() => {
    if (!document.hidden && S.view === 'printers') loadDevices();
  }, 30000);

  setInterval(() => {
    if (!document.hidden && S.view === 'printers') loadPrinters(true);
  }, 15000);
  setInterval(() => {
    if (!document.hidden && S.view === 'queue') loadJobs();
  }, 3000);
}

init();
