// Chromium + Playwright. Only generated Pages UI is served; all network requests are intercepted.
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {chromium} = require('playwright');
const demoSnapshot = require('./fixtures/demo-snapshot.cjs');
const ready = demoSnapshot().container;
const origin = 'https://cabinet.test';
const assets = new Map([
  ['/static/business.js', ['static/business.js', 'text/javascript']],
  ['/static/books.js', ['static/books.js', 'text/javascript']],
  ['/static/business.css', ['static/business.css', 'text/css']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/static/app.js', ['static/app.js', 'text/javascript']],
  ['/static/local.js', ['static/local.js', 'text/javascript']],
  ['/static/style.css', ['static/style.css', 'text/css']],
  ['/static/favicon.svg', ['static/favicon.svg', 'image/svg+xml']],
]);
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, serveContainer, options = {}) {
  const page = await browser.newPage({viewport:{width:1280, height:800}, ...options});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      if (url.pathname === '/data.enc.json') return serveContainer(route);
      if (assets.has(url.pathname)) {
        const [file, contentType] = assets.get(url.pathname);
        return route.fulfill({body:readFileSync(require.resolve('../docs/' + file)), contentType});
      }
    }
    errors.push('Непредусмотренный запрос: ' + url.pathname);
    return route.abort();
  });
  return page;
}

test('При медленной загрузке виден статус, но не меню, отчёты или активная форма', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const page = await fixture(t, async route => {
    await held;
    await route.fulfill({json:ready});
  });
  const requested = page.waitForRequest(req => new URL(req.url()).pathname === '/data.enc.json');
  try {
    await page.goto(origin, {waitUntil:'domcontentloaded'});
    await requested;
    assert.equal(await page.locator('.shell').isVisible(), false, 'оболочка не должна появляться до входа');
    assert.equal(await page.getByRole('navigation').count(), 0);
    assert.equal(await page.getByRole('button', {name:'Войти'}).count(), 0);
    assert.match(await page.getByRole('status').innerText(), /загруз|загружа/i);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.shell')), false);
  } finally { release(); }
  await page.locator('#gate-password').waitFor();
  assert.equal(await page.locator('.shell').isVisible(), false);
  assert.equal(await page.locator('#gate-password').evaluate(e => e === document.activeElement), true);
});

test('Смена ширины страницы на экране входа не начинает вторую загрузку', async t => {
  const page = await fixture(t, route => route.fulfill({json:ready}));
  await page.addInitScript(() => {
    window.snapshotRequests = 0;
    const fetch = window.fetch.bind(window);
    window.fetch = (url, ...args) => {
      if (String(url).includes('data.enc.json')) window.snapshotRequests++;
      return fetch(url, ...args);
    };
  });
  await page.goto(origin);
  await page.locator('#gate-password').waitFor();
  await page.setViewportSize({width:390, height:844});
  await page.waitForFunction(() => !document.querySelector('#filters-toggle').classList.contains('hidden'));
  assert.equal(await page.evaluate(() => window.snapshotRequests), 1);
  assert.equal(await page.locator('#gate-form').isVisible(), true);
});

for (const [kind, failed] of Object.entries({
  'HTTP 503': {status:503, json:{message:'temporarily unavailable'}},
  'повреждённый JSON': {contentType:'application/json', body:'{'},
  'неполный снимок': {json:{v:1, login:'demo'}},
  'ответ без данных': {contentType:'application/json', body:'null'},
})) {
  test(`Сбой загрузки (${kind}): понятная причина на экране входа и повтор без входа в кабинет`, async t => {
    let requests = 0;
    const page = await fixture(t, route => route.fulfill(++requests === 1 ? failed : {json:ready}));
    await page.goto(origin);
    const retry = page.getByRole('button', {name:'Повторить загрузку'});
    await retry.waitFor();
    assert.match(await page.getByRole('status').innerText(), /не удалось загрузить/i);
    assert.equal(await page.locator('.shell').isVisible(), false);
    assert.equal(await page.locator('#gate-form').isVisible(), false);
    await retry.click();
    await page.locator('#gate-password').waitFor();
    assert.equal(await page.locator('#gate-login').inputValue(), 'demo');
    assert.equal(await page.locator('.shell').isVisible(), false);
    assert.equal(requests, 2);
  });
}

