import test from 'node:test';
import assert from 'node:assert/strict';
import {run} from './runner.js';
import {crossRetailerPlans, describePlanDifference, describePickupStop} from './pickup-plans.js';

const method = id=>({channel:'pickup-in-point',pickupPointId:id,branch:id,distanceKm:1});

test('a complete quote for the chosen branch survives an unidentified pickup point elsewhere', async () => {
  for (const fixed of [true,false]) {
    const product={sku:'20',name:'Produto',localStatus:'available',requestedQuantity:1,currentPrice:5,
      methods:[method('paguemenos00001_xyz')], pickupVerification:{status:'incomplete',unknownPoints:1},
      ...(fixed && {pickupAtStore:'offered'})};
    const result={retailerId:'paguemenos',planningScope:'one_pack_alternatives',products:[product]};
    const basket=await crossRetailerPlans([result],[{query:'Produto'}],assert.fail);
    const pick=basket.plans[0].stops[0].pickups[0];
    assert.equal(pick.evidence,'quoted_pickup');
    assert.equal(pick.reportedStock,null);
    assert.equal(Boolean(pick.pickupCoverageIncomplete),!fixed);
    if (fixed) assert.deepEqual(basket.lookupFailures,[]);
  }
});

test('adding a chain preserves a confirmed basket and permits a split when a partner has physical stock', async () => {
  const items = [{query:'Primeiro'},{query:'Segundo'}];
  const quote = {sku:'20',name:'Segundo',localStatus:'available',requestedQuantity:1,currentPrice:5,
    methods:[method('paguemenos00001_xyz')]};
  const offers = {retailerId:'paguemenos',tables:[{status:'no_reference'}, {status:'matches',choices:[quote]}]};
  const store = {id:'1',name:'Filial DSP',quantity:1,distanceKm:0.4};
  const product = {sku:'20',name:'Primeiro',store,referencePriceBRL:7};
  const inventory = {retailerId:'drogariasaopaulo',stockEvidence:'retailer_branch_snapshot',
    tables:[{rows:[product]}, {rows:[]}], checkout:{retailerId:'drogariasaopaulo',tables:[]}};
  const single = {retailerId:'paguemenos',planningScope:'one_pack_alternatives',products:[quote]};
  const subset = async (id,indices) => {
    assert.equal(id,'paguemenos'); assert.deepEqual(indices,[1]); return single;
  };
  const alone = await crossRetailerPlans([single],[items[1]],assert.fail);
  assert.equal(alone.plans[0].totalBRL,5);
  const combined = await crossRetailerPlans([offers,inventory],items,subset);
  const [plan] = combined.plans;
  assert.equal(plan.totalBRL,12);
  assert.equal(plan.stopCount,2);
  const picks = Object.fromEntries(plan.stops.map(s => [s.retailerId,s.pickups[0]]));
  assert.equal(picks.drogariasaopaulo.evidence,'reported_branch_stock');
  assert.equal(picks.drogariasaopaulo.reportedStock,1);
  assert.equal(picks.paguemenos.evidence,'quoted_pickup');
  assert.equal(picks.paguemenos.reportedStock,null);
  const repeated = {...inventory,tables:[{rows:[product]}, {rows:[product]}]};
  const short = await crossRetailerPlans([repeated],items,assert.fail);
  assert.equal(short.plans.length,0);
});
for (const id of ['paguemenos','drogariasaopaulo']) {
  test(id+' CLI shows a jointly quoted stop and a cheaper two-stop option',async t=>{
    const source={
      search:async name=>[{sku:name==='Produto A'?'11':'22'}],
      product:async sku=>[{sku,sellerId:'1',name:sku==='11'?'Produto A':'Produto B'}],
      basket:async rows=>rows.map(({offer,quantity})=>({
        ...offer,requestedQuantity:quantity,localStatus:'available',
        currentPrice:rows.length===2?8:4,methods:[{...method(rows.length===2?'Centro':offer.name),shippingEstimate:offer.sku==='11'?'30m':'2h'}],
      })),
    };
    const out=t.mock.method(console,'log',()=>{});
    const args=['plan','Produto A','Produto B','--brand-only','A','--brand-only','B','--lat','-12','--lon','-44'];
    await run(source,[...args,'--json'],id);
    const {pickupPlans}=JSON.parse(out.mock.calls[0].arguments[0]);
    assert.deepEqual(pickupPlans.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,16],[2,8]]);
    assert.equal(pickupPlans.comparison.savingsBRL,8);
    assert.deepEqual(pickupPlans.plans[0].stops[0].pickups.map(p=>p.shippingEstimate),['30m','2h']);
    assert.ok(pickupPlans.plans.every(p=>p.stops.every(s=>s.retailerId===id && s.pickups.every(i=>i.reportedStock===null))));
    await run(source,args,id);
    assert.match(out.mock.calls.slice(1).map(c=>c.arguments[0]).join('\n'),/Menos lojas[\s\S]+30 minutos[\s\S]+2 horas[\s\S]+Menor preço estimado[\s\S]+Economia/);
  });
}

