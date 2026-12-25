// Requires Playwright with Chromium installed: node --test tests/campaign-picker.browser.cjs
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {chromium} = require('playwright');

const campaigns = Array.from({length: 60}, (_, i) => ({
  campaign_id: `demo-${i + 1}`, name: i === 0 ? 'Лето <A&B>' : `Демо ${i + 1}`,
  state: 'ENABLED', budget: 1,
}));
const site = readFileSync(require.resolve('../app/static/index.html'),'utf8').match(/class="brand-mark">([DJ])</)[1];
const origin = 'http://dashboard.test';
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

// No server, database, external requests or credentials. Exercise the real boot and render.
async function fixture(t, viewport = {width:1280, height:800}, seed = {}) {
  const page = await browser.newPage({viewport});
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const files = {'/': 'index.html', '/static/app.js': 'app.js', '/static/style.css': 'style.css'};
    if (url.origin === origin && Object.hasOwn(files, url.pathname)) {
      const file = files[url.pathname];
      return route.fulfill({body: readFileSync(require.resolve('../app/static/' + file)),
        contentType: {'index.html':'text/html; charset=utf-8', 'app.js':'text/javascript', 'style.css':'text/css'}[file]});
    }
    if (url.origin === origin && url.pathname === '/static/favicon.svg') return route.fulfill({status:204});
    if (url.origin === origin && url.pathname === '/api/gaps') return route.fulfill({json:{missing:[]}});
    if (url.origin === origin && url.pathname === '/api/meta') {
      return route.fulfill({json: {account: {id:'demo', name:'Demo'}, campaigns, counts:{changes:0}}});
    }
    if (url.origin === origin && url.pathname === '/api/campaigns') {
      const ids = url.searchParams.get('campaigns')?.split(',');
      return route.fulfill({json: campaigns.filter(c => !ids || ids.includes(c.campaign_id))});
    }
    errors.push(`Unexpected request: ${url}`);
    return route.abort();
  });
  await page.addInitScript((seedData) => {
    // Ключ без метки сайта — состояние прежней версии, оно не должно читаться.
    if (seedData.legacy) localStorage.setItem('jd_state', JSON.stringify(seedData.legacy));
    if (!localStorage.getItem('jd_state:' + seedData.site)) {
      localStorage.setItem('jd_state:' + seedData.site, JSON.stringify(seedData.own ?? {view:'campaigns', filtersOpen:true}));
    }
  }, {...seed,site});
  await page.goto(origin);
  await page.locator('#cmp-search').waitFor();
  return page;
}
// Общий код живёт на одном origin с кабинетом Димона, поэтому ключ помечен сайтом (brand-mark).
const prefs = page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), 'jd_state:' + site);

// Кабинеты Жени и Димона живут на одном origin, поэтому состояние одного
// кабинета раньше применялось в другом: чужой id кампании не совпадал ни с чем
// и кабинет показывал нули. Проверяем оба пути — общий ключ и чужой id.
test('состояние другого кабинета и чужой id кампании не дают нулевой отчёт', async t => {
  const foreign = '64361514772856';   // кампания из кабинета Димона
  const page = await fixture(t, {width:1280, height:800}, {
    legacy: {view:'campaigns', filtersOpen:true, all:false, selected:[foreign]},
    own:    {view:'campaigns', filtersOpen:true, all:false, selected:[foreign]},
  });
  assert.equal(await page.locator('#view tbody tr').count(), 60, 'показаны все кампании аккаунта');
  const saved = await prefs(page);
  assert.deepEqual(saved.selected, [], 'чужой id вычищен из состояния');
  assert.equal(saved.all, true, 'пустой фильтр снят — кабинет снова показывает всё');
});

test('Только эта applies a single result immediately and survives reload', async t => {
  const page = await fixture(t);
  await page.locator('#picker-btn').click();
  const only = page.getByRole('button', {name: /^Только эта/}).first();
  assert.equal(await only.isVisible(), true, 'only-this action is visible without scrolling');
  await only.click();
  await page.waitForFunction(() => document.querySelectorAll('#view tbody tr').length === 1);
  assert.match(await page.locator('#view tbody').textContent(), /Лето <A&B>/);
  assert.deepEqual((await prefs(page)).selected, ['demo-1']);
  assert.equal(await page.locator('#picker-panel').isVisible(), false);
  await page.reload();
  await page.locator('#cmp-search').waitFor();
  assert.equal(await page.locator('#picker-label').textContent(), 'Лето <A&B>');
  assert.equal(await page.locator('#view tbody tr').count(), 1);
});

for (const viewport of [{width:1280,height:800}, {width:360,height:640}]) {
  test(`multi-select by name or ID without scrolling to Apply (${viewport.width}px)`, async t => {
    const page = await fixture(t, viewport);
    const trigger = page.locator('#picker-btn');
    const search = page.locator('#picker-search');
    await trigger.click();
    const first = page.getByRole('checkbox', {name:/Лето <A&B>/});
    assert.ok(await first.isEnabled(), 'start a subset directly from All');
    await first.check();
    await search.fill(' DEMO-60 ');
    await page.getByRole('checkbox', {name:/Демо 60/}).check();
    await search.fill('');
    assert.equal((await prefs(page)).all, true, 'draft has not changed the report');
    assert.match(await page.getByRole('status').innerText(), /2 из 60.*Лето <A&B>.*Демо 60/);
    const apply = page.getByRole('button', {name:/Применить/});
    // isVisible()/click() alone can pass for an off-screen button (Playwright auto-scrolls).
    assert.ok(await apply.evaluate(el => {
      const {top,bottom,left,right,width,height} = el.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth &&
        el.contains(document.elementFromPoint(left + width/2, top + height/2));
    }), 'Apply is reachable while the full 60-row list is displayed');
    await apply.click();
    await page.waitForFunction(() => document.querySelectorAll('#view tbody tr').length === 2);
    const names = await page.locator('#view tbody .drill-campaign').allTextContents();
    assert.deepEqual(new Set(names), new Set(['Лето <A&B>', 'Демо 60']));
    assert.match(await trigger.innerText(), /2 из 60.*Лето <A&B>/);
    assert.deepEqual((await prefs(page)).selected, ['demo-1','demo-60']);
  });
}

