const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const src = require('node:fs').readFileSync(require.resolve('../app/static/local.js'), 'utf8');
const day = '2026-01-03', prev = '2026-01-02';
function fixture() {
  const data = {
    meta:{account:{id:'demo', currency:'USD'}, fact_currencies:['USD','AUD'],
      date_min:'2026-01-01', date_max:day, coverage_days:3},
    campaigns:[{campaign_id:'u', state:'ENABLED'}, {campaign_id:'a', currency:'AUD'},
      {campaign_id:'idle', currency:'AUD', state:'PAUSED'}],
    adgroups:[], targets:[], changes:[], facts:{}, coverage:[], runs:[],
    kdp:{currency:'USD', catalog:[{asin:'book', royalty_per_unit:3}],
      days:[{date:day,total_units:2,total_revenue:20,total_royalty:6,units_by_asin:{book:2}}]},
  };
  for (const [id, currency, spend, earlier] of [['u','USD',2,prev],['a','AUD',7,'2026-01-01']]) {
    data.changes.push({campaign_id:id,entity_id:'t',entity_type:'KEYWORD',change_date:day,field:'BID',new_value:id});
    for (const date of [earlier,day]) {
      const dims = {campaign_day:[], adgroup_day:['g'], target_day:['g','t'],
        searchterm_day:['g','t','query','keyword','EXACT'], placement_day:['Top of Search'],
        product_day:['g','ad','book','Amazon']};
      for (const [name, keys] of Object.entries(dims)) {
        (data.facts[name] ??= []).push([date,id,...keys,100,5,spend,1,10,1,currency]);
      }
      data.coverage.push({date,currency,dataset:'campaign_day',status:'OK',rows:1,spend});
    }
  }
  return data;
}
function client(data = fixture()) {
  const window = {};
  vm.runInNewContext(src, {window, URL, fetch:async()=>({json:async()=>data})});
  const api = window.LocalAPI;
  const get = (path, market, extra='') => api.handle(`/api/${path}?start=${day}&end=${day}&market=${market}${extra}`);
  return {get, api, window};
}

test('market filters coverage and previous windows, not narrowed by campaign/status', async () => {
  const {api,get} = client();
  const all = await api.handle('/api/meta');
  assert.deepEqual(Array.from(all.campaigns,c=>c.currency), ['USD','AUD','AUD']);
  for (const [market,spend,before] of [['AUD',7,0],['USD',2,2]]) {
    const o = await get('overview', market);
    assert.equal(o.current.spend, spend);
    assert.equal(o.previous.spend, before);
    assert.equal(o.previous_coverage.days, Number(before>0));
    assert.equal((await get('gaps',market,'&status=ARCHIVED')).previous.days, Number(before>0));
    const coverage = (await get('coverage',market)).coverage;
    assert.equal(coverage.length,2);
    assert.ok(coverage.every(r=>r.currency===market));
    assert.equal((await get('meta',market)).coverage_days,2);
  }
  assert.equal((await get('overview','AUD','&campaigns=u')).current.spend,0);
  assert.equal((await get('campaigns','AUD','&status=PAUSED'))[0].idle,1);
});
test('US KDP and business see US rows only, even after an AU request', async () => {
  const {get,window,api} = client();
  const au = await get('overview','AUD');
  assert.equal(au.royalty_ads,null);
  assert.equal((await get('kdp','AUD')).foreign_market,'AUD');
  assert.equal((await get('products','AUD'))[0].title,null);
  assert.equal((await get('kdp','USD')).tacos,10);
  assert.equal((await get('overview','USD')).royalty_ads.sum,3);
  await get('changes','AUD');
  let snapshot;
  window.Business = {render:(_,source)=>{snapshot=source.data;}};
  api.showBusiness({},day,day);
  for (const rows of Object.values(snapshot.facts)) assert.ok(rows.every(r=>r[1]==='u'));
  assert.ok(snapshot.coverage.every(c=>c.currency==='USD'));
  assert.equal((await api.handle('/api/meta')).campaigns.length,3);
});
test('facts without group and target dictionaries survive, indexes stay market-local', async () => {
  const data = fixture();
  for (const rows of Object.values(data.facts)) {
    // Wrong currency under an otherwise selected campaign ID must not inflate metrics.
    rows.push([...rows[1].slice(0,-1),'AUD']);
  }
  const {get} = client(data);
  for (const [market,id,spend,before] of [['USD','u',2,2],['AUD','a',7,0]]) {
    for (const path of ['targets','adgroups','terms','placements','products','campaigns']) {
      const rows = await get(path,market);
      assert.equal(rows[0]?.campaign_id,id,path);
      assert.equal(rows[0].spend,spend,path);
      if (['targets','terms','campaigns'].includes(path)) assert.equal(rows[0].spend_prev,before,path);
      if (path==='targets') assert.equal(rows[0].last_new,id);
    }
    const changes = await get('changes',market);
    assert.equal(changes.length,1);
    assert.equal(changes[0].campaign_id,id);
  }
});