test('checks exact combinations of eligible products with their sellers and checkout prices',async()=>{
  const lines=[{query:'A'},{query:'B',quantity:2}];
  const choices=[['11','12'],['21','22']].map(skus=>skus.map(sku=>({sku,sellerId:'shop'})));
  const tables=choices.map(rows=>({status:'matches',choices:rows,verifiedChoices:rows}));
  const result={retailerId:'paguemenos',status:'choose_products',tables};
  const checked=[];
  const quote=(p,idx,branch,price)=>({...p,requestedQuantity:lines[idx].quantity??1,currentPrice:price,
    methods:[method(branch)],localStatus:'available'});
  const plans=await crossRetailerPlans([result],lines,async(id,indices,fixed)=>{
    assert.equal(id,'paguemenos');
    if (!fixed) {
      const [i]=indices;
      return {planningScope:'one_pack_alternatives',products:[quote(choices[i][0],i,'near'+i,2)]};
    }
    checked.push(fixed.map(p=>p.selectedSku).join(','));
    assert.ok(fixed.every(p=>p.sellerId==='shop'));
    if (checked.at(-1)!=='12,22') return {items:[]};
    return {items:fixed.map((p,i)=>quote({sku:p.selectedSku,sellerId:p.sellerId},i,'shared',4)),
      commonPickupPoints:[{id:'shared'}]};
  });
  assert.equal(checked.length,4);
  assert.deepEqual(plans.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,12],[2,6]]);
  assert.deepEqual(plans.plans[0].stops[0].pickups.map(p=>p.sku),['12','22']);
});

test('shopper tradeoff distinguishes longer, shorter, equal and unknown round trips', () => {
  const describe = (extraKm, extraStops=1) => describePlanDifference({savingsBRL:8.4,extraStops,extraKm});
  assert.match(describe(1.2), /8,40.*1 parada a mais.*1,2 km a mais.*linha reta/);
  assert.match(describe(-0.24, 2), /2 paradas a mais.*240 m a menos/);
  assert.match(describe(0, 0), /mesmo número de paradas.*mesma distância/);
  assert.match(describe(null), /diferença de distância a confirmar/);
});

test('four eligible items keep a verified three-item pickup in both purchase objectives', async () => {
  const items = ['Primeiro','Segundo','Terceiro','Quarto','Fora do catálogo'].map(query => ({query}));
  for (const extraLine of [false, true]) {
    const lines = extraLine ? items : items.slice(0, 4);
    const retailer = {retailerId:'paguemenos', tables:lines.map((_,i) =>
      i < 4 ? {status:'matches', choices:[{}]} : {status:'no_match'})};
    // The second item has a separate pickup. The other three are cheaper
    // individually, but checkout also offers all three at a single branch.
    const calls = [];
    const r = await crossRetailerPlans([retailer], lines, async (_, indices) => {
      const key = indices.join(',');
      calls.push(key);
      const joint = key === '0,2,3';
      if (!joint && indices.length !== 1) return {items:[]};
      const branch = joint ? 'Centro' : 'Individual-' + indices[0];
      return {
        items:indices.map(i => ({sku:String(i), name:items[i].query, localStatus:'available',
          requestedQuantity:1, currentPrice:joint ? 3 : 2, methods:[method(branch)]})),
        commonPickupPoints:[{id:branch}],
      };
    });
    const basket = extraLine ? r.partialBasket : r;
    assert.deepEqual(basket.plans.map(p => [p.objective,p.stopCount,p.totalBRL]),
      [['fewest_stores',2,11],['lowest_price',4,8]]);
    assert.deepEqual(basket.plans[0].stops.find(s=>s.id==='Centro').pickups.map(p=>p.item),[0,2,3]);
    assert.equal(new Set(calls).size,calls.length);
    assert.equal(r.searchLimited,false);
    if (extraLine) assert.deepEqual(basket.plans[0].unfilled.map(row=>row.item),[4]);
  }
});

