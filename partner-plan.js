import { hasPickupOffer, physicalShopping, permitsStockExpansion, referenceDetails } from './branch-shopping.js';
import { inventoryConfig } from './branch-inventory.js';
import { maxCheckoutLines } from './vtex.js';
import { crossRetailerPlans, numberedOffers } from './pickup-plans.js';
import { fixedStoreSource, quoteLocalOptions, quotePresentationOptions } from './compare.js';
import { resolveMedication } from 'drogasil-cli';
import { matchesRetailBrandLine } from 'drogasil-cli/medication-catalog';
import { retailerComparison, retailerBasket, tableLabel } from 'drogasil-cli/retailer-workflows';

const words = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu,'')
  .toLowerCase().replace(/[^\p{L}0-9]+/gu,' ').trim();

export function matchesRequestedBrand(product,requested,query) {
  const brand = words(product.brand), family = words(requested);
  if (family && product.type === 'Genérico' && words(product.manufacturer) === family) return true;
  const trade = words(product.requestedTradeName);
  if (trade && product.role === 'requested') {
    if (trade === family) return true;
    if (product.matchBasis === 'verified_drop_presentation_and_barcode' && family.startsWith(trade+' ') &&
        (words(product.requestedReferenceTitle)+' ').startsWith(family+' ')) return true;
  }
  if (!brand || !family) return false;
  if (brand === family || matchesRetailBrandLine(product,requested)) return true;
  // Some clients put only the product line in the brand field. Require the
  // shopper's full phrase to independently identify the same brand, line and volume.
  if (query && matchesRetailBrandLine(product,query) && matchesRetailBrandLine(product,brand+' '+family)) {
    const requestedWords = new Set(words(query).split(' '));
    if (family.split(' ').every(word => requestedWords.has(word))) return true;
  }
  // The family must name this retailer-declared brand and appear verbatim
  // in the title. A competitor mentioning the same line cannot qualify.
  return (' '+family+' ').includes(' '+brand+' ') && (' '+words(product.name)+' ').includes(' '+family+' ');
}

// A shopper may abbreviate a generic manufacturer to the first complete word.
// Take a shortened name only when the product title confirms the full catalog
// brand and exactly one distinct brand in this presentation fits it.
export function selectBrandOptions(products, requested, includeGenerics, query) {
  const exact = products.filter(p => matchesRequestedBrand(p,requested,query));
  const accepted = new Set(exact);
  const short = words(requested);
  if (!exact.length && /^\p{L}{4,}$/u.test(short) &&
      !['laboratorio','laboratorios','industria','grupo','generico','pharma','farma'].includes(short)) {
    const candidates = products.filter(p => {
      const brand = words(p.brand);
      return p.type === 'Genérico' && brand.startsWith(short+' ') &&
        (' '+words(p.name)+' ').includes(' '+brand+' ');
    });
    const names = [...new Set(candidates.map(p=>words(p.brand)))];
    if (names.length > 1) return {needsBrandChoice:true, brands:[...new Set(candidates.map(p=>p.brand))], products:[]};
    for (const p of candidates) accepted.add(p);
  }
  return {products:products.filter(p => accepted.has(p) ||
    (includeGenerics && p.role === 'generic' && p.type === 'Genérico'))};
}

// A normal name comparison only needs two distinct results to ask which pack.
// A returning shopper may have chosen a later result in a previous catalog page.
function selectedCatalog(source, sku) {
  const scoped = Object.create(source);
  scoped.search = async (query, page, limit) => {
    const initial = await source.search(query, page, limit);
    if (page !== 1 || limit !== 2 || initial.some(row => row.sku === sku) ||
        new Set(initial.map(row => row.sku)).size < 2) return initial;

    const seen = new Set();
    for (let nextPage = 1; ; nextPage++) {
      const rows = await source.search(query, nextPage, 50);
      const selected = rows.filter(row => row.sku === sku);
      if (selected.length) return selected;
      const previous = seen.size;
      for (const row of rows) seen.add(row.sku);
      if (rows.length < 50 || seen.size === previous) return initial;
    }
  };
  return scoped;
}

async function comparisonForItem(retailer, source, item) {
  const namedSelection = item.sku && !/^\d+$/.test(item.query);
  const query = namedSelection ? item.query : item.sku ?? item.query;
  const includeGenerics = Boolean(item.includeGenerics || item.genericOnly) && (!item.sku || Boolean(namedSelection));
  const comparison = await retailerComparison({retailer, query, includeGenerics},
    namedSelection ? selectedCatalog(source, item.sku) : source);
  if (!namedSelection && !item.sellerId) return comparison;

  // Keep the verified trade name, presentation and seller attached to the choice.
  const {candidates, products, ...summary} = comparison;
  const pack = (products ?? candidates ?? []).filter(row => row.sku === (item.sku ?? item.query));
  const selected = item.sellerId ? pack.filter(row=>row.sellerId===item.sellerId) : pack;
  if (selected.length) return {...summary, status:candidates ? 'matches' : summary.status, products:selected};
  const missing = pack.length && item.sellerId ? 'selected_offer_unavailable' : 'selected_presentation_unverified';
  const status = ['source_failed','partial'].includes(summary.status) ? summary.status : missing;
  return {...summary, status, products:[]};
}

