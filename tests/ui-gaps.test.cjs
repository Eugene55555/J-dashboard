// Неполные дни в таблицах: предупреждение о пропусках и о неполном сравнении.
// Проверяем серверный путь (app.js): запрос один на период, текст один для всех.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');

const stubEl = () => ({
  innerHTML:'', textContent:'', value:'', checked:false, dataset:{}, style:{},
  classList:{toggle(){},add(){},remove(){},contains:()=>false},
  setAttribute(){}, focus(){}, closest:()=>null,
});

function ui(rows, gaps) {
  const doc = { addEventListener(){}, body:stubEl(), querySelector:()=>stubEl(), querySelectorAll:()=>[] };
  const ctx = vm.createContext({window:{matchMedia:()=>({matches:false})}, localStorage:{getItem:()=>null},
    sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}}, document:doc, Intl, URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'), ctx);
  const run = expr => vm.runInContext(expr, ctx);
  run(`api = async (path) => {
    globalThis.paths = (globalThis.paths || []).concat([path]);
    return path.startsWith('/api/gaps') ? globalThis.GAPS : globalThis.APIDATA;
  };`);
  run('globalThis.APIDATA = ' + JSON.stringify(rows));
  run('globalThis.GAPS = ' + JSON.stringify(gaps));
  return run;
}

const CAMPAIGN = {
  campaign_id:'c1', name:'Blue', state:'ENABLED', budget:5, bid_strategy:'MANUAL',
  impressions:100, clicks:5, ctr:5, spend:1.52, orders:1, sales:9.99, acos:15.2, roas:6.6, cvr:20,
  spend_prev:0.76, spend_diff:0.76, spend_delta:100, orders_prev:0, orders_diff:1, orders_delta:null,
  sales_prev:0, sales_diff:9.99, sales_delta:null, impressions_prev:50, impressions_diff:50,
  impressions_delta:100, clicks_prev:2, clicks_diff:3, clicks_delta:150, acos_prev:null,
  acos_diff:null, prev_has_data:true,
};

const FULL = { start:'2026-12-04', end:'2026-12-10', days:7, expected:7, missing:[],
  previous:{ start:'2026-11-27', end:'2026-12-03', days:7, missing:[] } };

test('полный период: предупреждений нет', async () => {
  const run = ui([CAMPAIGN], FULL);
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.doesNotMatch(html, /class="notice"/, 'нечего предупреждать — молчим');
});

test('пропуск в периоде: раздел говорит, за сколько дней нет данных', async () => {
  const run = ui([CAMPAIGN], { start:'2026-06-20', end:'2026-09-10', days:30, expected:83,
    missing:[['2026-06-28', '2026-08-22']],
    previous:{ start:'2026-03-29', end:'2026-06-19', days:0, missing:[['2026-03-29', '2026-06-19']] } });
  run(`state.view='campaigns'; state.start='2026-06-20'; state.end='2026-09-10';`);
  const html = await run('views.campaigns()');
  assert.match(html, /Нет данных за 56 дней/, 'считаем дни в пропущенном отрезке');
  assert.match(html, /28\.06\.2026—22\.08\.2026/, 'показываем отрезок датами');
  assert.match(html, /Данные есть за 30 дней из 83/, 'второе число: сколько дней всё-таки загружено');
  assert.match(html, /суммы и сравнение считаются только по загруженным дням/);
});

test('неполное прошлое окно: предупреждаем, что дельты могут искажаться', async () => {
  const run = ui([CAMPAIGN], { start:'2026-12-04', end:'2026-12-10', days:7, expected:7, missing:[],
    previous:{ start:'2026-11-27', end:'2026-12-03', days:2, missing:[['2026-11-29', '2026-12-03']] } });
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.match(html, /Сравнение неполное: в прошлом периоде 27\.11\.2026—03\.12\.2026 нет данных за 5 дней/);
  assert.match(html, /Данные есть за 2 дня из 7/);
  assert.match(html, /дельты «к прошлому периоду» могут быть искажены/);
});

test('пустое прошлое окно — это не «неполнота», а отсутствие данных', async () => {
  const run = ui([CAMPAIGN], { start:'2026-12-04', end:'2026-12-10', days:7, expected:7, missing:[],
    previous:{ start:'2026-11-27', end:'2026-12-03', days:0, missing:[['2026-11-27', '2026-12-03']] } });
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  const html = await run('views.campaigns()');
  assert.doesNotMatch(html, /Сравнение неполное/, 'пустое окно не выдаём за неполное сравнение');
});

test('пропуски запрашиваются один раз на период, а не на каждый раздел', async () => {
  const run = ui([CAMPAIGN], FULL);
  run(`state.view='campaigns'; state.start='2026-12-04'; state.end='2026-12-10';`);
  await run('views.campaigns()');
  await run('views.campaigns()');
  const gapsCalls = run('globalThis.paths.filter((p) => p.startsWith("/api/gaps")).length');
  assert.equal(gapsCalls, 1, 'второй рендер берёт кэш');
  assert.match(run('globalThis.paths.find((p) => p.startsWith("/api/gaps"))'), /start=2026-12-04&end=2026-12-10/);
});
