const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');

function coverageFor(rows) {
  const dates = [...new Set(rows.map(r=>r[0]))];
  return dates.map(date=>{ const day=rows.filter(r=>r[0]===date); return {dataset:'campaign_day',date,status:'OK',rows:day.length,spend:Math.round(day.reduce((n,r)=>n+(Number(r[4])||0),0)*100)/100}; });
}
function client(kdp, campaignDay = [], coverage = coverageFor(campaignDay), currency = 'USD', productDay = []) {
  const data = {meta:{date_min:'2026-01-01',date_max:'2026-01-03',account:{currency},fact_currencies:[currency]}, campaigns:[{campaign_id:'a',state:'ENABLED'}], facts:{campaign_day:campaignDay,product_day:productDay,target_day:[]}, coverage, kdp};
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'}}, fetch:async()=>({json:async()=>data}), URL, URLSearchParams, Intl, console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  return path => ctx.window.LocalAPI.handle(path.startsWith('/api/') ? path : '/api/kdp?'+path);
}

const ads = [
  ['2026-01-01','a',100,3,10,1,20,1],
  ['2026-01-02','a',100,3,5,1,10,2],
  ['2026-01-03','a',100,3,9,1,12,1],
];
const kdp = {currency:'USD', updated_at:'2026-01-04', catalog:[], days:[
  {date:'2026-01-01',total_units:2,total_revenue:50,total_royalty:8,other_units:0,units_by_asin:{}},
  {date:'2026-01-02',total_units:0,total_revenue:0,total_royalty:0,other_units:0,units_by_asin:{}},
  {date:'2026-01-03',total_units:9,total_revenue:90,total_royalty:18,other_units:1,units_by_asin:{}},
]};

test('полный период: реальные продажи и роялти, TACOS и приблизительная разница единиц', async () => {
  const r = await client(kdp, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.available, true);
  assert.equal(r.total_units.sum, 2);
  assert.equal(r.total_revenue.sum, 50);
  assert.equal(r.total_royalty.sum, 8);
  assert.equal(r.total_royalty.covered, 2);
  assert.equal(r.ads.spend, 15);
  assert.equal(r.tacos, 30);
  assert.equal(r.organic_estimate, -1);
});

test('фильтр кампаний или статуса скрывает аккаунтные суммы, даже неизвестные и пустые ID', async () => {
  for (const filter of ['campaigns=a','campaigns=unknown','campaigns=','status=PAUSED','status=BOGUS']) {
    const r = await client(kdp, ads)('start=2026-01-01&end=2026-01-02&' + filter);
    assert.equal(r.filtered, true, filter);
    assert.equal(r.total_units, undefined, filter);
    assert.equal(r.tacos, undefined, filter);
  }
});

test('дубли дня не создают ложное полное покрытие', async () => {
  const duplicated = {...kdp,days:[kdp.days[0],kdp.days[0]]};
  const r = await client(duplicated, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.total_revenue.covered, 0);
  assert.equal(r.tacos, null);
});

test('неполные данные: отдельное покрытие и нули, никакого TACOS и органики', async () => {
  const partial = {...kdp, days:[{...kdp.days[0],total_revenue:null,total_royalty:0}, {...kdp.days[1],total_royalty:null}]};
  const r = await client(partial, ads.slice(0,1))('start=2026-01-01&end=2026-01-02');
  assert.equal(r.total_revenue.sum, 0);
  assert.equal(r.total_revenue.covered, 1);
  assert.equal(r.total_royalty.sum, 0);
  assert.equal(r.total_royalty.covered, 1);
  assert.equal(r.ads.covered, 1);
  assert.equal(r.tacos, null);
  assert.equal(r.organic_estimate, null);
});

test('пропущенный расход или число рекламных единиц не равны нулю', async () => {
  const broken = ads.slice(0,2).map(r=>r.slice());
  broken[1][4] = null; broken[1][7] = null;
  const r = await client(kdp, broken)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.tacos, null);
  assert.equal(r.organic_estimate, null);
});

