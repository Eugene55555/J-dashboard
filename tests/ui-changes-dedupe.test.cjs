// Журнал: одно событие — одна карточка. Проверяем и статический движок (local.js),
// и подпись источника в вёрстке (app.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');

const stubEl = () => ({
  innerHTML:'', textContent:'', value:'', checked:false, dataset:{}, style:{},
  classList:{toggle(){},add(){},remove(){},contains:()=>false},
  setAttribute(){}, focus(){}, closest:()=>null,
});

const change = (over) => Object.assign({
  change_id:'c1', change_date:'2026-12-09', change_ts:'2026-12-09T16:11:56.858+00:00',
  date_precision:'EXACT_TS', entity_type:'CAMPAIGN', entity_id:'1', entity_label:'Кампания',
  campaign_id:'1', field:'PLACEMENT_TOP', old_value:'95', new_value:'100', source:'AMAZON_HISTORY',
}, over || {});

function staticHandle(changes) {
  const DATA = {
    meta:{date_min:'2026-06-01', date_max:'2026-12-10', counts:{}, targets:{}, negatives:{},
      account:{id:'probe', label:'Probe', currency:'USD'}},
    campaigns:[{campaign_id:'1', name:'Кампания', state:'ENABLED', budget:5}],
    adgroups:[], targets:[], products:[], coverage:[], runs:[], kdp:null,
    facts:{campaign_day:[], adgroup_day:[], target_day:[], searchterm_day:[], placement_day:[], product_day:[]},
    changes,
  };
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'}},
    fetch:async () => ({json:async () => DATA}), Intl, URLSearchParams, URL, console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'), ctx);
  return (p) => vm.runInContext(`window.LocalAPI.handle(${JSON.stringify(p)})`, ctx);
}

function appUi() {
  const doc = { addEventListener(){}, body:stubEl(), querySelector:()=>stubEl(), querySelectorAll:()=>[] };
  const ctx = vm.createContext({window:{matchMedia:()=>({matches:false})}, localStorage:{getItem:()=>null},
    sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}}, document:doc, Intl, URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'), ctx);
  return (expr) => vm.runInContext(expr, ctx);
}

test('статика: снимок и история об одном событии — одна строка', async () => {
  const handle = staticHandle([
    change({change_id:'s', source:'SNAPSHOT_DIFF', date_precision:'ENTITY_TS',
            change_ts:'2026-12-09T16:11:56.736+00:00'}),
    change({change_id:'h'}),
  ]);
  const rows = await handle('/api/changes?start=2026-12-01&end=2026-12-10');
  assert.equal(rows.length, 1, 'событие не двоится');
  assert.deepEqual([...rows[0].sources].sort(), ['AMAZON_HISTORY', 'SNAPSHOT_DIFF']);
  assert.equal(rows[0].same_count, 2);
  assert.equal(rows[0].date_precision, 'EXACT_TS', 'остаётся запись с точной меткой времени');
});

test('статика: настоящие повторы через часы не склеиваются', async () => {
  const handle = staticHandle([
    change({change_id:'a', field:'IN_BUDGET', old_value:'true', new_value:'false',
            change_ts:'2026-10-01T19:39:38.937+00:00', change_date:'2026-10-01'}),
    change({change_id:'b', field:'IN_BUDGET', old_value:'true', new_value:'false',
            change_ts:'2026-10-01T02:31:57.181+00:00', change_date:'2026-10-01'}),
  ]);
  const rows = await handle('/api/changes?start=2026-10-01&end=2026-10-01');
  assert.equal(rows.length, 2, 'два события остаются двумя');
});

test('статика: чужие события не склеиваются между собой', async () => {
  const handle = staticHandle([
    change({change_id:'a'}), change({change_id:'b', entity_id:'2'}),
    change({change_id:'c', field:'PLACEMENT_REST_OF_SEARCH'}),
  ]);
  const rows = await handle('/api/changes?start=2026-12-01&end=2026-12-10');
  assert.equal(rows.length, 3);
});

test('вёрстка: подпись источника рассказывает про две записи', () => {
  const run = appUi();
  assert.equal(run('sourceText({source:"AMAZON_HISTORY"})'), 'Amazon');
  assert.equal(run('sourceText({source:"AMAZON_HISTORY", sources:["AMAZON_HISTORY","SNAPSHOT_DIFF"], same_count:2})'),
    'Amazon + снимок · записей 2');
  assert.equal(run('sourceText({sources:["SNAPSHOT_DIFF"], same_count:1})'), 'снимок');
  assert.equal(run('sourceText({})'), '', 'пустой источник не рисуем');
});
