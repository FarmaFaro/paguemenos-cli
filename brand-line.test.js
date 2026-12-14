import assert from 'node:assert/strict';
import test from 'node:test';
import {matchesRequestedBrand} from './partner-plan.js';


test('an abbreviated manufacturer must identify one documented generic brand in the presentation', async()=>{
  const {selectBrandOptions}=await import('./partner-plan.js');
  const prati={name:'Paracetamol 750 mg Genérico Prati-Donaduzzi',brand:'Prati Donaduzzi',type:'Genérico',role:'requested'};
  const other={...prati,brand:'Acme',name:'Paracetamol Genérico Acme',role:'generic'};
  assert.deepEqual(selectBrandOptions([prati,other],'Prati',false).products,[prati]);
  assert.deepEqual(selectBrandOptions([prati,other],'Prati',true).products,[prati,other]);
  for (const p of [{...prati,name:'Paracetamol genérico de outro fabricante'},
      {...prati,type:'Não informado'},{...prati,brand:'Pratissimo Donaduzzi'}]) {
    assert.deepEqual(selectBrandOptions([p],'Prati',false).products,[]);
  }
  assert.deepEqual(selectBrandOptions([prati],'Prat',false).products,[]);
  const namesake={...prati,name:'Paracetamol genérico Prati Dois',brand:'Prati Dois'};
  const ambiguity=selectBrandOptions([prati,namesake],'Prati',false);
  assert.equal(ambiguity.needsBrandChoice,true); assert.deepEqual(ambiguity.products,[]);
});

test('a selection narrows the named catalog result and cannot substitute a different presentation',async()=>{
  const {quoteShoppingList}=await import('./partner-plan.js');
  const product=sku=>({sku,sellerId:'1',brand:'Exemplo',name:'Spray nasal Exemplo',currentPrice:5});
  const quoted=[];
  const source={search:async()=>[product('10'),product('20')],product:async sku=>[product(sku)],
    basket:async lines=>{quoted.push(...lines);return lines.map(({offer,quantity})=>({...offer,requestedQuantity:quantity,
      localStatus:'available',methods:[{channel:'pickup-in-point',pickupPointId:'local'}]}));}};
  const ask=sku=>quoteShoppingList('paguemenos',source,[{query:'Spray nasal Exemplo',sku,brand:'Exemplo',includeGenerics:false}],'01001000');
  const picked=await ask('20');
  assert.equal(picked.status,'fulfillable');
  assert.deepEqual(picked.tables[0].choices.map(p=>p.sku),['20']);
  const stale=await ask('30');
  assert.equal(stale.tables[0].status,'selected_presentation_unverified'); assert.deepEqual(stale.tables[0].choices,[]);
  assert.deepEqual(quoted.map(line=>line.offer.sku),['20']);
});

test('a previously selected pack retains its seller beyond the two initial hits', async () => {
  const {quoteShoppingList} = await import('./partner-plan.js');
  const products = Array.from({length:58}, (_, i) => ({
    sku:String(i+1), sellerId:'loja', name:'Spray nasal Exemplo '+(i+1)+' mL', brand:'Exemplo', currentPrice:4,
  }));
  const pages = [];
  const source = {
    search:async (query, page, limit) => {
      assert.equal(query, 'Spray nasal Exemplo');
      pages.push([page,limit]);
      return products.slice((page-1)*limit, page*limit);
    },
    product:async sku => products.filter(row => row.sku === sku),
    basket:async lines => lines.map(({offer,quantity}) => ({...offer,requestedQuantity:quantity,localStatus:'available',methods:[]})),
  };
  const result = await quoteShoppingList('drogariasaopaulo', source, [
    {query:'Spray nasal Exemplo', sku:'56', includeGenerics:false},
  ], '01001000');
  assert.equal(result.status,'fulfillable');
  assert.deepEqual(result.tables[0].verifiedChoices,[{sku:'56',sellerId:'loja'}]);
  assert.deepEqual(pages,[[1,2],[1,50],[2,50]]);
});

