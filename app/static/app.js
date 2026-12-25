/* J-dashboard — интерфейс. Без сборки и внешних библиотек. */
'use strict';

const state = {
  view: 'overview',
  account: null,
  preset: '7',
  start: null,
  end: null,
  all: true,
  status: '',
  selected: new Set(),
  meta: null,
  sort: {},
  pages: {},
  chart: 'money',
  token: 0,
  targetIdle: false,
  changeGroup: '',
  changeEntity: '',
  changesShown: 0,
  chartDataOpen: false,
};

// Кабинеты Жени и Димона живут на одном origin (eugene55555.github.io), а
// localStorage общий для всего origin целиком. Без метки сайта фильтр кампаний,
// выбранный в одном кабинете, применяется в другом — и тот показывает нули,
// потому что id кампании чужого аккаунта ни с чем не совпадает.
const JD_SITE = (() => {
  try { return (document.querySelector('.brand-mark').textContent || '').trim() || 'default'; }
  catch (err) { return 'default'; }   // тесты без DOM и нестандартные окружения
})();
const STORE_KEY = `jd_state:${JD_SITE}`;
const ACCOUNT_KEY = `jd_account:${JD_SITE}`;

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function savePrefs() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      view: state.view, preset: state.preset, start: state.start, end: state.end,
      status: state.status, all: state.all, selected: [...state.selected],
      campaignSearch: state.campaignSearch || '',
      targetKind: state.targetKind || 'positive', targetSearch: state.targetSearch || '',
      targetIdle: !!state.targetIdle,
      termSearch: state.termSearch || '', termOrders: !!state.termOrders,
      changeSearch: state.changeSearch || '', changeGroup: state.changeGroup || '',
      changeEntity: state.changeEntity || '', chart: state.chart || 'money',
      chartDataOpen: !!state.chartDataOpen,
      sort: state.sort || {},
      filtersOpen: state.filtersOpen,
    }));
  } catch (e) { /* приватный режим — молча пропускаем */ }
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* ---------- форматирование ---------- */
const RU = new Intl.NumberFormat('ru-RU');
const money0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const money2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtInt = (v) => (v === null || v === undefined) ? '—' : RU.format(Math.round(v));
const fmtMoney = (v) => (v === null || v === undefined) ? '—' : money2.format(v);
const fmtMoney0 = (v) => (v === null || v === undefined) ? '—' : money0.format(v);
const fmtPct = (v, d = 2) => (v === null || v === undefined) ? '—' : Number(v).toFixed(d).replace('.', ',') + '%';
const fmtNum = (v, d = 2) => (v === null || v === undefined) ? '—' : Number(v).toFixed(d).replace('.', ',');
const fmtRoas = (v) => (v === null || v === undefined) ? '—' : Number(v).toFixed(2).replace('.', ',') + '×';

function plural(n, forms) {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}
const todayISO = () => new Date().toISOString().slice(0, 10);

function isoAdd(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

function monthStart(iso) { return iso.slice(0, 7) + '-01'; }
function prevMonthRange(iso) {
  // Date.UTC(y, m, 0) — последний день предыдущего месяца.
  // Сдвигать обе даты через setUTCMonth нельзя: 31 октября минус месяц
  // превращается в 1 октября, и «Прошлый месяц» схлопывается в один день.
  const d = new Date(iso + 'T00:00:00Z');
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const first = new Date(Date.UTC(year, month - 1, 1));
  const last = new Date(Date.UTC(year, month, 0));
  return [first.toISOString().slice(0, 10), last.toISOString().slice(0, 10)];
}

/* ---------- API ---------- */
async function api(path, opts = {}) {
  if (window.J_STATIC && window.LocalAPI) return window.LocalAPI.handle(path);
  let url = path;
  if (state.account && path.startsWith('/api/') && !path.startsWith('/api/accounts') && !path.startsWith('/api/login')) {
    url += (path.includes('?') ? '&' : '?') + 'account=' + encodeURIComponent(state.account);
  }
  const res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
  if (res.status === 401) { location.href = '/login'; throw new Error('auth'); }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch (e) { /* ignore */ }
    throw new Error(detail);
  }
  return res.json();
}

function query(code = 'USD') {
  const p = new URLSearchParams();
  if (state.start) p.set('start', state.start);
  if (state.end) p.set('end', state.end);
  if (!state.all) p.set('campaigns', [...state.selected].join(',') || '__none__');
  if (state.status) p.set('status', state.status);
  p.set('market', code);
  return p;
}

/* ---------- константы порогов ---------- */
// Подсветка ACOS в таблицах: выше порога — плохо (красный), ниже — хорошо (зелёный),
// между порогами — нейтрально. Значения зафиксированы владельцем.
const ACOS_BAD_PCT = 40;
const ACOS_GOOD_PCT = 20;

// Журнал «Изменений»: сколько карточек рисуем за раз. Фильтры, поиск и
// группировка по датам работают по всему набору — лимит только на отрисовку,
// иначе пресет «За все время» рендерит тысячи карточек одним куском.
const CHANGES_CHUNK = 200;

/* ---------- каркас ---------- */
function setPeriod(preset) {
  state.preset = preset;
  state.changesShown = 0;
  setDateError('');
  const today = (state.view === 'business' && visibleMarkets().length === 1 && state.meta?.businessEnd) || state.today || todayISO();
  if (preset === 'yesterday') { state.start = state.end = isoAdd(today,-1); }
  else if (preset === 'month') { state.start = monthStart(today); state.end = today; }
  else if (preset === 'prev_month') { [state.start, state.end] = prevMonthRange(today); }
  else if (preset === 'all' && state.view === 'business' && visibleMarkets().length === 1 && state.meta?.businessStart) {
    state.start = state.meta.businessStart; state.end = state.meta.businessEnd;
  }
  else if (preset === 'all') {
    // Весь загруженный период: от первого дня в базе до последнего.
    const meta = state.meta || {};
    state.start = (state.view === 'changes' && meta.changes_min) || meta.date_min || isoAdd(today, -365);
    state.end = meta.date_max || today;
  }
  else if (preset === 'custom') { /* даты из полей */ }
  else { state.end = today; state.start = isoAdd(today, -(Number(preset) - 1)); }
  if (preset !== 'custom') {
    $('#date-start').value = state.start;
    $('#date-end').value = state.end;
  }
  $$('#presets button').forEach((b) => b.classList.toggle('active', b.dataset.preset === preset));
  updatePill();
  savePrefs();
}

function updatePill() {
  const days = state.start && state.end
    ? Math.round((Date.parse(state.end) - Date.parse(state.start)) / 86400000) + 1 : 0;
  $('#pill-days').textContent = days > 0
    ? `${days} дн. · ${fmtDate(state.start)} — ${fmtDate(state.end)}` : '—';
}

/* «Свой» период: проверяем ввод, а не правим даты молча. */
function customRange(start, end) {
  if (!start || !end) return { error: 'Период не изменён: укажите обе даты.' };
  if (start > end) {
    return { error: `Период не изменён: начало ${fmtDate(start)} позже конца ${fmtDate(end)}.` };
  }
  if (start > todayISO()) {
    return { error: `Период не изменён: за ${fmtDate(start)} отчётов ещё нет — они приходят с задержкой.` };
  }
  return { start, end };
}

function setDateError(text) {
  const box = $('#date-error');
  if (box && box.classList) {
    box.textContent = text || '';
    box.classList.toggle('hidden', !text);
  }
  for (const sel of ['#date-start', '#date-end']) {
    const el = $(sel);
    if (el && el.setAttribute) el.setAttribute('aria-invalid', text ? 'true' : 'false');
  }
}

const TITLES = {
  business: ['Доходность', 'Весь аккаунт · реклама и продажи KDP'],
  overview: ['Обзор', 'Ключевые показатели и динамика по дням'],
  campaigns: ['Кампании', 'Бюджеты, стратегии и результаты по каждой кампании'],
  targets: ['Ключи и цели', 'Ставки, статусы и эффективность таргетов'],
  terms: ['Поисковые термины', 'Реальные запросы покупателей'],
  adgroups: ['Группы объявлений', 'Настройки групп и результаты внутри кампаний'],
  placements: ['Размещения', 'Top of Search, Rest of Search, Product Pages · Other — прочие места показа'],
  products: ['Товары', 'Эффективность по ASIN'],
  changes: ['Изменения', 'Что и когда менялось в аккаунте'],
  kdp: ['KDP и роялти', 'Продажи, выручка и роялти по дням · весь аккаунт'],
  data: ['Данные', 'Покрытие, запуски и загрузка отчётов'],
};

function paintChrome(view) {
  applyFiltersVisibility();
  $$('#nav button').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-current', active ? 'page' : 'false');
  });
  $('#view-title').textContent = TITLES[view][0];
  $('#view-sub').textContent = TITLES[view][1];
}

function applyFiltersVisibility() {
  const mobile = window.matchMedia('(max-width: 820px)').matches;
  const compactNav = window.matchMedia('(max-width: 900px)').matches;
  $$('#nav button').forEach((b) => {
    const label = b.querySelector('.nav-text');
    if (!label) return;
    if (!b.dataset.full) b.dataset.full = label.textContent.trim();
    // В выдвижном меню короткие названия держат строки одной высоты.
    label.textContent = compactNav ? (b.dataset.short || b.dataset.full) : b.dataset.full;
  });
  $('.filters').classList.toggle('hidden', mobile && !state.filtersOpen);
  const datesOnly = ['data','kdp','business'].includes(state.view);
  $('.filters').classList.toggle('dates-only', datesOnly);
  const toggle = $('#filters-toggle');
  if (toggle) {
    toggle.classList.toggle('hidden', !mobile);
    toggle.setAttribute('aria-expanded', String(!mobile || !!state.filtersOpen));
    toggle.textContent = (datesOnly ? 'Период ' : 'Фильтры ') + (state.filtersOpen ? '▴' : '▾');
  }
}

/* Делегирование кликов: одна точка на весь интерфейс, без обработчика в каждой строке. */
document.addEventListener('click', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  const camp = t.closest('.drill-campaign');
  if (camp) { e.preventDefault(); drillToCampaign(camp.dataset.campaign); return; }
  const tgt = t.closest('.drill-target');
  if (tgt) { e.preventDefault(); drillToTarget(tgt.dataset.targeting); }
});

function setView(view) {
  const dateAnchorChanged = (state.view === 'business') !== (view === 'business');
  state.view = view;
  if (state.meta && (state.preset === 'all' || (dateAnchorChanged && state.preset !== 'custom'))) setPeriod(state.preset);
  paintChrome(view);
  savePrefs();
  render();
}

/* ---------- skeleton ---------- */
function skeleton() {
  return `<div class="kpis">${Array.from({ length: 6 }).map(() => `
    <div class="kpi"><div class="skeleton" style="width:55%"></div>
    <div class="skeleton" style="width:70%;height:22px;margin-top:12px"></div>
    <div class="skeleton" style="width:40%;margin-top:10px"></div></div>`).join('')}</div>
  <div class="card"><div class="card-body">${Array.from({ length: 7 }).map(() => `
    <div class="skeleton" style="height:16px;margin:10px 0"></div>`).join('')}</div></div>`;
}

function notice(text) { return `<div class="notice" style="margin-top:14px">${text}</div>`; }

// Источник события: их бывает два (история Amazon и снимок настроек). Если записей
// о событии несколько, говорим об этом прямо — иначе непонятно, почему событие одно,
// а источников два.
const srcLabel = {
  AMAZON_HISTORY: 'Amazon', SNAPSHOT_DIFF: 'снимок', AGENT_WRITE: 'агент', IMPORT: 'импорт',
};

function sourceText(r) {
  const list = (r.sources && r.sources.length) ? r.sources : (r.source ? [r.source] : []);
  const text = list.map((s) => srcLabel[s] || s).join(' + ');
  return (r.same_count || 1) > 1 ? `${text} · записей ${r.same_count}` : text;
}

/* Пропуски внутри периода: отрезки [с, по] из ответа /api/overview. */
function gapDays(ranges) {
  return ranges.reduce((sum, r) => sum
    + Math.round((Date.parse(r[1]) - Date.parse(r[0])) / 86400000) + 1, 0);
}

/* Пропуски периода — один запрос на период и один текст для всех разделов.
   Раньше об этом знал только «Обзор», и таблицы выглядели полными там, где
   части дней в базе нет. */
const gapsCache = new Map();
async function periodGaps(code = 'USD') {
  const p = new URLSearchParams();
  if (state.start) p.set('start', state.start);
  if (state.end) p.set('end', state.end);
  p.set('market', code);
  const key = state.account + '|' + code + '|' + (state.start || '') + '|' + (state.end || '');
  if (!gapsCache.has(key)) gapsCache.set(key, await api('/api/gaps?' + p));
  return gapsCache.get(key);
}

function daysSpan(start, end) {
  return Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
}

/* Сколько дней пропущено и сколько загружено: без второго числа «нет данных за 63 дня»
   не отвечает на вопрос «а сколько их всего». */
function gapCounts(ranges, loaded, expected) {
  const missed = gapDays(ranges);
  return {
    missed,
    loaded: loaded == null ? Math.max(0, (expected || 0) - missed) : loaded,
    expected: expected || 0,
  };
}

function dayCount(n) { return `${fmtInt(n)} ${plural(n, ['день', 'дня', 'дней'])}`; }

// Тексты про неполноту — общие для «Обзора» и таблиц: разные формулировки про одни
// и те же цифры читаются как разные данные.
function currentGapText(ranges, loaded, expected, tail) {
  const c = gapCounts(ranges, loaded, expected);
  return `<b>Нет данных за ${dayCount(c.missed)}: ${gapText(ranges)}.</b>`
    + ` Данные есть за ${dayCount(c.loaded)} из ${fmtInt(c.expected)} — ${tail}`;
}

function previousGapText(ranges, loaded, start, end) {
  const c = gapCounts(ranges, loaded, start && end ? daysSpan(start, end) : 0);
  return `<b>Сравнение неполное: в прошлом периоде ${fmtDate(start)}—${fmtDate(end)} нет данных за ${dayCount(c.missed)}: ${gapText(ranges)}.</b>`
    + ` Данные есть за ${dayCount(c.loaded)} из ${fmtInt(c.expected)} — дельты «к прошлому периоду» могут быть искажены.`;
}

function gapsNotice(gaps) {
  if (!gaps) return '';
  const missing = gaps.missing || [];
  const prev = gaps.previous || {};
  const prevMissing = prev.missing || [];
  // Пустое окно сравнения — это отсутствие данных, а не «неполнота»: дельт там нет.
  const prevDays = prevMissing.length && (prev.days || 0) > 0 ? gapDays(prevMissing) : 0;
  return (missing.length
      ? notice(currentGapText(missing, gaps.days, gaps.expected, 'суммы и сравнение считаются только по загруженным дням.'))
      : '')
    + (prevDays ? notice(previousGapText(prevMissing, prev.days, prev.start, prev.end)) : '');
}

function gapText(ranges, limit = 3) {
  const parts = ranges.slice(0, limit).map((r) => (r[0] === r[1]
    ? fmtDate(r[0]) : `${fmtDate(r[0])}—${fmtDate(r[1])}`));
  const rest = ranges.length - limit;
  return rest > 0
    ? `${parts.join(', ')} и ещё ${rest} ${plural(rest, ['отрезок', 'отрезка', 'отрезков'])}`
    : parts.join(', ');
}

/* ---------- KPI ---------- */
function delta(cur, prev, { inverse = false, pp = false, suffix = '%' } = {}) {
  if (cur === null || cur === undefined || prev === null || prev === undefined || prev === 0) {
    return '';
  }
  let value, text;
  if (pp) { value = cur - prev; text = `${value > 0 ? '+' : ''}${fmtNum(value, 2)} п.п.`; }
  else { value = (cur - prev) / Math.abs(prev) * 100; text = `${value > 0 ? '+' : ''}${fmtNum(value, 1)}${suffix}`; }
  const good = inverse ? value < 0 : value > 0;
  const cls = Math.abs(value) < 0.05 ? 'flat' : (good ? 'up' : 'down');
  const arrow = Math.abs(value) < 0.05 ? '→' : (value > 0 ? '▲' : '▼');
  return `<span class="${cls}">${arrow} ${text}</span><span class="delta-note" style="color:var(--dim)">к прошлому периоду</span>`;
}

