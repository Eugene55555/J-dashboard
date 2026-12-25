(() => {
'use strict';
const shift = (date, n) => new Date(Date.parse(date) + n*86400000).toISOString().slice(0,10);
const pct = (a,b) => Number.isFinite(a) && b>0 ? 100*a/b : null;
const minus = (a,b) => Number.isFinite(a) && Number.isFinite(b) ? a-b : null;
const sum = (rows,key) => rows.length && rows.every(r=>Number.isFinite(r[key])) ? rows.reduce((a,r)=>a+r[key],0) : null;
function metrics(x) {
  const organic=minus(x.units,x.adsUnits);
  return {...x,organic,share:pct(organic,x.units),net:minus(x.royalty,x.spend),
    tacos:pct(x.spend,x.revenue),acos:pct(x.spend,x.adSales),limit:pct(x.royalty,x.revenue),
    burden:pct(x.spend,x.royalty),adBurden:pct(x.spend,x.adRoyalty),ctr:pct(x.clicks,x.impressions),
    cpc:x.clicks>0?x.spend/x.clicks:null,cvr:pct(x.orders,x.clicks),cpa:x.orders>0?x.spend/x.orders:null,
    roas:x.spend>0?x.adSales/x.spend:null};
}
const adKeys=['impressions','clicks','spend','orders','adSales','adsUnits'];
const keys=[...adKeys,'units','revenue','royalty','refunds','adRoyalty','estimated'];
function total(rows){return metrics(Object.fromEntries(keys.map(k=>[k,sum(rows,k)])))}
function sourceFor(data){
  if(data.orders)return data.orders;
  const days=(data.kdp?.days||[]).filter(r=>r.breakdown_complete && !r.other_units && r.units_by_asin &&
    data.kdp.catalog.every(b=>Number.isSafeInteger(r.units_by_asin[b.asin]) && r.units_by_asin[b.asin]>=0) &&
    Object.values(r.units_by_asin).reduce((a,b)=>a+b,0)===r.total_units)
    .map(r=>({...r,royalties:[]})).sort((a,b)=>a.date.localeCompare(b.date));
  return {days,estimated:true,start:days[0]?.date,end:days.at(-1)?.date,updated_at:data.kdp?.updated_at};
}
function calculate(data,start,end,rate){
  const source=sourceFor(data);
  const {facts,meta,kdp}=data;
  // Валюта проверяется по фактам выбранного окна: строки другого рынка (AU в AUD)
  // не должны отключать денежные расчёты США. Смешение валют внутри окна запрещено.
  const windowFacts=facts.campaign_day.filter(r=>r[0]>=start&&r[0]<=end);
  const hasCurrencyField=windowFacts.some(r=>r.length>8);
  const windowCurrencies=hasCurrencyField?[...new Set(windowFacts.map(r=>String(r[8]||'').toUpperCase()))]:[];
  const safe=meta.account.currency==='USD' && kdp.currency==='USD' &&
    (hasCurrencyField
      ? windowCurrencies.length===1 && windowCurrencies[0]==='USD'
      : (meta.fact_currencies||[]).join()==='USD');
  const catalog=new Map(kdp.catalog.map(b=>[b.asin,b]));
  const names=new Map(data.campaigns.map(c=>[c.campaign_id,c.name]));
  const books=new Map(), daily=[];
  const within=d=>d>=start && d<=end;
  const byDay=(rows,field)=>{
    const map=new Map();for(const r of rows){const d=r[field];if(within(d)){if(!map.has(d))map.set(d,[]);map.get(d).push(r)}}return map;
  };
  const reports=byDay(source.days,'date'),ads=byDay(facts.campaign_day,0),products=byDay(facts.product_day,0);
  const audits=byDay((data.coverage||[]).filter(c=>((c.currency||'USD')).toUpperCase()==='USD'),'date');
  const updates=byDay([...(data.changes||[]).map(c=>({date:c.change_date,label:c.field+' · '+c.campaign_name})),
    ...(kdp.history||[]).map(c=>({date:c.effective_from,label:'Цена / ставка · '+c.asin}))],'date');
  const asins=new Set(catalog.keys());
  for(const rows of products.values())for(const row of rows)asins.add(row[4]);
  for(const rows of reports.values())for(const r of rows){Object.keys(r.units_by_asin).forEach(a=>asins.add(a));r.royalties.forEach(x=>asins.add(x.asin))}
  for(const asin of asins){const c=catalog.get(asin);books.set(asin,{asin,title:c?.title||data.products?.find(p=>p.asin===asin)?.name||asin,author:c?.author||'',format:c?.format||(c?'':'Вне справочника'),price:rate(asin,'price',end),rate:rate(asin,'royalty',end),daily:[],byCampaign:new Map()})}
  for(let date=start;date<=end;date=shift(date,1)){
    const report=reports.get(date)?.length===1?reports.get(date)[0]:null;
    const rows=ads.get(date)||[],items=products.get(date)||[];
    const valid=(dataset,rs,i)=>{
      const a=(audits.get(date)||[]).filter(c=>c.dataset===dataset);
      return safe && a.length===1 && a[0].status==='OK' && a[0].rows===rs.length && rs.length>0 &&
        rs.every(r=>r.slice(i,i+6).length===6 && r.slice(i,i+6).every(Number.isFinite)) &&
        Number.isFinite(a[0].spend) && Math.abs(sum(rs,i+2)-a[0].spend)<.011;
    };
    const adsOK=valid('campaign_day',rows,2);
    const productOK=adsOK && valid('product_day',items,6) && items.every(r=>r[4] && r[5]==='AMAZON.COM') &&
      [8,11].every(i=>Math.abs(sum(items,i)-sum(rows,i-4))<.011);
    const dayBooks=[];
    for(const b of books.values()){
      const {asin}=b, lines=items.filter(x=>x[4]===asin), royalties=report?.royalties.filter(x=>x.asin===asin)||[];
      const x={date,units:report?(report.units_by_asin[asin]??0):null};
      for(const k of ['royalty','revenue','refunds'])x[k]=report && safe?(royalties.length?sum(royalties,k):0):null;
      adKeys.forEach((k,i)=>x[k]=productOK?(lines.length?sum(lines,i+6):0):null);
      const unit=rate(asin,'royalty',date),estimate=n=>n===0?0:n!=null && Number.isFinite(unit)?unit*n:null;
      x.adRoyalty=estimate(x.adsUnits);x.estimated=estimate(x.units);
      if(source.estimated){
        x.refunds=null;
        x.royalty=safe?x.estimated:null;
        const price=rate(asin,'price',date);
        x.revenue=!safe || x.units==null?null:x.units===0?0:Number.isFinite(price)?price*x.units:null;
      }
      b.daily.push(x);dayBooks.push(x);
      if(productOK)for(const r of lines){const id=r[1],c=b.byCampaign.get(id)||{name:names.get(id)||String(id),spend:0,units:0,clicks:0};c.spend+=r[8];c.units+=r[11];c.clicks+=r[7];b.byCampaign.set(id,c)}
    }
    const x=total(dayBooks);adKeys.forEach((k,i)=>x[k]=adsOK?sum(rows,i+2):null);
    daily.push(metrics({...x,date,adsOK,productOK,kdpOK:!!report,events:updates.get(date)||[]}));
  }
  return {...total(daily),start,end,daily,safe,books:Array.from(books.values(),({byCampaign,...b})=>({...b,...total(b.daily),campaigns:daily.every(d=>d.productOK)?[...byCampaign.values()]:[]}))};
}
const fmt=(n,unit='')=>!Number.isFinite(n)?'—':(unit==='$'?'$':'')+n.toLocaleString('ru-RU',{maximumFractionDigits:2,minimumFractionDigits:unit==='$'?2:0})+(unit==='$'?'':unit);
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const short=s=>s.slice(5).split('-').reverse().join('.');
const charts={sales:[['adsUnits','Реклама'],['organic','Органика ≈'],['units','Всего']],
  money:[['spend','Расход'],['royalty','Роялти'],['net','Остаток']],
  efficiency:[['acos','ACOS'],['tacos','TACOS ≈'],['limit','Порог ≈']],share:[['share','Доля органики ≈']]};
function chart(rows,type){
  const series=charts[type],colors=['#64b5ff','#43dfb0','#ffbb68'];
  const suffix=type==='money'?'$':type==='sales'?'':'%';
  const vals=rows.flatMap(d=>series.map(([k])=>d[k])).filter(Number.isFinite);
  if(!vals.length)return '<p>Нет сопоставимых данных за этот период.</p>';
  const hi=Math.max(1,...vals),lo=Math.min(0,...vals),step=Math.max(9,820/rows.length),width=step*rows.length+82;
  const X=i=>61+(i+.5)*step,Y=n=>195-160*(n-lo)/(hi-lo);
  const lines=series.map(([k],j)=>{
    let last=false;
    return rows.map((d,i)=>{const v=d[k];if(!Number.isFinite(v)){last=false;return ''}
      const x=X(i),y=Y(v),color=colors[j];
      if(type==='sales' && j<2){const base=j && d.adsUnits!=null && v>=0?d.adsUnits:0;
        return `<rect x="${x-step*.32}" y="${Math.min(Y(base),Y(base+v))}" width="${step*.64}" height="${Math.abs(Y(base)-Y(base+v))}" rx="1" fill="${v<0?'#ff8080':color}"/>`}
      const segment=last?`<line x1="${X(i-1)}" y1="${Y(rows[i-1][k])}" x2="${x}" y2="${y}" stroke="${color}" stroke-width="2"/>`:'';
      last=true;return segment+`<circle cx="${x}" cy="${y}" r="${rows.length<32?3:1.6}" fill="${color}"/>`;
    }).join('');
  }).join('');
  const grid=[hi,(hi+lo)/2,lo,...(lo<0?[0]:[])].map(v=>`<path d="M61 ${Y(v)} H${width-10}" stroke="var(--line)"/><text x="56" y="${Y(v)+4}" text-anchor="end">${fmt(Math.round(v*10)/10)}</text>`).join('');
  const labels=rows.map((d,i)=>`<g>${d.events.length?`<circle cx="${X(i)}" cy="16" r="3" fill="var(--accent)"/>`:''}${i%Math.ceil(61/step)===0?`<text x="${X(i)}" y="217" text-anchor="middle">${short(d.date)}</text>`:''}<rect tabindex="0" data-point="${i}" x="${X(i)-step/2}" y="6" width="${step}" height="197" fill="transparent"/></g>`).join('');
  return `<div class="bizLegend">${series.map(([,label],i)=>`<span style="color:${colors[i]}">● ${label}</span>`).join('')}<small>Точки сверху — изменения</small></div><div class="bizScroll"><svg viewBox="0 0 ${width} 225" style="min-width:${Math.max(620,width*.77)}px" role="group" aria-label="Динамика по дням">${grid}${lines}${labels}</svg></div><div class="bizHint"></div>`;
}
let mode='summary',plot='sales',stable=false,target=50;
const tabs={summary:'Обзор',books:'Книги',sales:'Реклама и органика',money:'Финансы',diagnostics:'Диагностика',sources:'Источники'};
function render(el,source,start,end,repaint){
  const {rate}=source;
  // «Доходность» сравнивает рекламу с продажами KDP, а KDP ведётся только по
  // Amazon.com в USD. Для другого рынка источник несопоставим — показываем
  // честную заглушку, а не USD-роялти рядом с рекламой в AUD. source.market —
  // значение из ограниченного списка (USD/AUD/…), esc() применён.
  if(source.market && source.market!=='USD'){
    el.innerHTML = '<div class="bizHead"><button aria-pressed="true">Обзор</button></div>'+
      '<p class="bizWarning">Рынок ' + esc(source.market) + ': продажи KDP в кабинете не подключены (KDP ведётся по Amazon.com · USD). '+
      'Рекламные показатели этого рынка — во вкладках «Кампании», «Ключи и цели», «Поисковые термины», «Размещения» и «Товары»; суммы там в валюте рынка.</p>';
    return;
  }
  const data={...source.data,orders:sourceFor(source.data)};
  const estimated=data.orders.estimated;
  const through=[data.orders.end,data.meta.date_max].sort()[0];
  const closed=shift(data.meta.date_max,-14);
  let n=Math.round((Date.parse(end)-Date.parse(start))/86400000)+1;
  if(!Number.isSafeInteger(n)||n<1||n>3660){el.textContent='Выберите корректный диапазон до 10 лет.';return}
  if(stable && end>closed){
    end=closed;start=shift(end,1-n);
    if(start<data.orders.start && end>=data.orders.start) start=data.orders.start;
    n=Math.round((Date.parse(end)-Date.parse(start))/86400000)+1;
  }
  const m=calculate(data,start,end,rate),prev=calculate(data,shift(start,-n),shift(start,-1),rate);

  const card=([k,title,u=''])=>{
    const diff=minus(m[k],prev[k]);
    const trend=diff==null?'':(diff>0?'+':'')+fmt(diff,u==='%'?' п.п.':u);
    const color=k==='net'&&m[k]!=null?(m[k]<0?'bad':'good'):k==='burden'&&m[k]!=null?(m[k]>100?'bad':m[k]<=target?'good':'warn'):'';
    return `<article><small>${title}</small><strong style="${color?'color:var(--'+color+')':''}">${fmt(m[k],u)}</strong>${trend?`<small>${trend}</small>`:''}</article>`;
  };
  const group=(title,items)=>`<h3>${title}</h3><div class="bizCards">${items.map(card).join('')}</div>`;
  const sales=group('Экземпляры · по дате заказа',[['units','Всего KDP'],['adsUnits','Реклама'],['organic','Органика ≈'],['share','Доля органики ≈','%']]);
  const money=group(estimated?'Финансы · оценка по заказам':'Финансы · по дате начисления',[['net','После рекламы','$'],['royalty','Роялти KDP','$'],['spend','Расход Ads','$'],['revenue','Выручка KDP ≈','$']]);
  const ratios=group('Эффективность',[['acos','ACOS рекламы','%'],['tacos','TACOS всего ≈','%'],['burden','Расход / все роялти','%'],['limit','Порог TACOS ≈','%']]);
  const funnel=group('Воронка рекламы',[['impressions','Показы'],['clicks','Клики'],['ctr','CTR','%'],['cpc','CPC','$'],['orders','Заказы Ads'],['cvr','Конверсия','%'],['cpa','Цена заказа','$'],['roas','ROAS','×']]);
  const more=group(estimated?'Расчёт роялти по заказам':'Сверка начислений и оценок',[['adSales','Выручка Ads','$'],['adRoyalty','Роялти Ads ≈','$'],['adBurden','Расход / роялти Ads ≈','%'],['estimated','Роялти по заказам ≈','$'],['refunds','Возвраты, шт.']]);
  const status=['kdpOK','adsOK','productOK'].map((k,i)=>`${['KDP','Ads','По ASIN'][i]} ${m.daily.filter(d=>d[k]).length}/${n}`).join(' · ');
  const missing=m.daily.filter(d=>!d.adsOK||!d.kdpOK||!d.productOK);
  el.innerHTML=`<div class="bizHead">${Object.entries(tabs).map(([v,label])=>`<button data-mode="${v}" aria-pressed="${mode===v}">${label}</button>`).join('')}</div>
  <div class="bizRange"><b>${start} — ${end}</b><label><input type="checkbox" ${stable?'checked':''}/> Без последних 14 дней Ads</label><small>${status}</small></div>
  <small>${prev.net==null?'Нет полного сравнения за':'Сравнение с'} ${prev.start} — ${prev.end} · Amazon.com · USD · Общая дата по ${through}</small>
  ${end>closed?'<p>Свежие продажи и атрибуция рекламы ещё могут измениться.</p>':''}
  ${missing.length||!m.safe?'<p class="bizWarning">Недостаточно данных для части показателей. Пропуски не считаются нулями. Подробности — в источниках.</p>':''}
  ${m.daily.some(x=>x.organic<0)?'<p>В отдельные дни реклама превышает заказы KDP. Отрицательная разница отражает несовпадение дат, а не отрицательные продажи.</p>':''}
  ${estimated?`<p class="bizWarning">KDP по ${data.orders.end} · Ads по ${data.meta.date_max}. Роялти, выручка и остаток — оценка по ценам и ставкам справочника, не начисления Amazon. Возвраты не загружены.</p>`:''}
  <div class="bizBody"></div>`;
  el.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>{mode=b.dataset.mode;plot=mode==='money'?'money':'sales';repaint()});
  el.querySelector('input').onchange=e=>{stable=e.target.checked;repaint()};
  const body=el.querySelector('.bizBody');
  if(['books','diagnostics'].includes(mode)){
    body.innerHTML='<div class="bizBooks"></div>';
    window.renderBusinessBooks(body.firstChild,{...m,mode,target});return;
  }
  const note=`<p>Органика ≈ экземпляры KDP минус экземпляры Ads, не заказы Ads. Даты атрибуции различаются. ${estimated?'Расчёт: экземпляры × ставка роялти или цена на дату заказа.':'Роялти — начисления KDP до налогов. Выручка ≈ средняя цена предложения без налога × чистые экземпляры по строкам отчёта.'} Остаток — за вычетом рекламы. Порог TACOS ≈ роялти / выручка. Оценка роялти Ads — по рекламируемому ASIN и ставкам справочника.</p>`;
  if(mode==='sources'){
    body.innerHTML=`<h3>Источники и настройки</h3><section>Amazon Ads · ${data.meta.date_min} — ${data.meta.date_max} · ${esc(data.runs?.[0]?.finished_at||'—')}<br>KDP · ${esc(data.orders.start)} — ${esc(data.orders.end)} · импорт ${esc(data.orders.updated_at)}<br>Справочник · ${esc(data.kdp.updated_at)}<p>Проверка по дням: ${status}. Сверка строк и затрат не гарантирует полноту исходного отчёта Amazon.</p>
      ${missing.map(d=>`<p>${d.date} · ${[!d.kdpOK?'KDP':'',!d.adsOK?'Ads':'',!d.productOK?'ASIN':''].join(' ')}</p>`).join('')}
      <label>Цель: расход / роялти, % <input type="number" min="1" max="100" value="${target}"></label> · на время сеанса</section>${note}`;
    body.querySelector('input').onchange=e=>{const v=e.target.valueAsNumber;if(v>=1&&v<=100)target=v;e.target.value=target};return;
  }
  const graph=`<section><div class="bizHead">${Object.keys(charts).map((k,i)=>`<button aria-pressed="${plot===k}" data-plot="${k}">${['Книги, шт.','Деньги, $','ACOS и TACOS, %','Доля органики, %'][i]}</button>`).join('')}</div>${chart(m.daily,plot)}</section>`;
  body.innerHTML=(mode==='summary'?money+sales+ratios+graph+funnel:mode==='money'?money+more+ratios+graph:sales+graph+ratios+funnel)+note+
    `<details><summary>По дням · ${n}</summary><div class="bizScroll"><table><thead><tr>${['Дата','Всего','Ads, шт.','Органика ≈','Роялти','Расход','Остаток','ACOS','TACOS ≈','События'].map(l=>`<th>${l}</th>`).join('')}</tr></thead><tbody>${m.daily.slice().reverse().map(d=>`<tr><td>${d.date}</td>${['units','adsUnits','organic','royalty','spend','net','acos','tacos'].map((k,i)=>`<td>${fmt(d[k],i<3?'':i<6?'$':'%')}</td>`).join('')}<td>${d.events.map(e=>esc(e.label)).join('<br>')}</td></tr>`).join('')}</tbody></table></div></details>`;
  body.querySelectorAll('[data-plot]').forEach(b=>b.onclick=()=>{plot=b.dataset.plot;repaint()});
  const hint=i=>{const d=m.daily[i];body.querySelector('.bizHint').textContent=[d.date,...charts[plot].map(([k,l])=>l+': '+fmt(d[k])),...d.events.slice(0,2).map(e=>e.label)].join(' · ')};
  body.querySelectorAll('[data-point]').forEach(b=>b.onfocus=b.onmouseenter=()=>hint(+b.dataset.point));
  if(body.querySelector('.bizHint'))hint(n-1);
}
if(typeof module!=='undefined')module.exports={calculate};
else window.Business={render,sourceFor};
})();