for (const dismissal of ['Escape', 'outside click']) {
  test(`${dismissal} discards edits to an applied subset`, async t => {
    const page = await fixture(t);
    const trigger = page.locator('#picker-btn');
    const panel = page.locator('#picker-panel');
    const search = page.locator('#picker-search');
    const first = panel.getByRole('checkbox', {name:/Лето <A&B>/});
    const last = panel.getByRole('checkbox', {name:/Демо 60/});
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    await trigger.click();
    await panel.getByRole('button', {name:/^Только эта.*Лето <A&B>/}).click();
    await page.waitForFunction(() => document.querySelectorAll('#view tbody tr').length === 1);
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    const committed = await prefs(page);

    await trigger.click();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(await first.isChecked(), true);
    await search.fill('demo-60');
    await last.check();
    if (dismissal === 'Escape') await page.keyboard.press('Escape');
    else await page.locator('#date-start').click();

    assert.equal(await panel.isVisible(), false);
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator(':focus').getAttribute('id'), dismissal === 'Escape' ? 'picker-btn' : 'date-start');
    assert.deepEqual(await prefs(page), committed);
    assert.equal(await page.locator('#picker-label').textContent(), 'Лето <A&B>');
    assert.deepEqual(await page.locator('#view tbody .drill-campaign').allTextContents(), ['Лето <A&B>']);
    await trigger.click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await first.isChecked(), true);
    assert.equal(await last.isChecked(), false);
  });
}

test('no search matches in a populated picker preserves the draft', async t => {
  const page = await fixture(t);
  const saved = await prefs(page);
  await page.locator('#picker-btn').click();
  const panel = page.locator('#picker-panel');
  const rows = panel.locator('.picker-item:visible');
  const found = page.locator('#picker-found');
  const search = page.locator('#picker-search');
  assert.equal(await rows.count(), campaigns.length);
  assert.equal(await panel.locator('#picker-all').isChecked(), true);
  assert.equal(await rows.locator('input:checked').count(), 0);
  assert.equal(await rows.locator('input:disabled').count(), 0);
  const first = panel.getByRole('checkbox', {name:/Лето <A&B>/});
  await first.check();
  await search.fill('нет такого названия или ID');
  assert.equal(await rows.count(), 0);
  assert.ok(await panel.getByText(/Ничего не найдено/).isVisible());
  assert.ok(await found.isDisabled());
  assert.match(await panel.getByRole('status').innerText(), /Лето <A&B>/);
  await search.fill(' лето ');
  assert.equal(await rows.count(), 1);
  assert.ok(await first.isChecked());
  assert.ok(await found.isEnabled());
  assert.equal(await page.locator('#picker-empty').isVisible(), false);
  assert.deepEqual(await prefs(page), saved);
});

test('found campaigns stay in the draft until Apply; Reset restores all campaigns', async t => {
  const page = await fixture(t);
  const trigger = page.locator('#picker-btn');
  const rows = page.locator('#view tbody .drill-campaign');
  const originalNames = await rows.allTextContents();
  const originalPrefs = await prefs(page);
  await trigger.click();
  await page.locator('#picker-search').fill('demo-60');
  await page.locator('#picker-found').click();
  assert.deepEqual(await prefs(page), originalPrefs);
  assert.deepEqual(await rows.allTextContents(), originalNames);
  assert.equal(await page.locator('#picker-label').textContent(), 'Все кампании');
  await page.locator('#picker-apply').click();
  await page.waitForFunction(() => document.querySelectorAll('#view tbody tr').length === 1);
  assert.deepEqual(await rows.allTextContents(), ['Демо 60']);
  assert.deepEqual((await prefs(page)).selected, ['demo-60']);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  await trigger.click();
  await page.locator('#picker-clear').click();
  await page.waitForFunction(n => document.querySelectorAll('#view tbody .drill-campaign').length === n, originalNames.length);
  assert.deepEqual(await rows.allTextContents(), originalNames);
  assert.equal((await prefs(page)).all, true);
  assert.deepEqual((await prefs(page)).selected, []);
  assert.equal(await page.locator('#picker-label').textContent(), 'Все кампании');
  assert.equal(await trigger.getAttribute('aria-expanded'), String(await page.locator('#picker-panel').isVisible()));
});

test('at 360px the first row and Apply are reachable as soon as the full picker opens', async t => {
  const page = await fixture(t, {width:360, height:640});
  await page.locator('#picker-btn').click();
  const panel = page.locator('#picker-panel');
  for (const control of [panel.getByRole('button', {name:/^Только эта/}).first(), page.locator('#picker-apply')]) {
    const reachable = await control.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
    assert.ok(reachable, `${await control.textContent()} must not require page or list scrolling`);
  }
  assert.ok(await page.locator('#picker-list').evaluate(el => el.scrollHeight > el.clientHeight && el.scrollTop === 0));
  const search = page.locator('#picker-search');
  const top = (await search.boundingBox()).y;
  await search.fill('demo-60');
  assert.equal((await search.boundingBox()).y, top, 'narrowing the list must not move the search field');
});