function kpiCard({ label, value, sub, deltaHtml, metric }) {
  return `<div class="kpi">
    <div class="label">${label}</div>
    <div class="value">${value}</div>
    <div class="delta">${deltaHtml || ''}</div>
    <div class="sub">${sub || ''}</div>
    <canvas data-spark="${metric || ''}"></canvas>
  </div>`;
}

/* ---------- charts ---------- */
function prepare(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(10, rect.width * dpr);
  canvas.height = Math.max(10, rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: rect.width, h: rect.height };
}

function sparkline(canvas, values, color = '#ff9900') {
  const { ctx, w, h } = prepare(canvas);
  if (!values.length) return;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = (i / Math.max(values.length - 1, 1)) * (w - 2) + 1;
    const y = h - 2 - ((v - min) / Math.max(max - min, 1)) * (h - 5);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.lineTo(w - 1, h);
  ctx.lineTo(1, h);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, color + '55');
  grad.addColorStop(1, color + '00');
  ctx.fillStyle = grad;
  ctx.fill();
}

/* Ось с «круглыми» подписями: 4 деления, шаг из привычного ряда. */
function niceMax(peak) {
  const target = Math.max(peak, 0) * 1.05 / 4;
  if (!(target > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(target));
  const n = target / mag;
  const mult = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => n <= m + 1e-9) || 10;
  return mult * mag * 4;
}

function chartAxes(series, mode) {
  const keys = mode === 'volume' ? ['clicks','impressions'] : mode === 'efficiency' ? ['acos','cpc'] : ['spend','sales'];
  const peaks = keys.map(key => series.reduce((max,row) => Math.max(max, row[key] || 0), 0));
  if (mode === 'money') {
    const top = niceMax(Math.max(...peaks));
    return {left: top, right: top};
  }
  return {left: niceMax(peaks[0]), right: niceMax(peaks[1])};
}

function chartTable(series, mode, grain, sign = '$') {
  const defs = {
    money: ['Расход, ' + sign, 'Продажи, ' + sign, (r) => fmtMoney(r.spend), (r) => fmtMoney(r.sales)],
    volume: ['Клики', 'Показы', (r) => fmtInt(r.clicks), (r) => fmtInt(r.impressions)],
    efficiency: ['ACOS, %', 'CPC, ' + sign, (r) => fmtPct(r.acos, 1), (r) => sign + fmtNum(r.cpc)],
  };
  const [first, second, cellA, cellB] = defs[mode] || defs.money;
  const label = (bucket) => bucket.length === 7
    ? bucket.slice(5) + '.' + bucket.slice(0, 4) : bucket.slice(8) + '.' + bucket.slice(5, 7);
  return `<table aria-label="Данные графика">
    <caption>${grain === 'week' ? 'По неделям' : 'По дням'} · те же числа, что на графике</caption>
    <thead><tr><th scope="col">Дата</th><th scope="col">${first}</th><th scope="col">${second}</th></tr></thead>
    <tbody>${series.map((row) => `<tr><td>${esc(label(row.bucket))}</td><td>${cellA(row)}</td><td>${cellB(row)}</td></tr>`).join('')}</tbody>
  </table>`;
}

function comboChart(canvas, series, mode) {
  const sign = currencySign(canvas.dataset?.currency);
  const { ctx, w, h } = prepare(canvas);
  const padL = 50, padR = mode === 'money' ? 16 : 54, padT = 16, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  ctx.clearRect(0, 0, w, h);
  if (!series.length) return;

  const defs = {
    money: [
      { key: 'spend', color: '#ff9900', type: 'bar', label: 'Расход', fmt: v => sign + fmtMoney(v) },
      { key: 'sales', color: '#4aa8ff', type: 'line', label: 'Продажи', fmt: v => sign + fmtMoney(v) },
    ],
    volume: [
      { key: 'clicks', color: '#ff9900', type: 'bar', label: 'Клики', fmt: fmtInt },
      { key: 'impressions', color: '#4aa8ff', type: 'line', label: 'Показы', fmt: fmtInt },
    ],
    efficiency: [
      { key: 'acos', color: '#ff9900', type: 'line', label: 'ACOS, %', fmt: (v) => fmtPct(v, 1) },
      { key: 'cpc', color: '#4aa8ff', type: 'line', label: 'CPC', fmt: (v) => sign + fmtNum(v, 2) },
    ],
  };
  const items = defs[mode] || defs.money;
  const axes = chartAxes(series, mode);
  const maxBy = {[items[0].key]:axes.left, [items[1].key]:axes.right};

  // сетка
  ctx.strokeStyle = '#33404d';
  ctx.fillStyle = '#a4b4c3';
  ctx.font = '11.5px system-ui, sans-serif';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH / 4) * i;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    const top = maxBy[items[0].key] || 0;
    const val = top - (top / 4) * i;
    ctx.textAlign = 'right';
    ctx.fillText(mode === 'efficiency' ? fmtPct(val, 1) : (mode === 'money' ? sign + (top < 5 ? fmtMoney(val) : fmtMoney0(val)) : fmtInt(val)), padL - 6, y + 3.5);
    if (mode !== 'money') {
      const right = axes.right * (1 - i / 4);
      ctx.textAlign = 'left';
      ctx.fillText(mode === 'volume' ? fmtInt(right) : sign + fmtMoney(right), w - padR + 6, y + 3.5);
    }
  }

  const step = series.length > 1 ? plotW / series.length : plotW;
  const barW = Math.max(3, Math.min(26, step * 0.55));

  ctx.textAlign = 'center';
  const labelEvery = Math.max(1, Math.ceil(series.length / Math.max(2, Math.floor(plotW / 46))));
  series.forEach((row, i) => {
    const x = padL + step * i + step / 2;
    if ((i % labelEvery === 0 && (series.length - 1 - i) * step >= 40) || i === series.length - 1) {
      const label = row.bucket.length === 7 ? row.bucket.slice(5) + '.' + row.bucket.slice(0, 4)
        : row.bucket.slice(8) + '.' + row.bucket.slice(5, 7);
      ctx.fillStyle = '#a4b4c3';
      ctx.fillText(label, x, h - 8);
    }
    items.forEach((it) => {
      const v = (row[it.key] || 0) * (it.scale || 1);
      const max = maxBy[it.key] || 1;
      const y = padT + plotH - (v / max) * plotH;
      if (it.type === 'bar') {
        const grad = ctx.createLinearGradient(0, y, 0, padT + plotH);
        grad.addColorStop(0, it.color);
        grad.addColorStop(1, it.color + '33');
        ctx.fillStyle = grad;
        const hgt = Math.max(0, padT + plotH - y);
        roundRect(ctx, x - barW / 2, y, barW, hgt, Math.min(4, barW / 2));
        ctx.fill();
      }
    });
  });

  items.filter((it) => it.type === 'line').forEach((it) => {
    ctx.beginPath();
    let segment = false;
    series.forEach((row, i) => {
      if (row[it.key] == null) { segment = false; return; }
      const x = padL + step * i + step / 2;
      const max = maxBy[it.key] || 1;
      const y = padT + plotH - ((row[it.key] || 0) * (it.scale || 1) / max) * plotH;
      segment ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      segment = true;
    });
    ctx.strokeStyle = it.color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    series.forEach((row, i) => {
      if (row[it.key] == null) return;
      const x = padL + step * i + step / 2;
      const max = maxBy[it.key] || 1;
      const y = padT + plotH - ((row[it.key] || 0) * (it.scale || 1) / max) * plotH;
      ctx.beginPath(); ctx.arc(x, y, 2.4, 0, Math.PI * 2); ctx.fillStyle = it.color; ctx.fill();
    });
  });

  canvas._meta = { series, items, padL, step, plotW, padT, plotH };
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function bindChartHover(canvas) {
  const tip = $('#tooltip');
  canvas.onmousemove = (ev) => {
    const meta = canvas._meta;
    if (!meta) return;
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const i = Math.floor((x - meta.padL) / meta.step);
    if (i < 0 || i >= meta.series.length) { tip.style.display = 'none'; return; }
    const row = meta.series[i];
    tip.innerHTML = `<div class="tt-date">${esc(row.bucket)}</div>` + meta.items.map((it) =>
      `<div class="tt-row"><span>${it.label}</span><b>${it.fmt(row[it.key])}</b></div>`).join('') +
      `<div class="tt-row"><span>ACOS</span><b>${fmtPct(row.acos)}</b></div>`;
    tip.style.display = 'block';
    tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - 190) + 'px';
    tip.style.top = (ev.clientY + 14) + 'px';
  };
  canvas.onmouseleave = () => { tip.style.display = 'none'; };
}

/* ---------- tables ---------- */
function sortRows(rows, key, dir) {
  if (!key) return rows;
  return [...rows].sort((a, b) => {
    const va = a[key], vb = b[key];
    if (va == null && vb == null) return 0;
    if (va === null || va === undefined) return 1;
    if (vb === null || vb === undefined) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return dir === 'asc' ? va - vb : vb - va;
    return dir === 'asc' ? String(va).localeCompare(String(vb), 'ru') : String(vb).localeCompare(String(va), 'ru');
  });
}

const MOBILE_ROWS = 25;
const DESKTOP_ROWS = 100;