function renderPanel(data) {
  const ctx = vm.createContext({window:{},localStorage:{getItem:()=>null},document:{addEventListener(){}},Intl,URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  ctx.fixture = data;
  return vm.runInContext('kdpPanel(fixture)',ctx);
}

test('панель раскрывает частичные суммы, покрытие и предупреждение об атрибуции', async () => {
  const partial = {...kdp,days:[{...kdp.days[0],total_royalty:0}, {...kdp.days[1],total_royalty:null}]};
  const r = await client(partial, ads)('start=2026-01-01&end=2026-01-02');
  const html = renderPanel(r);
  assert.match(html, /Роялти/);
  assert.match(html, /0,00/);
  assert.match(html, /1 из 2/);
  assert.match(html, /неполное|частичн/i);
  assert.match(html, /атрибуц/i);
  assert.match(html, /−1|-1/);
  assert.match(html, /TACOS/);
});

test('панель поясняет отсутствие и ограничение по фильтру', () => {
  assert.match(renderPanel({available:false}), /нет данных/i);
  assert.match(renderPanel({available:true,filtered:true}), /все кампании/i);
});

test('обзор подключает панель из расшифрованного статического payload и учитывает фильтр', async () => {
  const data = {meta:{date_min:'2026-01-01',date_max:'2026-01-03',account:{currency:'USD'},fact_currencies:['USD']}, campaigns:[{campaign_id:'a',name:'test',state:'ENABLED'}], facts:{campaign_day:ads,target_day:[]}, coverage:coverageFor(ads), kdp};
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>data}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01'; state.end='2026-01-02';",ctx);
  const html = await vm.runInContext('views.overview()',ctx);
  assert.match(html, /Продажи KDP и реклама/);
  assert.match(html, /30,0%/);
  vm.runInContext("state.status='PAUSED'",ctx);
  const filtered = await vm.runInContext('views.overview()',ctx);
  // KDP — данные всего аккаунта: фильтр статуса их не скрывает, но и не фильтрует.
  assert.match(filtered, /Роялти всего · KDP/);
  assert.match(filtered, /весь аккаунт/);
});

test('цена из каталога не заменяет выручку: TACOS недоступен', async () => {
  const noRevenue = {...kdp, catalog:[{asin:'TEST',current_price:99,royalty_per_unit:7}], days:kdp.days.map(d=>({...d,total_revenue:null,total_royalty:null}))};
  const r = await client(noRevenue, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.total_revenue.sum, null);
  assert.equal(r.total_royalty.sum, null);
  assert.equal(r.tacos, null);
});

test('нулевая выручка не разрешает деление, нулевые роялти и продажи видны', async () => {
  const r = await client(kdp, ads)('start=2026-01-02&end=2026-01-02');
  assert.equal(r.total_units.sum, 0);
  assert.equal(r.total_revenue.sum, 0);
  assert.equal(r.total_royalty.sum, 0);
  assert.equal(r.tacos, null);
  assert.equal(r.organic_estimate, -2);
});

test('суммы разных валют не смешиваются для TACOS', async () => {
  const r = await client({...kdp,currency:'EUR'}, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.tacos, null);
});

test('цены и ставки роялти доступны по ASIN; количество — только по введённой разбивке', async () => {
  const withBooks = {...kdp,
    catalog:[{asin:'B000000001',author:'Автор',title:'Книга',format:'Paperback',pages:120,current_price:12.99,price_observed_at:'2026-01-04',royalty_per_unit:3.5},
             {asin:'B000000002',author:'Автор',title:'Другая',format:'Hardcover',pages:140,current_price:null,price_observed_at:null,royalty_per_unit:null}],
    days:[{...kdp.days[0],units_by_asin:{B000000001:2,B000000002:0}}, {...kdp.days[1],units_by_asin:{B000000001:1}}]};
  const r=await client(withBooks, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.books.length, 2);
  assert.equal(r.books[0].units.sum, 3);
  assert.equal(r.books[0].units.covered, 2);
  assert.equal(r.books[1].units.sum, 0);
  assert.equal(r.books[1].units.covered, 1);
  const html=renderPanel(r);
  assert.match(html, /B000000001/);
  assert.match(html, /Paperback/);
  assert.match(html, /12,99/);
  assert.match(html, /3,50/);
  assert.match(html, /текущ/i);
  assert.match(html, /не историческ/i);
});

test('названия и идентификаторы книг экранируются перед выводом в HTML', async () => {
  const injected = {...kdp, catalog:[{asin:'B000000001', title:'<img src=x onerror=alert(1)>', author:'<script>evil()</script>', format:'Paperback', current_price:9.99, royalty_per_unit:null}],days:kdp.days};
  const r = await client(injected, ads)('start=2026-01-01&end=2026-01-02');
  const html = renderPanel(r);
  assert.doesNotMatch(html, /<script>evil\(\)<\/script>/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img/);
});

test('ошибка, частичное или отсутствующее покрытие Ads скрывает TACOS и органику', async () => {
  for (const status of ['PARTIAL','ERROR',null]) {
    const coverage = status ? [{dataset:'campaign_day',date:'2026-01-01',status}] : [];
    const r = await client(kdp, ads.slice(0,1), coverage)('start=2026-01-01&end=2026-01-01');
    assert.equal(r.tacos, null, String(status));
    assert.equal(r.organic_estimate, null, String(status));
  }
});

test('расхождение количества строк или расхода с coverage скрывает производные метрики', async () => {
  for (const delta of [{rows:2}, {spend:999}, {}]) {
    const c={...coverageFor(ads.slice(0,1))[0],...delta};
    if (!Object.keys(delta).length) delete c.rows;
    const r=await client(kdp,ads.slice(0,1),[c])('start=2026-01-01&end=2026-01-01');
    assert.equal(r.tacos,null);
    assert.equal(r.organic_estimate,null);
  }
});

test('валюта рекламы должна совпадать с USD KDP', async () => {
  const r = await client(kdp, ads.slice(0,1), coverageFor(ads.slice(0,1)), 'EUR')('start=2026-01-01&end=2026-01-01');
  assert.equal(r.tacos, null);
});

test('смешанные или отсутствующие валюты самих строк Ads скрывают TACOS', async () => {
  for (const currencies of [['USD','EUR'], [], ['EUR']]) {
    const data={meta:{date_min:'2026-01-01',date_max:'2026-01-01',account:{currency:'USD'},fact_currencies:currencies},campaigns:[{campaign_id:'a',state:'ENABLED'}],facts:{campaign_day:ads.slice(0,1),target_day:[]},coverage:coverageFor(ads.slice(0,1)),kdp};
    const ctx=vm.createContext({window:{J_STATIC:{dataUrl:'data.json'}},fetch:async()=>({json:async()=>data}),URL,URLSearchParams,Intl,console});
    vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
    const r=await ctx.window.LocalAPI.handle('/api/kdp?start=2026-01-01&end=2026-01-01');
    assert.equal(r.tacos,null,JSON.stringify(currencies));
  }
});

test('даже OK отмечается как оценка, так как статус Ads не доказывает полноту исходного отчёта', async () => {
  const r=await client(kdp, ads.slice(0,1))('start=2026-01-01&end=2026-01-01');
  const html=renderPanel(r);
  assert.match(html, /общий ACOS[^<]*(оцен|приблиз)/i);
  assert.match(html, /полнот[аы].{0,80}не подтвержд/i);
});

test('оценка роялти считает количество по каждому ASIN умноженное на введённую ставку, отдельно от факта', async () => {
  const fixture={...kdp,catalog:[{asin:'B000000001',royalty_per_unit:3.5}],days:[
    {date:'2026-01-01',total_units:2,total_revenue:null,total_royalty:null,other_units:0,units_by_asin:{B000000001:2}},
    {date:'2026-01-02',total_units:0,total_revenue:null,total_royalty:0,other_units:0,units_by_asin:{}}]};
  const r=await client(fixture,ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.estimated_royalty.sum,7);
  assert.equal(r.estimated_royalty.covered,2);
  assert.equal(r.total_royalty.sum,0);
  assert.equal(r.total_royalty.covered,1);
  const html=renderPanel(r);
  assert.match(html,/оценка роялти/i);
  assert.match(html,/7,00/);
  assert.match(html,/текущ.*ставк/i);
});

test('оценка роялти не подставляет ноль при отсутствии ставки или неполной разбивке', async () => {
  const fixture={...kdp,catalog:[{asin:'B000000001',royalty_per_unit:null}],days:[
    {date:'2026-01-01',total_units:2,total_revenue:null,total_royalty:null,other_units:0,units_by_asin:{B000000001:2}},
    {date:'2026-01-02',total_units:1,total_revenue:null,total_royalty:null,other_units:null,units_by_asin:{}}]};
  const r=await client(fixture,ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.estimated_royalty.sum,null);
  assert.equal(r.estimated_royalty.covered,0);
});

test('режим оценок помечает выручку и роялти как расчёт и не дублирует оценку', async () => {
  const estimated={...kdp,money_basis:'estimate_current_prices'};
  const r=await client(estimated, ads.slice(0,1))('start=2026-01-01&end=2026-01-01');
  assert.equal(r.money_basis,'estimate_current_prices');
  const html=renderPanel(r);
  assert.match(html,/Выручка · расчёт по ценам/);
  assert.match(html,/Роялти · расчёт по ставкам/);
  assert.doesNotMatch(html,/Оценка роялти по ставкам/);
  assert.match(html,/пересчитыва/);
});

test('каталог без единого дня продаж показывает справочник и прочерки без ошибок', async () => {
  const empty={...kdp,days:[],catalog:[{asin:'B000000001',title:'Книга',author:'Автор',format:'Paperback',current_price:9.99,price_observed_at:null,royalty_per_unit:null}]};
  const r=await client(empty,[])('start=2026-01-01&end=2026-01-03');
  assert.equal(r.total_units.sum,null);
  assert.equal(r.tacos,null);
  const html=renderPanel(r);
  assert.match(html,/Книга/);
  assert.match(html,/9,99/);
  assert.match(html,/—/);
});

const ratesKdp = {...kdp, catalog:[{asin:'B000000001',royalty_per_unit:2.5},{asin:'B000000002',royalty_per_unit:5}]};
const productDay = [
  ['2026-01-01','a','g','ad1','B000000001','AMAZON.COM',10,1,4,1,10,2],
  ['2026-01-01','a','g','ad2','B000000002','AMAZON.COM',5,1,2,1,20,1],
  ['2026-01-02','a','g','ad1','B000000001','AMAZON.COM',1,0,0,0,0,0],
];

test('роялти рекламы по кампании: единицы × ставка, неизвестные ставки отдельно', async () => {
  const rows = await client(ratesKdp, ads, coverageFor(ads), 'USD', productDay)('/api/campaigns?start=2026-01-01&end=2026-01-02');
  const a = rows.find((r) => r.campaign_id === 'a');
  assert.equal(a.royalty, 10);
  assert.equal(a.royalty_units, 3);
  assert.equal(a.royalty_units_unknown, 0);
});

test('ASIN получает роялти рекламы, а неизвестная ставка не даёт ноль', async () => {
  const rows = await client(ratesKdp, ads, coverageFor(ads), 'USD', productDay)('/api/products?start=2026-01-01&end=2026-01-02');
  const book = rows.find((r) => r.asin === 'B000000001');
  assert.equal(book.royalty, 5);
  const noRate = await client(ratesKdp, ads, coverageFor(ads), 'USD', [
    ['2026-01-01','a','g','ad1','B999999999','AMAZON.COM',10,1,4,1,10,3],
  ])('/api/products?start=2026-01-01&end=2026-01-01');
  assert.equal(noRate[0].royalty, null);
  assert.equal(noRate[0].royalty_units_unknown, 3);
});

test('обзор отдаёт роялти рекламы и не подменяет его продажами', async () => {
  const d = await client(ratesKdp, ads, coverageFor(ads), 'USD', productDay)('/api/overview?start=2026-01-01&end=2026-01-02');
  assert.equal(d.royalty_ads.sum, 10);
  assert.equal(d.royalty_ads.units, 3);
});

test('без ставок в справочнике колонки роялти не появляются', async () => {
  const rows = await client(kdp, ads, coverageFor(ads), 'USD', productDay)('/api/campaigns?start=2026-01-01&end=2026-01-02');
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'royalty'), false);
});

