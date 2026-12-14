import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetailer, validGtin } from './vtex.js';
test('keeps the source page, category and online signal attached to each seller', async () => {
  const product = { categories: ['/Saúde/Higiene/', '/Saúde/'], items: [{itemId:'12', sellers:[
    {sellerId:'a', sellerDefault:false, commertialOffer:{IsAvailable:true, AvailableQuantity:10000}},
    {sellerId:'b', sellerDefault:true, commertialOffer:{IsAvailable:false, AvailableQuantity:0}},
    {sellerId:'c', commertialOffer:{}},
  ]}] };
  const urls = [];
  const source = createRetailer({name:'Example', site:'https://example.org'}, async url => {
    urls.push(url.href);
    return Response.json([product]);
  });
  for (const rows of [await source.search('higiene', 2, 4), await source.product('12')]) {
    assert.deepEqual(rows.map(r => [r.isDefaultSeller, r.onlineStockSignal]), [[false,10000], [true,0], [null,null]]);
    assert.ok(rows.every(r => r.sourceUrl === urls[0] && r.observedAt === rows[0].observedAt));
    assert.deepEqual(rows[0].categoryPaths, product.categories);
    urls.shift();
  }
});

test('large user pages span bounded source pages and preserve all sellers for each product', async () => {
  const windows=[];
  const source=createRetailer({name:'Example',site:'https://example.com'},async url=>{
    const first=Number(url.searchParams.get('_from')), last=Number(url.searchParams.get('_to'));
    windows.push([first,last]);
    assert.ok(last-first<50);
    const rows=Array.from({length:Math.min(125-first,last-first+1)},(_,i)=>({
      items:[{itemId:String(first+i),sellers:[{sellerId:'a'},{sellerId:'b'}]}]
    }));
    return Response.json(rows);
  });
  const page=await source.search('example',2,60);
  assert.equal(page.length,120);
  assert.deepEqual([page[0].sku,page.at(-1).sku],['60','119']);
  const all=await source.search('example',1,1000);
  assert.equal(all.length,250);
  await assert.rejects(source.search('example',1,1001),/limit/);
});
test('exact GTIN filters other variants, missing SLAs keep the price online-only', async () => {
  const offer = { sellerId: '1', sellerName: 'Example', commertialOffer: { Price: 12.5, ListPrice: 15, IsAvailable: true } };
  const item = { itemId: '12', ean: '7899547543766', name: 'Example pack', sellers: [offer] };
  const retailer = createRetailer({ name: 'Example', site: 'https://example.com' }, async (url) =>
    Response.json(url.pathname.endsWith('simulation') ?
      { items: [{ id: '12', seller: '1', availability: 'available', quantity: 1, sellingPrice: 100 }], logisticsInfo: [{ itemIndex: 0, slas: [] }] } :
      [{ items: [item, { ...item, itemId: '13', ean: '7891142137135' }] }]));
  const rows = await retailer.byGtin(item.ean);
  assert.equal(rows.length,1);
  assert.equal(validGtin('7899547543767'), false);
  const localized = await retailer.local(rows[0], '01001000');
  assert.deepEqual([localized.priceScope, localized.currentPrice, localized.localStatus], ['anonymous_online',12.5,'unverified']);
});