function tableHtml(id, columns, rows, opts = {}) {
  const sort = state.sort[id] || { key: opts.defaultSort, dir: opts.defaultDir || 'desc' };
  const compactMode = window.matchMedia('(max-width: 820px)').matches;
  const full = sortRows(rows, sort.key, sort.dir);
  const size = compactMode && !id.endsWith('campaigns') ? MOBILE_ROWS : DESKTOP_ROWS;
  const last = Math.max(0, Math.ceil(full.length / size) - 1);
  const page = Math.min(last, Math.max(0, state.pages[id] || 0));
  const offset = page * size;
  const data = full.slice(offset, offset + size);
  const pager = last ? `<div class="page-tools" aria-label="Страницы таблицы">
    <span>${fmtInt(offset + 1)}–${fmtInt(offset + data.length)} из ${fmtInt(full.length)}</span>
    <button type="button" class="btn" data-page="${page - 1}" data-list="${id}" ${page ? '' : 'disabled'}>Назад</button>
    <button type="button" class="btn" data-page="${page + 1}" data-list="${id}" ${page < last ? '' : 'disabled'}>Далее</button></div>` : '';
  const head = columns.map((c) => {
    const arrow = sort.key === c.key ? `<span class="arrow">${sort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    return `<th class="${c.left ? 'left' : ''}" aria-sort="${sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}" style="${c.width ? `width:${c.width}` : ''}"><button type="button" class="th-sort" data-sort-table="${id}" data-key="${c.key}" data-dir="${sort.key === c.key ? sort.dir : ''}">${c.label}${arrow}</button></th>`;
  }).join('');
  const body = data.map((row) => `<tr>${columns.map((c) => {
    const cls = c.left ? 'left' : '';
    return `<td class="${cls}" data-label="${esc(c.label)}">${c.render ? c.render(row) : esc(row[c.key])}</td>`;
  }).join('')}</tr>`).join('');

  // На телефоне шапка таблицы скрыта — сортировку даём отдельным списком.
  const compact = compactMode;
  const sorter = compact ? `
    <div class="sort-mobile">
      <label for="sort-${id}">Сортировка</label>
      <select id="sort-${id}" data-sort-select="${id}">
        ${columns.map((c) => `<option value="${esc(c.key)}" ${sort.key === c.key ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}
      </select><button class="btn" type="button" data-sort-direction="${id}" data-key="${esc(sort.key)}" data-dir="${sort.dir}" aria-label="${sort.dir === 'asc' ? 'По возрастанию. Сменить порядок' : 'По убыванию. Сменить порядок'}">${sort.dir === 'asc' ? '↑' : '↓'}</button>
    </div>` : '';

  return `<div class="table-section" id="list-${id}">${sorter}${pager}<div class="table-wrap"><table>
    <thead><tr>${head}</tr></thead>
    <tbody>${body || `<tr><td colspan="${columns.length}"><div class="empty"><b>Нет данных за период</b>Измените даты или кампанию</div></td></tr>`}</tbody>
  </table></div>${pager}</div>`;
}

function totalsRow(columns, rows) { return null; }

function bindSorts(root, redraw) {
  $$('[data-page]', root).forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.list;
      state.pages[id] = Number(btn.dataset.page);
      const bottom = btn.closest('.page-tools').previousElementSibling?.classList.contains('table-wrap');
      await redraw();
      const section = document.getElementById('list-' + id);
      if (!section) return;
      if (bottom) section.scrollIntoView({block:'start'});
      const next = section.querySelector('.page-tools button:not(:disabled)');
      next?.focus({preventScroll:true});
    };
  });
  $$('[data-sort-select]', root).forEach((select) => {
    select.onchange = () => {
      const id = select.dataset.sortSelect;
      const key = select.value;
      state.pages[id] = 0;
      state.sort[id] = { key, dir: 'desc' };
      savePrefs();
      redraw();
    };
  });
  $$('[data-sort-table], [data-sort-direction]', root).forEach((th) => {
    th.onclick = () => {
      const id = th.dataset.sortTable || th.dataset.sortDirection;
      const key = th.dataset.key;
      state.pages[id] = 0;
      state.sort[id] = { key, dir: th.dataset.dir === 'desc' ? 'asc' : 'desc' };
      savePrefs();
      redraw();
    };
  });
}

const BASIS_LABEL = { breakdown: 'цены на дату', manual: 'введено вручную', sheet: 'итог из таблицы' };

const STATUS_LABEL = { ok: 'в цели', warn: 'почти у порога', bad: 'вне цели', insufficient: 'мало данных' };

// Эффект правки: окно до и окно после считаются в local.js (EFFECT_WINDOW_DAYS),
// здесь оно попадает в подпись. Значение одно на оба движка.
const EFFECT_WINDOW_DAYS = 7;

// Эффект правки: 7 дней до и 7 дней после, сравнение только по дням с данными.
// Блок скрываем, когда с обеих сторон сравнивать нечего (ни расхода, ни продаж,
// ни роялти) — иначе журнал на «За все время» забит карточками «— → —».
function effectHtml(effect, sign = '$') {
  if (!effect) return '';
  const { before, after } = effect;
  const sideEmpty = (s) => !s.spend && !s.sales && !s.royalty;
  if (sideEmpty(before) && sideEmpty(after)) return '';
  const money = (v) => (v == null ? '—' : sign + fmtMoney(v));
  const arrow = (a, b, betterUp) => {
    if (a == null || b == null) return '<span class="val">—</span>';
    const up = b > a;
    const good = betterUp ? up : !up;
    return `<span class="val ${Math.abs(b - a) < 1e-9 ? '' : good ? 'up' : 'down'}">${up ? '▲' : '▼'}</span>`;
  };
  return `<div class="effect"><div class="effect-title">Сравнение · ${fmtInt(EFFECT_WINDOW_DAYS)} дн. до → ${fmtInt(EFFECT_WINDOW_DAYS)} дн. после</div>
    <div class="effect-row">Расход <b>${money(before.spend)}</b> → <b>${money(after.spend)}</b> ${arrow(before.spend, after.spend, false)}</div>
    <div class="effect-row">ACOS <b>${fmtPct(before.acos, 1)}</b> → <b>${fmtPct(after.acos, 1)}</b> ${arrow(before.acos, after.acos, false)}</div>
    <div class="effect-row">ROAS роялти <b>${fmtRoas(before.roas_royalty)}</b> → <b>${fmtRoas(after.roas_royalty)}</b> ${arrow(before.roas_royalty, after.roas_royalty, true)}</div>
    <div class="sub">Без контрольной группы: это наблюдение, не доказательство причинности.</div></div>`;
}

function statusChip(status) {
  if (!status) return '<span class="muted-note">цель не задана</span>';
  return `<span class="chip chip-${status}">${STATUS_LABEL[status]}</span>`;
}

// Ссылки — только на карточку товара Amazon, как просил: кабинет рекламы не подставляем.
function amazonUrl(asin, code = 'USD') {
  return /^[A-Z0-9]{10}$/.test(String(asin || '')) ? `https://www.amazon.com${code === 'AUD' ? '.au' : ''}/dp/${asin}` : null;
}

function bookCell(title, asin, format) {
  const url = amazonUrl(asin);
  const name = esc(title || 'Без названия');
  return `<div class="nm">${url ? `<a href="${url}" target="_blank" rel="noopener">${name}</a>` : name}</div>` +
    `<div class="mono">${esc(asin || '')}${format ? ' · ' + esc(format) : ''}</div>`;
}

function nameCell(name, stateVal, sub) {
  return `<div class="cell-name"><span class="dot ${esc(stateVal || '')}"></span>
    <div><div class="nm">${esc(name || '—')}</div>${sub ? `<div class="mono">${esc(sub)}</div>` : ''}</div></div>`;
}

/* Переходы по клику из таблиц: кампания — фильтр по ней, таргет — в «Ключи и цели».
   Кнопка, а не span: работает с клавиатуры (Enter/Space) и читается скринридером. */
function campaignLink(id, name, maxWidth = 190) {
  if (!id) return esc(name || '—');
  return `<button type="button" class="drill drill-campaign" data-campaign="${esc(id)}"
      style="max-width:${maxWidth}px" title="Показать только эту кампанию: ${esc(name || id)}">${esc(name || id)}</button>`;
}

function campaignNameCell(r, maxWidth = 300) {
  return `<div class="cell-name"><span class="dot ${esc(r.state || '')}"></span>
    <div>${campaignLink(r.campaign_id, r.name || r.campaign_name, maxWidth)}<div class="mono">${esc(r.campaign_id || '')}</div></div></div>`;
}

function targetingLink(targeting) {
  if (!targeting) return '<span class="mono" style="color:var(--dim)">—</span>';
  return `<button type="button" class="drill drill-target mono" data-targeting="${esc(targeting)}"
      style="max-width:160px" title="Найти этот таргет в «Ключах и целях»">${esc(targeting)}</button>`;
}

function drillToCampaign(id) {
  if (!id) return;
  state.all = false;
  state.selected = new Set([id]);
  state.pages = {};
  const label = $('#picker-label');
  if (label) label.textContent = pickerCaption(state);
  savePrefs();
  render();
}

function drillToTarget(targeting) {
  state.targetSearch = targeting || '';
  state.targetKind = 'positive';
  state.targetIdle = false;
  setView('targets');
}

function budgetCell(r, sign = '$') {
  if (r.budget == null) return '—';
  const suffix = r.budget_type === 'DAILY' ? '/день' : (r.budget_type === 'LIFETIME' ? ' всего' : '');
  return sign + (Number.isInteger(r.budget) ? fmtMoney0(r.budget) : fmtMoney(r.budget)) + suffix;
}

function barCell(value, max, text) {
  const pct = max ? Math.min(100, (value / max) * 100) : 0;
  return `<div class="bar-cell"><div class="bar" style="width:${pct}%"></div><span class="money">${text}</span></div>`;
}

// Окно сравнения: та же длина, но перед выбранным периодом — как на сервере.
function previousWindow(start, end) {
  const first = Date.parse(start + 'T00:00:00Z'), last = Date.parse(end + 'T00:00:00Z');
  const span = Math.round((last - first) / 86400000) + 1;
  const prevLast = new Date(first - 86400000);
  const prevFirst = new Date(prevLast.getTime() - (span - 1) * 86400000);
  return { start: prevFirst.toISOString().slice(0, 10), end: prevLast.toISOString().slice(0, 10) };
}

function prevWindowPill() {
  if (!state.start || !state.end) return '';
  const prev = previousWindow(state.start, state.end);
  const label = (iso) => iso.slice(8, 10) + '.' + iso.slice(5, 7);
  return `<span class="pill" title="Дельты в таблице — к этому периоду">Δ к ${label(prev.start)}–${label(prev.end)}</span>`;
}

const moneyDelta = (v, sign = '$') => (v == null ? '—' : sign + fmtMoney(v));
const ordersDelta = (v) => fmtInt(v);

// Под значением — изменение к прошлому периоду. Процент не показываем, когда
// в прошлом периоде было пусто: там честнее абсолютная разница («↑ $1,52»),
// а не «+100%» из ничего. Цвет только у однозначных направлений: рост продаж
// зелёный, рост ACOS — предупреждающий; расход и клики остаются нейтральными.
function deltaUnder(main, row, metric, polarity = 'neutral', fmt = ordersDelta) {
  const pct = row[metric + '_delta'], diff = row[metric + '_diff'], prev = row[metric + '_prev'];
  if (diff == null || (pct == null && Math.abs(diff) < 1e-9)) return main;
  const flat = pct != null && Math.abs(pct) < 0.05;
  const up = pct != null ? pct > 0 : diff > 0;
  let tone = '';
  if (!flat) {
    if (polarity === 'good-up') tone = up ? 'up' : 'down';
    else if (polarity === 'bad-up') tone = up ? 'down' : 'up';
  }
  const arrow = flat ? '=' : (up ? '↑' : '↓');
  const shown = pct != null ? `${arrow} ${fmtPct(Math.abs(pct), 1)}` : `${arrow} ${fmt(Math.abs(diff))}`;
  const from = prev == null ? '—' : fmt(prev), to = fmt((prev || 0) + diff);
  return `${main}<span class="dl ${tone}" title="прошлый период: ${esc(from)} → ${esc(to)}">${shown}</span>`;
}

function acosCell(row) {
  if (row.acos === null || row.acos === undefined) return '<span style="color:var(--dim)">—</span>';
  const cls = row.acos > ACOS_BAD_PCT ? 'acos-bad' : (row.acos < ACOS_GOOD_PCT ? 'acos-good' : '');
  return `<span class="${cls}">${fmtPct(row.acos, 1)}</span>`;
}

/* Названия полей и типов объектов — одни для журнала и вкладки «Ключи и цели». */
const FIELD_LABELS = {
  STATUS: 'статус', BID_AMOUNT: 'ставка', DEFAULT_BID_AMOUNT: 'ставка группы',
  BUDGET_AMOUNT: 'бюджет', IN_BUDGET: 'в бюджете', NAME: 'название', CREATED: 'создание',
  SMART_BIDDING_STRATEGY: 'стратегия', START_DATE: 'дата старта', END_DATE: 'дата конца',
  PLACEMENT_TOP: 'надбавка · Top of Search', PLACEMENT_DETAIL_PAGE: 'надбавка · Product Pages',
  PLACEMENT_REST_OF_SEARCH: 'надбавка · Rest of Search',
  PLACEMENT_PRODUCT_PAGE: 'надбавка · Product Pages',
};
const TYPE_LABELS = {
  CAMPAIGN: 'кампания', AD_GROUP: 'группа', AD: 'объявление', KEYWORD: 'ключ',
  PRODUCT_TARGETING: 'таргет', TARGET: 'таргет', NEGATIVE_KEYWORD: 'минус-ключ',
  NEGATIVE_TARGET: 'минус-таргет', CAMPAIGN_NEGATIVE_KEYWORD: 'минус-ключ кампании',
  CAMPAIGN_NEGATIVE_TARGET: 'минус-таргет кампании', BULK: 'пакет изменений',
};
const MATCH_LABELS = {
  EXACT: 'точное', BROAD: 'широкое', PHRASE: 'фраза', AUTO: 'авто',
  AUTO_CLOSE: 'авто · близкие', AUTO_LOOSE: 'авто · широкие',
  AUTO_SUBSTITUTES: 'авто · замена', AUTO_COMPLEMENTS: 'авто · дополнение',
};
const matchLabel = (value) => MATCH_LABELS[value] || value || '—';
const fieldLabel = (field) => FIELD_LABELS[field] || (field || '').replace(/_/g, ' ').toLowerCase();
const typeLabel = (type) => TYPE_LABELS[type] || type || '—';

function targetEventCell(r) {
  if (!r.last_field) {
    return '<span style="color:var(--dim)" title="в журнале нет событий по этому объекту">—</span>';
  }
  const when = (r.last_date || '').slice(5).split('-').reverse().join('.');
  const values = `${esc(r.last_old || '—')} → ${esc(r.last_new || '—')}`;
  return `<div class="mono" title="${esc(fieldLabel(r.last_field))}: ${esc(r.last_old || '—')} → ${esc(r.last_new || '—')} (${esc(r.last_ts || '')}${r.last_precision === 'EXACT_TS' ? ' UTC' : ', снимок'})">
    <b>${when}</b> · ${esc(fieldLabel(r.last_field))}: ${values}</div>`;
}

function currencySign(code) {
  const c = String(code || 'USD').toUpperCase();
  return c === 'USD' ? '$' : c === 'AUD' ? 'A$' : c === 'CAD' ? 'C$' : c === 'GBP' ? '£' : c === 'EUR' ? '€' : c + ' ';
}

function kdpPanel(data) {
  const sign = '$';
  const heading = '<div class="card-head"><div><div class="card-title">Продажи KDP и реклама</div><div class="card-sub">Весь рынок · выбранный период</div></div></div>';
  if (!data || !data.available) return `<section class="card">${heading}<div class="card-body">Нет данных KDP за выбранный период или источник не подключён.</div></section>`;
  if (data.foreign_market) return `<section class="card">${heading}<div class="card-body">Продажи KDP этого рынка (${esc(data.foreign_market)}) в кабинет не подключены: KDP ведётся по Amazon.com и USD. Рекламные показатели рынка — во вкладках кампаний, ключей, терминов и размещений.</div></section>`;
  if (data.filtered) return `<section class="card">${heading}<div class="card-body">Показатели KDP скрыты: выберите все кампании и все статусы. Продажи KDP относятся ко всему аккаунту и не фильтруются по кампаниям.</div></section>`;
  // KDP и Ads приходят с разной свежестью: если окно выходит за последний
  // день KDP, часть дней не суммируется. Не сокращаем окно молча — говорим,
  // какая дата последняя и за сколько дней реально посчитано.
  const kdpLast = data.last_day || null;
  const kdpIncomplete = !!(data.total_royalty && data.total_royalty.days && data.total_royalty.covered < data.total_royalty.days);
  const scope = kdpIncomplete && kdpLast
    ? `<p class="kdp-note"><b>Данные KDP заканчиваются ${esc(fmtDate(kdpLast))}.</b> За более поздние дни источник ещё не загружен, поэтому показатели посчитаны за ${fmtInt(data.total_royalty.covered)} из ${fmtInt(data.total_royalty.days)} дн. и подписаны как неполные. Выберите период до этой даты для полного покрытия.</p>`
    : '';
  const value = (item, money) => item.sum == null ? '—' : (money ? esc(data.currency || '') + ' ' + fmtMoney(item.sum) : fmtInt(item.sum));
  const metric = (label, item, money = false) => `<div class="kdp-metric"><div class="label">${label}</div><div class="kdp-value">${value(item, money)}</div><div class="sub">${item.covered === item.days ? 'Полное покрытие' : 'Неполное покрытие'}: ${fmtInt(item.covered)} из ${fmtInt(item.days)} дн.${item.covered && item.covered < item.days ? ' · частичная сумма' : ''}</div></div>`;
  const books = Array.isArray(data.books) && data.books.length ? `<details class="kdp-books"><summary>Книги, цены и роялти за единицу · ${fmtInt(data.books.length)}</summary><p class="kdp-note">Цена и роялти за единицу — текущие справочные значения, не исторические цены или подтверждённый доход за период. Количество по книге суммируется только по заполненной разбивке; пусто не означает ноль.</p><div class="kdp-books-grid">${data.books.map((book) => `<article class="kdp-book"><b>${amazonUrl(book.asin) ? `<a href="${amazonUrl(book.asin)}" target="_blank" rel="noopener">${esc(book.title || 'Без названия')}</a>` : esc(book.title || 'Без названия')}</b><div class="sub">${esc(book.author || '')} · ${esc(book.format || 'формат не указан')} · ${esc(book.asin || '')}</div><div>Продано по разбивке: <b>${fmtInt(book.units.sum)}</b> <span class="sub">(${fmtInt(book.units.covered)} из ${fmtInt(book.units.days)} дн.)</span></div><div>Цена справочная: <b>${book.current_price == null ? '—' : '$ ' + fmtMoney(book.current_price)}</b> <span class="sub">${book.price_observed_at ? 'проверка: ' + esc(String(book.price_observed_at).slice(0, 10)) : 'дата проверки не указана'}</span></div><div>Роялти за 1 шт.: <b>${book.royalty_per_unit == null ? '—' : '$ ' + fmtMoney(book.royalty_per_unit)}</b></div>${book.profit_before_withholding == null ? '' : `<div>Прибыль после рекламы: <b>${sign}${fmtMoney(book.profit_before_withholding)}</b> <span class="sub">${statusChip(book.target_status)}</span></div>`}</article>`).join('')}</div></details>` : '';
  const estimate = data.money_basis === 'estimate_current_prices';
  return `<section class="card kdp-panel">${heading}<div class="card-body">${scope}
    <div class="kdp-grid">
      ${metric('Всего продано, шт.', data.total_units)}
      ${metric(estimate ? 'Выручка · расчёт по ценам' : 'Общая выручка', data.total_revenue, true)}
      ${metric(estimate ? 'Роялти · расчёт по ставкам' : 'Роялти фактические', data.total_royalty, true)}
      ${estimate ? '' : metric('Оценка роялти по ставкам', data.estimated_royalty, true)}
      ${metric('Прочие продажи, шт.', data.other_units)}
      <div class="kdp-metric"><div class="label">Общий ACOS · оценка TACOS</div><div class="kdp-value">${fmtPct(data.tacos, 1)}</div><div class="sub">${estimate ? 'Расход Ads / расчёт выручки по текущим ценам' : 'Расход Ads / фактическая выручка KDP'}</div></div>
      <div class="kdp-metric"><div class="label">Разница единиц ≈ органика</div><div class="kdp-value">${fmtInt(data.organic_estimate)}</div><div class="sub">KDP − атрибутированные единицы Ads</div></div>
    </div>
    <p class="kdp-note">Ads: дни со строками отчёта ${fmtInt(data.ads.covered)} из ${fmtInt(data.ads.days)}; полнота исходного отчёта по всем кампаниям не подтверждена. Оценка TACOS доступна только при согласованном покрытии, совпадении валют и выручке за каждый день (фактической или расчётной по ценам); отсутствие или неполнота Ads скрывает расчёт. Рекламный ACOS выше — расход / атрибутированная выручка Ads.</p>
    <p class="kdp-note">Разница единиц — приблизительная оценка, не точная органика: даты продаж и правила атрибуции KDP и Ads различаются. Отрицательные значения возможны.</p>
    <p class="kdp-note">${estimate
      ? 'Выручка и роялти — расчёт по датированным ставкам из справочника и листа «История цен и ставок»; текущая ставка справочника служит исходной, пока истории нет, поэтому смена цены не пересчитывает прошлые дни. Это расчёт, а не фактические суммы KDP.'
      : 'Оценка роялти рассчитывается по датированным ставкам из справочника и листа «История цен и ставок» (текущая ставка справочника — исходная, пока истории нет), по полной разбивке количества по ASIN. Возвраты и корректировки KDP могут отличаться; фактические роялти вносятся отдельно.'}</p>
    <p class="kdp-note">Обновление KDP: ${esc(data.updated_at || '—')}.</p>
    ${books}
  </div></section>`;
}

/* ---------- views ---------- */
const views = {};
views.overview = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const p = query(ctx.code);
  const grain = (state.end && state.start && (Date.parse(state.end) - Date.parse(state.start)) > 62 * 86400000) ? 'week' : 'day';
  p.set('grain', grain);
  const data = await api('/api/overview?' + p);
  if (data.coverage?.days === 0 && ctx.code === 'AUD') {
    ctx.total = {};
    return notice('Нет отчётов Австралии за выбранный период. Проверьте даты во вкладке «Данные».');
  }
  ctx.series = data.series;
  ctx.total = data.coverage?.days === 0 ? {} : data.current;
  // KDP — данные всего аккаунта: фильтры кампаний и статуса к ним не применяются.
  const kq = new URLSearchParams(p);
  kq.delete('campaigns');
  kq.delete('status');
  const kdp = window.J_STATIC && window.LocalAPI ? await api('/api/kdp?' + kq) : null;
  const cur = data.current, prev = data.previous;
  const s = data.series;

  const cards = [
    kpiCard({ label: 'Расход', value: sign + fmtMoney(cur.spend), metric: 'spend',
      deltaHtml: delta(cur.spend, prev.spend, { inverse: true }), sub: `CPC ${sign}${fmtNum(cur.cpc)}` }),
    kpiCard({ label: 'Продажи по рекламе', value: sign + fmtMoney(cur.sales), metric: 'sales',
      deltaHtml: delta(cur.sales, prev.sales), sub: `${fmtInt(cur.units)} шт.` }),
    kpiCard({ label: 'ACOS', value: fmtPct(cur.acos, 1), metric: 'acos',
      deltaHtml: delta(cur.acos, prev.acos, { inverse: true, pp: true }), sub: `ROAS ${fmtRoas(cur.roas)}` }),
    kpiCard({ label: 'Заказы', value: fmtInt(cur.orders), metric: 'orders',
      deltaHtml: delta(cur.orders, prev.orders), sub: `CVR ${fmtPct(cur.cvr, 1)}` }),
    kpiCard({ label: 'Клики', value: fmtInt(cur.clicks), metric: 'clicks',
      deltaHtml: delta(cur.clicks, prev.clicks), sub: `CTR ${fmtPct(cur.ctr)}` }),
    kpiCard({ label: 'Показы', value: fmtInt(cur.impressions), metric: 'impressions',
      deltaHtml: delta(cur.impressions, prev.impressions), sub: `CPM ${sign}${fmtNum(cur.impressions ? cur.spend / cur.impressions * 1000 : null)}` }),
  ];

  // Роялти: для всего аккаунта — все роялти KDP (реклама + органика),
  // при фильтре кампаний KDP не фильтруется, поэтому остаётся только реклама.
  const royalty = ctx.code === 'USD' && data.royalty_ads;
  const totals = kdp && kdp.available ? kdp : null;
  let royaltyCards = '';
  if (totals && totals.total_royalty && totals.total_royalty.sum != null) {
    const all = totals.total_royalty.sum;
    const adsR = totals.ads_royalty && totals.ads_royalty.sum != null ? totals.ads_royalty.sum : null;
    const organic = totals.organic_royalty;
    royaltyCards = `
    <div class="kpi"><div class="label">Роялти всего · KDP (оценка по заказам)</div><div class="value">${sign}${fmtMoney(all)}</div>
      <div class="delta"></div><div class="sub">США · весь аккаунт на этом рынке · реклама ${adsR == null ? '—' : sign + fmtMoney(adsR)}${organic == null ? '' : ' · органика ' + sign + fmtMoney(organic)}</div></div>
    <div class="kpi"><div class="label">ACOS роялти · всего</div><div class="value">${fmtPct(totals.acos_royalty, 1)}</div>
      <div class="delta"></div><div class="sub">Расход США / роялти США</div></div>
    <div class="kpi"><div class="label">ROAS роялти · всего</div><div class="value">${fmtRoas(totals.roas_royalty)}</div>
      <div class="delta"></div><div class="sub">Все роялти / расход</div></div>${totals.profit_before_withholding == null ? '' : `
    <div class="kpi"><div class="label">Прибыль после рекламы</div><div class="value" style="color:${totals.profit_before_withholding >= 0 ? 'inherit' : 'var(--bad, #ff7a7a)'}">${sign}${fmtMoney(totals.profit_before_withholding)}</div>
      <div class="delta"></div><div class="sub">все роялти − расход рекламы${totals.margin_pct == null ? '' : ' · маржа ' + fmtPct(totals.margin_pct, 1) + ' выручки KDP'}</div></div>`}${totals.poas == null || !(totals.settings && totals.settings.withholding_pct > 0) ? '' : `
    <div class="kpi"><div class="label">POAS роялти</div><div class="value">${fmtRoas(totals.poas)}</div>
      <div class="delta"></div><div class="sub">роялти после удержания / расход · ${statusChip(totals.target_status)}</div></div>`}
    ${totals.breakeven_tacos == null ? '' : `<div class="kpi"><div class="label">Точка безубыточности</div><div class="value">${fmtPct(totals.breakeven_tacos, 1)}</div>
      <div class="delta"></div><div class="sub">доля роялти в выручке KDP · порог TACOS</div></div>`}${!totals.settings || !(totals.settings.withholding_pct > 0) || totals.cash_after_withholding == null ? '' : `
    <div class="kpi"><div class="label">После удержания</div><div class="value">${sign}${fmtMoney(totals.cash_after_withholding)}</div>
      <div class="delta"></div><div class="sub">сценарий: удержание ${fmtNum(totals.settings.withholding_pct)}% с роялти · не налог</div></div>`}`;
  } else if (royalty && royalty.sum != null) {
    royaltyCards = `
    <div class="kpi"><div class="label">Роялти рекламы · оценка</div><div class="value">${sign}${fmtMoney(royalty.sum)}</div>
      <div class="delta"></div><div class="sub">${fmtInt(royalty.units)} шт. по рекламе${royalty.unknown ? ' · без ставки ' + fmtInt(royalty.unknown) + ' шт.' : ''}</div></div>
    <div class="kpi"><div class="label">ACOS роялти · реклама</div><div class="value">${fmtPct(cur.spend && royalty.sum ? cur.spend / royalty.sum * 100 : null, 1)}</div>
      <div class="delta"></div><div class="sub">KDP не фильтруется по кампаниям</div></div>
    <div class="kpi"><div class="label">ROAS роялти · реклама</div><div class="value">${fmtRoas(cur.spend && royalty.sum ? royalty.sum / cur.spend : null)}</div>
      <div class="delta"></div><div class="sub">Роялти рекламы / расход</div></div>`;
  }

  const spending = data.campaigns.filter((c) => c.spend > 0);
  const tops = spending.slice(0, 8);
  const maxSpend = Math.max(...tops.map((c) => c.spend), 1);
  const totalSpend = spending.reduce((a, c) => a + c.spend, 0) || 1;
  const gap = (data.coverage && data.coverage.missing) || [];
  const gapDayCount = gapDays(gap);
  const prevCoverage = data.previous_coverage || {};
  const prevGap = prevCoverage.missing || [];
  // Пустое окно сравнения — это отсутствие данных, а не «неполнота»: дельт там нет.
  const prevGapDays = prevGap.length && (prevCoverage.days || 0) > 0 ? gapDays(prevGap) : 0;

  return `
    <section class="lead-kpis" aria-label="Основные показатели рекламы">${cards.slice(0, 3).join('')}</section>
    <section class="activity-kpis" aria-label="Активность рекламы">${cards.slice(3).join('')}</section>
    ${data.data_range.min && data.data_range.min > data.period.start ? notice(`<b>Данные начинаются с ${fmtDate(data.data_range.min)}.</b> За более ранние дни отчётов в базе нет — они не показаны как нули.`) : ''}
    ${gap.length ? notice(currentGapText(gap, (data.coverage && data.coverage.days) || 0, data.period.days, 'суммы и сравнение считаются только по загруженным дням.')) : ''}
    ${prevGapDays ? notice(previousGapText(prevGap, prevCoverage.days, data.period.previous.start, data.period.previous.end)) : ''}
    ${cur.orders === 0 ? notice('<b>В выбранном периоде нет заказов.</b> Это может быть нормально для узкого окна; проверьте даты и кампании.') : ''}
    <div class="grid-2 overview-charts">
      <div class="card">
        <div class="card-head">
          <div><div class="card-title">Динамика</div><div class="card-sub">${grain === 'week' ? 'по неделям' : 'по дням'}</div></div>
          <div class="seg" id="chart-modes" role="group" aria-label="Показатели графика">
            <button data-mode="money" aria-pressed="${state.chart === 'money'}" class="${state.chart === 'money' ? 'active' : ''}">Деньги</button>
            <button data-mode="volume" aria-pressed="${state.chart === 'volume'}" class="${state.chart === 'volume' ? 'active' : ''}">Объём</button>
            <button data-mode="efficiency" aria-pressed="${state.chart === 'efficiency'}" class="${state.chart === 'efficiency' ? 'active' : ''}">Эффективность</button>
          </div>
        </div>
        <div class="card-body">
          <div class="chart-wrap"><canvas id="main-chart"></canvas></div>
          <div class="legend" style="margin-top:8px">${state.chart === 'money'
            ? '<span><i style="background:#ff9900"></i>Расход</span><span><i class="line" style="background:#4aa8ff"></i>Продажи</span>'
            : state.chart === 'volume'
              ? '<span><i style="background:#ff9900"></i>Клики · слева</span><span><i class="line" style="background:#4aa8ff"></i>Показы · справа</span>'
              : '<span><i class="line" style="background:#ff9900"></i>ACOS · слева</span><span><i class="line" style="background:#4aa8ff"></i>CPC, $ · справа</span>'}</div>
          <details class="chart-data" id="chart-data"${state.chartDataOpen ? ' open' : ''}>
            <summary>Числа графика</summary>
            ${chartTable(s, state.chart, grain, sign)}
          </details>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><div class="card-title">Куда уходит бюджет</div><div class="card-sub">топ кампаний по расходу</div></div></div>
        <div class="card-body" style="padding-top:6px">
          ${tops.map((c) => `
            <div style="display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line-soft)">
              <div style="min-width:0"><div style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.name || c.campaign_id)}</div>
                <div class="mono">${fmtInt(c.clicks)} ${plural(c.clicks, ['клик', 'клика', 'кликов'])} · ${fmtInt(c.orders)} ${plural(c.orders, ['заказ', 'заказа', 'заказов'])} · ACOS ${fmtPct(c.acos, 0)}</div></div>
              <div style="text-align:right;white-space:nowrap"><div class="money">${sign}${fmtMoney(c.spend)}</div>
                <div style="font-size:11px;color:var(--dim)">${fmtPct(c.spend / totalSpend * 100, 0)} расхода</div></div>
            </div>`).join('') || '<div class="empty">За период расходов не было</div>'}
        </div>
      </div>
    </div>
    ${ctx.code === 'AUD' ? `<section class="overview-royalties"><h2 class="section-heading">Роялти и прибыль · Австралия</h2>
      ${notice('Нет данных KDP Австралии. Расходы в AUD не вычитаются из роялти США.')}</section>` : ''}
    ${royaltyCards ? `<section aria-labelledby="royalty-title" class="overview-royalties"><h2 class="section-heading" id="royalty-title">Роялти и прибыль</h2><div class="kpis royalties-kpis">${royaltyCards}</div></section>` : ''}
    ${kdp && kdp.available ? kdpPanel(kdp) : ''}
    <div class="card">
      <div class="card-head"><div><div class="card-title">Кампании</div><div class="card-sub">сортировка по расходу</div></div></div>
      ${tableHtml(ctx.prefix + 'ov-campaigns', [
        { key: 'name', label: 'Кампания', left: true, render: (r) => campaignNameCell(r) },
        { key: 'budget', label: 'Бюджет', render: r => budgetCell(r, sign) },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => sign + fmtMoney(r.spend) },
        { key: 'orders', label: 'Заказы', render: (r) => fmtInt(r.orders) },
        { key: 'sales', label: 'Продажи', render: (r) => sign + fmtMoney(r.sales) },
        { key: 'acos', label: 'ACOS', render: acosCell },
        { key: 'roas', label: 'ROAS', render: (r) => fmtRoas(r.roas) },
      ], data.campaigns, { defaultSort: 'spend' })}
    </div>`;
};