test('дневная таблица KDP отдаёт рекламу и органику по датам, новые сверху', async () => {
  const r = await client(kdp, ads)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.daily.length, 2);
  assert.equal(r.daily[0].date, '2026-01-02');
  assert.deepEqual([r.daily[0].units, r.daily[0].revenue, r.daily[0].royalty, r.daily[0].ads_spend, r.daily[0].ads_units, r.daily[0].organic], [0, 0, 0, 5, 2, -2]);
  assert.deepEqual([r.daily[1].units, r.daily[1].ads_spend, r.daily[1].organic], [2, 10, 1]);
});

test('роялти по книге за период считается только при известной ставке', async () => {
  const withBook = {...kdp, catalog: [{asin:'B000000001', title:'К', royalty_per_unit: 3.5}, {asin:'B000000002', title:'Б', royalty_per_unit: null}],
    days: [{date:'2026-01-01', total_units:3, total_revenue:null, total_royalty:null, other_units:0, units_by_asin:{B000000001:3, B000000002:1}}]};
  const r = await client(withBook, ads)('start=2026-01-01&end=2026-01-01');
  assert.equal(r.books[0].royalty_estimate, 10.5);
  assert.equal(r.books[1].royalty_estimate, null);
});

const dataFor = (k, product = []) => ({meta:{date_min:'2026-01-01',date_max:'2026-01-03',account:{currency:'USD'},fact_currencies:['USD']}, campaigns:[{campaign_id:'a',name:'test',state:'ENABLED'}], facts:{campaign_day:ads,product_day:product,target_day:[]}, coverage:coverageFor(ads), kdp:k});

