(() => {
  'use strict';
  const css = `
  .db-books{min-width:0;max-width:100%;font-size:13px;line-height:1.45;font-variant-numeric:tabular-nums}
  .db-books .bb-tools{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin:10px 0}
  .db-books input[type=search],.db-books select,.db-books .bb-action{background:var(--bg-soft);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px 11px;font:inherit;max-width:100%}
  .db-books input[type=search]{width:260px}
  .db-books input{accent-color:var(--accent);vertical-align:middle}
  .db-books button{border:0;background:none;cursor:pointer;padding:0;text-align:inherit;font-weight:600}
  .db-books button:hover,.db-books [aria-sort] button,.db-books .bb-action[aria-pressed=true]{color:var(--accent)}
  .db-books :focus-visible{outline:2px solid var(--focus);outline-offset:2px}
  .db-books .bb-scroll{overflow:auto;max-height:65vh;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel)}
  .db-books th{cursor:default;background:var(--bg-soft)}
  .db-books th button{text-transform:inherit;letter-spacing:inherit}
  .db-books td{border-color:var(--line-soft)}
  .db-books [data-book]{cursor:pointer}
  .db-books [data-book]:hover td{background:var(--panel-2)}
  .db-books .bb-name{width:clamp(170px,23vw,320px);overflow-wrap:anywhere;white-space:normal;text-align:left}
  .db-books .bb-name button{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;color:var(--accent-2)}
  .db-books small,.db-books .bb-note{display:block;color:var(--dim);font-size:12px;overflow-wrap:anywhere}
  .db-books .bb-note{margin:10px 0}
  .db-books .bb-bad{color:var(--bad)}.db-books .bb-good{color:var(--good)}.db-books .bb-warn{color:var(--warn)}
  .db-books .bb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(126px,100%),1fr));gap:8px;margin:12px 0}
  .db-books .bb-grid>div{background:var(--panel);padding:10px;border:1px solid var(--line-soft);border-radius:9px;overflow-wrap:anywhere}
  .db-books .bb-grid strong{font-size:16px}
  .db-books dialog{width:min(930px,96vw);max-width:96vw;max-height:92dvh;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:14px;padding:0 16px 16px;box-shadow:var(--shadow);overflow-wrap:anywhere}
  .db-books dialog::backdrop{background:#050a10b8}
  .db-books .bb-head{display:flex;align-items:center;justify-content:space-between;gap:15px;position:sticky;top:0;z-index:3;background:var(--bg);padding:12px 0;border-bottom:1px solid var(--line)}
  .db-books .bb-head strong{font-size:17px;max-height:20vh;overflow:auto}
  .db-books dialog .bb-scroll{max-height:32vh}
  .db-books h4{margin:16px 0 6px;font-size:14px}
  .db-books .bb-bar{display:inline-block;width:52px;margin-right:8px;height:5px;border-radius:4px;background:var(--line);vertical-align:middle;overflow:hidden}
  .db-books .bb-bar i{display:block;height:100%;background:var(--blue)}
  `;
  const num = Number.isFinite;
  const list = a => Array.isArray(a) ? a.filter(Boolean) : [];
  // В HTML вставляем только экранированный текст модели и отформатированные числа.
  const esc = v => String(v ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const decimal = new Intl.NumberFormat('ru-RU', {minimumFractionDigits:2, maximumFractionDigits:2});
  const integer = new Intl.NumberFormat('ru-RU');
  const fmt = v => num(v) ? integer.format(v) : '—';
  const usd = v => num(v) ? '$' + decimal.format(v) : '—';
  const pct = v => num(v) ? fmt(+v.toFixed(2)) + '%' : '—';
  const ratio = (a,b,k=100) => num(a) && num(b) && b>0 ? a/b*k : null;
  const diff = (a,b) => num(a) && num(b) ? a-b : null;
  const tone = n => n<0 ? 'bb-bad' : n>0 ? 'bb-good' : '';
  const normalize = s => String(s ?? '').trim().replace(/\s+/g,' ').toLowerCase();
  const fields = ['units','adsUnits','spend','royalty','revenue','refunds','clicks','impressions','orders','adSales','adRoyalty'];
  // Не смешиваем известные расходы с неполным знаменателем и наоборот.
  function aggregate(parts) {
    const row = {parts, title:parts[0].title || parts[0].asin || 'Без названия'};
    for (const key of fields) row[key] = parts.every(b => num(b[key])) ? parts.reduce((s,b)=>s+b[key],0) : null;
    return Object.assign(row, {acos:ratio(row.spend,row.adSales),tacos:ratio(row.spend,row.revenue),limit:ratio(row.royalty,row.revenue),organicPct:ratio(diff(row.units,row.adsUnits),row.units),net:diff(row.royalty,row.spend), share:ratio(row.spend,row.royalty), gap:diff(row.units,row.adsUnits)});
  }
  function group(books) {
    const map = new Map();
    for (const b of books) {
      const key = normalize(b.title) ? normalize(b.author)+'|'+normalize(b.title) : b;
      if (!map.has(key)) map.set(key,[]);
      map.get(key).push(b);
    }
    return Array.from(map.values(),aggregate);
  }
  const signals = {
    compensated:['Органика компенсирует ≈','warn','Оценка рекламных роялти ниже расхода, но суммарные роялти его покрывают. Проверьте период.'],
    organic:['Сильная органика ≈','good','От 10 экземпляров, не менее половины не отнесены к Ads.'],
    scale:['Есть запас для теста','good','Не менее 10 экземпляров Ads и расход ниже цели по всем роялти. Проверьте ставки и атрибуцию перед изменением.'],
    free:['Без затрат Ads','','Продажи при нулевом расходе за период.'],
    loss:['Расход выше роялти','bad','Проверьте роялти и кампании с наибольшим расходом.'],
    high:['Выше цели','warn','Сопоставьте долю расхода с целью за более длинный период.'],
    noAds:['Расход без продаж Ads','warn','Проверьте клики и задержку атрибуции Ads.'],
    mismatch:['Ads больше KDP','warn','Сверьте даты и рекламируемый ASIN. Это не отрицательные органические продажи.'],
    missing:['Не хватает данных','warn','Нет части данных KDP или Ads. Пропуски не равны нулю.'],
    ok:['В пределах цели','good','Доля рекламных расходов не превышает цель.'],
    neutral:['Без оценки','','Для расчёта нужны положительные роялти и заданная цель.']
  };
  function diagnose(r,target) {
    const codes=[];
    if (r.spend>0 && r.net<0) codes.push('loss');
    if (num(r.share) && num(target) && r.share>target+1e-9) codes.push('high');
    if (r.spend>0 && r.adsUnits===0) codes.push('noAds');
    if (r.gap<0) codes.push('mismatch');
    if (r.spend===0 && r.units>0) codes.push('free');
    if (r.net>0 && num(r.adRoyalty) && r.spend>r.adRoyalty) codes.push('compensated');
    if (r.units>=10 && r.organicPct>=50) codes.push('organic');
    if (r.adsUnits>=10 && r.spend>0 && r.adRoyalty>r.spend && num(r.share) && r.share<target && r.gap>=0 && num(r.gap)) codes.push('scale');
    if (![r.royalty,r.spend,r.units,r.adsUnits].every(num)) codes.push('missing');
    return codes.length ? codes : [num(r.share) && num(target) ? 'ok' : 'neutral'];
  }
  function signal(code,detail=false) {
    const [label,color,hint]=signals[code];
    return `<div class="bb-${color}" title="${hint}">${label}${detail ? `<small>${hint}</small>` : ''}</div>`;
  }
  const grid = cells => `<div class="bb-grid">${cells.map(([label,value,color=''])=>`<div><small>${label}</small><strong class="${color}">${value}</strong></div>`).join('')}</div>`;
  const metrics = r => [['KDP, шт.',fmt(r.units)],['Ads, шт.',fmt(r.adsUnits)],['Разница ≈, шт.',fmt(r.gap)],['Роялти',usd(r.royalty)],['Расход',usd(r.spend)],['После рекламы',usd(r.net),tone(r.net)],['Расход / роялти',pct(r.share)],['ACOS',pct(r.acos)],['TACOS ≈',pct(r.tacos)],['Порог TACOS ≈',pct(r.limit)],['Доля органики ≈',pct(r.organicPct)]];
  const note = `<div class="bb-note">KDP — экземпляры по дате заказа, выручка и роялти — по выбранному источнику (для таблицы это оценка). Ads — по рекламируемому ASIN. Разница KDP − Ads приблизительна, это не точная органика. После рекламы = роялти − расход. Прочерк — нет данных или расчёт невозможен.</div>`;
  function detailTable(title,headers,rows) {
    return `<h4>${title}</h4>` + (rows.length ? `<div class="bb-scroll"><table><thead><tr>${headers.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(c=>`<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<small>Нет данных за период</small>');
  }
  function breakdown(b) {
    const days=list(b.daily).sort((a,b)=>String(b.date).localeCompare(String(a.date)));
    const max=days.reduce((m,d)=>num(d.units)?Math.max(m,d.units):m,1);
    const campaigns=list(b.campaigns).sort((a,b)=>(b.spend??-Infinity)-(a.spend??-Infinity));
    return grid([['Цена',usd(b.price)],['Роялти за шт.',usd(b.rate)],['Выручка',usd(b.revenue)],['Возвраты',fmt(b.refunds)],['Продажи Ads',usd(b.adSales)],['Роялти Ads ≈',usd(b.adRoyalty)],['Показы',fmt(b.impressions)],['Клики',fmt(b.clicks)],['Заказы Ads',fmt(b.orders)],['CTR',pct(ratio(b.clicks,b.impressions))],['CPC',usd(ratio(b.spend,b.clicks,1))],['Конверсия',pct(ratio(b.orders,b.clicks))],['ACoS',pct(ratio(b.spend,b.adSales))],['ROAS',fmt(ratio(b.adSales,b.spend,1))]]) +
      detailTable('Кампании',['Кампания','Расход','Клики','Ads, шт.','CPC'],campaigns.map(c=>[`<div class="bb-name">${esc(c.name)}</div>`,usd(c.spend),fmt(c.clicks),fmt(c.units),usd(ratio(c.spend,c.clicks,1))])) +
      detailTable('По дням',['Дата','KDP, шт.','Ads, шт.','Разница ≈','Роялти','Расход','После рекламы'],days.map(d=>[esc(d.date), (num(d.units)?`<span class="bb-bar"><i style="width:${Math.max(0,d.units/max*100)}%"></i></span>`:'')+fmt(d.units),fmt(d.adsUnits),fmt(diff(d.units,d.adsUnits)),usd(d.royalty),usd(d.spend),usd(diff(d.royalty,d.spend))]));
  }
  window.renderBusinessBooks = function(element, model) {
    const books=list(model.books), diagnostics=model.mode==='diagnostics', target=model.target;
    const period=[model.start,model.end].filter(Boolean).map(esc).join(' — ');
    const root=document.createElement('section');
    root.className='db-books';
    element.replaceChildren(root);
    root.innerHTML=`<style>${css}</style><div class="bb-tools">
      <input type="search" placeholder="Название, ASIN или формат" aria-label="Поиск книг" autocomplete="off">
      <label><input type="checkbox"> Объединить форматы</label>
      ${diagnostics?`<select aria-label="Сигнал"><option value="">Все сигналы</option>${Object.entries(signals).map(([k,v])=>`<option value="${k}">${v[0]}</option>`).join('')}</select>`:''}
      <small aria-live="polite"></small></div><div data-results></div><dialog aria-label="Карточка книги"></dialog>`;
    const find=s=>root.querySelector(s);
    const search=find('[type=search]'), merge=find('[type=checkbox]'), filter=find('select'), results=find('[data-results]'), dialog=find('dialog');
    const columns=[['title','Книга'],['units','KDP, шт.',fmt],['adsUnits','Ads, шт.',fmt],['gap','Органика ≈',fmt],['organicPct','Доля ≈',pct],['royalty','Роялти',usd],['spend','Расход',usd],['net','После рекламы',usd],['share','Расход / роялти',pct],['acos','ACOS',pct],['tacos','TACOS ≈',pct],['limit','Порог ≈',pct],['revenue','Выручка ≈',usd],['refunds','Возвраты',fmt],['clicks','Клики',fmt]];
    columns.splice(diagnostics?1:8,0,['status','Диагностика']);
    let key=diagnostics?'status':'net', direction=diagnostics?1:-1, visible=[], active;
    const singles=books.map(b=>aggregate([b]));
    const grouped=group(books);
    for (const r of [...singles,...grouped]) {
      r.codes=diagnose(r,target);
      r.status=Object.keys(signals).indexOf(r.codes[0]);
      r.search=normalize(r.parts.map(b=>[b.title,b.asin,b.format].join(' ')).join(' '));
    }
    function draw() {
      const query=normalize(search.value);
      visible=(merge.checked?grouped:singles).filter(r=>r.search.includes(query) && (!filter?.value || r.codes.includes(filter.value)));
      visible.sort((a,b)=>{
        if (key==='title') return direction*String(a.title).localeCompare(String(b.title),'ru');
        if (!num(a[key]) || !num(b[key])) return Number(num(b[key]))-Number(num(a[key]));
        return direction*(a[key]-b[key]) || (num(b.spend)?b.spend:0)-(num(a.spend)?a.spend:0);
      });
      find('.bb-tools small').textContent=`Строк: ${visible.length} · Цель: ${pct(target)}`;
      if (!visible.length) { results.innerHTML=`<p>${books.length?'По этим условиям нет книг':'Нет книг за выбранный период'}</p>`; return; }
      const heads=columns.map(([k,label])=>`<th ${key===k?`aria-sort="${direction>0?'ascending':'descending'}"`:''}><button type="button" data-sort="${k}">${label}${key===k?(direction>0?' ↑':' ↓'):''}</button></th>`).join('');
      const rows=visible.map((r,i)=>{
        const b=r.parts[0];
        const sub=r.parts.length>1 ? r.parts.map(p=>esc(p.format)).join(' · ') : `${esc(b.format)} · ${esc(b.asin)}`;
        return `<tr data-book="${i}">${columns.map(([k,,format])=>{
          if(k==='title') return `<td><div class="bb-name"><button type="button" title="${esc(r.title)}">${esc(r.title)}</button><small>${sub}</small></div></td>`;
          if(k==='status') return `<td>${r.codes.map(c=>signal(c)).join('')}</td>`;
          return `<td class="${k==='net'?tone(r.net):''}">${format(r[k])}</td>`;
        }).join('')}</tr>`;
      }).join('');
      results.innerHTML=(merge.checked?'<div class="bb-note">По совпадению названий. Поиск показывает всю группу, оценка — по сумме. Если у формата нет значения, итог по этому показателю не рассчитывается.</div>':'')+`<div class="bb-scroll"><table><thead><tr>${heads}</tr></thead><tbody>${rows}</tbody></table></div>`+note;
    }
    function card(index) {
      const parts=active.parts, b=parts[index], r=b?aggregate([b]):active;
      const tabs=parts.length<2?'':`<div class="bb-tools">${['Все форматы',...parts.map(p=>`${esc(p.format)} · ${esc(p.asin)}`)].map((s,i)=>`<button type="button" class="bb-action" data-part="${i-1}" aria-pressed="${index===i-1}">${s}</button>`).join('')}</div>`;
      dialog.innerHTML=`<div class="bb-head"><strong>${esc(r.title)}</strong><button type="button" class="bb-action" data-close>Закрыть</button></div>
        <div class="bb-note">${b?`${esc(b.format)} · ${esc(b.asin)} · `:''}${period} · Цель: ${pct(target)}</div>${tabs}${grid(metrics(r))}
        ${diagnose(r,target).map(c=>signal(c,true)).join('')}
        ${b?breakdown(b):detailTable('Сравнение форматов',['Формат · ASIN','KDP, шт.','Ads, шт.','Роялти','Расход','После рекламы','Расход / роялти'],parts.map(p=>{const x=aggregate([p]);return [`${esc(p.format)} · ${esc(p.asin)}`,fmt(x.units),fmt(x.adsUnits),usd(x.royalty),usd(x.spend),usd(x.net),pct(x.share)];}))}${note}`;
      dialog.scrollTop=0;
    }
    root.addEventListener('click',e=>{
      const btn=e.target.closest('button'), row=e.target.closest('[data-book]');
      if (row) {
        active=visible[+row.dataset.book];
        card(active.parts.length>1?-1:0);
        dialog.showModal();
      } else if (btn?.dataset.sort) {
        const next=btn.dataset.sort, scroll=find('.bb-scroll').scrollLeft;
        direction=key===next?-direction:['title','status'].includes(next)?1:-1;
        key=next;
        draw();
        find('.bb-scroll').scrollLeft=scroll;
        find('[aria-sort] button').focus({preventScroll:true});
      } else if (btn?.hasAttribute('data-close')) dialog.close();
      else if (btn?.hasAttribute('data-part')) {
        card(+btn.dataset.part);
        dialog.querySelector('[aria-pressed=true]').focus();
      }
    });
    dialog.addEventListener('close',()=>{ if (!dialog.open) dialog.replaceChildren(); });
    search.addEventListener('input',draw);
    merge.addEventListener('change',draw);
    filter?.addEventListener('change',draw);
    draw();
  };
})();