views.campaigns = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const allRows = await api('/api/campaigns?' + query(ctx.code));
  const q = (state.campaignSearch || '').trim().toLowerCase();
  const rows = allRows.filter(r => !q || [r.name, r.campaign_id].some(v => String(v ?? '').toLowerCase().includes(q)));
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);
  const total = rows.reduce((a, r) => ({
    spend: a.spend + (r.spend || 0), sales: a.sales + (r.sales || 0),
    clicks: a.clicks + (r.clicks || 0), orders: a.orders + (r.orders || 0),
    impressions: a.impressions + (r.impressions || 0),
  }), { spend: 0, sales: 0, clicks: 0, orders: 0, impressions: 0 });

  // Роялти и прибыль считаются только по US-справочнику KDP (USD); на другом
  // рынке столбцов роялти нет, даже если ключ в строке присутствует.
  const withRoyalty = ctx.code === 'USD' && rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], 'royalty');
  const totalRoyalty = rows.reduce((a, r) => a + (r.royalty || 0), 0);
  const cols = [
        { key: 'name', label: 'Кампания', left: true, render: (r) => campaignNameCell(r) },
        { key: 'state', label: 'Статус', left: true, render: (r) => `<span class="tag ${r.state === 'ENABLED' ? 'ok' : ''}">${esc(r.state)}</span>` },
        { key: 'budget', label: 'Бюджет', render: r => budgetCell(r, sign) },
        { key: 'bid_strategy', label: 'Стратегия', left: true, render: (r) => `<span class="mono">${esc(r.bid_strategy || '—')}</span>${r.adj_top ? `<div class="mono">TOS +${fmtPct(r.adj_top, 0)}</div>` : ''}` },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => deltaUnder(barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)), r, 'spend', 'neutral', v => moneyDelta(v, sign)) },
        { key: 'cpc', label: 'CPC', render: (r) => sign + fmtNum(r.cpc) },
        { key: 'orders', label: 'Заказы', render: (r) => deltaUnder(fmtInt(r.orders), r, 'orders', 'good-up') },
        { key: 'sales', label: 'Продажи', render: (r) => deltaUnder(sign + fmtMoney(r.sales), r, 'sales', 'good-up', v => moneyDelta(v, sign)) },
        { key: 'acos', label: 'ACOS', render: (r) => deltaUnder(acosCell(r), r, 'acos', 'bad-up', (v) => fmtPct(v, 1)) },
        { key: 'roas', label: 'ROAS', render: (r) => fmtRoas(r.roas) },
  ];
  if (withRoyalty) cols.push(
        { key: 'royalty', label: 'Роялти рекл.', render: (r) => r.royalty == null ? '—' : sign + fmtMoney(r.royalty) },
        { key: 'acos_royalty', label: 'ACOS роялти', render: (r) => fmtPct(r.royalty ? (r.spend || 0) / r.royalty * 100 : null, 1) },
        { key: 'roas_royalty', label: 'ROAS роялти', render: (r) => fmtRoas(r.royalty ? r.royalty / (r.spend || 0) : null) },
        { key: 'profit', label: 'Прибыль', render: (r) => r.profit_before_withholding == null ? '—' : sign + fmtMoney(r.profit_before_withholding) },
        { key: 'target_status', label: 'Цель', left: true, render: (r) => statusChip(r.target_status) },
  );

  return `
    <div class="card" style="margin-top:16px">
      <div class="table-tools">
        <input class="search" id="cmp-search" aria-label="Поиск кампаний" value="${esc(state.campaignSearch)}" placeholder="Поиск по названию или ID…">
        <span class="pill">${fmtInt(rows.length)} ${plural(rows.length, ['кампания','кампании','кампаний'])}</span>
        <span class="pill">Расход ${sign}${fmtMoney(total.spend)}</span>
        <span class="pill">Продажи ${sign}${fmtMoney(total.sales)}</span>
        <span class="pill">ACOS ${fmtPct(total.sales ? total.spend / total.sales * 100 : null, 1)}</span>
        ${prevWindowPill()}
        ${withRoyalty ? `<span class="pill">Роялти рекл. ${sign}${fmtMoney(totalRoyalty)}</span>` : ''}
        ${withRoyalty && rows.some((r) => r.profit != null) ? `<span class="pill">Прибыль ${sign}${fmtMoney(rows.reduce((a, r) => a + (r.profit || 0), 0))}</span>` : ''}
        ${withRoyalty ? `<span class="pill">вне цели ${fmtInt(rows.filter((r) => r.target_status === 'bad').length)}</span>` : ''}
      </div>
      ${gapsNotice(gaps)}
      <div id="cmp-table">${tableHtml(ctx.prefix + 'campaigns', cols, rows, { defaultSort: 'spend' })}</div>
    </div>`;
};

