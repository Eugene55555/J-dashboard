// Дельты к прошлому периоду: строки изменения, окно сравнения и честные прочерки.
// Проверяем серверный путь (app.js); статику сверяем отдельно на живой сборке.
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

const CAMPAIGN = (over) => Object.assign({
  campaign_id:'c1', name:'Blue', state:'ENABLED', budget:5, bid_strategy:'MANUAL',
  impressions:100, clicks:5, ctr:5, spend:1.52, orders:1, sales:9.99, acos:15.2, roas:6.6, cvr:20,
  spend_prev:0.31, spend_diff:1.21, spend_delta:390.3,
  orders_prev:0, orders_diff:1, orders_delta:null,
  sales_prev:0, sales_diff:9.99, sales_delta:null,
  impressions_prev:40, impressions_diff:60, impressions_delta:150,
  clicks_prev:2, clicks_diff:3, clicks_delta:150,
  acos_prev:null, acos_diff:null, prev_has_data:true,
}, over || {});

test('кампании: рост расхода показан нейтрально, рост заказов — зелёным', async () => {
  const run = ui([CAMPAIGN()]);
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.match(html, /class="dl " title="прошлый период: \$0,31 → \$1,52">↑ 390,3%/, 'расход: стрелка, процент и подсказка');
  assert.match(html, /class="dl up" title="прошлый период: 0 → 1">↑ 1</, 'рост заказов без процента от нуля');
  assert.match(html, /Δ к 27\.11–03\.12/, 'подпись окна сравнения');
});

test('кампании: без прошлых данных дельты не рисуются, но цифры на месте', async () => {
  const run = ui([CAMPAIGN({ spend_prev:0, spend_diff:0, spend_delta:null, orders_prev:0, orders_diff:0,
    orders_delta:null, sales_prev:0, sales_diff:0, sales_delta:null, impressions_prev:0, impressions_diff:0,
    impressions_delta:null, clicks_prev:0, clicks_diff:0, clicks_delta:null, prev_has_data:false })]);
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.doesNotMatch(html, /class="dl/, 'пустая дельта — ни стрелки, ни нуля');
  assert.match(html, /\$1,52/, 'само значение остаётся');
});

test('кампании: падение продаж окрашено предупреждением, а рост ACOS — как плохой', async () => {
  const run = ui([CAMPAIGN({ sales_prev:20, sales_diff:-10, sales_delta:-50,
    acos_prev:10, acos_diff:5.2, acos_delta:52 })]);
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.match(html, /class="dl down"[^>]*>↓ 50,0%/, 'продажи упали — предупреждающий цвет');
  assert.match(html, /class="dl down"[^>]*>↑ 52,0%/, 'рост ACOS — тоже предупреждение');
});

test('цели и термины: дельты и подпись окна есть в обоих разделах', async () => {
  const target = { target_id:'t1', campaign_id:'c1', ad_group_id:'g1', kind:'KEYWORD', targeting:'крем',
    match_type:'EXACT', state:'ENABLED', bid:0.3, effective_bid:0.3, is_negative:0, created_at:'2026-10-01',
    last_date:null, last_ts:null, last_field:null, last_old:null, last_new:null, last_precision:null,
    last_source:null, impressions:10, clicks:1, spend:0.5, orders:1, sales:9.99, acos:5, cvr:100, idle:0,
    spend_prev:1.0, spend_diff:-0.5, spend_delta:-50, orders_prev:0, orders_diff:1, orders_delta:null,
    sales_prev:0, sales_diff:9.99, sales_delta:null, impressions_prev:10, impressions_diff:0,
    impressions_delta:0, clicks_prev:1, clicks_diff:0, clicks_delta:0, acos_prev:null, acos_diff:null,
    prev_has_data:true };
  const run = ui([target]);
  run(`state.view='targets'; state.start='2026-12-04'; state.end='2026-12-10'; state.targetKind='positive';`);
  const targets = await run('views.targets()');
  assert.match(targets, /class="dl " title="прошлый период: \$1,00 → \$0,50">↓ 50,0%/, 'цель: падение расхода — стрелка вниз');
  assert.match(targets, /Δ к 27\.11–03\.12/);

  const run2 = ui([{ search_term:'крем', campaign_id:'c1', campaign_name:'Blue', match_type:'EXACT',
    impressions:10, clicks:1, ctr:10, spend:2, orders:1, sales:9.99, acos:20, cvr:100,
    spend_prev:0, spend_diff:2, spend_delta:null, orders_prev:0, orders_diff:1, orders_delta:null,
    sales_prev:0, sales_diff:9.99, sales_delta:null, impressions_prev:0, impressions_diff:10,
    impressions_delta:null, clicks_prev:0, clicks_diff:1, clicks_delta:null, acos_prev:null,
    acos_diff:null, prev_has_data:false }]);
  run2(`state.view='terms'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const terms = await run2('views.terms()');
  assert.match(terms, /class="dl " title="прошлый период: \$0,00 → \$2,00">↑ \$2,00/, 'термин: новое без процента, но с абсолютом');
  assert.match(terms, /Δ к 27\.11–03\.12/);
});