test('a refreshed offer keeps the selected seller and reports a withdrawn offer without switching',async()=>{
  const {quoteShoppingList,shoppingItems}=await import('./partner-plan.js');
  const packs=['loja','parceiro'].map(sellerId=>({sku:'11',sellerId,name:'Spray nasal Exemplo',brand:'Exemplo'}));
  const quoted=[];
  const source={search:async()=>packs,product:async()=>packs,
    basket:async lines=>lines.map(({offer,quantity})=>{
      quoted.push([offer.sellerId,quantity]);
      return {...offer,requestedQuantity:quantity,localStatus:'available',currentPrice:9,methods:[]};
    })};
  const selected={sku:'11',sellerId:'parceiro',quantity:2};
  for (const retailer of ['paguemenos','drogariasaopaulo']) {
    for (const query of ['Spray nasal Exemplo','11']) {
      const result=await quoteShoppingList(retailer,source,[{...selected,query}],'01001000');
      assert.equal(result.status,'fulfillable');
      assert.deepEqual(result.tables[0].verifiedChoices,[{sku:'11',sellerId:'parceiro'}]);
      assert.deepEqual(result.items.map(p=>p.sellerId),['parceiro']);
    }
    const stale=await quoteShoppingList(retailer,source,[{...selected,query:'Spray nasal Exemplo',sellerId:'antigo'}],'01001000');
    assert.equal(stale.tables[0].status,'selected_offer_unavailable');
    assert.deepEqual(stale.tables[0].choices,[]);
  }
  assert.deepEqual(quoted,Array.from({length:4},()=>['parceiro',2]));
  assert.deepEqual(shoppingItems(['Spray nasal Exemplo'],{sku:['A=11@parceiro'],quantity:['A=2']}),
    [{query:'Spray nasal Exemplo',...selected}]);
});

test('a shopper can say the brand and product line together',()=>{
  const p={brand:'Marca',name:'Solução fisiológica Marca Linha Plus 100 ml'};
  for(const name of ['Marca','Marca Linha','MÁRCA LINHA PLUS']) assert.equal(matchesRequestedBrand(p,name),true);
  for(const name of ['Mar','Linha Plus','Marca Linha Forte','Outra Marca']) assert.equal(matchesRequestedBrand(p,name),false);
  assert.equal(matchesRequestedBrand({...p,brand:'Outra'},'Marca Linha'),false);
});

test('a retailer that labels the manufacturer can use the verified title of the identical pack',()=>{
  const product={role:'requested',name:'Patz solução gotas 20 ml',brand:'EMS',requestedTradeName:'Patz',
    requestedReferenceTitle:'PATZ GTS Hemitartarato de Zolpidem 10mg/ml Solução Gotas 20ml',
    matchBasis:'verified_drop_presentation_and_barcode'};
  assert.ok(matchesRequestedBrand(product,'Patz GTS'));
  for (const name of ['Patz GT','Patz GTS XR','Outra GTS']) assert.equal(matchesRequestedBrand(product,name),false);
  for (const change of [{role:'generic'},{matchBasis:'title'},{requestedReferenceTitle:'Outro Patz GTS'}])
    assert.equal(matchesRequestedBrand({...product,...change},'Patz GTS'),false);
});

test('a shopper can retain the retail line with the brand at the end',()=>{
  const requested='Pro Soro Dauf';
  const product={brand:'Dauf',name:'Solução Fisiológica Dauf Pro Soro 0,9% 500ml'};
  assert.ok(matchesRequestedBrand(product,requested));
  assert.equal(matchesRequestedBrand({...product,brand:'Concorrente'},requested),false);
});

test('a separately supplied product line still requires the full query to identify its catalog brand and pack', async () => {
  const {selectBrandOptions} = await import('./partner-plan.js');
  for (const [brand,line] of [['Dauf','Pro Soro'],['Marca Exemplo','Linha Plus']]) {
    const query = line+' '+brand+' de 500 mL';
    const target = {brand, name:'Solução '+brand+' '+line+' 0,9% 500ml'};
    const rows = [target, {...target, name:target.name.replace('500ml','100ml')},
      {...target,brand:'Outra marca'}, {...target,name:'Kit 2 x '+target.name}];
    assert.deepEqual(selectBrandOptions(rows,line,false,query).products,[target]);
    for (const other of [line+' de 500 mL', line+' Outra Marca 500ml', line+' '+brand+' 10 mg', line+' '+brand+' 250ml']) {
      assert.deepEqual(selectBrandOptions(rows,line,false,other).products,[],other);
    }
    assert.deepEqual(selectBrandOptions(rows,'Outra linha',false,query).products,[]);
  }
});