views.targets = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const kind = state.targetKind || 'positive';
  const p = query(ctx.code);
  p.set('kind', kind);
  if (state.targetSearch) p.set('q', state.targetSearch);
  if (state.targetIdle) p.set('idle', 'true');
  const rows = await api('/api/targets?' + p);
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);
  const idleCount = rows.filter((r) => r.idle).length;

  return `
    <div class="card" style="margin-top:16px">
      <div class="table-tools">
        <div class="seg" id="target-kind">
          <button data-kind="positive" class="${kind === 'positive' ? 'active' : ''}">Положительные</button>
          <button data-kind="negative" class="${kind === 'negative' ? 'active' : ''}">Негативы</button>
          <button data-kind="all" class="${kind === 'all' ? 'active' : ''}">Все</button>
        </div>
        <input class="search" id="tgt-search" placeholder="Таргет, ключ, тип совпадения..." value="${esc(state.targetSearch || '')}">
        <label class="check"><input type="checkbox" id="tgt-idle" ${state.targetIdle ? 'checked' : ''}> только без показов</label>
        <span class="pill">${fmtInt(rows.length)} ${plural(rows.length, ['объект', 'объекта', 'объектов'])}</span>
        <span class="pill">без показов ${fmtInt(idleCount)}</span>
        ${prevWindowPill()}
      </div>
      ${gapsNotice(gaps)}
      <div id="tgt-table">${tableHtml(ctx.prefix + 'targets', [
        { key: 'targeting', label: 'Таргет / ключ', left: true, render: (r) => `<div style="max-width:300px"><div style="overflow:hidden;text-overflow:ellipsis" title="${esc(r.targeting_raw || r.targeting || '')}">${esc(r.targeting || '—')}</div><span class="tag${r.is_negative ? ' neg' : ''}">${esc(matchLabel(r.match_type) !== '—' ? matchLabel(r.match_type) : (r.kind || '—'))}</span></div>` },
        { key: 'campaign_name', label: 'Кампания', left: true, render: (r) => campaignLink(r.campaign_id, r.campaign_name) },
        { key: 'state', label: 'Статус', left: true, render: (r) => `<span class="dot ${esc(r.state)}" style="display:inline-block;margin-right:5px"></span>${esc(r.state)}` },
        { key: 'bid', label: 'Ставка', render: (r) => {
            if (r.is_negative) return '<span style="color:var(--dim)">—</span>';
            if (r.bid !== null && r.bid !== undefined) return sign + fmtNum(r.bid, 3);
            if (r.effective_bid !== null && r.effective_bid !== undefined) return `<span style="color:var(--dim)">гр. ${sign}${fmtNum(r.effective_bid, 3)}</span>`;
            return '<span style="color:var(--dim)">не задана</span>';
          } },
        { key: 'created_at', label: 'Добавлен', left: true, render: (r) => `<span class="mono" title="${esc(r.created_at ? 'создан ' + r.created_at : 'дата создания не пришла от Amazon')}">${esc((r.created_at || '').slice(0, 10) || '—')}</span>` },
        { key: 'last_date', label: 'Последнее изменение', left: true, render: (r) => targetEventCell(r) },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'spend', label: 'Расход', render: (r) => deltaUnder(barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)), r, 'spend', 'neutral', v => moneyDelta(v, sign)) },
        { key: 'orders', label: 'Заказы', render: (r) => deltaUnder(fmtInt(r.orders), r, 'orders', 'good-up') },
        { key: 'sales', label: 'Продажи', render: (r) => deltaUnder(sign + fmtMoney(r.sales), r, 'sales', 'good-up', v => moneyDelta(v, sign)) },
        { key: 'acos', label: 'ACOS', render: (r) => deltaUnder(acosCell(r), r, 'acos', 'bad-up', (v) => fmtPct(v, 1)) },
      ], rows, { defaultSort: 'spend' })}</div>
      <div class="card-body" style="padding-top:0"><div class="card-sub">
        ${kind === 'negative' ? 'Негативы не показывают рекламу, поэтому метрик у них нет, а ставка не применяется.<br>' : ''}
        «Добавлен» — дата создания объекта из снимка настроек Amazon; «Последнее изменение» — самое свежее
        событие журнала (пауза, ставка, статус) с датой. Объекты без показов за период не скрываются:
        прочерки в метриках означают «реклама не показывалась», а не «данных нет».
      </div></div>
    </div>`;
};

views.terms = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const p = query(ctx.code);
  if (state.termSearch) p.set('q', state.termSearch);
  if (state.termOrders) p.set('orders_only', 'true');
  const rows = await api('/api/terms?' + p);
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);

  return `
    <div class="card" style="margin-top:16px">
      <div class="table-tools">
        <input class="search" id="term-search" placeholder="Поиск по термину…" value="${esc(state.termSearch || '')}">
        <label class="check"><input type="checkbox" id="term-orders" ${state.termOrders ? 'checked' : ''}> только с заказами</label>
        <span class="pill">${rows.length} терминов</span>
        ${prevWindowPill()}
      </div>
      ${gapsNotice(gaps)}
      <div id="term-table">${tableHtml(ctx.prefix + 'terms', [
        { key: 'search_term', label: 'Поисковый термин', left: true, render: (r) => `<div style="max-width:300px"><div style="overflow:hidden;text-overflow:ellipsis">${esc(r.search_term || '—')}</div><span class="tag">${esc(r.match_type || '—')}</span></div>` },
        { key: 'campaign_name', label: 'Кампания', left: true, render: (r) => campaignLink(r.campaign_id, r.campaign_name) },
        { key: 'targeting', label: 'Таргет', left: true, render: (r) => targetingLink(r.targeting) },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => deltaUnder(barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)), r, 'spend', 'neutral', v => moneyDelta(v, sign)) },
        { key: 'orders', label: 'Заказы', render: (r) => deltaUnder(fmtInt(r.orders), r, 'orders', 'good-up') },
        { key: 'sales', label: 'Продажи', render: (r) => deltaUnder(sign + fmtMoney(r.sales), r, 'sales', 'good-up', v => moneyDelta(v, sign)) },
        { key: 'acos', label: 'ACOS', render: (r) => deltaUnder(acosCell(r), r, 'acos', 'bad-up', (v) => fmtPct(v, 1)) },
      ], rows, { defaultSort: 'spend' })}</div>
    </div>`;
};

views.adgroups = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const rows = await api('/api/adgroups?' + query(ctx.code));
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);
  const idle = rows.filter((r) => r.idle).length;
  return `
    <div class="card" style="margin-top:16px">
      <div class="table-tools">
        <span class="pill">${fmtInt(rows.length)} ${plural(rows.length, ['группа', 'группы', 'групп'])}</span>
        <span class="pill">без показов ${fmtInt(idle)}</span>
      </div>
      ${gapsNotice(gaps)}
      ${tableHtml(ctx.prefix + 'adgroups', [
        { key: 'name', label: 'Группа объявлений', left: true, render: (r) => `<div class="cell-name"><span class="dot ${esc(r.state || '')}"></span><div><div class="nm">${esc(r.name || r.ad_group_id)}</div><div class="mono">${esc(r.ad_group_id || '')}</div></div></div>` },
        { key: 'campaign_name', label: 'Кампания', left: true, render: (r) => campaignLink(r.campaign_id, r.campaign_name) },
        { key: 'state', label: 'Статус', left: true, render: (r) => `<span class="dot ${esc(r.state)}" style="display:inline-block;margin-right:5px"></span>${esc(r.state || '—')}${r.serving_status ? `<div class="mono">${esc(r.serving_status)}</div>` : ''}` },
        { key: 'default_bid', label: 'Ставка группы', render: (r) => r.default_bid == null ? '—' : sign + fmtNum(r.default_bid, 3) },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)) },
        { key: 'cpc', label: 'CPC', render: (r) => r.cpc == null ? '—' : sign + fmtNum(r.cpc, 2) },
        { key: 'orders', label: 'Заказы', render: (r) => fmtInt(r.orders) },
        { key: 'cvr', label: 'CVR', render: (r) => fmtPct(r.cvr) },
        { key: 'sales', label: 'Продажи', render: (r) => sign + fmtMoney(r.sales) },
        { key: 'acos', label: 'ACOS', render: acosCell },
        { key: 'roas', label: 'ROAS', render: (r) => fmtRoas(r.roas) },
      ], rows, { defaultSort: 'spend' })}
    </div>`;
};

function placementCaption(label) {
  return label === 'Другие размещения' ? 'Other — другие размещения' : label;
}

views.placements = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const rows = await api('/api/placements?' + query(ctx.code));
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const byType = {};
  rows.forEach((r) => {
    const t = byType[r.placement] ||= { placement: r.placement, impressions: 0, clicks: 0, spend: 0, orders: 0, sales: 0, units: 0 };
    ['impressions', 'clicks', 'spend', 'orders', 'sales', 'units'].forEach((k) => { t[k] += r[k] || 0; });
  });
  const totals = Object.values(byType).map((t) => ({
    ...t, ctr: t.impressions ? t.clicks / t.impressions * 100 : null,
    cpc: t.clicks ? t.spend / t.clicks : null,
    acos: t.sales ? t.spend / t.sales * 100 : null,
    roas: t.spend ? t.sales / t.spend : null,
  })).sort((a, b) => b.spend - a.spend);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);

  return `
    <div class="kpis placement-kpis">
      ${totals.map((t) => `<div class="kpi">
        <div class="label">${esc(placementCaption(t.placement))}</div>
        <div class="value">${sign}${fmtMoney(t.spend)}</div>
        <div class="delta"><span style="color:var(--muted)">${fmtInt(t.clicks)} ${plural(t.clicks, ['клик','клика','кликов'])} · ${fmtInt(t.orders)} ${plural(t.orders, ['заказ','заказа','заказов'])}</span></div>
        <div class="sub">ACOS ${fmtPct(t.acos, 1)} · ROAS ${fmtRoas(t.roas)}</div>
      </div>`).join('') || '<div class="empty">Нет данных о размещениях</div>'}
    </div>
    <div class="card">
      <div class="card-head"><div><div class="card-title">По кампаниям и размещениям</div>
        <div class="card-sub">Other — места показа, которые Amazon не уточняет в отчёте. Их нельзя однозначно отнести к Rest of Search.</div>
      </div></div>
      ${gapsNotice(gaps)}
      ${tableHtml(ctx.prefix + 'placements', [
        { key: 'campaign_name', label: 'Кампания', left: true, render: (r) => `<div class="cell-name"><span class="dot"></span><div>${campaignLink(r.campaign_id, r.campaign_name)}<div class="mono">${esc(r.campaign_id || '')}</div></div></div>` },
        { key: 'placement', label: 'Размещение', left: true, render: (r) => `<span class="tag" title="${esc(r.placement_raws || r.placement)}">${esc(placementCaption(r.placement))}</span>` },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)) },
        { key: 'cpc', label: 'CPC', render: (r) => sign + fmtNum(r.cpc) },
        { key: 'orders', label: 'Заказы', render: (r) => fmtInt(r.orders) },
        { key: 'sales', label: 'Продажи', render: (r) => sign + fmtMoney(r.sales) },
        { key: 'acos', label: 'ACOS', render: acosCell },
      ], rows, { defaultSort: 'spend' })}
    </div>`;
};

views.products = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const gaps = await periodGaps(ctx.code);
  const rows = await api('/api/products?' + query(ctx.code));
  ctx.total = gaps?.days === 0 ? {} : marketTotals(rows);
  const maxSpend = Math.max(...rows.map((r) => r.spend || 0), 1);
  // Роялти и прибыль считаются только по US-справочнику KDP (USD); на другом
  // рынке столбцов роялти нет, даже если ключ в строке присутствует.
  const withRoyalty = ctx.code === 'USD' && rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], 'royalty');
  const cols = [
        { key: 'asin', label: 'ASIN', left: true, render: (r) => {
          // Название книги: KDP-каталог приоритетен, имя из отчёта Amazon — fallback.
          // Если источники расходятся, имя отчёта — в подсказке.
          const kdpTitle = r.title || null;
          const reportName = r.product_name || null;
          const name = kdpTitle || reportName;
          if (!name) return amazonUrl(r.asin, ctx.code)
            ? `<a class="mono" style="color:#cfe3ff" href="${amazonUrl(r.asin, ctx.code)}" target="_blank" rel="noopener">${esc(r.asin)}</a>`
            : `<span class="mono" style="color:#cfe3ff">${esc(r.asin)}</span>`;
          const tip = kdpTitle && reportName && kdpTitle !== reportName ? ` title="${esc(reportName)}"` : '';
          const label = amazonUrl(r.asin, ctx.code)
            ? `<a style="color:#cfe3ff" href="${amazonUrl(r.asin, ctx.code)}" target="_blank" rel="noopener"${tip}>${esc(name)}</a>`
            : `<span${tip}>${esc(name)}</span>`;
          return `<div class="nm">${label}</div><div class="mono"><span class="mono" style="color:#cfe3ff">${esc(r.asin)}</span></div>`;
        } },
        { key: 'campaign_name', label: 'Кампания', left: true, render: (r) => campaignLink(r.campaign_id, r.campaign_name, 230) },
        { key: 'impressions', label: 'Показы', render: (r) => fmtInt(r.impressions) },
        { key: 'clicks', label: 'Клики', render: (r) => fmtInt(r.clicks) },
        { key: 'ctr', label: 'CTR', render: (r) => fmtPct(r.ctr) },
        { key: 'spend', label: 'Расход', render: (r) => barCell(r.spend, maxSpend, sign + fmtMoney(r.spend)) },
        { key: 'orders', label: 'Заказы', render: (r) => fmtInt(r.orders) },
        { key: 'sales', label: 'Продажи', render: (r) => sign + fmtMoney(r.sales) },
        { key: 'units', label: 'Шт.', render: (r) => fmtInt(r.units) },
        { key: 'acos', label: 'ACOS', render: acosCell },
  ];
  if (withRoyalty) cols.push(
        { key: 'royalty', label: 'Роялти', render: (r) => r.royalty == null ? '—' : sign + fmtMoney(r.royalty) },
        { key: 'acos_royalty', label: 'ACOS роялти', render: (r) => fmtPct(r.royalty ? (r.spend || 0) / r.royalty * 100 : null, 1) },
        { key: 'roas_royalty', label: 'ROAS роялти', render: (r) => fmtRoas(r.royalty ? r.royalty / (r.spend || 0) : null) },
        { key: 'profit', label: 'Прибыль', render: (r) => r.profit_before_withholding == null ? '—' : sign + fmtMoney(r.profit_before_withholding) },
        { key: 'target_status', label: 'Цель', left: true, render: (r) => statusChip(r.target_status) },
  );
  return `
    <div class="card" style="margin-top:16px">
      <div class="card-head"><div><div class="card-title">ASIN</div><div class="card-sub">товары, которые рекламировались</div></div></div>
      ${gapsNotice(gaps)}
      ${tableHtml(ctx.prefix + 'products', cols, rows, { defaultSort: 'spend' })}
    </div>`;
};