test('fulfillment belongs to the SKU, seller, quantity and a recognized channel', async () => {
  const item = {id:'8', seller:'1', availability:'available', quantity:2, sellingPrice:899, listPrice:1499};
  const sla = {id:'Retirada', deliveryChannel:'pickup-in-point',price:0,pickupPointId:'1_12',pickupStoreInfo:{friendlyName:'Centro'}};
  const quote = {items:[item], logisticsInfo:[{itemIndex:0,itemId:'8',slas:[sla]}]};
  const retailer = createRetailer({name:'Example',site:'https://example.com'}, async()=>Response.json(quote));
  const row = {sku:'8',sellerId:'1',currentPrice:12,listPrice:15};
  let r = await retailer.local(row,'01001000',2);
  assert.equal(r.priceScope,'verified_for_cep'); assert.equal(r.methods[0].pickupPointId,'1_12');
  assert.equal(r.currentPrice,8.99); assert.equal(r.methods[0].feeBRL,0);
  for (const patch of [{...item,seller:'2'}, {...item,id:'9'}, {...item,quantity:1}, {...item,availability:'withoutStock'}]) {
    quote.items=[patch]; r=await retailer.local(row,'01001000',2); assert.equal(r.priceScope,'anonymous_online'); assert.equal(r.methods.length,0);
  }
  quote.items=[item]; quote.logisticsInfo[0].itemId='9';
  assert.equal((await retailer.local(row,'01001000')).priceScope,'anonymous_online');
  quote.logisticsInfo[0]={itemIndex:0,slas:[{}]};
  assert.equal((await retailer.local(row,'01001000')).priceScope,'anonymous_online');
});
test('stockout zero-price placeholders do not become free offers', async () => {
  const retailer=createRetailer({name:'Example',site:'https://example.com'},async()=>Response.json([{
    items:[{itemId:'9', name:'Exemplo', sellers:[{sellerId:'1',commertialOffer:{Price:0,ListPrice:0,IsAvailable:false}}]}]
  }]));
  const [row]=await retailer.product('9');
  assert.equal(row.inStock,false); assert.equal(row.currentPrice,null); assert.equal(row.listPrice,null);
});

test('checkout can explicitly decline service at the origin for one basket line', async () => {
  const unavailable = {id:'12',seller:'1',quantity:1,availability:'cannotBeDelivered',sellingPrice:0};
  const available = {id:'13',seller:'1',quantity:1,availability:'available',sellingPrice:1450};
  const empty = {itemIndex:0,itemId:'12',slas:[]};
  const pickup = {deliveryChannel:'pickup-in-point',pickupPointId:'loja-2'};
  const payload = {items:[unavailable,available],logisticsInfo:[empty,{itemIndex:1,itemId:'13',slas:[pickup]}]};
  const api = createRetailer({name:'Example',site:'https://example.org'},async () => Response.json(payload));
  const lines = ['12','13'].map(sku=>({offer:{sku,sellerId:'1',currentPrice:18},quantity:1}));
  const origin = {latitude:-13,longitude:-44};
  const [first,second] = await api.basket(lines,origin);
  assert.equal(first.localStatus,'unavailable');
  assert.equal(first.fulfillmentReason,'no_method_for_origin');
  assert.deepEqual([first.priceScope,first.currentPrice,first.methods],['anonymous_online',18,[]]);
  assert.equal(second.localStatus,'available');
  assert.equal(second.methods[0].pickupPointId,'loja-2');
  for (const [items,logisticsInfo] of [
    [[{...unavailable,seller:'2'}],[empty]],
    [[{...unavailable,quantity:0}],[empty]],
    [[unavailable,unavailable],[empty]],
    [[unavailable],[]],
    [[unavailable],[{...empty,itemId:'13'}]],
    [[unavailable],[{...empty,slas:null}]],
    [[unavailable],[{...empty,slas:[pickup]}]],
    [[unavailable],[empty,{...empty,slas:[pickup]}]],
    [[{...unavailable,availability:'available'}],[empty]],
  ]) {
    Object.assign(payload,{items,logisticsInfo});
    const quote = await api.local(lines[0].offer,origin);
    assert.equal(quote.localStatus,'unverified');
    assert.equal(quote.fulfillmentReason,undefined);
  }
});