test('вкладка KDP показывает роялти за экземпляр, дни и книгу', async () => {
  const fixture = dataFor(kdp);
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01';state.end='2026-01-02';",ctx);
  const html = await vm.runInContext('views.kdp()',ctx);
  assert.match(html, /KDP: продажи и роялти/);
  assert.match(html, /Роялти за 1 шт\./);
  assert.match(html, /По дням/);
  assert.match(html, /2026-01-02/);
});

test('вкладка KDP без внесённых дней объясняет, где их вводить', async () => {
  const empty = {...kdp, days: []};
  const fixture = dataFor(empty);
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01';state.end='2026-01-02';",ctx);
  const html = await vm.runInContext('views.kdp()',ctx);
  assert.match(html, /продаж KDP не внесено/);
  assert.match(html, /Ввод KDP/);
  assert.match(html, /Роялти за 1 шт\./);
});


test('обзор и кампании показывают роялти рекламы, когда есть ставки', async () => {
  const fixture = dataFor(ratesKdp, productDay);
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01';state.end='2026-01-02';",ctx);
  const overview = await vm.runInContext('views.overview()',ctx);
  assert.match(overview, /Роялти всего · KDP/);
  assert.match(overview, /ACOS роялти · всего/);
  assert.match(overview, /ROAS роялти · всего/);
  const campaigns = await vm.runInContext('views.campaigns()',ctx);
  assert.match(campaigns, /Роялти рекл\./);
  assert.match(campaigns, /ACOS роялти/);
});