test('pickup stop keeps a branch name and its address without duplicating a street in the name', () => {
  const address={street:'Rua da Pracinha',number:7};
  assert.equal(describePickupStop({name:'Filial Praça -',address}),'Filial Praça — Rua da Pracinha, 7');
  const name='Pague Menos - Rua da Pracinha, 7 (Loja 1)';
  assert.equal(describePickupStop({name,address}),name);
  assert.equal(describePickupStop({name:'Loja da Praça'}),'Loja da Praça');
  assert.equal(describePickupStop({address:{addressLocal:'Avenida Um',addressNumber:'2'}}),'Avenida Um, 2');
  assert.match(describePickupStop({name:'Rua da Pracinha 71',address}), /71 — Rua da Pracinha, 7$/);
});

test('partial routes maximize filled lines and compare only identical subsets', async () => {
  const rows = (id, price, quantity=2) => [{sku:'x',name:'Opção',referencePriceBRL:price,
    store:{id,name:id,quantity,distanceKm:1}}];
  const stock = (...rows) => ({retailerId:'drogasil',tables:rows.map(rows=>({rows}))});
  const lines = ['Ausente','Segundo','Terceiro'].map(query=>({query}));
  const partner = {retailerId:'paguemenos',tables:[{status:'no_match'},{status:'no_match'},{status:'choose_reference'}]};
  const result = await crossRetailerPlans([stock([],rows('one',9),[...rows('one',9),...rows('two',2)]),partner],lines,assert.fail);
  const partial = result.partialBasket;
  assert.equal(result.plans.length,0);
  assert.deepEqual([partial.filledCount,partial.requestedCount],[2,3]);
  assert.deepEqual(partial.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,18],[2,11]]);
  assert.equal(partial.comparison.savingsBRL,7);
  assert.deepEqual(partial.plans[0].unfilled[0],{item:0,name:'Ausente',outcomes:[
    {retailerId:'drogasil',reason:'pickup_unknown'},{retailerId:'paguemenos',reason:'catalog_miss'}]});

  // Observations for the same box disagree. Both orderings must honor the lower count.
  for(const reversed of [false,true]) {
    const tables=[rows('only',8,1),rows('only',3,5)];
    if(reversed) tables.reverse();
    const r=await crossRetailerPlans([stock(...tables)],lines.slice(0,2),assert.fail);
    assert.equal(r.partialBasket.filledCount,1);
    assert.equal(r.partialBasket.plans[0].unfilled[0].outcomes[0].reason,'joint_unconfirmed');
  }
  const unpriced=await crossRetailerPlans([stock([],rows('one',null),rows('two',7))],lines,assert.fail);
  assert.equal(unpriced.partialBasket.filledCount,2);
  assert.deepEqual(unpriced.partialBasket.plans.map(p=>p.totalBRL),[null]);
});

