// A quote can identify the requested branch even when the directory omits
// another pickup point. Keep the original counts on the quote for provenance.
export function pickupVerificationStatus(row) {
  const status = row.pickupVerification?.status;
  return status === 'incomplete' && row.pickupAtStore === 'offered' ? 'verified' : status;
}

function placeName(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{M}/gu,'')
    .toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim();
}

// A matching branch code can still point to a different municipality.
// Compare the published locality, allowing for accents and address formatting.
export function pickupPlaceConflicts(address, city, state) {
  if (!address) return false;
  const checkoutState = placeName(address.state);
  const directoryState = placeName(state);
  if (/^[A-Z]{2}$/.test(checkoutState) && /^[A-Z]{2}$/.test(directoryState) && checkoutState !== directoryState) return true;
  const checkoutCity = placeName(address.city);
  const directoryCity = placeName(city);
  return Boolean(checkoutCity && directoryCity && checkoutCity !== directoryCity);
}

// Bind pickup offers to the physical retail banner before returning a purchase option.
export function withVerifiedPickup(catalog, banner, directory) {
  async function basket(lines, origin) {
    const quotes = await catalog.basket(lines, origin);
    if (!quotes.some(q => q.methods.some(m => m.channel === 'pickup-in-point'))) return quotes;
    const roster = await directory(origin).catch(() => null);
    const offers = new Map(lines.map(({offer}) => [JSON.stringify([offer.sku, offer.sellerId]), offer]));
    return quotes.map(quote => {
      if (!quote.methods.some(m => m.channel === 'pickup-in-point')) return quote;
      let unknown = 0, other = 0;
      const methods = [];
      for (const method of quote.methods) {
        if (method.channel !== 'pickup-in-point') { methods.push(method); continue; }
        const entry = method.pickupAddressConflict ? null : roster?.identify(method);
        if (!entry) unknown++;
        else if (entry.banner !== banner) other++;
        else methods.push({...method, directoryBranchId:entry.id, bannerSource:entry.source});
      }
      const pickupVerification = {status:!roster ? 'directory_failed' : unknown ? 'incomplete' : 'verified',
        unknownPoints:unknown, otherBannerPoints:other};
      if (methods.length) return {...quote, methods, pickupVerification};
      const offer = offers.get(JSON.stringify([quote.sku, quote.sellerId]));
      return {...offer, observedAt:quote.observedAt, requestedQuantity:quote.requestedQuantity,
        localStatus:roster ? 'unverified' : 'lookup_failed', methods, pickupVerification};
    });
  }
  return {...catalog, basket, async local(offer, origin, quantity = 1) {
    const [quote] = await basket([{offer, quantity}], origin);
    return quote;
  }};
}