test('a single fulfillment simulation aggregates repeat SKUs and uses only matching seller lines and SLAs', async () => {
  const calls=[];
  const provider=createRetailer({name:'Example',site:'https://example.invalid'},async (_url,init)=>{
    calls.push(JSON.parse(init.body).items);
    return Response.json({items:[{id:'2',seller:'1',availability:'available',quantity:1,sellingPrice:505},
      {id:'1',seller:'1',availability:'available',quantity:2,sellingPrice:400}],
      logisticsInfo:[{itemIndex:0,itemId:'2',slas:[{deliveryChannel:'pickup-in-point',pickupPointId:'B'}]},
        {itemIndex:1,itemId:'1',slas:[{deliveryChannel:'pickup-in-point',pickupPointId:'A'}]}]});
  });
  const row=sku=>({sku,sellerId:'1'});
  const got=await provider.basket([{offer:row('1'),quantity:2},{offer:row('2'),quantity:1},{offer:row('1'),quantity:1}],'01001000');
  assert.deepEqual(calls,[[{id:'1',seller:'1',quantity:3},{id:'2',seller:'1',quantity:1}]]);
  assert.equal(got[0].localStatus,'unverified');
  assert.deepEqual(got[0].methods,[]);
  assert.equal(got[1].currentPrice,5.05);
  assert.equal(got[1].methods[0].pickupPointId,'B');
});

test('catalog facts work without sellers, quotes or location', async () => {
  const item = {itemId:'12', name:'Marca solução 60 mL', ean:'7899547543766'};
  const calls = [];
  const retailer = createRetailer({name:'Example',site:'https://example.test'}, async url => {
    assert.equal(url.pathname,'/api/catalog_system/pub/products/search');
    calls.push(url.searchParams.get('fq') ?? url.searchParams.get('ft'));
    return Response.json([{items:[item],allSpecifications:['Apresentação'],Apresentação:['Em solução']}]);
  });
  for (const rows of [await retailer.facts('Marca'),await retailer.facts('12'),await retailer.factsByGtin(item.ean)]) {
    assert.deepEqual(rows.map(row => row.sku),['12']);
    assert.deepEqual(rows[0].facts.Apresentação,['Em solução']);
    for(const field of ['currentPrice','listPrice','inStock','onlineStockSignal','sellerId']) assert.ok(!(field in rows[0]));
  }
  assert.deepEqual(calls,['Marca','skuId:12','alternateIds_Ean:' + item.ean]);
});

test('checkout dates stay with their service and schedules with their exact pickup point', async () => {
  const hours = [{DayOfWeek:6,OpeningTime:'08:00:00',ClosingTime:'20:00:00'}];
  const service = {deliveryChannel:'pickup-in-point',pickupPointId:'A',shippingEstimate:'60m',
    shippingEstimateDate:'2026-05-12T11:53:00-03:00'};
  const data = {items:[{id:'8',seller:'1',quantity:1,availability:'available'}],
    logisticsInfo:[{itemIndex:0,slas:[service,{...service,pickupPointId:'B',shippingEstimate:'soon',shippingEstimateDate:'2026-02-31T12:00:00Z'},
      {deliveryChannel:'delivery',shippingEstimate:'1bd'}]}],
    pickupPoints:[{id:'B',businessHours:hours},{id:'A',businessHours:hours},{id:'B',businessHours:[]}]};
  const retailer = createRetailer({name:'Test',site:'https://example.test'},async()=>Response.json(data));
  const quote = await retailer.local({sku:'8',sellerId:'1'},'01001000');
  const [a,b,delivery] = quote.methods;
  assert.deepEqual([a.shippingEstimate,a.shippingEstimateDate,a.pickupHours],
    ['60m',service.shippingEstimateDate,[{dayOfWeek:6,opens:'08:00:00',closes:'20:00:00'}]]);
  assert.deepEqual([b.shippingEstimate,b.shippingEstimateDate,b.pickupHours],[null,null,null]);
  assert.equal(delivery.shippingEstimate,'1bd');
  assert.equal(delivery.pickupHours,undefined);
  assert.equal(quote.localStatus,'available');
});