// Permission and capacity errors are not password failures. Leave the dashboard closed.
for (const storage of ['localStorage', 'sessionStorage']) {
  test(`Браузер закрыл ${storage}: вместо пустого экрана подсказка, данные остаются закрыты`, async t => {
    const page = await fixture(t, route => route.fulfill({json:ready}));
    await page.addInitScript(storage => Object.defineProperty(window, storage, {get() {
      throw new DOMException('Site storage disabled by browser settings', 'SecurityError');
    }}), storage);
    await page.goto(origin);
    const retry = page.getByRole('button', {name:'Повторить загрузку'});
    await retry.waitFor();
    assert.match(await page.getByRole('status').innerText(), /хранилищ|сохранять данные/i);
    assert.equal(await page.locator('.shell').isVisible(), false);
    assert.equal(await page.locator('#gate-form').isVisible(), false);
  });
}

test('Недостаточно места для сессии: не показываем ошибку пароля и не засчитываем неудачную попытку', async t => {
  const snap = demoSnapshot();
  const page = await fixture(t, route => route.fulfill({json:snap.container}));
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage) throw new DOMException('Storage is full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
  await page.goto(origin);
  await page.locator('#gate-password').fill(snap.passphrase);
  await page.getByRole('button', {name:'Войти'}).click();
  await page.getByRole('button', {name:'Повторить загрузку'}).waitFor();
  assert.match(await page.getByRole('status').innerText(), /хранилищ|сохранять данные/i);
  assert.equal(await page.locator('.shell').isVisible(), false);
  assert.equal(await page.locator('#gate-password').inputValue(), '');
  assert.equal(await page.evaluate(() => localStorage.getItem('jd_gate_fails:J')), null);
});

async function openedDashboard(t, width, height = 860) {
  const snap = demoSnapshot();
  const page = await fixture(t, route => route.fulfill({json:snap.container}), {viewport:{width,height}});
  await page.goto(origin);
  await page.locator('#gate-password').fill(snap.passphrase);
  await page.getByRole('button', {name:'Войти'}).click();
  await page.locator('#main-chart').waitFor();
  return page;
}

test('Дизайн: в первом блоке расход, рекламные продажи и ACOS; график выше подробностей KDP', async t => {
  const page = await openedDashboard(t, 1440);
  const lead = page.getByRole('region', {name:'Основные показатели рекламы'});
  assert.deepEqual(await lead.locator('.kpi .label').allTextContents(), ['Расход','Продажи по рекламе','ACOS']);
  assert.deepEqual(await lead.locator('.kpi .value').allTextContents(), ['$1,00','$0,00','—']);
  assert.deepEqual(await page.getByRole('region',{name:'Активность рекламы'}).locator('.kpi .label').allTextContents(), ['Заказы','Клики','Показы']);
  assert.ok(await page.locator('#main-chart').evaluate(el => el.getBoundingClientRect().top < document.querySelector('.kdp-panel').getBoundingClientRect().top));
  assert.equal(await page.locator('#nav [aria-current="page"]').getAttribute('data-view'), 'overview');
});

test('Числа графика можно открыть с клавиатуры и сверить с выбранным режимом', async t => {
  const page = await openedDashboard(t, 390);
  const summary = page.locator('#chart-data summary');
  assert.ok(await summary.isVisible());
  await summary.focus(); await page.keyboard.press('Enter');
  const table = page.getByRole('table', {name:'Данные графика'});
  assert.deepEqual(await table.locator('thead th').allTextContents(), ['Дата','Расход, $','Продажи, $']);
  assert.deepEqual(await table.locator('tbody tr').last().locator('td').allTextContents(), ['03.01','1,00','0,00']);
  await page.getByRole('button',{name:'Объём',exact:true}).click();
  await page.waitForFunction(() => document.querySelector('#chart-modes [aria-pressed="true"]')?.dataset.mode === 'volume');
  assert.ok(await table.isVisible(), 'смена режима не закрывает таблицу');
  assert.deepEqual(await table.locator('thead th').allTextContents(), ['Дата','Клики','Показы']);
  assert.deepEqual(await table.locator('tbody tr').last().locator('td').allTextContents(), ['03.01','2','50']);
});