test('без ставок обзор показывает роялти KDP, но не рекламную часть', async () => {
  const fixture = dataFor(kdp, productDay);
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01';state.end='2026-01-02';",ctx);
  const overview = await vm.runInContext('views.overview()',ctx);
  assert.match(overview, /Роялти всего · KDP/);
  assert.doesNotMatch(overview, /ACOS роялти · реклама/);
  const campaigns = await vm.runInContext('views.campaigns()',ctx);
  assert.doesNotMatch(campaigns, /Роялти рекл\./);
});


test('реклама по дням считается даже при пустых продажах KDP', async () => {
  const r = await client({...ratesKdp, days: []}, ads, coverageFor(ads), 'USD', productDay)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.daily.length, 0);
  assert.equal(r.ads_daily.length, 2);
  assert.deepEqual([r.ads_daily[0].date, r.ads_daily[0].spend, r.ads_daily[0].units, r.ads_daily[0].royalty], ['2026-01-02', 0, 0, 0]);
  assert.deepEqual([r.ads_daily[1].date, r.ads_daily[1].spend, r.ads_daily[1].units, r.ads_daily[1].royalty], ['2026-01-01', 6, 3, 10]);
});


test('органика в роялти = все роялти KDP минус роялти рекламы', async () => {
  const fixture = {...ratesKdp, days: [
    {date:'2026-01-01', total_units:2, total_revenue:50, total_royalty:8, other_units:0, units_by_asin:{}},
    {date:'2026-01-02', total_units:1, total_revenue:10, total_royalty:4, other_units:0, units_by_asin:{}},
  ]};
  const prod = [
    ['2026-01-01','a','g','ad1','B000000001','AMAZON.COM',10,1,4,1,10,1],
    ['2026-01-02','a','g','ad1','B000000001','AMAZON.COM',1,0,0,0,0,1],
  ];
  const r = await client(fixture, ads, coverageFor(ads), 'USD', prod)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.total_royalty.sum, 12);
  assert.equal(r.ads_royalty.sum, 5);
  assert.equal(r.organic_royalty, 7);
  assert.equal(Math.round(r.acos_royalty * 10) / 10, 125);
  assert.equal(Math.round(r.roas_royalty * 100) / 100, 0.8);
});