export async function quoteShoppingList(retailer, source, items, origin, resolve = resolveMedication, options = {}) {
  const pendingBrandItems = [];
  for (const [index,item] of items.entries()) {
    if (item.excludedBySelection || item.sku || /^\d+$/.test(item.query) || item.includeGenerics !== undefined || item.genericOnly || item.brand) continue;
    if ((await resolve(item.query)).kind === 'brand') pendingBrandItems.push({label:tableLabel(index),name:item.query});
  }
  if (pendingBrandItems.length) return {retailerId:retailer,status:'needs_generic_preference',
    pendingBrands:pendingBrandItems.map(item=>item.name),pendingBrandItems};
  const config = inventoryConfig(retailer);
  const includeInventory = Boolean(config || options.store || options.expandSearch);
  const selections = [], lines = [], tables = [];
  async function withInventory(checkout) {
    checkout.tables = checkout.tables.map((table,i) => ({...table,label:tableLabel(i)}));
    if (!includeInventory) return checkout;
    const physical = await physicalShopping(retailer, source, items, selections, origin,
      {...options, allowExpansion:permitsStockExpansion(checkout)}, config);
    return {...physical, checkout};
  }
  for (const item of items) {
    if (item.excludedBySelection) {
      selections.push({status:'selected_at_other_retailer',products:[]});
      tables.push({query:item.query,status:'selected_at_other_retailer',choices:[]});
      continue;
    }
    let selection;
    try { selection = await comparisonForItem(retailer,source,item); }
    catch (error) {
      if (!includeInventory) throw error;
      selection = {status:'catalog_lookup_failed',products:[]};
    }
    if (selection.comparisonOptions?.length) {
      const filterManufacturer = item.brand && words(item.brand)!==words(selection.requestedBrand?.name);
      const relevant = item.sku ? [] : filterManufacturer ?
        selectBrandOptions(selection.comparisonOptions,item.brand,false).products : selection.comparisonOptions;
      selection = await quotePresentationOptions({...selection,comparisonOptions:relevant},source,origin,item.quantity ?? 1);
    }
    let rows=selection.products ?? [];
    if (item.genericOnly) rows=rows.filter(p=>p.type==='Genérico');
    if (item.brand && rows.length) {
      const choice = selectBrandOptions(rows,item.brand,item.includeGenerics,item.query);
      if (choice.needsBrandChoice) {
        selections.push({...selection, status:'choose_manufacturer', products:[], brands:choice.brands});
        tables.push({query:item.query,status:'choose_manufacturer',brands:choice.brands,choices:[]});
        continue;
      }
      rows = choice.products;
      if (!rows.length) {
        selections.push({...selection, status:'requested_brand_not_found', products:[]});
        tables.push({query:item.query,status:'requested_brand_not_found',brand:item.brand,choices:[]});
        continue;
      }
    }
    selections.push({...selection, products:rows});
    if (items.length === 1 && ((source.fixedStore && !selection.candidates) || selection.scope === 'direct_requested_pack' || selection.scope === 'equivalents_in_reference_catalog' || selection.scope === 'verified_drop_presentation') && rows.length) {
      const result = await quoteLocalOptions({...selection, products:rows}, source, origin, item.quantity ?? 1);
      const available = result.products.some(p => p.localStatus === 'available');
      const status = result.status === 'source_failed' ? 'source_failed' : available ? 'fulfillable' :
        (result.status === 'partial' || result.unverified?.length || result.products.some(p => p.localStatus !== 'unavailable')) ? 'unverified' : 'unavailable';
      return withInventory({ ...result, status, quoteStatus:result.status, planningScope:'one_pack_alternatives',
        tables:[{query:item.query, status, choices:result.products, ...referenceDetails(selection)}], routeStatus:'branch_inventory_unverified' });
    }
    const choices=new Set(rows.map(p=>p.sku));
    const verifiedChoices = rows.filter(row=>row.sku && row.sellerId).map(({sku,sellerId})=>({sku,sellerId}));
    tables.push({query:item.query,status:selection.status,choices:selection.candidates??rows,verifiedChoices,
      ...referenceDetails(selection)});
    if (choices.size===1) {
      const sellers = new Set(rows.map(row=>row.sellerId));
      lines.push({sku:rows[0].sku, quantity:item.quantity ?? 1, ...(sellers.size===1 && rows[0].sellerId && {sellerId:rows[0].sellerId})});
    }
  }
  if(lines.length!==items.length) return withInventory({retailerId:retailer,status:'choose_products',tables});
  // Keep the item tables so the planner can quote smaller pickup groups.
  if (new Set(lines.map(line => JSON.stringify([line.sku,line.sellerId]))).size > maxCheckoutLines)
    return withInventory({retailerId:retailer,status:'checkout_group_limit',tables});
  let checkout;
  try { checkout = await retailerBasket({retailer,items:lines,zipcode:origin},source); }
  catch (error) {
    if (!includeInventory) throw error;
    checkout = {retailerId:retailer,status:'source_failed',items:[]};
  }
  return withInventory({...checkout,tables, planningScope:'whole_basket_fulfillment',routeStatus:'branch_inventory_unverified'});
}