test('same size incompatible partial baskets have no advertised savings',async()=>{
  const quote=(i,price,stop)=>({sku:String(i),name:'Opção '+i,requestedQuantity:1,currentPrice:price,
    localStatus:'available',methods:[method(stop)]});
  const retailer={retailerId:'paguemenos',tables:Array.from({length:3},()=>({status:'matches',choices:[{}]}))};
  const result=await crossRetailerPlans([retailer],['A','B','C'].map(query=>({query})),async(_,indices)=>{
    if(indices.length===1) {
      const [i]=indices;
      return {planningScope:'one_pack_alternatives',products:[quote(i,i===0?12:2,i===1?'Y':'X')]};
    }
    if(indices.join(',')==='0,1') return {items:indices.map(i=>quote(i,10,'X')),commonPickupPoints:[{id:'X'}]};
    return {items:[]};
  });
  assert.equal(result.partialBasket.filledCount,2);
  assert.deepEqual(result.partialBasket.plans.map(p=>[p.unfilled[0].item,p.totalBRL,p.stopCount]),[[2,20,1],[0,4,2]]);
  assert.equal(result.partialBasket.comparison,null);
});

test('a failed source, absent pack and delivery-only quote keep distinct pending reasons',async()=>{
  const result=await crossRetailerPlans([
    {retailerId:'drogasil',status:'source_failed'},
    {retailerId:'paguemenos',tables:[{status:'no_match'},{status:'matches',choices:[{}]}]},
  ],[{query:'123456'},{query:'Segundo'}],async()=>({items:[{localStatus:'available',requestedQuantity:1,
    methods:[{channel:'delivery'}]}]}));
  const partial=result.partialBasket;
  assert.equal(partial.filledCount,0);
  assert.deepEqual(partial.plans,[]);
  assert.equal(partial.unfilled[0].name,'Item 1');
  assert.deepEqual(partial.unfilled.map(l=>l.outcomes.map(o=>o.reason)),[
    ['lookup_failed','catalog_miss'],['lookup_failed','pickup_not_offered']]);
});

for (const retailer of ['paguemenos','drogariasaopaulo']) {
  test(retailer+' CLI prints a partial trip, pending presentation and partial exit code',async t=>{
    const source={
      search:async name=>name==='Produto A'?[{sku:'11'}]:[],
      product:async()=>[{sku:'11',sellerId:'1',name:'Produto A'}],
      local:async product=>({...product,requestedQuantity:1,localStatus:'available',currentPrice:4,methods:[method('Centro')]}),
      basket:async rows=>rows.map(({offer,quantity})=>({...offer,requestedQuantity:quantity,
        localStatus:'available',currentPrice:4,methods:[method('Centro')]})),
    };
    const out=t.mock.method(console,'log',()=>{});
    const old=process.exitCode;
    try {
      await run(source,['plan','Produto A','Produto B','--brand-only','A','--brand-only','B','--lat','-12','--lon','-44'],retailer,
        {choicesFor:async()=>[]});
      assert.equal(process.exitCode,3);
      assert.match(out.mock.calls.map(c=>c.arguments[0]).join('\n'),/1 de 2[\s\S]+Centro[\s\S]+Produto A[\s\S]+Pendente: Produto B/);
    } finally {process.exitCode=old;}
  });
}

test('a partial checkout keeps confirmed options and distinguishes a failed pickup check from an inconclusive reply', async () => {
  const id='paguemenos';
  const lines=[{query:'A'},{query:'B'},{query:'C'}];
  const tables=lines.map(()=>({status:'matches',choices:[{}]}));
  const quote=(localStatus,methods=[])=>({sku:'3',requestedQuantity:1,currentPrice:9,localStatus,methods});
  for (const [first,reason] of [
    [{status:'source_failed'},'lookup_failed'],
    [{status:'partial',items:[quote('lookup_failed')]},'lookup_failed'],
    [{status:'unresolved_items',pending:[{status:'source_failed'}]},'lookup_failed'],
    [{status:'unresolved_items',pending:[{status:'choose_seller'}]},'pickup_unknown'],
    [{status:'unverified'},'pickup_unknown'],
    [{status:'fulfillable',items:[{...quote('available'),pickupVerification:{status:'incomplete'}}]},'pickup_unknown'],
  ]) {
    const plans=await crossRetailerPlans([{retailerId:id,tables}],lines,async (_,indices)=>{
      if (indices.length>1) return {status:'unavailable',items:[]};
      if (indices[0]===0) return first;
      if (indices[0]===1) return {status:'unavailable',items:[quote('unavailable')]};
      return {status:'fulfillable',items:[quote('available',[method('Centro')])]};
    });
    assert.deepEqual(plans.lookupFailures,[{retailerId:id,itemIndices:[0],reason}]);
    const [partial]=plans.partialBasket.plans;
    assert.equal(partial.stops[0].pickups[0].item,2);
    assert.deepEqual(partial.unfilled.map(line=>line.outcomes[0].reason),[reason,'pickup_not_offered']);
  }
});