test('если рекламные дни покрыты не полностью, органика и ACOS роялти не считаются', async () => {
  const fixture = {...ratesKdp, days: [
    {date:'2026-01-01', total_units:2, total_revenue:50, total_royalty:8, other_units:0, units_by_asin:{}},
    {date:'2026-01-02', total_units:1, total_revenue:10, total_royalty:4, other_units:0, units_by_asin:{}},
  ]};
  const prod = [['2026-01-01','a','g','ad1','B000000001','AMAZON.COM',10,1,4,1,10,1]];
  const r = await client(fixture, ads.slice(0,1), coverageFor(ads.slice(0,1)), 'USD', prod)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.ads_royalty.sum, null);
  assert.equal(r.organic_royalty, null);
});

test('отсутствующий KDP не подменяется нулями', async () => {
  const result = await client(undefined)('start=2026-01-01&end=2026-01-01');
  assert.equal(result.available, false);
});

function uiCtx(fixture) {
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  vm.runInContext("state.start='2026-01-01';state.end='2026-01-02';",ctx);
  return ctx;
}

const taxedKdp = {...ratesKdp, settings:{withholding_pct:30, targets:[{scope:'ALL',metric:'target_roas_royalty',value:2.0}]}};

test('прибыль считается после удержания и сверяется с целью', async () => {
  const r = await client(taxedKdp, ads, coverageFor(ads), 'USD', productDay)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.settings.withholding_pct, 30);
  // роялти 8 + 0 = 8 → после удержания 5.6; расход 15 → прибыль -9.4
  assert.equal(r.royalty_after_tax, 5.6);
  assert.equal(r.profit, -9.4);
  assert.equal(r.poas, 0.3733);
  assert.equal(r.target_status, 'bad');
});

test('без заданного удержания прибыль равна роялти минус расход', async () => {
  const r = await client(ratesKdp, ads, coverageFor(ads), 'USD', productDay)('start=2026-01-01&end=2026-01-02');
  assert.equal(r.settings.withholding_pct, null);
  assert.equal(r.profit, -7);
  assert.equal(r.profit_before_withholding, -7);
  assert.equal(r.withholding_amount, null);
  assert.equal(r.cash_after_withholding, null);
});