// Catalog reads can recur for several candidate baskets in one shopping request.
// Checkout quotes still use the retailer and origin for that request.
export function shoppingSource(source) {
  const cached = Object.create(source);
  for (const name of ['product','search','byGtin','stores']) {
    if (typeof source[name] !== 'function') continue;
    const reads = new Map();
    cached[name] = (...args) => {
      const key = JSON.stringify(args);
      if (!reads.has(key)) reads.set(key,source[name](...args));
      return reads.get(key);
    };
  }
  return cached;
}

export function quoteChosenOffers(retailer,source,lines,origin) {
  return retailerBasket({retailer,zipcode:origin,items:lines.map(line=>({
    sku:line.selectedSku,sellerId:line.sellerId,quantity:line.quantity ?? 1,
  }))},source);
}

export async function planShoppingList(retailer,provider,items,origin,store,expandSearch = false) {
  let source = shoppingSource(provider);
  if (store) source = fixedStoreSource(retailer, source, origin, store);
  const result = await planWithSource(retailer,source,items,origin,{store,expandSearch});
  const withStores = store ? await source.withStoreEvidence(result) : result;
  if (!withStores.tables) return withStores;
  const optionTables = withStores.pickupPlans?.optionTables ?? numberedOffers([{...withStores,retailerId:retailer}],items);
  return {...withStores,optionTables};
}

async function planWithSource(retailer,source,items,origin,options) {
  const raw = await quoteShoppingList(retailer,source,items,origin,undefined,options);
  if (raw.stockEvidence === 'retailer_branch_snapshot' && (raw.status === 'complete' || !hasPickupOffer(raw.checkout))) return raw;
  const {checkout, ...inventory} = raw;
  const result = checkout ? {...checkout, purchase:inventory} : raw;
  if (items.length < 2 || result.pendingBrands) return result;
  const pickupPlans = await crossRetailerPlans([{...result,retailerId:retailer}],items,(_,indices,chosen) =>
    chosen ? quoteChosenOffers(retailer,source,chosen,origin) :
      quoteShoppingList(retailer,source,indices.map(i=>items[i]),origin).then(subset => subset.checkout ?? subset));
  return {...result,pickupPlans};
}

export function shoppingItems(words, flags) {
  const items=words.map(query=>({query,quantity:1}));
  for(const key of ['quantity','sku','brand','generic','brand-only','include-generics']) {
    for(const selection of flags[key]??[]) {
      const toggle=['generic','brand-only','include-generics'].includes(key);
      const match=(toggle ? /^([A-Z]+)$/i : /^([A-Z]+)=(.+)$/i).exec(selection);
      if(!match) throw new TypeError('Invalid item selection: '+selection);
      const position=[...match[1].toUpperCase()].reduce((n,char)=>n*26+char.charCodeAt(0)-64,0)-1;
      const item=items[position];
      if(!item) throw new TypeError('Unknown item: '+match[1]);
      if(key==='quantity') {
        item.quantity=Number(match[2]);
        if(!Number.isSafeInteger(item.quantity)||item.quantity<1) throw new TypeError('Invalid requested quantity');
      } else if(key==='sku') {
        const offer=/^(\d+)(?:@([^\s@]{1,100}))?$/.exec(match[2]);
        if(!offer) throw new TypeError('Expected a retailer SKU');
        item.sku=offer[1];
        if (offer[2]) item.sellerId=offer[2];
        else delete item.sellerId;
      } else if(key==='brand') item.brand=match[2];
      else if(key==='generic') item.genericOnly=true;
      else {
        if(item.includeGenerics!==undefined) throw new TypeError('Conflicting generic preferences');
        item.includeGenerics=key==='include-generics';
      }
      if(item.genericOnly && (item.brand || item.includeGenerics===false)) throw new TypeError('Conflicting brand and generic choices');
    }
  }
  return items;
}
