/* Статический режим: те же ответы, что у API, но посчитанные в браузере. */
'use strict';

window.LocalAPI = ((createViews) => {
  let DATA = null;
  // В sessionStorage лежит производный ключ (base64), а не пароль: пароль владельца
  // может совпадать с другими его аккаунтами, а ключ живёт только эту вкладку.
  const UNLOCK_KEY = 'jd_key';
  const LEGACY_KEY = 'jd_password';
  // Счётчик неудачных попыток на воротах. Живёт в localStorage, чтобы
  // перезагрузка страницы его не обнуляла. Это защита от ручного перебора:
  // офлайн-атаку на шифротекст ограничивает только стоимость PBKDF2.
  // Метка сайта: оба кабинета делят origin, поэтому общий счётчик пауз
  // блокировал бы вход в один кабинет из-за неудачных попыток в другом.
  const SITE = (() => {
    try { return (document.querySelector('.brand-mark').textContent || '').trim() || 'default'; }
    catch (err) { return 'default'; }   // тесты без DOM и нестандартные окружения
  })();
  const GATE_KEY = `jd_gate_fails:${SITE}`;
  const GATE_FREE_TRIES = 3;   // первые попытки без паузы
  const GATE_MAX_DELAY = 30;   // максимальная пауза, секунды

  function b64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToB64(buffer) {
    // exportKey отдаёт ArrayBuffer, а не Uint8Array — приводим явно.
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  async function deriveKey(password, cfg) {
    const encoder = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      'raw', encoder.encode((cfg.login || '') + '\u0000' + password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: b64ToBytes(cfg.salt), iterations: cfg.iter, hash: cfg.hash || 'SHA-256' },
      baseKey, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  }

  async function decryptWith(key, cfg) {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(cfg.nonce) }, key, b64ToBytes(cfg.ct));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  async function savedKey() {
    const saved = sessionStorage.getItem(UNLOCK_KEY);
    if (!saved) return null;
    try {
      return await crypto.subtle.importKey('raw', b64ToBytes(saved),
        { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    } catch (err) {
      sessionStorage.removeItem(UNLOCK_KEY);
      return null;
    }
  }

  function gateState() {
    try { return JSON.parse(localStorage.getItem(GATE_KEY) || '{}') || {}; }
    catch (err) { return {}; }
  }

  function gateWait(state) {
    const until = Number(state.until) || 0;
    return until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : 0;
  }

  function gateFail() {
    const state = gateState();
    const fails = (Number(state.fails) || 0) + 1;
    const delay = fails <= GATE_FREE_TRIES ? 0
      : Math.min(GATE_MAX_DELAY, 2 ** (fails - GATE_FREE_TRIES - 1));
    try {
      localStorage.setItem(GATE_KEY, JSON.stringify({ fails, until: delay ? Date.now() + delay * 1000 : 0 }));
    } catch (err) { /* приватный режим — считаем без сохранения */ }
    return delay;
  }

  function gateReset() {
    try { localStorage.removeItem(GATE_KEY); } catch (err) { /* приватный режим */ }
  }

  function gateMessage(delay) {
    return delay ? `Неверный логин или пароль. Следующая попытка через ${delay} с.` : 'Неверный логин или пароль';
  }

  const STORAGE_PROBLEM = 'Не удалось использовать хранилище браузера. Разрешите сайту сохранять данные или освободите место и повторите загрузку.';

  function showGateProblem(message) {
    const status = document.getElementById('gate-status');
    status.textContent = message;
    status.hidden = false;
    document.getElementById('gate-form').hidden = true;
    const retry = document.getElementById('gate-retry');
    retry.classList.remove('hidden');
    retry.onclick = () => window.location.reload();
  }

  function revealDashboard() {
    document.getElementById('gate').classList.add('hidden');
    document.querySelector('.shell').hidden = false;
  }

  async function unlock() {
    let key;
    try {
      // Если браузер запретил хранение, не начинаем вход без счётчика попыток и сессии.
      localStorage.getItem(GATE_KEY);
      sessionStorage.removeItem(LEGACY_KEY);
      key = await savedKey();
    } catch (err) {
      showGateProblem(STORAGE_PROBLEM);
      throw err;
    }
    let cfg;
    try {
      const response = await fetch(window.J_STATIC.dataUrl, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      cfg = await response.json();
      if (cfg?.v !== 1 || cfg.kdf !== 'PBKDF2-SHA256' || !Number.isSafeInteger(cfg.iter) || cfg.iter <= 0 ||
          !['login', 'salt', 'nonce', 'ct'].every(field => typeof cfg[field] === 'string' && cfg[field].length)) {
        throw new Error('Неверный формат снимка кабинета');
      }
    } catch (err) {
      showGateProblem('Не удалось загрузить данные кабинета. Проверьте соединение и повторите загрузку.');
      throw err;
    }
    if (key) {
      try {
        const data = await decryptWith(key, cfg);
        revealDashboard();
        return data;
      } catch (err) { sessionStorage.removeItem(UNLOCK_KEY); }
    }
    const gate = document.getElementById('gate');
    const form = document.getElementById('gate-form');
    const error = document.getElementById('gate-error');
    const loginInput = document.getElementById('gate-login');
    const passwordInput = document.getElementById('gate-password');
    if (!gate || !form) throw new Error('нет формы входа');
    loginInput.value = cfg.login || '';
    document.getElementById('gate-status').hidden = true;
    form.hidden = false;
    passwordInput.focus();
    return new Promise((resolve, reject) => {
      form.onsubmit = async (event) => {
        event.preventDefault();
        error.textContent = '';
        const wait = gateWait(gateState());
        if (wait) { error.textContent = `Слишком много попыток. Подождите ${wait} с.`; return; }
        const login = loginInput.value.trim();
        if (login !== cfg.login) { error.textContent = gateMessage(gateFail()); return; }
        const button = document.getElementById('gate-btn');
        button.disabled = true;
        try {
          let key, data;
          try {
            key = await deriveKey(passwordInput.value, cfg);
            data = await decryptWith(key, cfg);
          } catch (err) {
            error.textContent = gateMessage(gateFail());
            passwordInput.select();
            return;
          }
          passwordInput.value = '';
          try {
            sessionStorage.setItem(UNLOCK_KEY, bytesToB64(await crypto.subtle.exportKey('raw', key)));
          } catch (err) {
            showGateProblem(STORAGE_PROBLEM);
            reject(err);
            return;
          }
          gateReset();
          revealDashboard();
          resolve(data);
        } finally {
          button.disabled = false;
        }
      };
    });
  }

  async function load() {
    if (!DATA) {
      if (window.J_STATIC && window.J_STATIC.encrypted) {
        DATA = await unlock();
      } else {
        const url = (window.J_STATIC && window.J_STATIC.dataUrl) || 'data.json';
        DATA = await (await fetch(url, { cache: 'no-store' })).json();
      }
      DATA.index = {
        campaign: byKey(DATA.facts.campaign_day, 1),
        target: byKey(DATA.facts.target_day, 1),
      };
    }
    return DATA;
  }

  function byKey(rows, col) {
    const map = new Map();
    rows.forEach((r) => {
      const k = r[col];
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    });
    return map;
  }

  // В старых снимках валюты в фактах нет. Последнее число там — units.
  const currencyColumn = {campaign_day:8, adgroup_day:9, target_day:10,
    searchterm_day:13, placement_day:9, product_day:12};
  const currencyOf = row => String(row.currency || 'USD').toUpperCase();
  const views = new Map();

  function marketData(market) {
    const matches = row => currencyOf(row) === market;
    const campaigns = (DATA.campaigns || []).filter(matches);
    const ids = new Set(campaigns.map(c => c.campaign_id));
    const belongs = row => ids.has(row.campaign_id) && (!row.currency || matches(row));
    const facts = {};
    for (const [name, col] of Object.entries(currencyColumn)) {
      facts[name] = (DATA.facts[name] || []).filter(r => ids.has(r[1]) &&
        (r.length <= col || String(r[col]).toUpperCase() === market));
    }
    const changes = (DATA.changes || []).filter(belongs);
    const targets = (DATA.targets || []).filter(belongs);
    const adgroups = (DATA.adgroups || []).filter(belongs);
    const dates = [...new Set(facts.campaign_day.map(r => r[0]))].sort();
    const counts = {changes:changes.length};
    for (const [name, rows] of Object.entries(facts)) counts['fact_' + name] = rows.length;
    const meta = {...DATA.meta, counts, coverage_days:dates.length,
      date_min:dates[0] || DATA.meta.date_min, date_max:dates.at(-1) || DATA.meta.date_max,
      changes_min:changes.map(c => c.change_date).sort()[0] || null,
      markets:(DATA.meta.markets || []).filter(matches),
      targets:targets.filter(t => !t.is_negative).length,
      negatives:targets.filter(t => t.is_negative).length};
    // Не подменяем meta.fact_currencies у старых снимков: это проверка валюты KDP.
    if (facts.campaign_day.length && facts.campaign_day.every(r => r.length > 8)) {
      meta.fact_currencies = [market];
    }
    return {...DATA, meta, campaigns, facts, changes, targets, adgroups,
      index:{campaign:byKey(facts.campaign_day,1), target:byKey(facts.target_day,1)},
      coverage:(DATA.coverage || []).filter(matches),
      market_facts:(DATA.market_facts || []).filter(r => ids.has(r[1]) && r[8] === market),
      kdp:market === 'USD' ? DATA.kdp : null, orders:market === 'USD' ? DATA.orders : null};
  }

  // Каждый рынок получает собственные индексы событий, ставок и справочников.
  function view(market) {
    if (!views.has(market)) views.set(market, createViews(market ? marketData(market) : DATA, market));
    return views.get(market);
  }

  async function handle(path) {
    await load();
    const url = new URL(path, 'https://local.invalid');
    const params = url.searchParams;
    let market = (params.get('market') || '').toUpperCase();
    if (!market && url.pathname === '/api/meta') return view('').meta();
    if (!market && params.get('campaigns')) {
      const ids = new Set(params.get('campaigns').split(',').map(id => id.trim()));
      const currencies = new Set(DATA.campaigns.filter(c => ids.has(c.campaign_id)).map(currencyOf));
      if (currencies.size === 1) market = [...currencies][0];
    }
    market ||= 'USD';
    if (!['USD','AUD'].includes(market)) throw new Error('Неизвестный рынок: ' + market);
    if (url.pathname === '/api/kdp' && market !== 'USD') {
      return DATA.kdp ? {available:true, foreign_market:market} : {available:false};
    }
    return view(market).query(url.pathname, params);
  }

  function showBusiness(el,start,end,market='USD') {
    if (!DATA) {
      el.innerHTML = '<div class="card"><div class="card-body"><div class="empty">Войдите в кабинет, чтобы увидеть доходность.</div></div></div>';
      return;
    }
    view(market || 'USD').showBusiness(el,start,end);
  }
  // Оценка рекламных роялти есть только для US.
  function royaltyFromProductRows(list) {
    return view('USD').royaltyFromProductRows(list);
  }
  return { handle, load, showBusiness };
})(function createViews(DATA, market) {
  const METRICS = ['impressions', 'clicks', 'spend', 'orders', 'sales', 'units'];

  /* --- Общие константы (те же значения, что у сервера в app/queries.py) --- */
  // Столько поисковых терминов отдаёт вкладка: сверху по расходу (как LIMIT 500
  // в search_terms сервера).
  const TERMS_LIMIT = 500;
  // Окно эффекта правки: 7 дней до и 7 дней после даты изменения.
  const EFFECT_WINDOW_DAYS = 7;

  function ratios(row) {
    const { impressions = 0, clicks = 0, spend = 0, sales = 0, orders = 0 } = row;
    row.ctr = impressions ? +(clicks / impressions * 100).toFixed(3) : null;
    row.cpc = clicks ? +(spend / clicks).toFixed(4) : null;
    row.cpa = orders ? +(spend / orders).toFixed(2) : null;
    row.acos = sales ? +(spend / sales * 100).toFixed(2) : null;
    row.roas = spend ? +(sales / spend).toFixed(3) : null;
    row.cvr = clicks ? +(orders / clicks * 100).toFixed(2) : null;
    row.aov = orders ? +(sales / orders).toFixed(2) : null;
    return row;
  }

  function parseDate(iso) { return new Date(iso + 'T00:00:00Z'); }
  function iso(d) { return d.toISOString().slice(0, 10); }
  function addDays(isoDate, days) {
    const d = parseDate(isoDate);
    d.setUTCDate(d.getUTCDate() + days);
    return iso(d);
  }
  function daysBetween(start, end) {
    return Math.round((parseDate(end) - parseDate(start)) / 86400000) + 1;
  }
  function distinctDays(rows) { return new Set(rows.map((r) => r[0])); }
  /* Отрезки дней внутри периода, за которые в базе нет строк: та же логика, что
     в app/queries.py::missing_ranges, иначе версии показывали бы разное покрытие. */
  function missingRanges(start, end, have) {
    const out = [];
    let run = null;
    for (let d = start; d <= end; d = addDays(d, 1)) {
      if (have.has(d)) {
        if (run) { out.push([run, addDays(d, -1)]); run = null; }
      } else if (!run) run = d;
    }
    if (run) out.push([run, end]);
    return out;
  }
  function mondayOf(isoDate) {
    const d = parseDate(isoDate);
    const shift = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - shift);
    return iso(d);
  }
  function bucketOf(isoDate, grain) {
    if (grain === 'week') return mondayOf(isoDate);
    if (grain === 'month') return isoDate.slice(0, 7) + '-01';
    return isoDate;
  }

  function sum(rows, map) {
    const total = { impressions: 0, clicks: 0, spend: 0, orders: 0, sales: 0, units: 0 };
    for (const row of rows) {
      const values = map(row);
      for (const metric of METRICS) total[metric] += values[metric] || 0;
    }
    return total;
  }

  function inWindow(date, start, end) { return date >= start && date <= end; }

  // Окно сравнения той же длины, что и выбранное, но перед ним (как на сервере).
  function previousWindow(start, end) {
    const first = parseDate(start).getTime(), last = parseDate(end).getTime();
    const span = Math.round((last - first) / 86400000) + 1;
    const prevLast = new Date(first - 86400000);
    const prevFirst = new Date(prevLast.getTime() - (span - 1) * 86400000);
    return { start: prevFirst.toISOString().slice(0, 10), end: prevLast.toISOString().slice(0, 10) };
  }

  // Ключ строки факта → её метрики за окно. Ключ собирает вызывающий: разрез
  // кампаний сравнивается по кампании, ключи и цели — по объекту, термины — по термину.
  function factIndex(facts, start, end, keyOf, picked) {
    const index = new Map();
    for (const r of facts || []) {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) continue;
      const key = keyOf(r);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(r);
    }
    return index;
  }

  const DELTA_METRICS = ['impressions', 'clicks', 'spend', 'orders', 'sales'];

  // Дельта считается так же, как на сервере: процент не берём от нуля — там, где
  // в прошлом периоде было пусто, отдаём абсолютную разницу, а prev_has_data
  // говорит интерфейсу, было ли с чем сравнивать.
  function attachPrev(rows, prevIndex, keyOf, pick) {
    for (const row of rows) {
      const prevList = prevIndex.get(keyOf(row)) || [];
      const prev = prevList.length ? sum(prevList, pick) : {};
      row.prev_has_data = DELTA_METRICS.concat(['units']).some((m) => prev[m]);
      for (const metric of DELTA_METRICS) {
        const current = row[metric] || 0, before = prev[metric] || 0;
        row[metric + '_prev'] = before;
        row[metric + '_diff'] = Math.round((current - before) * 1e6) / 1e6;
        row[metric + '_delta'] = before ? Math.round((current - before) / before * 1000) / 10 : null;
      }
      const prevSpend = prev.spend || 0, prevSales = prev.sales || 0;
      row.acos_prev = prevSales ? Math.round(prevSpend / prevSales * 10000) / 100 : null;
      row.acos_diff = row.acos != null && row.acos_prev != null
        ? Math.round((row.acos - row.acos_prev) * 100) / 100 : null;
    }
    return rows;
  }


  function pickedCampaigns(params) {
    const raw = params.get('campaigns');
    const base = raw ? new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)) : null;
    const status = params.get('status');
    let allowed = null;
    if (status) {
      allowed = new Set(DATA.campaigns.filter((c) => c.state === status).map((c) => c.campaign_id));
      if (!allowed.size) return new Set(['__none__']);
    }
    let picked = base;
    if (allowed) picked = picked ? new Set([...picked].filter((id) => allowed.has(id))) : allowed;
    if (picked && !picked.size) return new Set(['__none__']);
    return picked;
  }

  function windowOf(params, fallbackDays = 7) {
    const end = params.get('end') || DATA.meta.date_max;
    const start = params.get('start') || addDays(end, -(fallbackDays - 1));
    return { start, end };
  }

  function factCampaignRow(r) {
    return { impressions: r[2], clicks: r[3], spend: r[4], orders: r[5], sales: r[6], units: r[7] };
  }

  // The displayed catalog can already contain a later price. Only legacy snapshots
  // without a baseline use that catalog as their fallback estimate.
  let rateIndex = null;
  function datedRates() {
    if (rateIndex) return rateIndex;
    const kdp = DATA.kdp || {}, catalog = kdp.catalog || [];
    const baseline = kdp.baseline_rates == null
      ? new Map(catalog.map(b => [b.asin, {price:b.current_price, royalty:b.royalty_per_unit}]))
      : new Map(Object.entries(kdp.baseline_rates));
    const history = new Map();
    const valid = v => Number.isFinite(v) && v >= 0;
    let hasRoyalty = [...baseline.values()].some(b => b && valid(b.royalty));
    for (const event of kdp.history || []) {
      const kind = event.kind === 'роялти' ? 'royalty' : event.kind === 'цена' ? 'price' : null;
      if (!kind || !event.effective_from) continue;
      const key = event.asin + '|' + kind;
      if (!history.has(key)) history.set(key, []);
      history.get(key).push(event);
      if (kind === 'royalty' && valid(event.value)) hasRoyalty = true;
    }
    for (const events of history.values()) events.sort((a,b) => b.effective_from.localeCompare(a.effective_from));
    const at = (asin, kind, date) => {
      const event = history.get(asin + '|' + kind)?.find(e => e.effective_from <= date);
      const value = event ? event.value : baseline.get(asin)?.[kind];
      return valid(value) ? value : null;
    };
    rateIndex = {at, hasRoyalty};
    return rateIndex;
  }

  function royaltyRates(date = DATA.meta.date_max) {
    const map = new Map();
    for (const b of DATA.kdp?.catalog || []) {
      const rate = datedRates().at(b.asin, 'royalty', date);
      if (rate != null) map.set(b.asin, rate);
    }
    return map;
  }

  const isUnits = n => Number.isSafeInteger(n) && n >= 0;
  // Row-level contract (also used by the journal): total excludes no rows or
  // units. The caller must additionally validate dates, coverage and scope.
  function royaltyFromProductRows(list) {
    if (market !== 'USD') return null;
    const rates = datedRates();
    if (list.length && !rates.hasRoyalty) return null;  // no rate is known at all
    let units = 0, unknown = 0, value = 0;
    const counted = list.length > 0 && list.every(r => isUnits(r[11]));
    if (counted) for (const r of list) {
      const u = r[11], rate = rates.at(r[4], 'royalty', r[0]);
      units += u;
      if (rate == null) unknown += u;
      else value += u * rate;
    }
    const total = counted && unknown === 0 ? value : null;
    return { total, royalty:total, royalty_units:counted ? units : null,
      royalty_units_priced:counted ? units - unknown : null, royalty_units_unknown:counted ? unknown : null };
  }

  function round2(value) { return Math.round(value * 100) / 100; }

  // Настройки и цели из листа: удержание с роялти и пороги ACOS/ROAS/прибыли.
  // Отсутствующая ставка удержания — неизвестна (null), а не ноль: ноль означает
  // явно введённое «удержания нет», а не подтверждённую налоговую ставку.
  function kdpSettings() {
    const raw = (DATA.kdp && DATA.kdp.settings) || {};
    const withholding = typeof raw.withholding_pct === 'number' && Number.isFinite(raw.withholding_pct)
      ? raw.withholding_pct : null;
    const targets = (Array.isArray(raw.targets) ? raw.targets : [])
      .filter((t) => t && typeof t.value === 'number' && Number.isFinite(t.value));
    return { withholding_pct: withholding, targets };
  }

  function netRoyalty(value, withholdingPct) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (typeof withholdingPct !== 'number' || !Number.isFinite(withholdingPct)) return round2(value);
    return round2(value * (1 - withholdingPct / 100));
  }

  function targetValue(targets, metric, keys) {
    for (const key of keys) {
      const hit = targets.find((t) => t.metric === metric && String(t.scope) === String(key));
      if (hit) return hit.value;
    }
    return null;
  }

  // Светофор: ok — в цели, warn — в пределах WARN_ZONE от порога, bad — хуже порога,
  // insufficient — цель задана, но показатель за период не измерен. Нельзя
  // показывать зелёный свет по одной цели, если вторая осталась без данных.
  // Зона «почти у порога» — 10% от порога, для «чем больше цель» (ACOS) берём
  // порог, умноженный на (1 − зона), для «чем меньше цель» — умноженный на (1 + зона).
  const WARN_ZONE = 0.1;
  function targetStatus(measured, targets, keys) {
    const acos = targetValue(targets, 'target_acos', keys);
    const roas = targetValue(targets, 'target_roas_royalty', keys);
    const profit = targetValue(targets, 'min_profit', keys);
    if (acos == null && roas == null && profit == null) return null;
    const acosValue = (measured || {}).acos_value, roasValue = (measured || {}).roas_value,
      profitValue = (measured || {}).profit_value;
    let bad = false, warn = false, checked = 0, missing = 0;
    if (acos != null) {
      if (acosValue == null) missing += 1;
      else {
        checked += 1;
        if (acosValue > acos) bad = true; else if (acosValue > acos * (1 - WARN_ZONE)) warn = true;
      }
    }
    if (roas != null) {
      if (roasValue == null) missing += 1;
      else {
        checked += 1;
        if (roasValue < roas) bad = true; else if (roasValue < roas * (1 + WARN_ZONE)) warn = true;
      }
    }
    if (profit != null) {
      if (profitValue == null) missing += 1;
      else {
        checked += 1;
        if (profitValue < profit) bad = true; else if (profitValue < profit * (1 + WARN_ZONE)) warn = true;
      }
    }
    if (bad) return 'bad';
    if (missing) return 'insufficient';
    if (!checked) return null;
    return warn ? 'warn' : 'ok';
  }

  // Расход по товарным строкам: у каждой строки своя доля расхода.
  function adsSpendFromProductRows(list) {
    let total = 0, seen = false;
    for (const r of list) {
      const spend = r[8];
      if (typeof spend !== 'number' || !Number.isFinite(spend)) continue;
      seen = true;
      total += spend;
    }
    return seen ? total : null;
  }

  // Прибыль по рекламе. Основная база — до удержания: роялти минус расход.
  // Удержание показывается отдельно как сценарий, а не как налог.
  function withAdProfit(row, settings, keys) {
    const conf = settings || kdpSettings();
    const spend = typeof row.spend === 'number' && Number.isFinite(row.spend) ? row.spend : null;
    const gross = typeof row.royalty === 'number' && Number.isFinite(row.royalty) ? row.royalty : null;
    const before = gross != null && spend != null ? round2(gross - spend) : null;
    const withholdingAmount = gross != null && conf.withholding_pct != null
      ? round2(gross * conf.withholding_pct / 100) : null;
    const cash = before != null && withholdingAmount != null ? round2(before - withholdingAmount) : null;
    const afterTax = netRoyalty(gross, conf.withholding_pct);
    const profit = afterTax != null && spend != null ? round2(afterTax - spend) : null;
    const poas = afterTax != null && spend > 0 ? Math.round(afterTax / spend * 10000) / 10000 : null;
    const adRoas = gross != null && spend > 0 ? gross / spend : null;
    const acosValue = row.sales > 0 && spend != null ? spend / row.sales * 100 : null;
    const status = targetStatus({ acos_value: acosValue, roas_value: adRoas, profit_value: before }, conf.targets, keys);
    return { royalty_after_tax: afterTax, profit_before_withholding: before,
      withholding_amount: withholdingAmount, cash_after_withholding: cash,
      profit, poas, target_status: status };
  }

  // KDP-справочник — по Amazon.com (USD). Для кампаний другого рынка роялти,
  // прибыль и цели не считаются: подставлять US-ставки к AUD-расходу нельзя.
  function withoutRoyalty(row, currency) {
    if (String(currency || row.currency || 'USD').toUpperCase() === 'USD') return row;
    return {
      ...row,
      royalty: null, royalty_units: null, royalty_units_priced: null, royalty_units_unknown: null,
      royalty_after_tax: null, profit: null, profit_before_withholding: null,
      withholding_amount: null, cash_after_withholding: null, poas: null, target_status: null,
    };
  }

  function kdpAnalytics(params) {
    if (!DATA.kdp || !Array.isArray(DATA.kdp.days)) return { available: false };
    if (params.has('campaigns') || params.get('status')) return { available: true, filtered: true };
    const { start, end } = windowOf(params);
    const days = daysBetween(start, end);
    const counts = new Map();
    DATA.kdp.days.forEach((row) => counts.set(row.date, (counts.get(row.date) || 0) + 1));
    const selected = DATA.kdp.days.filter((row) => inWindow(row.date, start, end) && counts.get(row.date) === 1);
    const field = (name) => {
      const values = selected.map((row) => row[name]).filter((v) => typeof v === 'number' && Number.isFinite(v));
      return { sum: values.length ? values.reduce((a, b) => a + b, 0) : null, covered: values.length, days };
    };
    const total_units = field('total_units'), total_revenue = field('total_revenue');
    const total_royalty = field('total_royalty'), other_units = field('other_units');
    const rows = DATA.facts.campaign_day.filter((r) => inWindow(r[0], start, end));
    const ads = { ...sum(rows, factCampaignRow), covered: distinctDays(rows).size, days };
    const completeMetric = (column) => rows.every((r) => typeof r[column] === 'number' && Number.isFinite(r[column]));
    // Coverage is generated from loaded rows, so OK is necessary but not independent
    // proof that Amazon delivered every row. Check internal consistency and label estimates.
    const coverage = (Array.isArray(DATA.coverage) ? DATA.coverage : []).filter((c) =>
      c.dataset === 'campaign_day' && inWindow(c.date, start, end) &&
      (c.currency || 'USD').toUpperCase() === 'USD');
    const coverageOK = ads.covered === days && coverage.length === days && [...distinctDays(rows)].every((date) => {
      const records = coverage.filter((c) => c.date === date);
      const dayRows = rows.filter((r) => r[0] === date);
      return records.length === 1 && records[0].status === 'OK' && records[0].rows === dayRows.length &&
        typeof records[0].spend === 'number' && Number.isFinite(records[0].spend) &&
        dayRows.every((r) => typeof r[4] === 'number' && Number.isFinite(r[4])) &&
        Math.abs(records[0].spend - dayRows.reduce((n, r) => n + r[4], 0)) < 0.011;
    });
    // The account setting alone is not proof: rows carry their own currency, and one
    // mismatched or empty currency set disables cross-source money math.
    // Валюта проверяется по строкам выбранного окна, а не по всему кабинету:
    // в кабинете могут лежать AU-строки в AUD, но US-деньги от этого не перестают
    // быть долларами. Смешение валют внутри окна по-прежнему запрещает расчёт.
    // Валюта проверяется по строкам окна, если сборка её несёт (9-е поле);
    // старые снимки без поля проверяются по meta.fact_currencies.
    const hasCurrencyField = rows.some((r) => r.length > 8);
    const windowCurrencies = hasCurrencyField
      ? [...new Set(rows.map((r) => String(r[8] || '').toUpperCase()))]
      : [];
    const factCurrencies = Array.isArray(DATA.meta.fact_currencies) ? DATA.meta.fact_currencies : [];
    const currencyOK = DATA.kdp.currency === 'USD' && DATA.meta.account && DATA.meta.account.currency === 'USD' &&
      (hasCurrencyField
        ? windowCurrencies.length === 1 && windowCurrencies[0] === 'USD'
        : factCurrencies.length === 1 && factCurrencies[0] === 'USD');
    const bookCatalog = Array.isArray(DATA.kdp.catalog) ? DATA.kdp.catalog : [];
    const estimates = selected.map((row) => {
      if (!Number.isSafeInteger(row.total_units) || row.total_units < 0 ||
          (row.other_units != null && row.other_units !== 0) || !row.units_by_asin || typeof row.units_by_asin !== 'object') return null;
      const units = Object.entries(row.units_by_asin);
      if (units.some(([, n]) => !Number.isSafeInteger(n) || n < 0) ||
          units.reduce((sum, [, n]) => sum + n, 0) !== row.total_units) return null;
      let amount = 0;
      for (const [asin, n] of units) {
        if (!n) continue;
        const rate = datedRates().at(asin, 'royalty', row.date);
        if (rate == null) return null;
        amount += n * rate;
      }
      return amount;
    }).filter((v) => v !== null);
    const estimated_royalty = { sum: estimates.length ? estimates.reduce((a, b) => a + b, 0) : null, covered: estimates.length, days };
    const productRows = (DATA.facts.product_day || []).filter((r) => inWindow(r[0], start, end));
    const productByDate = new Map();
    const productByAsin = new Map();
    productRows.forEach((r) => {
      if (!productByDate.has(r[0])) productByDate.set(r[0], []);
      productByDate.get(r[0]).push(r);
      if (!productByAsin.has(r[4])) productByAsin.set(r[4], []);
      productByAsin.get(r[4]).push(r);
    });
    const books = bookCatalog.map((book) => {
      const values = selected.map((row) => row.units_by_asin && row.units_by_asin[book.asin])
        .filter((v) => typeof v === 'number' && Number.isFinite(v));
      const units = { sum: values.length ? values.reduce((a, b) => a + b, 0) : null, covered: values.length, days };
      const ad = royaltyFromProductRows(productByAsin.get(book.asin) || []);
      let est = null;
      if (units.covered === days && units.sum != null) {
        let amount = 0, known = true;
        for (const row of selected) {
          const n = row.units_by_asin && row.units_by_asin[book.asin];
          if (!Number.isSafeInteger(n) || n < 0) { known = false; break; }
          if (!n) continue;
          const rate = datedRates().at(book.asin, 'royalty', row.date);
          if (rate == null) { known = false; break; }
          amount += n * rate;
        }
        if (known) est = round2(amount);
      }
      const adsUnits = ad ? ad.royalty_units : null;
      const adsRoyalty = ad ? ad.royalty : null;
      const settings = kdpSettings();
      const adsSpend = adsSpendFromProductRows(productByAsin.get(book.asin) || []);
      const bookProfit = withAdProfit({ royalty: est, spend: adsSpend, sales: adsRoyalty }, settings, [book.asin, 'ALL']);
      return { ...book, units, royalty_estimate: est,
        royalty_after_tax: netRoyalty(est, settings.withholding_pct), ads_spend: adsSpend,
        profit_before_withholding: bookProfit.profit_before_withholding,
        withholding_amount: bookProfit.withholding_amount,
        cash_after_withholding: bookProfit.cash_after_withholding,
        profit: bookProfit.profit, poas: bookProfit.poas, target_status: bookProfit.target_status,
        ads_units: adsUnits, ads_royalty: adsRoyalty,
        organic_units: units.covered === days && units.sum != null && adsUnits != null ? units.sum - adsUnits : null,
        organic_royalty: est != null && adsRoyalty != null ? est - adsRoyalty : null };
    });
    // Per-day picture for the dedicated KDP view; ads figures stay next to KDP ones
    // so a day never mixes sources silently.
    const adsByDate = new Map();
    rows.forEach((r) => {
      const acc = adsByDate.get(r[0]) || { spend: 0, units: 0, spendOK: true, unitsOK: true };
      if (typeof r[4] === 'number' && Number.isFinite(r[4])) acc.spend += r[4]; else acc.spendOK = false;
      if (typeof r[7] === 'number' && Number.isFinite(r[7])) acc.units += r[7]; else acc.unitsOK = false;
      adsByDate.set(r[0], acc);
    });
    const adsDaily = [...productByDate.entries()].map(([date, list]) => {
      const ad = royaltyFromProductRows(list);
      const spend = list.reduce((n, r) => n + (typeof r[8] === 'number' && Number.isFinite(r[8]) ? r[8] : 0), 0);
      const units = list.reduce((n, r) => n + (typeof r[11] === 'number' && Number.isFinite(r[11]) ? r[11] : 0), 0);
      const known = adsByDate.has(date) && ad && !ad.royalty_units_unknown;
      return { date, spend, units, royalty: known ? ad.total : null };
    }).sort((x, y) => (x.date < y.date ? 1 : -1));
    const daily = selected.map((row) => {
      const a = adsByDate.get(row.date);
      const units = Number.isSafeInteger(row.total_units) ? row.total_units : null;
      const adRoyalty = royaltyFromProductRows(productByDate.get(row.date) || []);
      const adsRoyaltyDay = adsByDate.has(row.date) && adRoyalty && !adRoyalty.royalty_units_unknown
        ? adRoyalty.total : null;
      const royaltyDay = typeof row.total_royalty === 'number' ? row.total_royalty : null;
      const spendDay = a && a.spendOK ? a.spend : null;
      const withholdingPct = kdpSettings().withholding_pct;
      const royaltyDayAfterTax = netRoyalty(royaltyDay, withholdingPct);
      const beforeDay = royaltyDay != null && spendDay != null ? round2(royaltyDay - spendDay) : null;
      const withholdingDay = royaltyDay != null && withholdingPct != null ? round2(royaltyDay * withholdingPct / 100) : null;
      const revenueDay = typeof row.total_revenue === 'number' ? row.total_revenue : null;
      return {
        date: row.date, units,
        basis: row.basis || null,
        profit_before_withholding: beforeDay,
        withholding_amount: withholdingDay,
        cash_after_withholding: beforeDay != null && withholdingDay != null ? round2(beforeDay - withholdingDay) : null,
        margin_pct: beforeDay != null && revenueDay != null && revenueDay > 0 ? beforeDay / revenueDay * 100 : null,
        profit: royaltyDayAfterTax != null && spendDay != null ? round2(royaltyDayAfterTax - spendDay) : null,
        revenue: revenueDay,
        royalty: royaltyDay,
        royalty_after_tax: royaltyDayAfterTax,
        ads_spend: a && a.spendOK ? a.spend : null,
        ads_units: a && a.unitsOK ? a.units : null,
        ads_royalty: adsRoyaltyDay,
        organic_royalty: typeof row.total_royalty === 'number' && adsRoyaltyDay != null
          ? row.total_royalty - adsRoyaltyDay : null,
        organic: units != null && a && a.unitsOK ? units - a.units : null,
      };
    }).sort((x, y) => (x.date < y.date ? 1 : -1));
    // Роялти органики = все роялти KDP минус роялти атрибутированных рекламе
    // экземпляров. Считается только когда оба источника покрывают период целиком.
    const adRoyaltyByDay = selected.map((row) => {
      // День считается известным только если за него есть строки отчёта Ads.
      if (!adsByDate.has(row.date)) return null;
      const ad = royaltyFromProductRows(productByDate.get(row.date) || []);
      if (!ad) return null;
      return ad.royalty_units_unknown ? null : ad.total;
    });
    const adsRoyalty = adRoyaltyByDay.every((v) => typeof v === 'number')
      ? { sum: adRoyaltyByDay.reduce((a, b) => a + b, 0), covered: adRoyaltyByDay.length } : { sum: null, covered: 0 };
    const organicRoyalty = total_royalty.sum != null && adsRoyalty.sum != null
      ? total_royalty.sum - adsRoyalty.sum : null;
    const settings = kdpSettings();
    const moneyOK = currencyOK && coverageOK && ads.covered === days && ads.spend != null;
    const royaltyTotalOK = moneyOK && total_royalty.covered === days && total_royalty.sum != null;
    const grossRoyalty = royaltyTotalOK ? total_royalty.sum : null;
    const royaltyAfterTaxTotal = grossRoyalty != null ? netRoyalty(grossRoyalty, settings.withholding_pct) : null;
    const profitBeforeWithholding = grossRoyalty != null ? round2(grossRoyalty - ads.spend) : null;
    const withholdingAmount = grossRoyalty != null && settings.withholding_pct != null
      ? round2(grossRoyalty * settings.withholding_pct / 100) : null;
    const cashAfterWithholding = profitBeforeWithholding != null && withholdingAmount != null
      ? round2(profitBeforeWithholding - withholdingAmount) : null;
    const profitTotal = royaltyAfterTaxTotal != null ? round2(royaltyAfterTaxTotal - ads.spend) : null;
    const poasTotal = royaltyAfterTaxTotal != null && ads.spend > 0 ? Math.round(royaltyAfterTaxTotal / ads.spend * 10000) / 10000 : null;
    const acosRetail = moneyOK && ads.sales > 0 ? ads.spend / ads.sales * 100 : null;
    const adRoasRoyalty = moneyOK && ads.spend > 0 && adsRoyalty.sum != null ? adsRoyalty.sum / ads.spend : null;
    const marginPct = profitBeforeWithholding != null && total_revenue.sum != null && total_revenue.sum > 0
      ? profitBeforeWithholding / total_revenue.sum * 100 : null;
    const breakEvenTacos = royaltyTotalOK && total_revenue.sum != null && total_revenue.sum > 0
      ? grossRoyalty / total_revenue.sum * 100 : null;
    const overviewStatus = targetStatus({ acos_value: acosRetail, roas_value: adRoasRoyalty, profit_value: profitBeforeWithholding },
      settings.targets, ['ALL']);
    return {
      available: true, updated_at: DATA.kdp.updated_at, currency: DATA.kdp.currency,
      last_day: DATA.kdp.days.length ? DATA.kdp.days[DATA.kdp.days.length - 1].date : null,
      settings, royalty_after_tax: royaltyAfterTaxTotal, profit: profitTotal, poas: poasTotal,
      profit_before_withholding: profitBeforeWithholding, margin_pct: marginPct,
      withholding_amount: withholdingAmount, cash_after_withholding: cashAfterWithholding,
      acos_retail: acosRetail, ad_roas_royalty: adRoasRoyalty, target_status: overviewStatus,
      breakeven_tacos: breakEvenTacos,
      money_basis: DATA.kdp.money_basis === 'estimate_current_prices' ? 'estimate_current_prices' : 'actual', books, daily, ads_daily: adsDaily,
      days_with_data: selected.length,
      ads_royalty: adsRoyalty,
      organic_royalty: organicRoyalty,
      acos_royalty: currencyOK && coverageOK && total_royalty.covered === days && total_royalty.sum > 0
        ? ads.spend / total_royalty.sum * 100 : null,
      roas_royalty: currencyOK && coverageOK && total_royalty.covered === days && ads.spend > 0
        ? total_royalty.sum / ads.spend : null,
      total_units, total_revenue, total_royalty, estimated_royalty, other_units, ads,
      tacos: currencyOK && coverageOK && completeMetric(4) && total_revenue.covered === days && total_revenue.sum > 0
        ? ads.spend / total_revenue.sum * 100 : null,
      organic_estimate: coverageOK && completeMetric(7) && total_units.covered === days ? total_units.sum - ads.units : null,
    };
  }

  // Рынки кабинета: один adsAccount ведёт US (USD) и AU (AUD). Суммы по валютам
  // не складываются — каждый рынок показывается в своей валюте, и мятежные
  // строки рынка не попадают в US-итоги (там фильтр по кампаниям рынка).
  function marketSummary(start, end) {
    const groups = new Map();
    // Данные других рынков лежат отдельным массивом: в facts нет строк чужой
    // валюты, поэтому US-итоги и проверки денег остаются строгими.
    for (const r of (DATA.market_facts || [])) {
      if (!inWindow(r[0], start, end)) continue;
      const currency = String(r[8] || 'USD').toUpperCase();
      if (!groups.has(currency)) {
        groups.set(currency, {
          currency, impressions: 0, clicks: 0, spend: 0, orders: 0, sales: 0, units: 0,
          dates: new Set(), campaigns: new Map(),
        });
      }
      const g = groups.get(currency);
      g.impressions += r[2] || 0; g.clicks += r[3] || 0; g.spend += r[4] || 0;
      g.orders += r[5] || 0; g.sales += r[6] || 0; g.units += r[7] || 0;
      g.dates.add(r[0]);
      const meta = campaignMap().get(r[1]) || {};
      const c = g.campaigns.get(r[1]) || {
        campaign_id: r[1], name: meta.name || r[1], state: meta.state || '',
        impressions: 0, clicks: 0, spend: 0, orders: 0, sales: 0,
      };
      c.impressions += r[2] || 0; c.clicks += r[3] || 0; c.spend += r[4] || 0;
      c.orders += r[5] || 0; c.sales += r[6] || 0;
      g.campaigns.set(r[1], c);
    }
    return [...groups.values()].map((g) => ({
      currency: g.currency, impressions: g.impressions, clicks: g.clicks,
      spend: round2(g.spend), orders: g.orders, sales: round2(g.sales), units: g.units,
      days: g.dates.size,
      campaigns: [...g.campaigns.values()].sort((a, b) => b.spend - a.spend),
    })).sort((a, b) => a.currency.localeCompare(b.currency));
  }

  function overview(params) {
    const { start, end } = windowOf(params);
    const picked = pickedCampaigns(params);
    const grain = params.get('grain') || 'day';
    const rows = DATA.facts.campaign_day.filter((r) =>
      inWindow(r[0], start, end) && (!picked || picked.has(r[1])));
    const have = distinctDays(DATA.facts.campaign_day);
    const coverage = {
      days: [...have].filter((d) => inWindow(d, start, end)).length,
      missing: missingRanges(start, end, have),
    };

    const current = ratios(sum(rows, factCampaignRow));
    const length = daysBetween(start, end);
    const prevEnd = addDays(start, -1);
    const prevStart = addDays(prevEnd, -(length - 1));
    const prevRows = DATA.facts.campaign_day.filter((r) =>
      inWindow(r[0], prevStart, prevEnd) && (!picked || picked.has(r[1])));
    const windowProduct = (from, to) => (DATA.facts.product_day || []).filter((r) =>
      inWindow(r[0], from, to) && (!picked || picked.has(r[1])));
    const royaltyWindow = royaltyFromProductRows(windowProduct(start, end));
    const royaltyPrev = royaltyFromProductRows(windowProduct(prevStart, prevEnd));
    const previous = ratios(sum(prevRows, factCampaignRow));
    const previous_coverage = {
      days: [...have].filter((d) => inWindow(d, prevStart, prevEnd)).length,
      missing: missingRanges(prevStart, prevEnd, have),
    };

    const buckets = new Map();
    rows.forEach((r) => {
      const key = bucketOf(r[0], grain);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    });
    const series = [...buckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([bucket, list]) => ratios({ bucket, ...sum(list, factCampaignRow) }));

    const byCampaign = new Map();
    rows.forEach((r) => {
      if (!byCampaign.has(r[1])) byCampaign.set(r[1], []);
      byCampaign.get(r[1]).push(r);
    });
    const settings = campaignMap();
    const productByCampaign = new Map();
    windowProduct(start, end).forEach((r) => {
      if (!productByCampaign.has(r[1])) productByCampaign.set(r[1], []);
      productByCampaign.get(r[1]).push(r);
    });
    // Список кампаний строится от справочника, а не от фактов: кампания без
    // показов за период обязана остаться видимой (idle=1, метрики нулевые),
    // иначе владелец читает её исчезновение как потерю данных.
    const campaigns = DATA.campaigns
      .filter((c) => !picked || picked.has(c.campaign_id))
      .map((c) => {
        const list = byCampaign.get(c.campaign_id) || [];
        const meta = settings.get(c.campaign_id) || c;
        return ratios({
          campaign_id: c.campaign_id,
          currency: c.currency || market,
          name: meta.name || c.name || c.campaign_id,
          state: meta.state || c.state || '',
          budget: meta.budget ?? c.budget ?? null,
          bid_strategy: meta.bid_strategy || c.bid_strategy || '',
          ...sum(list, factCampaignRow),
          ...(royaltyFromProductRows(productByCampaign.get(c.campaign_id) || []) || {}),
          idle: list.length ? 0 : 1,
        });
      }).map((c) => withoutRoyalty({ ...c, ...withAdProfit(c, kdpSettings(), [c.campaign_id, 'ALL']) }, c.currency))
      .sort((a, b) => b.spend - a.spend);

    return {
      period: { start, end, days: length, previous: { start: prevStart, end: prevEnd } },
      current, previous, series, campaigns,
      markets: marketSummary(start, end),
      royalty_ads: royaltyWindow ? { sum: royaltyWindow.royalty, units: royaltyWindow.royalty_units,
        priced: royaltyWindow.royalty_units_priced, unknown: royaltyWindow.royalty_units_unknown } : null,
      royalty_ads_previous: royaltyPrev ? { sum: royaltyPrev.royalty, units: royaltyPrev.royalty_units,
        priced: royaltyPrev.royalty_units_priced, unknown: royaltyPrev.royalty_units_unknown } : null,
      data_range: { min: DATA.meta.date_min, max: DATA.meta.date_max,
        days: daysBetween(DATA.meta.date_min, DATA.meta.date_max) },
      coverage,
      previous_coverage,
    };
  }

  let campaignIndex = null;
  function campaignMap() {
    if (!campaignIndex) {
      campaignIndex = new Map(DATA.campaigns.map((c) => [c.campaign_id, c]));
    }
    return campaignIndex;
  }

  let adGroupIndex = null;
  function adGroupMap() {
    if (!adGroupIndex) {
      adGroupIndex = new Map(DATA.adgroups.map((g) => [g.ad_group_id, g]));
    }
    return adGroupIndex;
  }

  function campaignsView(params) {
    const { start, end } = windowOf(params);
    const picked = pickedCampaigns(params);
    const totals = new Map();
    DATA.facts.campaign_day.forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      if (!totals.has(r[1])) totals.set(r[1], []);
      totals.get(r[1]).push(r);
    });
    const byProduct = new Map();
    (DATA.facts.product_day || []).forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      if (!byProduct.has(r[1])) byProduct.set(r[1], []);
      byProduct.get(r[1]).push(r);
    });
    const prev = previousWindow(start, end);
    const before = factIndex(DATA.facts.campaign_day, prev.start, prev.end, (r) => r[1], picked);
    const rows = DATA.campaigns
      .filter((c) => !picked || picked.has(c.campaign_id))
      .map((c) => {
        const row = ratios({ ...c, idle: totals.has(c.campaign_id) ? 0 : 1,
          ...sum(totals.get(c.campaign_id) || [], factCampaignRow),
          ...(royaltyFromProductRows(byProduct.get(c.campaign_id) || []) || {}) });
        return withoutRoyalty({ ...row, ...withAdProfit(row, kdpSettings(), [c.campaign_id, 'ALL']) }, c.currency);
      })
      .sort((a, b) => (b.spend || 0) - (a.spend || 0));
    return attachPrev(rows, before, (row) => row.campaign_id, factCampaignRow);
  }

  // Коды авто-таргетов переводим так же, как сервер (app/queries.py).
  const AUTO_TARGET_LABELS = {
    'QUERY_HIGH_REL_MATCHES': 'авто · близкие запросы',
    'QUERY_BROAD_REL_MATCHES': 'авто · широкие запросы',
    'ASIN_SUBSTITUTE_RELATED': 'авто · замена',
    'ASIN_ACCESSORY_RELATED': 'авто · дополнение',
    'ASIN_SAME_AS': 'авто · тот же товар',
    'CLOSE-MATCH': 'авто · близкие запросы', 'LOOSE-MATCH': 'авто · широкие запросы',
    SUBSTITUTES: 'авто · замена', COMPLEMENTS: 'авто · дополнение',
  };
  function targetingLabel(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const cut = text.indexOf(':');
    const head = (cut < 0 ? text : text.slice(0, cut)).trim().toUpperCase();
    const label = AUTO_TARGET_LABELS[head];
    if (!label) return text;
    const tail = cut < 0 ? '' : text.slice(cut + 1);
    return tail ? `${label} · ${tail}` : label;
  }

  function targetsView(params) {
    const { start, end } = windowOf(params, 30);
    const picked = pickedCampaigns(params);
    const kind = params.get('kind') || 'positive';
    const q = (params.get('q') || '').toLowerCase();
    const onlyIdle = params.get('idle') === 'true';
    const groups = adGroupMap();
    const events = lastEventMap();

    const totals = new Map();
    DATA.facts.target_day.forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      const key = r[1] + '|' + r[2] + '|' + r[3];
      if (!totals.has(key)) totals.set(key, []);
      totals.get(key).push(r);
    });

    const empty = { impressions: 0, clicks: 0, spend: 0, orders: 0, sales: 0, units: 0 };
    const prev = previousWindow(start, end);
    const before = factIndex(DATA.facts.target_day, prev.start, prev.end,
      (r) => r[1] + '|' + r[2] + '|' + r[3], picked);
    // У отчётов без снимка настроек есть ID, но нет справочника целей.
    const targets = DATA.targets.slice();
    const known = new Set(targets.map(t => [t.campaign_id,t.ad_group_id,t.target_id].join('|')));
    for (const [key, list] of totals) {
      if (known.has(key)) continue;
      const [,campaign_id,ad_group_id,target_id] = list[0];
      targets.push({campaign_id, ad_group_id, target_id, targeting:target_id, is_negative:0});
    }
    const rows = targets
      .filter((t) => (kind === 'all' ? true : kind === 'negative' ? t.is_negative : !t.is_negative))
      .filter((t) => !picked || picked.has(t.campaign_id))
      .filter((t) => !q || (t.targeting || '').toLowerCase().includes(q) || (t.match_type || '').toLowerCase().includes(q))
      .map((t) => {
        const list = totals.get(t.campaign_id + '|' + t.ad_group_id + '|' + t.target_id) || [];
        const metrics = list.length ? sum(list, (r) => ({ impressions: r[4], clicks: r[5], spend: r[6], orders: r[7], sales: r[8], units: r[9] })) : empty;
        const meta = campaignMap().get(t.campaign_id) || {};
        const group = groups.get(t.ad_group_id) || {};
        // Ставка без собственного значения наследуется от группы — как в кабинете Amazon.
        const inherited = !t.is_negative && t.bid == null && t.effective_bid == null
          && group.default_bid != null ? group.default_bid : null;
        return ratios({
          ...t,
          targeting_raw: t.targeting,
          targeting: targetingLabel(t.targeting),
          effective_bid: t.effective_bid != null ? t.effective_bid : (inherited != null ? inherited : null),
          bid_source: t.bid_source || (inherited != null ? 'AD_GROUP_DEFAULT' : t.bid_source),
          campaign_name: meta.name || t.campaign_id,
          ad_group_name: group.name || '',
          idle: metrics.impressions ? 0 : 1,
          ...(events.get(t.target_id) || { last_field: null, last_old: null, last_new: null,
            last_date: null, last_ts: null, last_precision: null, last_source: null }),
          ...metrics,
        });
      })
      .filter((t) => !onlyIdle || t.idle)
      .sort((a, b) => (a.is_negative - b.is_negative) || (b.spend - a.spend) || String(a.targeting).localeCompare(String(b.targeting)));
    return attachPrev(rows, before, (row) => row.campaign_id + '|' + row.ad_group_id + '|' + row.target_id,
      (r) => ({ impressions: r[4], clicks: r[5], spend: r[6], orders: r[7], sales: r[8], units: r[9] }));
  }

  /* Самое свежее событие журнала по каждому объекту — для колонки «Последнее изменение». */
  let eventIndex = null;
  function lastEventMap() {
    if (eventIndex) return eventIndex;
    eventIndex = new Map();
    DATA.changes.forEach((c) => {
      const ts = String(c.change_ts || c.change_date || '');
      const known = eventIndex.get(c.entity_id);
      if (!known || ts > known.last_ts) {
        eventIndex.set(c.entity_id, {
          last_field: c.field || null, last_old: c.old_value ?? null, last_new: c.new_value ?? null,
          last_date: c.change_date || null, last_ts: c.change_ts || null,
          last_precision: c.date_precision || null, last_source: c.source || null,
        });
      }
    });
    return eventIndex;
  }

  function termsView(params) {
    const { start, end } = windowOf(params, 30);
    const picked = pickedCampaigns(params);
    const q = (params.get('q') || '').toLowerCase();
    const ordersOnly = params.get('orders_only') === 'true';
    const grouped = new Map();
    DATA.facts.searchterm_day.forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      if (q && !(r[4] || '').toLowerCase().includes(q)) return;
      const key = r[4] + '|' + r[1];
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(r);
    });
    // Тот же лимит и порядок, что у сервера (app/queries.py search_terms):
    // сверху по расходу, не больше TERMS_LIMIT строк.
    const prev = previousWindow(start, end);
    const before = factIndex(DATA.facts.searchterm_day, prev.start, prev.end,
      (r) => r[4] + '|' + r[1], picked);
    const rows = [...grouped.entries()].map(([, list]) => {
      const first = list[0];
      const meta = campaignMap().get(first[1]) || {};
      return ratios({
        search_term: first[4], campaign_id: first[1], campaign_name: meta.name || first[1],
        ad_group_id: first[2], target_id: first[3],
        targeting: first[5], match_type: first[6],
        ...sum(list, (r) => ({ impressions: r[7], clicks: r[8], spend: r[9], orders: r[10], sales: r[11], units: r[12] })),
      });
    }).filter((r) => !ordersOnly || r.orders > 0).sort((a, b) => b.spend - a.spend).slice(0, TERMS_LIMIT);
    return attachPrev(rows, before, (row) => row.search_term + '|' + row.campaign_id,
      (r) => ({ impressions: r[7], clicks: r[8], spend: r[9], orders: r[10], sales: r[11], units: r[12] }));
  }

  const PLACEMENT_LABELS = {
    'TOP OF SEARCH ON-AMAZON': 'Top of Search',
    'TOP OF SEARCH OFF-AMAZON': 'Top of Search',
    'REST OF SEARCH ON-AMAZON': 'Rest of Search',
    'REST OF SEARCH OFF-AMAZON': 'Rest of Search',
    'DETAIL PAGE ON-AMAZON': 'Product Pages',
    'DETAIL PAGE OFF-AMAZON': 'Product Pages',
    'PRODUCT_PAGES': 'Product Pages',
    'PRODUCT PAGE': 'Product Pages',
    'OTHER ON-AMAZON': 'Другие размещения',
    'OTHER OFF-AMAZON': 'Другие размещения',
    'TOP_OF_SEARCH': 'Top of Search',
    'REST_OF_SEARCH': 'Rest of Search',
  };

  function placementLabel(raw) {
    const value = (raw || '').trim();
    if (!value || value === '__UNKNOWN__') return 'Не определено';
    return PLACEMENT_LABELS[value.toUpperCase()] ||
      value.replace(' ON-AMAZON', '').replace(' OFF-AMAZON', '')
        .toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // Группы объявлений: факты лежат отдельным разрезом (adgroup_day), в другие
  // представления не входят. Настройки группы (ставка по умолчанию, статус)
  // берём из справочника, название кампании — из карты кампаний.
  // Пропуски дней — тем же правилом, что app/queries.py::gaps: дни берём из
  // фактов кампаний по всему кабинету, фильтр кампаний на покрытие не влияет.
  function gapsView(params) {
    const { start, end } = windowOf(params);
    const present = distinctDays((DATA.facts.campaign_day || []).filter((r) => inWindow(r[0], start, end)));
    const prev = previousWindow(start, end);
    const prevPresent = distinctDays((DATA.facts.campaign_day || []).filter((r) => inWindow(r[0], prev.start, prev.end)));
    return {
      start, end, days: present.size, expected: daysBetween(start, end),
      missing: missingRanges(start, end, present),
      previous: { start: prev.start, end: prev.end, days: prevPresent.size,
                  missing: missingRanges(prev.start, prev.end, prevPresent) },
    };
  }

  function adgroupsView(params) {
    const { start, end } = windowOf(params);
    const picked = pickedCampaigns(params);
    const grouped = new Map();
    (DATA.facts.adgroup_day || []).forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      const key = String(r[1]) + '|' + String(r[2]);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(r);
    });
    const groups = DATA.adgroups.slice();
    const known = new Set(groups.map(g => [g.campaign_id,g.ad_group_id].join('|')));
    for (const [key, list] of grouped) {
      if (known.has(key)) continue;
      const [,campaign_id,ad_group_id] = list[0];
      groups.push({campaign_id, ad_group_id});
    }
    return groups
      .filter((g) => !picked || picked.has(g.campaign_id))
      .map((g) => {
        const list = grouped.get(String(g.campaign_id) + '|' + String(g.ad_group_id)) || [];
        const meta = campaignMap().get(g.campaign_id) || {};
        return ratios({
          ad_group_id: g.ad_group_id, campaign_id: g.campaign_id,
          name: g.name || g.ad_group_id, state: g.state || '',
          default_bid: g.default_bid == null ? null : g.default_bid,
          campaign_name: meta.name || g.campaign_id, campaign_state: meta.state || '',
          ...sum(list, (r) => ({ impressions: r[3], clicks: r[4], spend: r[5],
                                 orders: r[6], sales: r[7], units: r[8] })),
          idle: list.some((r) => r[3] || r[4]) ? 0 : 1,
        });
      })
      .sort((a, b) => (b.spend || 0) - (a.spend || 0));
  }

  function placementsView(params) {
    const { start, end } = windowOf(params, 30);
    const picked = pickedCampaigns(params);
    const grouped = new Map();
    DATA.facts.placement_day.forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      const key = r[2] + '|' + r[1];
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(r);
    });
    // On-Amazon и Off-Amazon одного размещения сливаем в одну строку.
    const merged = new Map();
    [...grouped.values()].forEach((list) => {
      const first = list[0];
      const label = placementLabel(first[2]);
      const key = first[1] + '|' + label;
      if (!merged.has(key)) {
        merged.set(key, { campaign_id: first[1], placement: label, raws: new Set(), list: [] });
      }
      const slot = merged.get(key);
      slot.raws.add(first[2]);
      slot.list.push(...list);
    });
    return [...merged.values()].map((slot) => {
      const meta = campaignMap().get(slot.campaign_id) || {};
      return ratios({
        placement: slot.placement,
        placement_raws: [...slot.raws].join(', '),
        campaign_id: slot.campaign_id,
        campaign_name: meta.name || slot.campaign_id,
        ...sum(slot.list, (r) => ({ impressions: r[3], clicks: r[4], spend: r[5], orders: r[6], sales: r[7], units: r[8] })),
      });
    }).sort((a, b) => b.spend - a.spend);
  }

  function productsView(params) {
    const { start, end } = windowOf(params, 30);
    const picked = pickedCampaigns(params);
    const grouped = new Map();
    DATA.facts.product_day.forEach((r) => {
      if (!inWindow(r[0], start, end) || (picked && !picked.has(r[1]))) return;
      const key = [r[1], r[2], r[3], r[4], r[5]].join('|');
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(r);
    });
    // Название рекламируемой книги: KDP-каталог приоритетен, имя из отчёта Amazon
    // (dim_ad.product_name) — fallback. Оба значения отдаём в строке, подсказку
    // с именем отчёта рисует интерфейс, когда источники расходятся.
    const reportNames = new Map((DATA.products || []).map((p) => [p.asin, p.name]));
    const kdpTitles = new Map((DATA.kdp?.catalog || []).map((b) => [b.asin, b.title]));
    return [...grouped.entries()].map(([, list]) => {
      const first = list[0];
      const meta = campaignMap().get(first[1]) || {};
      const royalty = royaltyFromProductRows(list) || {};
      const row = ratios({
        campaign_id: first[1], campaign_name: meta.name || first[1],
        ad_group_id: first[2], ad_id: first[3], asin: first[4], marketplace: first[5],
        product_name: reportNames.get(first[4]) || null,
        title: kdpTitles.get(first[4]) || null,
        ...sum(list, (r) => ({ impressions: r[6], clicks: r[7], spend: r[8], orders: r[9], sales: r[10], units: r[11] })),
        ...royalty,
        ads_spend: adsSpendFromProductRows(list),
      });
      return { ...row, ...withAdProfit({ ...row, royalty: royalty.royalty }, kdpSettings(), [first[4], 'ALL']) };
    }).sort((a, b) => b.spend - a.spend);
  }

  // Те же группы полей, что и на сервере (app/queries.py): фильтры обязаны совпадать.
  const FIELD_GROUPS = {
    status: ['STATUS'],
    bid: ['BID_AMOUNT', 'DEFAULT_BID_AMOUNT', 'BID'],
    budget: ['BUDGET_AMOUNT', 'IN_BUDGET'],
    placement: ['PLACEMENT_TOP', 'PLACEMENT_DETAIL_PAGE', 'PLACEMENT_REST_OF_SEARCH',
      'PLACEMENT_PRODUCT_PAGE'],
    name: ['NAME'],
    created: ['CREATED'],
  };

  // Эффект изменения: метрики кампании до и после даты правки.
  // Окна по EFFECT_WINDOW_DAYS дней; если с одной стороны меньше 3 дней с
  // данными — эффект не считаем. Индекс строится по всем фактам сразу, поэтому
  // кэшируем: за сессию данные не меняются, пересборка на каждый тик поиска не нужна.
  let effectIndex = null;
  function changeEffectIndex() {
    if (effectIndex) return effectIndex;
    const spend = new Map(), sales = new Map(), royalty = new Map(), orders = new Map();
    const bump = (map, key, value) => map.set(key, (map.get(key) || 0) + value);
    DATA.facts.campaign_day.forEach((r) => {
      const key = r[1] + '|' + r[0];
      bump(spend, key, typeof r[4] === 'number' ? r[4] : 0);
      bump(sales, key, typeof r[6] === 'number' ? r[6] : 0);
      bump(orders, key, typeof r[5] === 'number' ? r[5] : 0);
    });
    const rates = royaltyRates();
    (DATA.facts.product_day || []).forEach((r) => {
      const rate = rates.get(r[4]);
      const units = r[11];
      if (typeof rate !== 'number' || typeof units !== 'number') return;
      bump(royalty, r[1] + '|' + r[0], rate * units);
    });
    effectIndex = { spend, sales, royalty, orders };
    return effectIndex;
  }

  function changeEffect(index, campaignId, date) {
    if (!campaignId || !date) return null;
    const total = (map, from, to) => {
      let sum = 0, days = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const key = campaignId + '|' + d;
        if (map.has(key)) { sum += map.get(key); days += 1; }
      }
      return { sum, days };
    };
    const before = addDays(date, -1), after = addDays(date, EFFECT_WINDOW_DAYS - 1);
    const from = addDays(date, -EFFECT_WINDOW_DAYS);
    const b = { spend: total(index.spend, from, before), sales: total(index.sales, from, before),
      royalty: total(index.royalty, from, before) };
    const a = { spend: total(index.spend, date, after), sales: total(index.sales, date, after),
      royalty: total(index.royalty, date, after) };
    // Same-length, fully covered windows only: comparing 3 days with 7 days (or a
    // partial royalty sum) produces a confident but meaningless “effect”.
    if (b.spend.days !== EFFECT_WINDOW_DAYS || a.spend.days !== EFFECT_WINDOW_DAYS) return null;
    const pack = (side) => ({
      days: EFFECT_WINDOW_DAYS, spend: round2(side.spend.sum), sales: round2(side.sales.sum),
      royalty: side.royalty.days === EFFECT_WINDOW_DAYS ? round2(side.royalty.sum) : null,
      acos: side.sales.sum > 0 ? side.spend.sum / side.sales.sum * 100 : null,
      roas_royalty: side.royalty.days === EFFECT_WINDOW_DAYS && side.spend.sum > 0 ? side.royalty.sum / side.spend.sum : null,
    });
    return { before: pack(b), after: pack(a) };
  }

  /* То же сворачивание, что app/queries.py::collapse_same_events: склеиваем записи
     об одном событии, но только стоящие рядом по времени — иначе настоящие повторы
     («вышел из бюджета утром и вечером») исчезли бы с экрана. */
  function sameEvent(a, b) {
    return a.entity_type === b.entity_type && a.entity_id === b.entity_id && a.field === b.field
      && a.change_date === b.change_date && (a.old_value || '') === (b.old_value || '')
      && (a.new_value || '') === (b.new_value || '');
  }

  function closeInTime(left, right) {
    const a = Date.parse(String(left || '').replace(' ', 'T')), b = Date.parse(String(right || '').replace(' ', 'T'));
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    return Math.abs(a - b) <= 300000;
  }

  function collapseSameChanges(rows) {
    const clusters = [];
    for (const row of rows) {
      const target = clusters.find((c) => sameEvent(c[0], row) && closeInTime(c[0].change_ts, row.change_ts));
      if (target) target.push(row); else clusters.push([row]);
    }
    return clusters.map((cluster) => {
      const best = { ...(cluster.find((i) => i.date_precision === 'EXACT_TS') || cluster[0]) };
      best.sources = [...new Set(cluster.map((i) => i.source).filter(Boolean))].sort();
      best.same_count = cluster.length;
      return best;
    });
  }

  function changesView(params) {
    const index = changeEffectIndex();
    const { start, end } = windowOf(params, 90);
    const picked = pickedCampaigns(params);
    const q = (params.get('q') || '').toLowerCase();
    const group = FIELD_GROUPS[params.get('group') || ''] || null;
    const entity = (params.get('entity') || '').trim();
    const sorted = DATA.changes
      .filter((c) => inWindow(c.change_date, start, end))
      .filter((c) => !picked || picked.has(c.campaign_id))
      .filter((c) => !group || group.includes(c.field))
      .filter((c) => !entity || c.entity_type === entity)
      .filter((c) => !q || [c.summary, c.field, c.entity_label, c.campaign_name, c.campaign_id]
        .join(' ').toLowerCase().includes(q))
      .map((c) => {
        const group = adGroupMap().get(c.ad_group_id) || {};
        return { ...c,
          effect: changeEffect(index, c.campaign_id, c.change_date),
          campaign_name: c.campaign_name || (campaignMap().get(c.campaign_id) || {}).name || c.campaign_id,
          ad_group_name: c.ad_group_name || group.name || '' };
      })
      .sort((a, b) => String(b.change_ts || b.change_date).localeCompare(String(a.change_ts || a.change_date)));
    return collapseSameChanges(sorted);
  }

  function meta() {
    return {
      campaigns: DATA.campaigns.map((c) => ({
        campaign_id: c.campaign_id, name: c.name, state: c.state, budget: c.budget,
        currency: c.currency || 'USD',
      })),
      // Список рынков нужен интерфейсу: подпись валюты и блок «Другие рынки».
      markets: Array.isArray(DATA.meta.markets) ? DATA.meta.markets : [],
      businessStart: DATA.orders && [DATA.orders.start,DATA.meta.date_min].sort()[1],
      businessEnd: DATA.orders && [DATA.orders.end,DATA.meta.date_max].sort()[0],
      date_min: DATA.meta.date_min,
      date_max: DATA.meta.date_max,
      coverage_days: DATA.meta.coverage_days
        || new Set(DATA.facts.campaign_day.map((r) => r[0])).size,
      changes_min: DATA.meta.changes_min || null,
      history_through: DATA.meta.history_through || null,
      last_run: DATA.runs?.[0] || null,
      counts: DATA.meta.counts,
      targets: DATA.meta.targets,
      negatives: DATA.meta.negatives,
      account: DATA.meta.account,
      accounts: [DATA.meta.account],
    };
  }

  function query(path, params) {
    switch (path) {
      case '/api/meta': return meta();
      case '/api/accounts': return { default: DATA.meta.account.id, accounts: [DATA.meta.account] };
      case '/api/overview': return overview(params);
      case '/api/kdp': return kdpAnalytics(params);
      case '/api/campaigns': return campaignsView(params);
      case '/api/targets': return targetsView(params);
      case '/api/terms': return termsView(params);
      case '/api/gaps': return gapsView(params);
      case '/api/adgroups': return adgroupsView(params);
      case '/api/placements': return placementsView(params);
      case '/api/products': return productsView(params);
      case '/api/changes': return changesView(params);
      case '/api/coverage': return { coverage: DATA.coverage, runs: DATA.runs };
      default: throw new Error('Неизвестный запрос: ' + path);
    }
  }

  function showBusiness(el,start,end) {
    const source={data:DATA,rate:datedRates().at,market};
    const redraw=()=>window.Business.render(el,source,start,end,redraw);
    redraw();
  }
  return { query, meta, showBusiness, royaltyFromProductRows };
});