function historyStamp(value) {
  const date = value && new Date(value);
  if (!date || !Number.isFinite(date.getTime())) return 'Время проверки истории неизвестно';
  const text = date.toLocaleString('ru-RU', {timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
  return `История проверена по ${text} · Лос-Анджелес`;
}

views.changes = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  const p = query(ctx.code);
  if (state.changeSearch) p.set('q', state.changeSearch);
  if (state.changeGroup) p.set('group', state.changeGroup);
  if (state.changeEntity) p.set('entity', state.changeEntity);
  const rows = await api('/api/changes?' + p);
  const groups = {};
  rows.forEach((r) => { (groups[r.change_date] ||= []).push(r); });

  const card = (r) => `
        <div class="chg">
          <div class="when"><b>${esc((r.change_ts || '').slice(11, 19) || '—')}</b>${r.date_precision === 'EXACT_TS' ? 'UTC' : 'снимок'}</div>
          <div class="type"><span class="tag">${esc(typeLabel(r.entity_type))}</span></div>
          <div class="what">
            <span class="obj">${esc(r.entity_label || r.entity_id || '—')}</span>
            <span style="color:var(--dim)"> · </span><span>${esc(fieldLabel(r.field))}</span>
            <div class="mono">кампания: ${esc(r.campaign_name || r.campaign_id || '—')}${(r.ad_group_name || r.ad_group_id) ? ' · группа ' + esc(r.ad_group_name || r.ad_group_id) : ''}</div>
            <div class="vals"><span class="old">${esc(r.old_value || '—')}</span><span class="arr">→</span><span class="new">${esc(r.new_value || '—')}</span></div>
          </div>
          <div class="src">${esc(sourceText(r))}${r.actor && r.actor !== 'UNKNOWN' ? ' · ' + esc(r.actor) : ''}</div>
          ${effectHtml(r.effect, sign)}
        </div>`;

  // Рендерим порциями: дни идут в порядке убывания (так отсортирован ответ),
  // внутри дня берём столько событий, сколько осталось до лимита. Фильтры и
  // поиск отработали по всем строкам — режем только отрисовку.
  const shown = Math.max(CHANGES_CHUNK, state.changesShown || 0);
  let rendered = 0;
  const html = Object.entries(groups).map(([day, items]) => {
    if (rendered >= shown) return '';
    const take = items.slice(0, shown - rendered);
    rendered += take.length;
    return `
    <div style="margin-top:18px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px">
        <span style="font-weight:650">${esc(day)}</span><span class="pill">${items.length}</span>
        <span style="flex:1;height:1px;background:var(--line-soft)"></span>
      </div>
      <div class="timeline">${take.map(card).join('')}</div>
    </div>`;
  }).join('');

  const groupOptions = [['', 'Что менялось: всё'], ['status', 'статусы'], ['bid', 'ставки'],
    ['budget', 'бюджеты'], ['placement', 'надбавки размещений'], ['name', 'названия'], ['created', 'создание объектов']];
  const entityOptions = [['', 'Объекты: все'], ['CAMPAIGN', 'кампании'], ['AD_GROUP', 'группы'],
    ['AD', 'объявления'], ['KEYWORD', 'ключи'], ['PRODUCT_TARGETING', 'таргеты'],
    ['TARGET', 'таргеты · снимки'], ['NEGATIVE_KEYWORD', 'минус-ключи'],
    ['NEGATIVE_TARGET', 'минус-таргеты'], ['CAMPAIGN_NEGATIVE_KEYWORD', 'минус-ключи кампаний'],
    ['CAMPAIGN_NEGATIVE_TARGET', 'минус-таргеты кампаний']];

  // Честная подпись: сколько из найденных событий нарисовано и сколько ещё осталось.
  const remain = rows.length - rendered;
  const footer = rows.length && remain > 0 ? `
        <div class="page-tools" aria-label="Показанная часть журнала">
          <span>Показано ${fmtInt(rendered)} из ${fmtInt(rows.length)} · осталось ${fmtInt(remain)}</span>
          <button type="button" class="btn" id="chg-more">Показать ещё ${fmtInt(Math.min(CHANGES_CHUNK, remain))}</button>
        </div>` : '';

  return `
    <div class="card" style="margin-top:16px">
      <div class="sub" id="history-through" style="margin-bottom:12px">${ctx.code === 'USD' ? esc(historyStamp(state.meta?.history_through)) : 'Полнота истории Австралии не подтверждена'}</div>
      <div class="table-tools">
        <input class="search" id="chg-search" placeholder="Поиск: поле, объект, кампания…" value="${esc(state.changeSearch || '')}">
        <select class="select" id="chg-group" aria-label="Что менялось">
          ${groupOptions.map(([v, l]) => `<option value="${v}" ${state.changeGroup === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <select class="select" id="chg-entity" aria-label="Тип объекта">
          ${entityOptions.map(([v, l]) => `<option value="${v}" ${state.changeEntity === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <span class="pill">${fmtInt(rows.length)} ${plural(rows.length, ['событие', 'события', 'событий'])}</span>
      </div>
      <div class="card-body">
        ${rows.length ? footer + html : `<div class="empty"><b>За выбранный период изменений нет</b>
          Журнал пополняется при каждой синхронизации: история Amazon (90 дней) и сравнение снимков настроек.<br>
          ${state.changeGroup || state.changeEntity ? 'Сейчас включён фильтр: ' + esc([groupOptions.find(([v]) => v === state.changeGroup)?.[1], entityOptions.find(([v]) => v === state.changeEntity)?.[1]].filter(Boolean).join(' · ')) + '.<br>' : ''}
          ${state.preset === 'all' ? '' : 'Возможно, события есть за более широкий период.'}
          ${state.preset === 'all' ? 'Если период шире истории Amazon — записей за старые дни не будет.' : '<div style="margin-top:12px"><button class="btn" id="chg-all">Показать за все время</button></div>'}</div>`}
      </div>
    </div>
    <div class="card"><div class="card-body"><div class="card-sub">
      <b style="color:#cfdcf0">Что здесь есть:</b> бюджет, статус, стратегия, надбавки размещений, ставки и ключи — по событиям Amazon и по диффу снимков.<br>
      <b style="color:#cfdcf0">Чего может не быть:</b> точное время правки ставки внутри дня, если Amazon не отдал событие; такие записи помечены как «снимок».
    </div></div></div>`;
};

views.business = async () => '<div class="biz" id="business-root"></div>';
views.kdp = async (ctx = {code:'USD', prefix:''}) => {
  const sign = currencySign(ctx.code);
  // KDP относится ко всему аккаунту, поэтому выбор кампаний и статуса сюда не передаём.
  const p = new URLSearchParams();
  p.set('start', state.start);
  p.set('end', state.end);
  const d = await api('/api/kdp?market=USD&' + p.toString());
  const head = '<div class="card-head"><div><div class="card-title">KDP: продажи и роялти</div><div class="card-sub">Весь аккаунт · выбор кампаний не применяется</div></div></div>';
  if (!d.available) return `<section class="card">${head}<div class="card-body">К таблице продаж KDP этот кабинет не подключён.</div></section>`;
  const estimate = d.money_basis === 'estimate_current_prices';
  const money = (v) => v == null ? '—' : sign + fmtMoney(v);
  const metric = (label, item, unit) => item && item.sum != null
    ? `<div class="kdp-metric"><div class="label">${label}</div><div class="kdp-value">${unit ? unit + ' ' + fmtMoney(item.sum) : fmtInt(item.sum)}</div><div class="sub">${item.covered === item.days ? 'Полное покрытие' : 'Неполное покрытие'}: ${fmtInt(item.covered)} из ${fmtInt(item.days)} дн.</div></div>`
    : `<div class="kdp-metric"><div class="label">${label}</div><div class="kdp-value">—</div><div class="sub">Нет данных за период</div></div>`;
  const kpis = `<section class="card kdp-panel">${head}<div class="card-body">
    <div class="kdp-grid">
      ${metric('Всего продано, шт.', d.total_units)}
      ${metric(estimate ? 'Выручка · расчёт по ценам' : 'Выручка', d.total_revenue, d.currency)}
      ${metric(estimate ? 'Роялти · расчёт по ставкам' : 'Роялти фактические', d.total_royalty, d.currency)}
      <div class="kdp-metric"><div class="label">из них органика · оценка</div><div class="kdp-value">${d.organic_royalty == null ? '—' : sign + fmtMoney(d.organic_royalty)}</div><div class="sub">все роялти − роялти рекламы</div></div>
      <div class="kdp-metric"><div class="label">ACOS роялти · всего</div><div class="kdp-value">${fmtPct(d.acos_royalty, 1)}</div><div class="sub">Реклама / все роялти</div></div>
      <div class="kdp-metric"><div class="label">ROAS роялти · всего</div><div class="kdp-value">${fmtRoas(d.roas_royalty)}</div><div class="sub">Все роялти / реклама</div></div>
      ${metric('Прочие продажи, шт.', d.other_units)}
      <div class="kdp-metric"><div class="label">Общий ACOS · оценка TACOS</div><div class="kdp-value">${fmtPct(d.tacos, 1)}</div><div class="sub">Реклама / ${estimate ? 'расчётная' : 'фактическая'} выручка KDP</div></div>
      <div class="kdp-metric"><div class="label">Разница единиц ≈ органика</div><div class="kdp-value">${fmtInt(d.organic_estimate)}</div><div class="sub">KDP − атрибутированные единицы Ads</div></div>
    </div>
    <p class="kdp-note">${estimate ? 'Выручка и роялти считаются по датированным ставкам из количеств, справочника и листа «История цен и ставок» — это расчёт, а не фактические суммы KDP; без истории используется исходная ставка первого импорта, поэтому смена текущей цены прошлые дни не пересчитывает.' : 'Выручка и роялти внесены как фактические суммы за день.'} Обновление таблицы: ${esc(d.updated_at || '—')}.</p>
  </div></section>`;
  const daily = d.daily && d.daily.length ? `<section class="card"><div class="card-head"><div><div class="card-title">По дням</div><div class="card-sub">Новые сверху · ${fmtInt(d.days_with_data)} дн. с данными</div></div></div>
    <div class="table-wrap"><table><thead><tr><th class="left">Дата</th><th>Продано, шт.</th><th>Выручка</th><th>Роялти</th><th>Прибыль</th><th>Реклама, $</th><th>Роялти рекламы</th><th>Роялти органики</th><th>ACOS дня</th><th>ACOS роялти</th><th>Органика ≈</th><th class="left">База</th></tr></thead><tbody>
    ${d.daily.map((r) => `<tr><td class="left mono" data-label="Дата">${esc(r.date)}</td><td data-label="Продано, шт.">${fmtInt(r.units)}</td><td data-label="Выручка">${money(r.revenue)}</td><td data-label="Роялти">${money(r.royalty)}</td><td data-label="Прибыль">${r.profit_before_withholding == null ? '—' : money(r.profit_before_withholding)}</td><td data-label="Реклама, $">${money(r.ads_spend)}</td><td data-label="Роялти рекламы">${money(r.ads_royalty)}</td><td data-label="Роялти органики">${money(r.organic_royalty)}</td><td data-label="ACOS дня">${r.ads_spend != null && r.revenue ? fmtPct(r.ads_spend / r.revenue * 100, 1) : '—'}</td><td data-label="ACOS роялти">${r.ads_spend != null && r.ads_royalty ? fmtPct(r.ads_spend / r.ads_royalty * 100, 1) : '—'}</td><td data-label="Органика ≈">${r.organic == null ? '—' : fmtInt(r.organic)}</td><td class="left" data-label="База">${BASIS_LABEL[r.basis] || '—'}</td></tr>`).join('')}
    </tbody></table></div></section>` : `<section class="card"><div class="card-body">За выбранный период продаж KDP не внесено. Количества книг вносятся в лист «Ввод KDP»; выручка и роялти считаются формулами из справочника.</div></section>`;
  const books = d.books || [];
  const rates = books.filter((b) => b.royalty_per_unit != null).length;
  const st = d.settings || { withholding_pct: null, targets: [] };
  const scopeLabel = (scope) => (scope === 'ALL' ? 'весь аккаунт' : scope);
  const targetsText = st.targets.length
    ? `<ul class="kdp-rules">${st.targets.map((t) => `<li>${esc(({
      target_acos: 'ACOS рекламы ≤', target_roas_royalty: 'ROAS роялти ≥', min_profit: 'прибыль за период ≥',
    })[t.metric] || t.metric)} ${t.metric === 'min_profit' ? sign + fmtMoney(t.value) : t.metric === 'target_acos' ? fmtPct(t.value, 0) : fmtRoas(t.value)} · ${esc(scopeLabel(t.scope))}</li>`).join('')}</ul>`
    : '<div class="sub">цели не заданы — светофор покажет «цель не задана»</div>';
  const settingsCard = `<section class="card"><div class="card-head"><div><div class="card-title">Правила расчёта и цели</div><div class="card-sub">задаются на листе «Настройки и цели»</div></div></div>
    <div class="kdp-note">Удержание с роялти: <b>${st.withholding_pct == null ? 'не задано' : fmtNum(st.withholding_pct) + '%'}</b> — сценарий, а не налоговая консультация. Основная прибыль = все роялти − расход рекламы, до удержаний.</div>
    ${targetsText}</section>`;
  const booksCard = `<section class="card"><div class="card-head"><div><div class="card-title">Книги: цена и роялти за экземпляр</div><div class="card-sub">${fmtInt(rates)} из ${fmtInt(books.length)} со ставкой роялти · продано и роялти — за выбранный период</div></div></div>
    <div class="table-wrap"><table><thead><tr><th class="left">Книга</th><th class="left">Переплёт</th><th>Стр.</th><th>Цена</th><th>Роялти за 1 шт.</th><th>Продано, шт.</th><th>Роялти за период · расчёт</th><th>Расход рекламы</th><th>Прибыль</th><th>POAS</th><th class="left">Цель</th><th>По рекламе, шт.</th><th>Роялти рекламы</th><th>Органика, шт.</th><th>Роялти органики</th></tr></thead><tbody>
    ${books.slice().sort((a, b) => (b.units.sum || 0) - (a.units.sum || 0) || String(a.title).localeCompare(String(b.title), 'ru')).map((b) => `<tr><td class="left" data-label="Книга">${bookCell(b.title, b.asin, null)}</td><td class="left" data-label="Переплёт">${esc(b.format || '—')}</td><td data-label="Страниц">${fmtInt(b.pages)}</td><td data-label="Цена">${money(b.current_price)}</td><td data-label="Роялти за 1 шт."><b>${money(b.royalty_per_unit)}</b></td><td data-label="Продано, шт.">${fmtInt(b.units.sum)}</td><td data-label="Роялти за период · расчёт">${money(b.royalty_estimate)}</td><td data-label="Расход рекламы">${money(b.ads_spend)}</td><td data-label="Прибыль">${b.profit_before_withholding == null ? '—' : money(b.profit_before_withholding)}</td><td data-label="POAS">${fmtRoas(b.poas)}</td><td class="left" data-label="Цель">${statusChip(b.target_status)}</td><td data-label="По рекламе, шт.">${fmtInt(b.ads_units)}</td><td data-label="Роялти рекламы">${money(b.ads_royalty)}</td><td data-label="Органика, шт.">${fmtInt(b.organic_units)}</td><td data-label="Роялти органики">${money(b.organic_royalty)}</td></tr>`).join('')}
    </tbody></table></div></section>`;
  const adsDaily = d.ads_daily && d.ads_daily.length ? `<section class="card"><div class="card-head"><div><div class="card-title">Реклама по дням: роялти</div><div class="card-sub">Только атрибутированные рекламе экземпляры · ${fmtInt(d.ads_daily.length)} дн.</div></div></div>
    <div class="table-wrap"><table><thead><tr><th class="left">Дата</th><th>Расход</th><th>Шт. по рекламе</th><th>Роялти рекламы</th><th>ROAS роялти</th><th>ACOS роялти</th></tr></thead><tbody>
    ${d.ads_daily.map((r) => `<tr><td class="left mono" data-label="Дата">${esc(r.date)}</td><td data-label="Расход">${money(r.spend)}</td><td data-label="Шт. по рекламе">${fmtInt(r.units)}</td><td data-label="Роялти рекламы">${money(r.royalty)}</td><td data-label="ROAS роялти">${fmtRoas(r.spend && r.royalty ? r.royalty / r.spend : null)}</td><td data-label="ACOS роялти">${r.spend && r.royalty ? fmtPct(r.spend / r.royalty * 100, 1) : '—'}</td></tr>`).join('')}
    </tbody></table></div></section>` : '';
  return `<div class="kdp-view">${kpis}${settingsCard}${daily}${adsDaily}${booksCard}</div>`;
};

views.data = async (ctx = {code:'USD', prefix:''}) => {

  const [meta, cov] = await Promise.all([api('/api/meta?market=' + ctx.code), api('/api/coverage?market=' + ctx.code)]);
  const byDay = {};
  cov.coverage.forEach((r) => {
    const cur = byDay[r.date] ||= { ok: 0, partial: 0, total: 0 };
    cur.total += 1;
    if (r.status === 'OK') cur.ok += 1; else cur.partial += 1;
  });
  // Показываем весь выбранный период: дни без загрузки — красные, а не выпадают из сетки.
  const days = [];
  let cursor = state.start;
  while (cursor && state.end && cursor <= state.end) {
    const s = byDay[cursor] || { ok: 0, partial: 0, total: 0 };
    days.push([cursor, s]);
    cursor = isoAdd(cursor, 1);
  }
  days.reverse();
  const lastRun = cov.runs[0];
  // Длина диапазона и число дней, за которые реально есть строки: 156 против 95.
  const spanDays = meta.date_min && meta.date_max
    ? Math.round((Date.parse(meta.date_max) - Date.parse(meta.date_min)) / 86400000) + 1 : 0;
  const daysWithData = meta.coverage_days || spanDays;
  const reportDays = new Set(cov.coverage.filter(r => r.date >= state.start && r.date <= state.end).map(r => r.date));

  return `
    <p>Дней с отчётами за выбранный период: ${fmtInt(reportDays.size)} из ${fmtInt(daysSpan(state.start,state.end))}</p>
    <div class="kpis data-kpis">
      <div class="kpi"><div class="label">Период данных</div><div class="value data-span">${fmtDate(meta.date_min)} → ${fmtDate(meta.date_max)}</div><div class="sub">дней с данными: ${fmtInt(daysWithData)} из ${fmtInt(spanDays)}</div></div>
      <div class="kpi"><div class="label">Строк фактов</div><div class="value">${fmtInt(meta.counts.fact_campaign_day)}</div><div class="sub">campaign-level за все дни</div></div>
      <div class="kpi"><div class="label">Объекты</div><div class="value">${fmtInt(meta.targets)}<span style="font-size:14px;color:var(--muted)"> / ${fmtInt(meta.negatives)}</span></div><div class="sub">таргетов / негативов</div></div>
      <div class="kpi"><div class="label">События журнала</div><div class="value">${fmtInt(meta.counts.changes)}</div><div class="sub">${meta.counts.changes ? 'изменения настроек и история Amazon' : 'нет загруженных изменений'}</div></div>
    </div>

    <div class="card">
      <div class="card-head"><div><div class="card-title">Как обновляются данные</div>
        <div class="card-sub">вручную, по запросу владельца</div></div></div>
      <div class="card-body">
        <div class="notice" style="border-color:rgba(74,168,255,.3);background:rgba(74,168,255,.06);color:#c9e2ff">
          Сайт только читает базу и ничего не меняет в рекламе. Свежие отчёты подтягивает агент,
          когда владелец просит синхронизацию: кнопки обновления здесь нет намеренно.
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><div><div class="card-title">Покрытие по дням</div><div class="card-sub">зелёный — все датасеты OK, жёлтый — есть PARTIAL, красный — пропуск</div></div></div>
      <div class="card-body">
        <div class="cov-grid">${days.map(([d, s]) => `
          <div class="cov-day ${s.total === 0 ? 'missing' : (s.ok === s.total ? 'ok' : 'partial')}" title="${esc(d)}: ${s.total === 0 ? 'данных нет' : s.ok + '/' + s.total + ' датасетов OK'}">${esc(d.slice(8))}</div>`).join('')}</div>
        <div class="cov-legend"><span><i style="background:rgba(52,211,153,.65)"></i>OK</span><span><i style="background:rgba(251,191,36,.65)"></i>PARTIAL</span><span><i style="background:rgba(248,113,113,.78)"></i>пропуск</span></div>
      </div>
    </div>

    ${ctx.code === 'USD' ? `<div class="card">
      <div class="card-head"><div><div class="card-title">Последние запуски</div></div></div>
      ${tableHtml(ctx.prefix + 'runs', [
        { key: 'run_id', label: 'Run', left: true, render: (r) => `<span class="mono">${esc(r.run_id)}</span>` },
        { key: 'started_at', label: 'Начало (UTC)', left: true, render: (r) => esc((r.started_at || '').replace('T', ' ')) },
        { key: 'finished_at', label: 'Конец (UTC)', left: true, render: (r) => esc((r.finished_at || '').replace('T', ' ')) },
        { key: 'status', label: 'Статус', left: true, render: (r) => `<span class="tag ${r.status === 'OK' ? 'ok' : ''}">${esc(r.status)}</span>` },
        { key: 'files', label: 'Файлов', render: (r) => fmtInt(r.files) },
        { key: 'rows', label: 'Строк', render: (r) => fmtInt(r.rows) },
        { key: 'source', label: 'Источник', left: true, render: (r) => esc(r.source || '') },
      ], cov.runs, { defaultSort: 'started_at' })}
    </div>` : ''}`;
};

/* ---------- render ---------- */
// Набор рынков выводим заново из выбора: сохранённый market старых версий
// не должен отбрасывать половину смешанного набора при перезагрузке.
function visibleMarkets(view = state.view) {
  const accountWide = ['business', 'kdp', 'data'].includes(view);
  const campaigns = (state.meta?.campaigns || []).filter(c =>
    accountWide || state.all || state.selected.has(String(c.campaign_id)));
  const markets = new Set(campaigns.map(c => String(c.currency || 'USD').toUpperCase()));
  if (!markets.size) markets.add('USD');
  return [...markets].filter(code => /^[A-Z]{3}$/.test(code)).sort((a,b) =>
    Number(b === 'USD') - Number(a === 'USD') || a.localeCompare(b));
}

function marketTitle(code) {
  return ({USD:'США · USD', AUD:'Австралия · AUD'})[code] || code;
}

function marketTotals(rows) {
  const totals = {};
  for (const key of ['impressions','clicks','orders','units','spend','sales']) {
    totals[key] = rows.length && rows.every(r => Number.isFinite(r[key]))
      ? rows.reduce((sum,r) => sum + r[key], 0) : null;
  }
  return totals;
}

function marketSummary(parts) {
  const counts = parts.filter(p => p.total && p.total.impressions != null);
  const all = {};
  for (const key of ['impressions','clicks','orders']) {
    all[key] = counts.every(p => p.total[key] != null) ? counts.reduce((n,p) => n + p.total[key],0) : null;
  }
  const title = counts.length === parts.length ? 'Оба рынка' : 'По доступным данным';
  const activity = counts.length ? `<strong>${parts.length === 2 ? title : 'Итого'}</strong>
    <span>Показы: ${fmtInt(all.impressions)}</span><span>Клики: ${fmtInt(all.clicks)}</span>
    <span>Заказы: ${fmtInt(all.orders)}</span><span>CTR: ${fmtPct(all.impressions ? 100*all.clicks/all.impressions : null)}</span>` : '';
  return `<div class="card market-summary"><div class="market-activity">${activity}</div>
    <div class="market-links">${parts.map(({code,total:t}) => {
      const money = n => n == null ? '—' : currencySign(code) + fmtMoney(n);
      return `<a href="#market-${code}"><b>${marketTitle(code)} ↓</b>${t ? t.impressions == null ? 'Нет данных по фильтру' :
        `<span>${fmtInt(t.impressions)} показов · ${fmtInt(t.clicks)} кликов · ${fmtInt(t.orders)} заказов</span>
         <span>Расход ${money(t.spend)} · Продажи по рекламе ${money(t.sales)}</span>` : ''}</a>`;
    }).join('')}</div></div>`;
}

async function renderMarkets() {
  const view = state.view;
  const codes = visibleMarkets(view);
  const multi = codes.length > 1;
  const parts = await Promise.all(codes.map(async code => {
    const ctx = {code, prefix: multi && code !== 'USD' ? code + '-' : ''};
    const finance = view === 'business' || view === 'kdp';
    if (finance && (multi || code !== 'USD')) {
      const p = new URLSearchParams({market:code,start:state.start,end:state.end});
      const ads = await api('/api/overview?' + p);
      ctx.total = ads.coverage?.days === 0 ? {} : ads.current;
      if (code !== 'USD') {
        const money = v => v == null ? '—' : currencySign(code) + fmtMoney(v);
        ctx.html = `<div class="card"><div class="card-body">Нет отчёта KDP этого рынка за период. Роялти, прибыль и органику не рассчитываем. Ниже — только реклама по дням.</div>
          ${tableHtml('finance-' + code, [
            {key:'bucket',label:'Дата',render:r=>fmtDate(r.bucket)},
            {key:'impressions',label:'Показы',render:r=>fmtInt(r.impressions)},
            {key:'clicks',label:'Клики',render:r=>fmtInt(r.clicks)},
            {key:'spend',label:'Расход',render:r=>money(r.spend)},
            {key:'orders',label:'Заказы',render:r=>fmtInt(r.orders)},
            {key:'sales',label:'Продажи по рекламе',render:r=>money(r.sales)},
            {key:'acos',label:'ACOS',render:r=>fmtPct(r.acos)},
          ], ads.series, {defaultSort:'bucket'})}</div>`;
        return ctx;
      }
    }
    ctx.html = await views[view](ctx);
    if (ctx.total && ctx.total.impressions == null && ctx.code === 'AUD' && !finance &&
        view !== 'overview' && (await periodGaps(code))?.days === 0) {
      ctx.html = notice('Нет отчётов Австралии за выбранный период.') + (view === 'campaigns'
        ? tableHtml(ctx.prefix + 'directory', [
          {key:'name',label:'Кампания',render:r=>campaignNameCell(r)},
          {key:'state',label:'Статус',render:r=>esc(r.state || '—')},
        ], state.meta.campaigns.filter(c => c.currency === code && (state.all || state.selected.has(c.campaign_id))), {defaultSort:'name'}) : '');
    }
    return ctx;
  }));
  if (!multi) return {html:parts[0].html,parts};
  const html = marketSummary(parts) + parts.map(({code,html,prefix}) => {
    // Уникальные идентификаторы полей, таблиц и подписей в каждой секции.
    const body = prefix ? html.replace(/ (id|for|aria-labelledby)="(?!list-|sort-)([a-z-]+)"/g,
      (_, attr, name) => ` ${attr}="${prefix}${name}"`) : html;
    return `<section id="market-${code}" class="market-section"><h2>${marketTitle(code)}</h2>${body}</section>`;
  }).join('');
  return {html,parts};
}

function subtitle() {
  const base = TITLES[state.view][1];
  if (state.view === 'business' && visibleMarkets().length === 1 && state.meta?.businessEnd) {
    return `${base} · общий период по ${fmtDate(state.meta.businessEnd)} · Ads по ${fmtDate(state.meta.date_max)}`;
  }
  const max = state.meta && state.meta.date_max;
  if (!max) return base;
  const tail = max === todayISO() ? `данные по ${fmtDate(max)}` : `<b style="color:#ffd48a">данные по ${fmtDate(max)}</b>`;
  const codes = visibleMarkets();
  const label = codes.length > 1 || codes[0] !== 'USD' ? codes.map(marketTitle).join(' + ') + ' · ' : '';
  return `${base} · ${label}${tail}`;
}

async function render(searchInput = null) {
  const token = ++state.token;
  $('#view-sub').innerHTML = subtitle();
  const view = $('#view');
  if (!searchInput) view.innerHTML = skeleton();
  try {
    const {html, parts} = await renderMarkets();
    if (token !== state.token) return;
    if (searchInput?.isConnected) {
      // Оставляем исходное поле в DOM, в том числе при поиске во втором рынке.
      const fresh = document.createElement('template');
      fresh.innerHTML = html.trim();
      const current = searchInput.closest('.market-section') || view;
      const incoming = parts.length > 1 ? fresh.content.querySelector('#' + current.id) : fresh.content;
      const tools = searchInput.closest('.table-tools');
      const next = incoming.querySelector('.table-tools');
      $$(':scope > .pill', tools).forEach(el => el.remove());
      tools.append(...$$('.pill', next));
      while (tools.nextElementSibling) tools.nextElementSibling.remove();
      while (next.nextElementSibling) tools.parentNode.append(next.nextElementSibling);
      if (parts.length > 1) {
        for (const child of [...fresh.content.children]) {
          if (child !== incoming) view.querySelector(child.id ? '#' + child.id : '.market-summary').replaceWith(child);
        }
      }
    } else view.innerHTML = html;
    for (const part of parts) afterRender(part, parts.length > 1 ? $('#market-' + part.code) : view);
  } catch (err) {
    if (token !== state.token) return;
    view.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><b>Не удалось загрузить</b>${esc(err.message)}</div></div></div>`;
  }
}

let searchTimer;
function bindSearch(selector, field, extra = null) {
  const input = $(selector);
  if (!input) return;
  input.oninput = () => {
    clearTimeout(searchTimer);
    state[field] = input.value;
    state.pages = {};
    if (extra) extra();
    savePrefs();
    ++state.token;
    searchTimer = setTimeout(() => { if (input.isConnected) render(input); }, 200);
  };
}

function afterRender({prefix, code, series}, root) {
  const one = selector => $(selector.replace('#', '#' + prefix), root);
  const many = selector => $$(selector.replace('#', '#' + prefix), root);
  const search = (selector, ...args) => bindSearch(selector.replace('#', '#' + prefix), ...args);
  if (state.view === 'business' && code === 'USD') window.LocalAPI.showBusiness(one('#business-root'),state.start,state.end,code);
  if (state.view === 'overview') {
    const canvas = one('#main-chart');
    if (canvas && series) {
      canvas.dataset.currency = code;
      comboChart(canvas, series, state.chart);
      bindChartHover(canvas);
      many('[data-spark]').forEach((c) => {
        const key = c.dataset.spark;
        const color = key === 'sales' || key === 'impressions' ? '#4aa8ff' : (key === 'acos' ? '#f87171' : '#ff9900');
        const values = series.map((r) => r[key] || 0);
        if (values.every((v) => !v)) return;
        sparkline(c, values, color);
      });
    }
    const chartData = one('#chart-data');
    if (chartData) chartData.ontoggle = () => { state.chartDataOpen = chartData.open; savePrefs(); };
    many('#chart-modes button').forEach((b) => {
      b.onclick = () => {
        state.chart = b.dataset.mode;
        many('#chart-modes button').forEach((x) => {
          const active = x === b;
          x.classList.toggle('active', active);
          x.setAttribute('aria-pressed', String(active));
        });
        savePrefs();
        render();
      };
    });
    bindSorts(root, render);
  }

  if (state.view === 'campaigns') {
    search('#cmp-search', 'campaignSearch');
    bindSorts(root, render);
  }

  if (state.view === 'targets') {
    many('#target-kind button').forEach((b) => {
      b.onclick = () => { state.targetKind = b.dataset.kind; savePrefs(); render(); };
    });
    search('#tgt-search', 'targetSearch');
    const idle = one('#tgt-idle');
    if (idle) idle.onchange = (e) => { state.targetIdle = e.target.checked; state.pages = {}; savePrefs(); render(); };
    bindSorts(root, render);
  }

  if (state.view === 'terms') {
    search('#term-search', 'termSearch');
    if (one('#term-orders')) one('#term-orders').onchange = (e) => { state.termOrders = e.target.checked; savePrefs(); render(); };
    bindSorts(root, render);
  }

  if (state.view === 'changes') {
    const all = one('#chg-all');
    if (all) all.onclick = () => { setPeriod('all'); render(); };
    const more = one('#chg-more');
    // К базе прибавляем фактическую показанную часть: без первой порции она
    // равна CHANGES_CHUNK, а state.changesShown ещё нулевой.
    if (more) more.onclick = () => {
      state.changesShown = Math.max(CHANGES_CHUNK, state.changesShown || 0) + CHANGES_CHUNK;
      render(one('#chg-search'));
    };
    search('#chg-search', 'changeSearch', () => { state.changesShown = 0; });
    const group = one('#chg-group');
    if (group) group.onchange = () => { state.changeGroup = group.value; state.changesShown = 0; savePrefs(); render(); };
    const entity = one('#chg-entity');
    if (entity) entity.onchange = () => { state.changeEntity = entity.value; state.changesShown = 0; savePrefs(); render(); };
  }

  if (['products', 'placements', 'data', 'adgroups', 'business', 'kdp'].includes(state.view)) bindSorts(root, render);

}

/* ---------- meta / picker ---------- */
function rememberAccount(id) {
  state.account = id;
  try { localStorage.setItem(ACCOUNT_KEY, id); } catch (err) { /* раздел остаётся рабочим без записи предпочтения */ }
}

async function loadMeta() {
  state.meta = await api('/api/meta');
  // В сохранённом фильтре мог остаться id чужого или удалённого аккаунта:
  // такой фильтр не совпадает ни с одной кампанией и превращает кабинет в нули.
  // Оставляем только кампании текущего аккаунта.
  const known = new Set(allCampaigns().map((c) => c.campaign_id));
  const kept = [...state.selected].filter((id) => known.has(id));
  if (kept.length !== state.selected.size) {
    state.selected = new Set(kept);
    // Фильтр, не совпавший ни с одной кампанией, — не фильтр: показываем весь кабинет.
    if (!kept.length) state.all = true;
    savePrefs();
  }
  const acct = state.meta.account;
  rememberAccount(acct.id);
  const select = $('#account-select');
  select.innerHTML = (state.meta.accounts || [{ id: acct.id, label: acct.name }])
    .map((a) => `<option value="${esc(a.id)}" ${a.id === acct.id ? 'selected' : ''}>${esc(a.label || a.name || a.id)}</option>`)
    .join('');
  select.onchange = async () => {
    rememberAccount(select.value);
    state.selected.clear();
    state.all = true;
    await loadMeta();
    render();
  };
  const extraMarkets = state.meta.campaigns.length - allCampaigns().length;
  $('#acct-meta').textContent = `${allCampaigns().length} кампаний${extraMarkets ? ` + ${extraMarkets} на других рынках` : ''} · данные по ${acct.data_through || '—'}`;
  $('#nav-changes').textContent = state.meta.counts.changes || '';
  if (state.meta.date_max) {
    // «Сегодня» для периодов — последний день с данными: отчёт за текущий день
    // появляется только после синхронизации, и пустой день занижал бы сравнение
    // с прошлым периодом. В статической сборке так было с самого начала.
    state.today = state.meta.date_max;
    if (!['custom'].includes(state.preset)) setPeriod(state.preset);
  }
  buildPicker();
}

// Только применённый фильтр живёт в state и попадает в запросы и настройки.
let pickerDraft = null;

/* Все кампании кабинета, включая другие рынки: выбор AU-кампании обязан
   открыть её данные во всех вкладках, а не прятать её из фильтра. */
function allCampaigns() { return state.meta.campaigns; }

function buildPicker() {
  if (pickerDraft) closePicker(false);
  const list = $('#picker-list');
  const camps = allCampaigns();
  list.innerHTML = camps.map((c) => {
    const name = c.name || c.campaign_id;
    return `
    <div class="picker-item" data-search="${esc(`${name}\n${c.campaign_id}\n${c.state || ''}`.toLowerCase())}">
      <label class="picker-pick"><input type="checkbox" value="${esc(c.campaign_id)}">
      <span class="nm" title="${esc(name)}">${esc(name)}</span>
      <span class="id">${esc(c.state || '')}${String(c.currency || 'USD').toUpperCase() === 'USD' ? '' : ' · ' + esc(String(c.currency).toUpperCase())}</span></label>
      <button type="button" class="link-btn picker-only" value="${esc(c.campaign_id)}" aria-label="Только эта: ${esc(name)}">Только эта</button>
    </div>`;
  }).join('');
  $('#picker-label').textContent = pickerCaption(state);
}

function pickerCaption({all, selected}, inPanel = false) {
  const camps = allCampaigns();
  const total = fmtInt(camps.length);
  if (all) return inPanel ? `Все кампании (${total})` : 'Все кампании';
  const names = [...selected].slice(0, 2).map(id =>
    camps.find(c => String(c.campaign_id) === String(id))?.name || String(id));
  if (!inPanel && selected.size === 1) return names[0];
  const more = selected.size > names.length ? `, ещё ${fmtInt(selected.size - names.length)}` : '';
  return `${inPanel ? 'Выбрано ' : ''}${fmtInt(selected.size)} из ${total}${names.length ? ' · ' + names.join(', ') + more : ''}`;
}

function syncPickerDraft() {
  $('#picker-all').checked = pickerDraft.all;
  $$('#picker-list input').forEach(cb => {
    cb.checked = !pickerDraft.all && pickerDraft.selected.has(cb.value);
  });
  $('#picker-count').textContent = pickerCaption(pickerDraft, true);
}

function openPicker() {
  if (!state.meta) return;
  pickerDraft = {all: state.all, selected: new Set(state.all ? [] : Array.from(state.selected, String))};
  const search = $('#picker-search');
  search.value = '';
  applyPickerSearch('');
  syncPickerDraft();
  $('#picker-panel').classList.add('open');
  $('#picker-btn').setAttribute('aria-expanded', 'true');
  $('#picker-list').scrollTop = 0;
  search.focus({preventScroll: true});
}

function closePicker(restoreFocus = true) {
  pickerDraft = null;
  $('#picker-panel').classList.remove('open');
  $('#picker-btn').setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('#picker-btn').focus({preventScroll: true});
}

function commitPicker(all, selected) {
  state.all = all;
  state.selected = selected;
  state.pages = {};
  $('#picker-label').textContent = pickerCaption(state);
  closePicker();
  savePrefs();
  render();
}

/* Видимые строки списка — те, что прошли поиск: по ним работает «Выбрать найденные». */
function pickerVisible() {
  return $$('#picker-list .picker-item').filter((el) => el.style.display !== 'none');
}

function applyPickerSearch(query) {
  const q = (query || '').trim().toLowerCase();
  let visible = 0;
  $$('#picker-list .picker-item').forEach((el) => {
    const hit = !q || (el.dataset.search || '').includes(q);
    el.style.display = hit ? '' : 'none';
    if (hit) visible += 1;
  });
  const empty = $('#picker-empty');
  if (empty) empty.classList.toggle('hidden', visible > 0);
  const found = $('#picker-found');
  if (found) found.disabled = visible === 0;
  return visible;
}

/* ---------- bindings ---------- */
function bindChrome() {
  const toggleNav = $('#nav-toggle');
  const side = $('.side');
  const compact = window.matchMedia('(max-width: 900px)');
  const setMenu = (open) => {
    side.classList.toggle('nav-open', open);
    toggleNav.setAttribute('aria-expanded', String(open));
  };
  const menuOpen = () => side.classList.contains('nav-open');
  toggleNav.onclick = () => setMenu(!menuOpen());
  compact.addEventListener('change', () => setMenu(false));
  document.addEventListener('click', e => { if (menuOpen() && !side.contains(e.target)) setMenu(false); });
  document.addEventListener('focusin', e => { if (menuOpen() && !side.contains(e.target)) setMenu(false); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !menuOpen()) return;
    e.preventDefault(); setMenu(false); toggleNav.focus();
  });
  $$('#nav button').forEach(b => { b.onclick = () => {
    setView(b.dataset.view);
    if (compact.matches) { setMenu(false); $('#view-title').focus(); }
  }; });
  $$('#presets button').forEach((b) => {
    b.onclick = () => { setPeriod(b.dataset.preset); if (b.dataset.preset === 'custom') $('#date-start').focus(); render(); };
  });
  const applyCustomDates = () => {
    const parsed = customRange($('#date-start').value, $('#date-end').value);
    if (parsed.error) { setDateError(parsed.error); return; }   // период оставляем прежним
    setDateError('');
    state.start = parsed.start;
    state.end = parsed.end;
    state.preset = 'custom';
    $$('#presets button').forEach((x) => x.classList.toggle('active', x.dataset.preset === 'custom'));
    updatePill(); savePrefs(); render();
  };
  $('#date-start').onchange = applyCustomDates;
  $('#date-end').onchange = applyCustomDates;

  const statusFilter = $('#status-filter');
  statusFilter.onchange = () => { state.status = statusFilter.value; savePrefs(); render(); };

  const filtersToggle = $('#filters-toggle');
  if (filtersToggle) {
    filtersToggle.onclick = () => {
      state.filtersOpen = !state.filtersOpen;
      savePrefs();
      applyFiltersVisibility();
    };
  }

  $('#picker-btn').onclick = () => pickerDraft ? closePicker() : openPicker();
  document.addEventListener('click', (e) => {
    if (pickerDraft && !$('#picker').contains(e.target)) closePicker(false);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pickerDraft) {
      e.preventDefault();
      closePicker();
    }
  });
  const list = $('#picker-list');
  list.onclick = (e) => {
    const only = e.target.closest('.picker-only');
    if (only) commitPicker(false, new Set([only.value]));
  };
  list.onchange = (e) => {
    const cb = e.target;
    if (!pickerDraft || !cb.matches('input[type="checkbox"]')) return;
    pickerDraft.all = false;
    if (cb.checked) pickerDraft.selected.add(cb.value); else pickerDraft.selected.delete(cb.value);
    syncPickerDraft();
  };
  $('#picker-all').onchange = (e) => {
    pickerDraft = {all: e.target.checked, selected: new Set()};
    syncPickerDraft();
  };
  $('#picker-found').onclick = () => {
    const ids = pickerVisible().map(el => el.querySelector('input').value);
    if (!ids.length) return;
    pickerDraft = {all: false, selected: new Set(ids)};
    syncPickerDraft();
  };
  $('#picker-clear').onclick = () => commitPicker(true, new Set());
  $('#picker-apply').onclick = () => commitPicker(pickerDraft.all, pickerDraft.selected);
  $('#picker-search').oninput = (e) => applyPickerSearch(e.target.value);
  window.matchMedia('(max-width: 820px)').addEventListener('change', () => {
    applyFiltersVisibility();
    // До входа первичная загрузка ещё ждёт форму; второй запрос не нужен.
    if (state.meta) render();
  });
  window.addEventListener('resize', () => {
    if (state.view === 'overview') {
      for (const canvas of $$('canvas[data-currency]')) {
        if (!canvas._meta) continue;
        comboChart(canvas, canvas._meta.series, state.chart);
        $$('[data-spark]', canvas.closest('.market-section') || $('#view')).forEach((c) => {
          const key = c.dataset.spark;
          const color = key === 'sales' || key === 'impressions' ? '#4aa8ff' : (key === 'acos' ? '#f87171' : '#ff9900');
          sparkline(c, [...canvas._meta.series].map((r) => r[key] || 0), color);
        });
      }
    }
  });
}

async function boot() {
  try { state.account = localStorage.getItem(ACCOUNT_KEY) || null; } catch (err) { /* необязательная настройка */ }
  bindChrome();
  const prefs = loadPrefs();
  const hasStaticKdp = Boolean(window.J_STATIC && window.LocalAPI);
  state.view = prefs.view && TITLES[prefs.view] ? prefs.view : 'overview';
  if (state.view === 'kdp' && !hasStaticKdp) state.view = 'overview';
  state.preset = prefs.preset || '7';
  state.status = prefs.status || '';
  state.status && ($('#status-filter').value = state.status);
  state.all = prefs.all !== false;
  state.selected = new Set(Array.isArray(prefs.selected) ? prefs.selected : []);
  state.start = prefs.start || null;
  state.end = prefs.end || null;
  state.campaignSearch = typeof prefs.campaignSearch === 'string' ? prefs.campaignSearch : '';
  state.targetKind = prefs.targetKind || 'positive';
  state.targetSearch = prefs.targetSearch || '';
  state.targetIdle = !!prefs.targetIdle;
  state.termSearch = prefs.termSearch || '';
  state.termOrders = !!prefs.termOrders;
  state.changeSearch = prefs.changeSearch || '';
  state.changeGroup = prefs.changeGroup || '';
  state.changeEntity = prefs.changeEntity || '';
  state.chart = prefs.chart || 'money';
  state.chartDataOpen = !!prefs.chartDataOpen;
  state.sort = prefs.sort && typeof prefs.sort === 'object' ? prefs.sort : {};
  state.filtersOpen = typeof prefs.filtersOpen === 'boolean'
    ? prefs.filtersOpen : !window.matchMedia('(max-width: 820px)').matches;
  paintChrome(state.view);
  applyFiltersVisibility();
  // Будущие даты выбирать бессмысленно: отчётов за них ещё нет.
  const today = todayISO();
  for (const sel of ['#date-start', '#date-end']) {
    const el = $(sel);
    if (el) el.max = today;
  }

  const logout = $('#btn-logout');
  if (logout) {
    const canLogout = window.J_STATIC && window.J_STATIC.encrypted;
    if (canLogout) {
      logout.classList.remove('hidden');
      logout.onclick = () => {
        sessionStorage.removeItem('jd_key');   // ключ сессии, пароль здесь не хранится
        location.reload();
      };
    }
  }
  try {
    await loadMeta();
    if (state.meta.businessStart && window.Business) {
      $('#nav-business')?.classList.remove('hidden');
      if (!prefs.view) { state.view = 'business'; setPeriod(state.preset); }
    } else if (state.view === 'business') state.view = 'overview';
    if (state.preset === 'custom' && state.start && state.end && state.start <= state.end) {
      $('#date-start').value = state.start;
      $('#date-end').value = state.end;
      $$('#presets button').forEach((x) => x.classList.toggle('active', x.dataset.preset === 'custom'));
      updatePill();
    } else {
      setPeriod(state.preset === 'custom' ? '7' : state.preset);
    }
    setView(state.view);
    // Вкладка KDP нужна только кабинету с подключённой таблицей продаж.
    try {
      const k = hasStaticKdp ? await api('/api/kdp?start=' + state.start + '&end=' + state.end) : null;
      if (k && k.available) {
        const nav = $('#nav-kdp');
        if (nav) nav.classList.remove('hidden');
      } else if (state.view === 'kdp') {
        setView('overview');
      }
    } catch (err) { /* KDP не подключён — вкладку не показываем */ }
  } catch (err) {
    $('#view').innerHTML = `<div class="card"><div class="card-body"><div class="empty"><b>Нет соединения с базой</b>${esc(err.message)}</div></div></div>`;
  }
}

document.addEventListener('DOMContentLoaded', boot);