test('a chain-wide lookup failure before checkout leaves the stage of failure unspecified', async () => {
  const result=await crossRetailerPlans([{retailerId:'paguemenos',status:'source_failed'}],
    [{query:'A'},{query:'B'}],assert.fail);
  assert.deepEqual(result.lookupFailures,[]);
  assert.ok(result.partialBasket.unfilled.every(line=>line.outcomes[0].reason==='lookup_failed'));
});

for (const retailer of ['paguemenos','drogariasaopaulo']) {
  test(retailer+' terminal explains a missed pack without asking the shopper to choose from an empty table',async t=>{
    const old=process.exitCode, query='Spray Marca de Teste frasco de 30 mL';
    const out=t.mock.method(console,'log',()=>{}), table=t.mock.method(console,'table',()=>{});
    const source={search:async()=>[],byGtin:async()=>[],product:async()=>[],simulate:assert.fail};
    const args=['plan',query,'--brand-only','A','--lat','-12','--lon','-44'];
    const options={choicesFor:async()=>[]};
    try {
      await run(source,args,retailer,options);
      const text=out.mock.calls.map(c=>c.arguments[0]).join('\n');
      assert.match(text,/frasco de 30 mL[\s\S]*catálogo consultado[\s\S]*estoque.*sem confirmação/i);
      assert.doesNotMatch(text,/choose_products|sem estoque/i);
      assert.equal(table.mock.callCount(),0);
      assert.equal(process.exitCode,3);
      await run(source,[...args,'--json'],retailer,options);
      const result=JSON.parse(out.mock.calls.at(-1).arguments[0]);
      assert.equal(result.status,'choose_products');
      assert.equal(result.tables[0].status,'no_match');
      assert.equal(process.exitCode,3);
    } finally {process.exitCode=old;}
  });
}

test('adding a dense retailer preserves a cheaper two-chain itinerary under the search limit', async () => {
  const items = ['Primeiro','Segundo','Terceiro','Quarto'].map(query => ({query}));
  const partners = ['paguemenos','drogariasaopaulo'].map((retailerId,j) => ({
    retailerId, tables:items.map((_,i) => i % 2 === j ? {status:'matches',choices:[{}]} : {status:'no_match'}),
  }));
  const calls = [];
  async function quote(id,indices) {
    calls.push([id,...indices]);
    return {
      items:indices.map(i => ({sku:String(i+1), name:items[i].query, requestedQuantity:1,
        currentPrice:2, localStatus:'available', methods:[method(id+'-centro')]})),
      commonPickupPoints:[{id:id+'-centro'}],
    };
  }
  const before = await crossRetailerPlans(partners,items,quote);
  const originalCalls = calls.splice(0);
  const [original] = before.plans;
  assert.deepEqual([original.stopCount, original.totalBRL], [2,8]);

  // Distinct pack choices at one branch keep the stop-count tie alive until the budget is reached.
  const extra = {retailerId:'drogasil', branchChoices:items.map(({query},i) =>
    Array.from({length:28},(_,j) => {
      const branch = Math.max(0,j-16);
      return {sku:'item'+i+'-'+j, name:query, packs:1, unitPriceBRL:10,
        store:{id:'filial'+branch, name:'Filial '+branch, quantity:1, distanceKm:1+branch/10}};
    }))};
  const combined = await crossRetailerPlans([extra,...partners],items,quote);
  assert.ok(combined.searchLimited);
  assert.deepEqual(combined.plans.map(p => [p.objective,p.stopCount,p.totalBRL]),
    [['fewest_stores',1,40],['lowest_price',2,8]]);
  assert.deepEqual(combined.plans[1].stops,original.stops);
  assert.deepEqual(calls,originalCalls,'reusing verified itineraries requires no additional retailer quotes');

  const partial = await crossRetailerPlans([extra,...partners],[...items,{query:'Item sem oferta'}],quote);
  assert.equal(partial.partialBasket.filledCount,4);
  assert.deepEqual(partial.plans,[]);
  assert.deepEqual(partial.partialBasket.plans.map(p => [p.stopCount,p.totalBRL,p.unfilled.map(i=>i.item)]),
    [[1,40,[4]],[2,8,[4]]]);
});

