const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
function ui(mobile = true) {
  const ctx = vm.createContext({window:{matchMedia:()=>({matches:mobile})}, localStorage:{getItem:()=>null}, document:{addEventListener(){}}, Intl, URLSearchParams});
  vm.runInContext(readFileSync(require.resolve('../app/static/app.js'),'utf8'),ctx);
  return expr=>vm.runInContext(expr,ctx);
}
test('Все, смешанный выбор и старый сохранённый рынок не теряют Австралию', async () => {
  const run = ui();
  run(`state.meta={campaigns:[{campaign_id:'1',currency:'USD'},{campaign_id:'2',currency:'AUD'}]};
    state.market='USD'; state.view='campaigns';
    api=async path=>path.includes('/gaps') ? {missing:[]} : [new URLSearchParams(path.split('?')[1]).get('market')==='AUD'
      ? {name:'Sydney',campaign_id:'2',impressions:4,clicks:2,spend:3,sales:0,orders:0}
      : {name:'Boston',campaign_id:'1',impressions:8,clicks:3,spend:6,sales:1,orders:1}];`);
  for (const all of [true,false]) {
    run(`state.all=${all};state.selected=new Set(['1','2'])`);
    const html=await run('renderMarkets().then(result=>result.html)');
    assert.match(html,/Sydney/);assert.match(html,/Boston/);
    assert.match(html,/A\$3,00/);assert.match(html,/Показы: 12/);assert.doesNotMatch(html,/\$9,00/);
  }
  run(`state.selected=new Set(['2'])`);
  const au=await run('renderMarkets().then(result=>result.html)');
  assert.match(au,/Sydney/);assert.doesNotMatch(au,/Boston/);
});