test('Дизайн: мобильное меню занимает одну строку, закрывается по Escape и при выборе', async t => {
  const page = await openedDashboard(t, 360, 640);
  const btn = page.getByRole('button', {name:'Разделы',exact:true});
  assert.ok(await btn.isVisible());
  assert.ok((await page.locator('.side').boundingBox()).height <= 76);
  assert.ok((await btn.boundingBox()).height >= 44);
  assert.equal(await page.locator('#nav').isVisible(), false);
  await btn.focus(); await page.keyboard.press('Enter');
  assert.equal(await btn.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Tab'); await page.keyboard.press('Escape');
  assert.equal(await btn.getAttribute('aria-expanded'), 'false');
  assert.ok(await btn.evaluate(el => el === document.activeElement));
  await btn.click(); await page.locator('#nav [data-view="campaigns"]').click();
  await page.locator('#cmp-search').waitFor();
  assert.equal(await page.locator('#nav').isVisible(), false);
  assert.equal(await page.locator('#nav [aria-current="page"]').getAttribute('data-view'), 'campaigns');
  assert.ok(await page.locator('#view-title').evaluate(el => el === document.activeElement));
  await page.setViewportSize({width:1200,height:760});
  await page.locator('#nav').waitFor();
  assert.equal(await btn.isVisible(),false);
});

test('Дизайн: экран входа помещается на 320px, поля и кнопка подходят для касания', async t => {
  const page = await fixture(t, route => route.fulfill({json:ready}), {viewport:{width:320,height:568}});
  await page.goto(origin);
  await page.locator('#gate-password').waitFor();
  assert.ok(await page.getByRole('heading', {name:'Вход в кабинет'}).isVisible());
  for (const el of ['#gate-login','#gate-password','#gate-btn']) {
    const r = await page.locator(el).boundingBox();
    assert.ok(r.x >= 0 && r.x + r.width <= 320 && r.height >= 44 && r.y + r.height <= 568, el);
  }
});

// Each test has its own isolated browser context and opens only the fixture above.
for (const width of [390, 768, 1440]) {
  test(`Вход, девять разделов, сохранение сессии и выход (${width}px)`, async t => {
    const snapshot = demoSnapshot();
    const page = await fixture(t, route => route.fulfill({json:snapshot.container}), {viewport:{width,height:900}});
    const consoleErrors = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await page.goto(origin);
    await page.locator('#gate-password').fill(snapshot.passphrase);
    await page.getByRole('button', {name:'Войти'}).click();
    const sections = {
      overview:'#main-chart', campaigns:'#cmp-search', targets:'#tgt-search', terms:'#term-search',
      placements:'.placement-kpis', products:'.card-title:text-is("ASIN")', kdp:'.kdp-grid',
      changes:'#chg-search', data:'.cov-grid',
    };
    for (const [view, marker] of Object.entries(sections)) {
      if (width <= 900) await page.getByRole('button',{name:'Разделы',exact:true}).click();
      await page.locator(`#nav [data-view="${view}"]`).click();
      await page.locator('#view').locator(marker).first().waitFor();
      assert.doesNotMatch(await page.locator('#view').innerText(), /Не удалось загрузить|Нет соединения с базой/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, view);
    }
    await page.reload();
    await page.locator('#view .cov-grid').waitFor();
    assert.equal(await page.locator('#gate').isVisible(), false);
    if (width <= 900) await page.getByRole('button',{name:'Разделы',exact:true}).click();
    await page.getByRole('button', {name:'Выйти'}).click();
    await page.locator('#gate-password').waitFor();
    assert.equal(await page.locator('.shell').isVisible(), false);
    assert.deepEqual(consoleErrors, []);
  });
}

