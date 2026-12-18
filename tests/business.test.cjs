const test = require('node:test');
const assert = require('node:assert/strict');
const day='2026-12-01';
function fixture(){return {meta:{account:{currency:'USD'},fact_currencies:['USD']},kdp:{currency:'USD',catalog:[{asin:'A',title:'Book'}]},campaigns:[],
 orders:{days:[{date:day,units_by_asin:{A:3},royalties:[{asin:'A',royalty:12,revenue:60,refunds:0,units:3}]}]},
 coverage:['product_day','campaign_day'].map(dataset=>({date:day,dataset,status:'OK',rows:1,spend:6})),
 facts:{product_day:[[day,'c','g','a','A','AMAZON.COM',40,4,6,1,40,2]],campaign_day:[[day,'c',40,4,6,1,40,2]]}}}
function calc(d){return require('../app/static/business.js').calculate(d,day,day,(_,kind)=>kind==='price'?20:4)}
test('units not orders; actual royalty and two denominators',()=>{
 const m=calc(fixture());assert.equal(m.organic,1);assert.equal(m.acos,15);assert.equal(m.tacos,10);assert.equal(m.net,6);assert.equal(m.adRoyalty,8);assert.equal(m.books[0].adsUnits,2);
});
test('no false zero on missing coverage or KDP',()=>{let d=fixture();d.coverage=[];assert.equal(calc(d).net,null);d=fixture();d.orders.days=[];assert.equal(calc(d).organic,null);assert.equal(calc(d).tacos,null)});
test('coverage mismatch suppresses product attribution but not valid account metrics',()=>{
 const d=fixture();d.facts.product_day[0][11]=1;
 const m=calc(d);assert.equal(m.books[0].adsUnits,null);assert.equal(m.adRoyalty,null);assert.equal(m.acos,15);
});
test('no division by zero, no currency mixing',()=>{
 const d=fixture();d.orders.days[0].royalties=[];assert.equal(calc(d).burden,null);
 d.meta.fact_currencies=['USD','GBP'];assert.equal(calc(d).net,null);
});
test('missing ASIN attribution cannot become zero earned royalties',()=>{
 const d=fixture();d.facts.product_day[0][4]='';assert.equal(calc(d).adRoyalty,null);
});
test('null audit spend does not establish zero spend',()=>{
 const d=fixture();d.coverage[1].spend=null;d.facts.campaign_day[0][4]=0;assert.equal(calc(d).spend,null);
});
test('sheet-only: dated rates, no invented refunds or incomplete days',()=>{
 const d=fixture();delete d.orders;
 d.kdp.days=[{date:day,breakdown_complete:true,total_units:3,units_by_asin:{A:3}}];
 const m=calc(d);assert.equal(m.royalty,12);assert.equal(m.revenue,60);assert.equal(m.refunds,null);assert.equal(m.organic,1);
 d.kdp.days[0].breakdown_complete=false;assert.equal(calc(d).net,null);
});
test('negative attribution differences remain signed',()=>{let d=fixture();d.orders.days[0].units_by_asin.A=1;assert.equal(calc(d).organic,-1)});