// Раздел «Группы объявлений»: колонки, сводка, «без показов» и запрос с фильтрами.
// Проверяем серверный путь (app.js) — статику сверяем отдельно на живой сборке.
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
  const doc = {
    addEventListener(){}, body:stubEl(),
    querySelector:()=>stubEl(), querySelectorAll:()=>[],
  };
  const ctx = vm.createContext({window:{matchMedia:()=>({matches:false})}, localStorage:{getItem:()=>null},
    sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}}, document:doc, Intl, URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'), ctx);
  const run = expr => vm.runInContext(expr, ctx);
  run(`api = async (path) => { globalThis.lastPath = path; return globalThis.APIDATA; };`);
  run('globalThis.APIDATA = ' + JSON.stringify(appData));
  return run;
}

const GROUPS = [
  { ad_group_id:'g1', campaign_id:'c1', campaign_name:'Blue', name:'Blue group', state:'ENABLED',
    serving_status:'AD_GROUP_STATUS_ENABLED', default_bid:0.3, impressions:1000, clicks:10,
    spend:4.0, orders:2, sales:50.0, units:2, ctr:1.0, cpc:0.4, cvr:20.0, acos:8.0, roas:12.5, idle:0 },
  { ad_group_id:'g2', campaign_id:'c1', campaign_name:'Blue', name:'Blue group 2', state:'PAUSED',
    serving_status:'AD_GROUP_STATUS_PAUSED', default_bid:null, impressions:0, clicks:0,
    spend:0, orders:0, sales:0, units:0, ctr:null, cpc:null, cvr:null, acos:null, roas:null, idle:1 },
];

test('группы: колонки, ставка группы, статус сервинга и счётчик «без показов»', async () => {
  const run = ui(GROUPS);
  run(`state.view='adgroups'; state.start='2026-11-01'; state.end='2026-11-30'; state.all=true;`);
  const html = await run('views.adgroups()');
  assert.match(html, /Группа объявлений/);
  assert.match(html, /Blue group/);
  assert.match(html, /Ставка группы/);
  assert.match(html, /\$0,300/, 'ставка группы в формате ставок');
  assert.match(html, /AD_GROUP_STATUS_ENABLED/, 'статус сервинга виден');
  assert.match(html, /Кампания/);
  assert.match(html, /без показов 1/);
  assert.match(html, /2 групп/, 'подпись с числом групп');
});

test('группы: запрос уходит на /api/adgroups и несёт фильтры периода', async () => {
  const run = ui(GROUPS);
  run(`state.view='adgroups'; state.start='2026-11-01'; state.end='2026-11-30'; state.all=false; state.selected=new Set(['c1']);`);
  await run('views.adgroups()');
  const path = run('globalThis.lastPath');
  assert.match(path, /^\/api\/adgroups\?/);
  assert.match(path, /start=2026-11-01/);
  assert.match(path, /end=2026-11-30/);
  assert.match(path, /campaigns=c1/);
});

test('группы: кампания в строке — кнопка перехода (фильтр по кампании)', async () => {
  const run = ui(GROUPS);
  run(`state.view='adgroups'; state.start='2026-11-01'; state.end='2026-11-30'; state.all=true;`);
  const html = await run('views.adgroups()');
  assert.match(html, /class="drill drill-campaign" data-campaign="c1"/);
});