test('five eligible items can require two complementary joint-only pickup quotes', async () => {
  const lines = ['A','B','C','D','E'].map(query => ({query}));
  const result = {retailerId:'paguemenos',tables:lines.map(() => ({status:'matches',choices:[{}]}))};
  const calls = [];
  const response = await crossRetailerPlans([result], lines, async (_,indices) => {
    const key = indices.join(',');
    calls.push(key);
    const joint = {'0,2,4':'Praça', '1,3':'Centro'}[key];
    if (!joint && indices.length > 1) return {items:[]};
    const id = joint ?? 'Individual ' + key;
    return {items:indices.map(i => ({sku:String(i),name:lines[i].query,requestedQuantity:1,
      currentPrice:joint ? 3 : 2,localStatus:'available',methods:[method(id)]})),commonPickupPoints:[{id}]};
  });
  assert.deepEqual(response.plans.map(p=>[p.stopCount,p.totalBRL]), [[2,15],[5,10]]);
  assert.deepEqual(response.plans[0].stops.map(s=>s.pickups.map(p=>p.item)).sort(), [[0,2,4],[1,3]]);
  assert.equal(calls.length,30);
  assert.equal(new Set(calls).size,30);
  assert.equal(response.searchLimited,false);
});

test('long baskets check every individual item and re-quote shared pickup options before using them', async () => {
  const lines = Array.from({length:14},(_,i)=>({query:'Item '+i}));
  const result = {retailerId:'drogariasaopaulo',tables:lines.map(() => ({status:'matches',choices:[{}]}))};
  const even = lines.flatMap((_,i)=>i%2===0?[i]:[]).join(',');
  const odd = lines.flatMap((_,i)=>i%2===1?[i]:[]).join(',');
  const calls = [];
  const response = await crossRetailerPlans([result],lines,async (_,indices) => {
    const key = indices.join(',');
    calls.push(key);
    const id = indices[0]%2 === 0 ? 'Praça' : 'Centro';
    if (key!==even && key!==odd && indices.length>1) return {items:[]};
    return {items:indices.map(i=>({sku:String(i),name:lines[i].query,requestedQuantity:1,
      currentPrice:3,localStatus:'available',methods:[method(id)]})),commonPickupPoints:[{id}]};
  });
  assert.equal(response.plans[0]?.stopCount,2);
  assert.equal(response.plans[0]?.totalBRL,42);
  assert.ok(calls.includes(even) && calls.includes(odd));
  assert.ok(lines.every((_,i)=>calls.includes(String(i))));
  assert.equal(calls.length,14+25);
  assert.equal(response.searchLimited,true);
});

test('standalone planner splits more distinct products than checkout accepts per order', async () => {
  const {planShoppingList} = await import('./partner-plan.js');
  const lines = Array.from({length:21},(_,i)=>({query:String(i+100),includeGenerics:false}));
  let largest = 0;
  const source = {
    product:async sku=>[{sku,sellerId:'1',name:'Produto '+sku,currentPrice:2}],
    basket:async lines=>{
      largest=Math.max(largest,lines.length);
      assert.ok(lines.length<=20);
      return lines.map(({offer,quantity})=>({...offer,requestedQuantity:quantity,localStatus:'available',
        methods:[method(Number(offer.sku)%2 ? 'Praça' : 'Centro')]}));
    },
  };
  const r=await planShoppingList('paguemenos',source,lines,{latitude:-12,longitude:-44});
  assert.equal(r.status,'checkout_group_limit');
  assert.equal(r.pickupPlans.status,'complete');
  assert.equal(r.pickupPlans.searchLimited,true);
  assert.equal(r.pickupPlans.plans[0].stopCount,2);
  assert.equal(r.pickupPlans.plans[0].totalBRL,42);
  assert.equal(largest,20);
});

