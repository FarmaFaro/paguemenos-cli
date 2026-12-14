import { readFile } from 'node:fs/promises';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { checkoutOrigin } from './location.js';
import { directoryId } from './fixed-store.js';
import { pickupPlaceConflicts } from './pickup-verification.js';

function number(value, min, max) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).trim().replace(',', '.'));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function phone(area, local) {
  if (local == null || !/^\d{8,9}$/.test(String(local).trim())) return null;
  return /^\d{2}$/.test(String(area).trim()) ? area + ' ' + String(local).trim() : String(local).trim();
}

const decompress = promisify(gunzip);
const inFlightByRequest = new WeakMap();

export async function nationalDirectory() {
  const file = new URL('./data/stores.json.gz',import.meta.url);
  const snapshot = JSON.parse(await decompress(await readFile(file)));
  return {...snapshot, status:'checked', scope:'national_observed', order:'directory',
    stores:snapshot.stores.map(store=>({...store, directoryObservedAt:snapshot.observedAt, directoryScope:'national_observed'}))};
}

async function localDirectory(origin, request) {
  const location = checkoutOrigin(origin);
  const route = location.postalCode
    ? 'get-store-base-by-address/' + location.postalCode
    : 'get-store-base-by-coordinates/' + origin.latitude + '/' + origin.longitude;
  let pending = inFlightByRequest.get(request);
  if (!pending) { pending = new Map(); inFlightByRequest.set(request,pending); }
  if (pending.has(route)) return pending.get(route);
  const loading = fetchDirectoryRows(route, Boolean(location.postalCode), request);
  pending.set(route,loading);
  try { return await loading; }
  finally { pending.delete(route); }
}

async function fetchDirectoryRows(route, byCep, request) {
  const response = await request(new URL('/_v/' + route, 'https://www.paguemenos.com.br'), {signal:AbortSignal.timeout(15000)});
  if (response.status === 204) return [];
  if (!response.ok) throw new Error('Pague Menos locator HTTP ' + response.status);
  const data = await response.json();
  const rows = byCep ? data : data.sortedStores;
  if (!Array.isArray(rows)) throw new Error('Unexpected Pague Menos store directory');
  return rows;
}

function label(value) {
  return String(value ?? '').trim().toUpperCase();
}

function indexedLocations(rows) {
  const byId = new Map();
  for (const row of rows) {
    const code = String(row.cod_loja ?? '').trim();
    if (!/^\d+$/.test(code)) continue;
    const id = code.replace(/^0+(?=\d)/,'');
    const previous = byId.get(id);
    if (previous === null) continue;
    if (previous && ['bandeira','status','endereco','cidade','uf'].some(field => label(previous[field]) !== label(row[field]))) {
      byId.set(id,null);
      continue;
    }
    if (!previous || (number(row.distancia_usuario,0,Infinity) ?? Infinity) <
        (number(previous.distancia_usuario,0,Infinity) ?? Infinity)) byId.set(id,row);
  }
  return byId;
}

export async function pickupDirectory(origin, request = fetch) {
  const byId = indexedLocations(await localDirectory(origin,request));
  return {
    identify(method) {
      const id = directoryId('paguemenos',method);
      const row = byId.get(id);
      if (label(row?.status) !== 'ATIVA' || pickupPlaceConflicts(method.address, row.cidade, row.uf)) return null;
      const banner = label(row?.bandeira);
      if (banner !== 'PAGUE MENOS' && banner !== 'EXTRAFARMA') return null;
      const namedCode = /\bloja\s+(\d+)\b/i.exec(method.branch ?? '');
      if (namedCode && namedCode[1].replace(/^0+(?=\d)/,'') !== id) return null;
      if (banner === 'PAGUE MENOS' && /^\s*extrafarma\b/i.test(method.branch ?? '')) return null;
      return {id:String(row.cod_loja).trim(), banner:banner === 'PAGUE MENOS' ? 'paguemenos' : 'extrafarma', source:'retailer_directory'};
    },
  };
}

export async function stores(origin, request = fetch) {
  if (origin === undefined) return (await nationalDirectory()).stores;
  return directoryBranches(await localDirectory(origin,request));
}

export function directoryBranches(rows) {
  const branches = [];
  for (const row of indexedLocations(rows).values()) {
    if (label(row?.bandeira) !== 'PAGUE MENOS') continue;
    const status = label(row.status);
    if (['INATIVA','INATIVO','FECHADA','FECHADO'].includes(status)) continue;
    const distanceKm = number(row.distancia_usuario, 0, Infinity);
    const hours = { weekdays: row.seg_a_sex || null, saturday: row.sabado || null,
      sunday: row.domingo || null, holidays: row.feriado || null };
    branches.push({
      id:String(row.cod_loja).trim(), storeName: row.nome_loja, distanceKm, status:status || null,
      phone: phone(row.ddd, row.fixo_loja) ?? phone(row.ddd, row.celular_loja),
      hours, openingHours: hours,
      address: {street: row.endereco, district: row.bairro, city: row.cidade, state: row.uf, postalCode: row.cep,
        latitude: number(row.latitude_loja,-90,90), longitude: number(row.longitude,-180,180)},
    });
  }
  return branches.sort((a,b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) || a.id.localeCompare(b.id));
}
