import assert from 'node:assert/strict';
import test from 'node:test';
import {pickupDirectory, stores} from './directory.js';
import {createRetailer, withVerifiedPickup} from './vtex.js';

const at = {latitude:-12,longitude:-44};
const store = (cod_loja,bandeira,extra={}) => ({cod_loja,bandeira,status:'ATIVA',...extra});
const point = (code,name='Pague Menos') => ({
  pickupPointId:'paguemenos' + code + '_same-suffix',
  branch:name,
});

test('current locator verifies pickup codes, physical banners and active identities',async () => {
  const rows = [store('0005','PAGUE MENOS'),store(6,'EXTRAFARMA'),store(7,'PAGUE MENOS',{status:'INATIVA'}),
    store(8,'PAGUE MENOS'),store('008','EXTRAFARMA'),store(9,'PAGUE MENOS',{status:''}),
    store(10,'PAGUE MENOS',{endereco:'Rua Um'}),store(10,'PAGUE MENOS',{endereco:'Rua Dois'})];
  let reads=0;
  const request=async () => {reads++; return Response.json({sortedStores:rows});};
  const [roster,nearest]=await Promise.all([pickupDirectory(at,request),stores(at,request)]);
  assert.equal(reads,1);
  assert.deepEqual(nearest.map(s=>s.id),['0005','9']);
  assert.equal(nearest[1].status,null);
  assert.equal(roster.identify(point('00005','Pague Menos (Loja 5)')).banner,'paguemenos');
  assert.equal(roster.identify(point('00006','Pague Menos (Loja 6)')).banner,'extrafarma');
  for (const bad of [point('7'),point('8'),point('9'),point('10'),point('11'),point('5','Loja 6'),
    point('5','Extrafarma Centro'),{pickupPointId:'another00005_same-suffix'}]) {
    assert.equal(roster.identify(bad),null);
  }
  await pickupDirectory(at,request);
  assert.equal(reads,2,'later calls refresh the directory');
});

test('individual and joint checkout expose only active Pague Menos pickup and retain delivery',async t => {
  const offer = {sku:'19',sellerId:'1',currentPrice:12,priceScope:'anonymous_online'};
  const other = {...offer,sku:'20'};
  let failDirectory=false, delivery=true, points=['0005','0006','0030'],reads=0;
  t.mock.method(globalThis,'fetch',async (url,options) => {
    if (url.pathname.includes('get-store-base-by-coordinates')) {
      reads++;
      if(failDirectory) return new Response(null,{status:503});
      return Response.json({sortedStores:[store(5,'PAGUE MENOS'),store(6,'EXTRAFARMA')]});
    }
    assert.ok(url.pathname.endsWith('/simulation'));
    const {items}=JSON.parse(options.body);
    const slas=points.map(code=>({deliveryChannel:'pickup-in-point',pickupPointId:point(code).pickupPointId,
      pickupStoreInfo:{friendlyName:'Pague Menos (Loja '+Number(code)+')'}}));
    if(delivery) slas.push({deliveryChannel:'delivery',id:'Entrega'});
    return Response.json({items:items.map(i=>({...i,availability:'available',sellingPrice:900})),
      logisticsInfo:items.map((i,itemIndex)=>({itemIndex,itemId:i.id,slas}))});
  });
  const {retailer}=await import('./index.js');
  const local=await retailer.local(offer,at,2);
  const joint=await retailer.basket([{offer,quantity:2},{offer:other,quantity:1}],at);
  assert.equal(reads,2);
  for(const q of [local,...joint]) {
    assert.deepEqual(q.methods.map(m=>m.directoryBranchId ?? m.channel),['5','delivery']);
    assert.deepEqual(q.pickupVerification,{status:'incomplete',otherBannerPoints:1,unknownPoints:1});
    assert.equal(q.branchQuantity,undefined);
  }
  points=['0006']; delivery=false;
  const excluded=await retailer.local(offer,at,1);
  assert.equal(excluded.localStatus,'unverified');
  assert.equal(excluded.currentPrice,12);
  assert.deepEqual(excluded.methods,[]);
  assert.deepEqual(excluded.pickupVerification,{status:'verified',otherBannerPoints:1,unknownPoints:0});
  failDirectory=true;
  assert.equal((await retailer.local(offer,at)).localStatus,'lookup_failed');
  delivery=true;
  const partial=await retailer.local(offer,at);
  assert.equal(partial.localStatus,'available');
  assert.equal(partial.pickupVerification.status,'directory_failed');
  assert.deepEqual(partial.methods.map(m=>m.channel),['delivery']);
  assert.equal(partial.currentPrice,9);
  points=[];
  await retailer.local(offer,at);
  assert.equal(reads,5,'delivery alone does not require a branch check');
});

test('a reused branch code cannot move checkout pickup to another municipality',async()=>{
  const offer={sku:'19',sellerId:'1',currentPrice:12,priceScope:'anonymous_online'};
  const branch=store(42,'PAGUE MENOS',{cidade:'São Luís',uf:'MA'});
  let checkoutAddress, pointAddress;
  const request=async (url,options)=>{
    if (url.pathname.includes('get-store-base-by-coordinates')) return Response.json({sortedStores:[branch]});
    assert.ok(url.pathname.endsWith('/simulation'));
    const {items}=JSON.parse(options.body);
    const pickup={deliveryChannel:'pickup-in-point',pickupPointId:point('0042').pickupPointId,
      pickupStoreInfo:{friendlyName:'Pague Menos (Loja 42)',address:checkoutAddress}};
    return Response.json({items:items.map(i=>({...i,availability:'available',sellingPrice:900})),
      pickupPoints:[{id:'unrelated',address:{city:'Outra cidade',state:'BA'}},{id:pickup.pickupPointId,address:pointAddress}],
      logisticsInfo:items.map((i,itemIndex)=>({itemIndex,itemId:i.id,slas:[pickup]}))});
  };
  const catalog=createRetailer({name:'Pague Menos',site:'https://example.org'},request);
  const retailer=withVerifiedPickup(catalog,'paguemenos',origin=>pickupDirectory(origin,request));
  for (const [address,expected,listed] of [
    [{city:'Imperatriz',state:'MA'},'unverified'], [{city:'São Luís',state:'PI'},'unverified'],
    [{city:'SAO LUIS',state:'ma',postalCode:'65000-000'},'available'], [{},'available'],
    [undefined,'unverified',{city:'Imperatriz',state:'MA'}],
    [{state:'MA'},'unverified',{city:'Imperatriz'}],
    [{city:'São Luís',state:'MA'},'unverified',{city:'Imperatriz',state:'MA'}],
    [undefined,'available',{city:'São Luís',state:'MA'}],
  ]) {
    checkoutAddress=address;
    pointAddress=listed;
    const [a,b]=await retailer.basket([{offer,quantity:1},{offer:{...offer,sku:'20'},quantity:1}],at);
    for (const q of [a,b,await retailer.local(offer,at)]) {
      assert.equal(q.localStatus,expected);
      assert.equal(q.pickupVerification.unknownPoints,expected==='available' ? 0 : 1);
      assert.deepEqual(q.methods.map(m=>m.directoryBranchId),expected==='available' ? ['42'] : []);
    }
  }
});