test('numbered rows only include verified local offers and retain the seller behind each previous number', async () => {
  const {numberedOffers} = await import('./pickup-plans.js');
  const {retainChoices} = await import('./runner.js');
  const items = [{query:'Marca',quantity:2},{query:'Segundo'}];
  function product(sku,sellerId,currentPrice,methods,role) {
    return {sku,sellerId,currentPrice,methods,role,name:'Caixa '+sku,localStatus:'available',requestedQuantity:2};
  }
  const produto = product('21','loja',18,[method('Centro')],'requested');
  const similar = product('32','outro',7,[{...method('Sul'),distanceKm:3},method('Norte')],'generic');
  const higher = product('35','outro',11,[method('Sul')],'generic');
  const delivery = product('33','loja',1,[{channel:'delivery'}]);
  const input = {retailerId:'paguemenos',planningScope:'one_pack_alternatives',products:[similar,delivery,produto,higher],
    tables:[{choices:[similar,delivery,produto,higher]}]};
  const rows = numberedOffers([input],[items[0]])[0].rows;
  assert.deepEqual(rows.map(r => [r.option,r.sku,r.sellerId,r.store.name,r.reportedStock]),
    [['A1','21','loja','Centro',null],['A2','32','outro','Norte',null],['A3','35','outro','Sul',null]]);
  const other = {...rows[0],option:'B1'};
  const answer = retainChoices(items,[{rows},{rows:[other]}],'A2, B1');
  similar.currentPrice=22;
  assert.equal(numberedOffers([input],[items[0]])[0].rows[1].sku,'35');
  assert.equal(answer[0].sku,'32');
  assert.equal(answer[0].sellerId,'outro');
  assert.equal(answer[0].quantity,2);
  assert.equal(answer[1].sku,'21');
  assert.equal(items[0].sku,undefined);
  assert.throws(()=>retainChoices(items,[{rows}],'A1, A2'),/inválida/);
  assert.throws(()=>retainChoices(items,[{rows}],'A4'),/inválida/);
});

test('a five-item basket compares a dense stock directory with a discounted joint pickup', async () => {
  const stores = Array.from({length:16}, (_,i) => ({
    id:'filial-' + i, quantity:3, distanceKm:(i+1)/10,
    coordinates:{longitude:-44, latitude:-13+(i+1)/1000},
  }));
  const items = Array.from({length:5}, (_,i) => ({query:'Produto ' + i}));
  const stock = {retailerId:'drogasil', branchChoices:items.map(({query}, i) =>
    stores.map(store => ({sku:String(i),name:query,packs:1,unitPriceBRL:10,store})))};
  for (const retailerId of ['paguemenos','drogariasaopaulo']) {
    const chain = {retailerId, tables:items.map((_, i) => i >= 2 ?
      {status:'no_match', choices:[]} : {status:'matches', choices:[{}]})};
    const point = {...method('central'),address:{geoCoordinates:[-44,-13]}};
    const quote = async (id, indices) => {
      assert.equal(id, retailerId);
      return {items:indices.map(i => ({sku:String(i),name:items[i].query,requestedQuantity:1,
        localStatus:'available',currentPrice:indices.length===2 ? 4 : 11,methods:[point]})),
        commonPickupPoints:[{id:point.pickupPointId}]};
    };
    const result = await crossRetailerPlans([stock,chain],items,quote);
    assert.deepEqual(result.plans.map(p => [p.objective,p.stopCount,p.totalBRL]), [
      ['fewest_stores',1,50],['lowest_price',2,38],
    ]);
    assert.equal(result.plans[0].stops[0].id, stores[0].id);
    assert.deepEqual(result.plans[1].stops.find(s => s.retailerId === retailerId).pickups.map(p => p.item), [0,1]);
    assert.equal(result.comparison.savingsBRL,12);
    assert.equal(result.searchLimited,false);
  }
});

