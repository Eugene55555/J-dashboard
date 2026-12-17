// Журнал «Изменений»: порционный рендер, честная подпись, скрытие пустых сравнений,
// новые опции фильтра «Объекты», названия книг в «Товарах». Только app.js, без браузера.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');

const stubEl = () => ({
  innerHTML:'', textContent:'', value:'', checked:false, dataset:{}, style:{},
  classList:{toggle(){},add(){},remove(){},contains:()=>false},
  setAttribute(){}, focus(){}, closest:()=>null,
});

function ui(appData) {
  const doc = { addEventListener(){}, body:stubEl(), querySelector:()=>stubEl(), querySelectorAll:()=>[] };
  const ctx = vm.createContext({window:{matchMedia:()=>({matches:false})}, localStorage:{getItem:()=>null},
    sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}}, document:doc, Intl, URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'), ctx);
  const run = expr => vm.runInContext(expr, ctx);
  run(`api = async (path) => { globalThis.lastPath = path; return globalThis.APIDATA; };`);
  run('globalThis.APIDATA = ' + JSON.stringify(appData));
  return run;
}

const CHANGES = (n) => Array.from({length: n}, (_, i) => ({
  change_id:'c'+i, change_date: i % 2 ? '2026-11-21' : '2026-11-20',
  change_ts:'2026-11-21T08:00:00+00:00', date_precision:'EXACT_TS',
  entity_type: i < 83 ? 'TARGET' : (i < 96 ? 'AD' : 'KEYWORD'),
  entity_id:'e'+i, entity_label:'obj'+i, campaign_id:'c1', campaign_name:'Blue',
  field:'BID_AMOUNT', old_value:'1', new_value:'2', source:'AMAZON_HISTORY',
}));

test('журнал: рендер порциями, поиск и фильтры по всему набору', async () => {
  const rows = CHANGES(450);
  const run = ui(null);
  // Заглушка фильтрует как сервер: параметр entity режет весь набор, не отрисовку.
  run(`api = async (path) => {
    globalThis.lastPath = path;
    const entity = new URLSearchParams(path.split('?')[1] || '').get('entity');
    return globalThis.APIDATA.filter((r) => !entity || r.entity_type === entity);
  };`);
  run('globalThis.APIDATA = ' + JSON.stringify(rows));
  run(`state.view='changes'; state.start='2026-11-01'; state.end='2026-11-30'; state.preset='7';`);
  const html = await run('views.changes()');
  assert.equal((html.match(/class="chg"/g) || []).length, 200, 'первая порция — 200 карточек');
  assert.match(html, /Показано 200 из 450/, 'честная подпись «показано N из M»');
  assert.match(html, /осталось 250/);
  assert.ok(html.includes('id="chg-more"'), 'есть кнопка «показать ещё»');
  // Пилюля с общим числом событий и групповые пилюли считаются по всему набору.
  assert.match(html, /450 (событий|события|событие)/);
  assert.match(html, /<span class="pill">225<\/span>/, 'дневная пилюля по всему дню');

  // «Показать ещё» растит показанную часть от фактической, не от нулевой базы.
  run(`state.changesShown = Math.max(CHANGES_CHUNK, state.changesShown || 0) + CHANGES_CHUNK;`);
  run(`state.meta={history_through:'2026-12-16T22:16:18+00:00'}`);
  const more = await run('views.changes()');
  assert.match(more, /16.12.2026.*14:16.*Лос-Анджелес/);
  assert.equal((more.match(/class="chg"/g) || []).length, 400, 'после кнопки — 400 карточек');
  assert.match(more, /Показано 400 из 450/);

  // Фильтр типа объекта работает по всему набору, а не по показанной части.
  run(`state.changeEntity='TARGET'; state.changesShown = 0;`);
  const filtered = await run('views.changes()');
  assert.match(run('globalThis.lastPath'), /entity=TARGET/);
  assert.equal((filtered.match(/class="chg"/g) || []).length, 83, 'все 83 события таргетов');
  assert.doesNotMatch(filtered, /Показано \d+ из \d+/,
    'когда порция вмещает весь отфильтрованный набор, подпись об усечении не нужна');
  assert.match(filtered, /83 события/);
});

test('журнал: все опции фильтра «Объекты», включая TARGET и AD', async () => {
  const run = ui(CHANGES(5));
  run(`state.view='changes'; state.start='2026-11-01'; state.end='2026-11-30'; state.preset='7';`);
  const html = await run('views.changes()');
  for (const [value, label] of [['AD','объявления'], ['TARGET','таргеты · снимки'],
      ['NEGATIVE_TARGET','минус-таргеты'], ['CAMPAIGN_NEGATIVE_KEYWORD','минус-ключи кампаний'],
      ['CAMPAIGN_NEGATIVE_TARGET','минус-таргеты кампаний']]) {
    assert.ok(html.includes(`value="${value}"`), `опция ${value} есть`);
    assert.ok(html.includes(label), `подпись «${label}» есть`);
  }
});

test('пустое «Сравнение 7д» не рисуется, настоящее — остаётся', async () => {
  const run = ui([]);
  const effect = (before, after) => run(`effectHtml(${'{'}before:{days:7,spend:${before.spend},sales:${before.sales},royalty:${before.royalty},acos:${before.acos},roas_royalty:${before.roas_royalty}},after:{days:7,spend:${after.spend},sales:${after.sales},royalty:${after.royalty},acos:${after.acos},roas_royalty:${after.roas_royalty}}})`);
  const empty = { spend:0, sales:0, royalty:null, acos:null, roas_royalty:null };
  assert.equal(await effect(empty, empty), '', 'обе стороны пустые — блока нет');
  const real = await effect({ spend:1.2, sales:9.99, royalty:null, acos:12, roas_royalty:null },
                            { spend:0.5, sales:0, royalty:null, acos:null, roas_royalty:null });
  assert.match(real, /Сравнение · 7 дн\./, 'настоящее сравнение на месте');
  const half = await effect(empty, { spend:2, sales:0, royalty:null, acos:null, roas_royalty:null });
  assert.match(half, /Сравнение/, 'активная сторона — блок остаётся');
});

test('в «Товарах» показывается название книги, расхождение источников — в подсказке', async () => {
  const run = ui([
    { asin:'B0AAA', product_name:'Имя из отчёта', title:'Название из KDP', spend:1, sales:2,
      impressions:5, clicks:1, orders:1, units:1 },
    { asin:'B0BBB', product_name:'Только отчёт', title:null, spend:0, sales:0,
      impressions:1, clicks:0, orders:0, units:0 },
    { asin:'B0CCC', product_name:null, title:null, spend:0, sales:0,
      impressions:1, clicks:0, orders:0, units:0 },
  ]);
  run(`state.view='products'; state.start='2026-11-01'; state.end='2026-11-30';`);
  const html = await run('views.products()');
  assert.match(html, /Название из KDP/, 'приоритет — KDP-каталог');
  assert.match(html, /title="Имя из отчёта"/, 'расхождение — имя отчёта в подсказке');
  assert.match(html, /Только отчёт/, 'нет KDP — имя из отчёта');
  assert.match(html, /B0AAA/);
  assert.doesNotMatch(html, /Без названия/, 'ASIN без названий остаётся просто ASIN');
});
