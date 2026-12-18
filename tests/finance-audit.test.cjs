const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const source = readFileSync(require.resolve('../app/static/local.js'), 'utf8');
const A = 'B000000001', B = 'B000000002', D1 = '2026-01-01', D2 = '2026-01-02';
const cp = (day, units, spend, sales, id = 'c') => [day, id, 20, 4, spend, 1, sales, units];
const pr = (day, units, spend, sales, asin = A, id = 'c') => [day, id, 'group', 'ad-' + asin, asin, 'AMAZON.COM', 20, 4, spend, 1, sales, units];
function coverage(data) {
  data.coverage = ['campaign_day', 'product_day'].flatMap(dataset => {
    const rows = data.facts[dataset], col = dataset === 'campaign_day' ? 4 : 8;
    return [...new Set(rows.map(r => r[0]))].map(date => {
      const day = rows.filter(r => r[0] === date);
      return {date, dataset, status:'OK', rows:day.length, spend:+day.reduce((sum, r) => sum + (r[col] ?? 0), 0).toFixed(2)};
    });
  });
  return data;
}
function fixture() {
  return coverage({
    meta:{date_min:D1, date_max:D2, account:{currency:'USD'}, fact_currencies:['USD']},
    campaigns:[{campaign_id:'c', name:'Fixture', state:'ENABLED', budget:17}], adgroups:[],
    facts:{campaign_day:[cp(D1,1,3,12),cp(D2,2,5,28)], product_day:[pr(D1,1,3,12),pr(D2,2,5,28)], target_day:[]},
    kdp:{currency:'USD', catalog:[{asin:A, current_price:90, royalty_per_unit:30}],
      baseline_rates:{[A]:{price:10, royalty:2}}, history:[
        {asin:A,kind:'роялти',effective_from:'2026-12-15',value:100},
        {asin:A,kind:'роялти',effective_from:D2,value:4}, {asin:A,kind:'цена',effective_from:D2,value:14},
      ], settings:{withholding_pct:25, targets:[]}, days:[
        {date:D1,total_units:2,other_units:0,units_by_asin:{[A]:2},total_royalty:4,total_revenue:20},
        {date:D2,total_units:3,other_units:0,units_by_asin:{[A]:3},total_royalty:12,total_revenue:42},
      ]},
  });
}
function client(data) {
  const ctx = vm.createContext({window:{J_STATIC:{}}, fetch:async()=>({json:async()=>data}), URL, URLSearchParams});
  vm.runInContext(source, ctx);
  return (endpoint, start = D1, end = D2, filter = '') => ctx.window.LocalAPI.handle(`/api/${endpoint}?start=${start}&end=${end}${filter}`);
}

test('Ads: baseline before the first applicable rate, inclusive dated changes, legacy fallback', async () => {
  const data = fixture(), api = client(data);
  const [product] = await api('products');
  assert.equal(product.royalty, 10, '1 × baseline 2 + 2 × dated 4; never the displayed catalog rate');
  assert.equal((await api('overview', D2, D2)).royalty_ads_previous.sum, 2);
  assert.equal((await api('campaigns'))[0].royalty, 10);
  delete data.kdp.baseline_rates;
  assert.equal((await client(data)('products'))[0].royalty, 38, 'legacy catalog is the estimate before history');
  data.kdp.baseline_rates = {[A]:{royalty:null,price:null}};
  assert.equal((await client(data)('products', D1, D1))[0].royalty, null, 'explicit unknown baseline is not today’s rate');
});

// Exercise the internal contract used by the journal without adding a public API route.
async function rowEstimator(data) {
  const ctx = vm.createContext({window:{J_STATIC:{}}, fetch:async()=>({json:async()=>data}), URL});
  vm.runInContext(source.replace('return { handle, load, showBusiness };', 'return { handle, load, showBusiness, royaltyFromProductRows };'), ctx);
  await ctx.window.LocalAPI.load();
  return ctx.window.LocalAPI.royaltyFromProductRows;
}
test('journal row estimate: a partial amount or empty list is never a total; measured zero is valid', async () => {
  const estimate = await rowEstimator(fixture());
  const unpack = rows => {
    const r = estimate(rows);
    return [r.total, r.royalty, r.royalty_units_unknown, r.royalty_units];
  };
  assert.deepEqual(unpack([pr(D1,2,1,20),pr(D2,1,1,10,B)]), [null,null,1,3]);
  assert.deepEqual(unpack([pr(D1,2,1,20),pr(D2,null,1,10,B)]), [null,null,null,null]);
  assert.deepEqual(unpack([]), [null,null,null,null]);
  assert.deepEqual(unpack([pr(D1,0,1,0,B)]), [0,0,0,0]);
  assert.deepEqual(unpack([pr(D2,2,1,20)]), [8,8,0,2]);
});

const target = (metric, value, scope = 'ALL') => ({scope,metric,value});
test('account P&L, margin and threshold TACOS are before withholding; ad goals do not use organic royalties', async () => {
  const data = fixture();
  data.kdp.settings.targets = [target('target_roas_royalty',1.5), target('min_profit',7)];
  const r = await client(data)('kdp');
  assert.equal(r.profit_before_withholding, 8);
  assert.equal(r.margin_pct, 8 / 62 * 100);
  assert.equal(r.withholding_amount, 4);
  assert.equal(r.cash_after_withholding, 4);
  assert.equal(r.breakeven_tacos, 16 / 62 * 100);
  assert.equal(r.breakeven_acos, undefined);
  assert.equal(r.acos_retail, 20);
  assert.equal(r.ad_roas_royalty, 1.25);
  assert.equal(r.roas_royalty, 2);
  assert.equal(r.target_status, 'bad', '10 / 8 fails the ad target although total royalties / spend = 2');
  data.kdp.settings.targets = [target('min_profit',7)];
  assert.equal((await client(data)('kdp')).target_status, 'ok', 'the minimum is on 8, not cash 4');
});

test('withholding is a scenario: missing is unknown; an explicit zero is usable but not proof of tax', async () => {
  for (const pct of [undefined,null,0,100]) {
    const data = fixture(); data.kdp.settings.withholding_pct = pct;
    const r = await client(data)('kdp');
    assert.equal(r.settings.withholding_pct, pct ?? null);
    assert.equal(r.profit_before_withholding, 8);
    assert.equal(r.withholding_amount, pct == null ? null : 16 * pct / 100);
    assert.equal(r.cash_after_withholding, pct == null ? null : 8 - 16 * pct / 100);
    assert.equal(r.target_status, null, 'no goal was configured');
  }
});