test('обзор показывает прибыль, POAS и точку безубыточности, когда есть цели', async () => {
  const ctx = uiCtx(dataFor(taxedKdp, productDay));
  const html = await vm.runInContext('views.overview()',ctx);
  assert.match(html, /Прибыль после рекламы/);
  assert.match(html, /POAS роялти/);
  assert.match(html, /Точка безубыточности/);
  assert.match(html, /вне цели/);
});

test('книги и товары: прибыль, светофор и ссылка на карточку Amazon', async () => {
  const ctx = uiCtx(dataFor(taxedKdp, productDay));
  const kdpView = await vm.runInContext('views.kdp()',ctx);
  assert.match(kdpView, /Прибыль/);
  assert.match(kdpView, /https:\/\/www\.amazon\.com\/dp\/B000000001/);
  const products = await vm.runInContext('views.products()',ctx);
  assert.match(products, /https:\/\/www\.amazon\.com\/dp\/B000000001/);
  const campaigns = await vm.runInContext('views.campaigns()',ctx);
  assert.match(campaigns, /Прибыль/);
  assert.match(campaigns, /Цель/);
});

test('вкладка KDP объясняет базу расчёта дня', async () => {
  const withBasis = {...ratesKdp, days:[{date:'2026-01-01',total_units:2,total_revenue:20,total_royalty:8,other_units:0,units_by_asin:{B000000001:2},basis:'breakdown'},
    {date:'2026-01-02',total_units:0,total_revenue:0,total_royalty:0,other_units:0,units_by_asin:{},basis:'sheet'}]};
  const ctx = uiCtx(dataFor(withBasis, productDay));
  const html = await vm.runInContext('views.kdp()',ctx);
  assert.match(html, /цены на дату/);
  assert.match(html, /итог из таблицы/);
});

test('журнал изменений показывает эффект правки за 7 дней до и после', async () => {
  const days = [];
  for (let i = 0; i < 16; i++) {
    const date = new Date(Date.UTC(2025, 11, 25 + i)).toISOString().slice(0, 10);
    days.push([date, 'a', 100, 3, 2, 1, 20, 1]);
  }
  const change = {change_date: '2026-01-02', campaign_id: 'a', entity_type: 'CAMPAIGN', field: 'BID_AMOUNT',
    old_value: '0.50', new_value: '0.80', entity_label: 'тестовая кампания', source: 'AMAZON_HISTORY', change_ts: '2026-01-02T10:00:00'};
  const fixture = {...dataFor(ratesKdp, productDay), facts:{campaign_day:days, product_day:productDay, target_day:[]},
    coverage: coverageFor(days), changes:[change], adgroups: []};
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  const rows = await ctx.window.LocalAPI.handle('/api/changes?start=2025-12-25&end=2026-01-09');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].effect.before.days, 7);
  assert.equal(rows[0].effect.after.days, 7);
  assert.equal(rows[0].effect.before.spend, 14);
  vm.runInContext("state.start='2025-12-25';state.end='2026-01-09';",ctx);
  const html = await vm.runInContext('views.changes()',ctx);
  assert.match(html, /Сравнение · 7 дн\. до/);
  assert.match(html, /не доказательство причинности/);
});

test('эффект не считается, когда окно до или после покрыто не полностью', async () => {
  const fixture = {...dataFor(ratesKdp, productDay), facts:{campaign_day:ads, product_day:productDay, target_day:[]},
    coverage: coverageFor(ads), changes:[{change_date: '2026-01-02', campaign_id: 'a', entity_type: 'CAMPAIGN',
      field: 'STATUS', old_value: 'ENABLED', new_value: 'PAUSED', source: 'AMAZON_HISTORY'}], adgroups: []};
  const ctx = vm.createContext({window:{J_STATIC:{dataUrl:'data.json'},matchMedia:()=>({matches:false})},localStorage:{getItem:()=>null},document:{addEventListener(){}},fetch:async()=>({json:async()=>fixture}),Intl,URLSearchParams,URL,console});
  vm.runInContext(readFileSync(require.resolve('../app/static/local.js'),'utf8'),ctx);
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  const rows = await ctx.window.LocalAPI.handle('/api/changes?start=2026-01-01&end=2026-01-03');
  assert.equal(rows[0].effect, null);
});