test('a cheaper third-chain pickup survives dense two-chain options for the same five packs', async () => {
  const items = Array.from({length:5},(_,i)=>({query:'Produto '+i}));
  const stores = Array.from({length:30},(_,i)=>({
    id:'branch-'+i,name:'Loja '+i,quantity:1,distanceKm:(i+1)/10,
  }));
  const stock = {retailerId:'drogasil',branchChoices:items.map(({query},i)=>i >= 3 ? [] :
    stores.map(store=>({sku:String(i),name:query,packs:1,unitPriceBRL:10,store})))};
  const points = Array.from({length:8},(_,i)=>method('retirada-'+i));
  const available = {status:'matches',choices:[{}]};
  const pm = {retailerId:'paguemenos',tables:items.map(()=>available)};
  const dsp = {retailerId:'drogariasaopaulo',tables:items.map((_,i)=>i===0 ? available : {status:'no_match'})};
  function quote(id,indices) {
    return {items:indices.map(i=>({name:items[i].query,sku:String(i),requestedQuantity:1,
      currentPrice:id==='drogariasaopaulo' ? 9.8 : i<3 ? 12 : 5,
      localStatus:'available',methods:points})),commonPickupPoints:points.map(p=>({id:p.pickupPointId}))};
  }
  Object.assign(pm,quote(pm.retailerId,[0,1,2,3,4]));
  for (const sources of [[stock,pm,dsp],[dsp,pm,stock]]) {
    const report = await crossRetailerPlans(sources,items,quote);
    assert.deepEqual(report.plans.map(p=>[p.stopCount,p.totalBRL]),[[1,46],[3,39.8]]);
    assert.equal(report.searchLimited,false);
    assert.equal(report.comparison.savingsBRL,6.2);
    const picks = report.plans[1].stops.flatMap(s=>s.pickups.map(p=>[p.item,s.retailerId]));
    assert.deepEqual(picks.sort((a,b)=>a[0]-b[0]).map(p=>p[1]),['drogariasaopaulo','drogasil','drogasil','paguemenos','paguemenos']);
  }
});

test('rankKm chooses the closest stop by that distance while round trips stay in straight line', async () => {
  // By straight line A is closer; by car B is.
  const point = (id, km, rankKm) => ({channel:'pickup-in-point', pickupPointId:id, branch:id, distanceKm:km,
    ...(rankKm != null && {rankKm, distance:{basis:'driving', drivingKm:rankKm}})});
  const quote = methods => ({retailerId:'paguemenos', planningScope:'one_pack_alternatives', products:[{
    sku:'20', name:'Produto', localStatus:'available', requestedQuantity:1, currentPrice:5, methods}]});
  const straight = await crossRetailerPlans([quote([point('paguemenos00900_a', 0.45), point('paguemenos00129_b', 0.6)])], [{query:'Produto'}], assert.fail);
  assert.equal(straight.plans[0].stops[0].id, 'paguemenos00900_a');
  assert.equal(straight.optionTables[0].rows[0].store.id, 'paguemenos00900_a');
  const driving = await crossRetailerPlans([quote([point('paguemenos00900_a', 0.45, 2.0), point('paguemenos00129_b', 0.6, 1.5)])], [{query:'Produto'}], assert.fail);
  const [stop] = driving.plans[0].stops;
  assert.equal(stop.id, 'paguemenos00129_b');
  assert.equal(stop.rankKm, 1.5);
  assert.deepEqual(stop.distance, {basis:'driving', drivingKm:1.5});
  assert.equal(driving.plans[0].roundTripKm, 1.2, 'twice the straight line to the chosen stop');
  const [row] = driving.optionTables[0].rows;
  assert.equal(row.store.id, 'paguemenos00129_b');
  assert.equal(row.store.distanceKm, 0.6);
  assert.equal(row.closestConfirmed, true);
});
