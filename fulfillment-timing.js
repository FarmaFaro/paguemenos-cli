// Report retailer-local wall times as supplied. A checkout quote never reserves the item.
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const dated = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function validDate(date) {
  if (typeof date !== 'string' || !dated.test(date) || !Number.isFinite(Date.parse(date))) return false;
  const day = date.slice(0,10);
  return new Date(day+'T00:00:00Z').toISOString().startsWith(day+'T');
}

export function fulfillmentTiming(sla, point) {
  const estimate = sla.shippingEstimate;
  const date = sla.shippingEstimateDate;
  const timing = {
    shippingEstimate: typeof estimate === 'string' && /^\d+(?:m|h|d|bd)$/.test(estimate) ? estimate : null,
    shippingEstimateDate: validDate(date) ? date : null,
  };
  if (sla.deliveryChannel !== 'pickup-in-point') return timing;
  const hours = [];
  for (const slot of Array.isArray(point?.businessHours) ? point.businessHours : []) {
    const day = slot?.DayOfWeek;
    if (Number.isInteger(day) && day >= 0 && day <= 6 && clock.test(slot.OpeningTime) && clock.test(slot.ClosingTime)) {
      hours.push({dayOfWeek: day, opens:slot.OpeningTime, closes:slot.ClosingTime});
    }
  }
  return {...timing, pickupHours:hours.length ? hours : null};
}

const units = {m:['minuto','minutos'],h:['hora','horas'],d:['dia','dias'],bd:['dia útil','dias úteis']};
export function describePickupEstimate(method) {
  if (method.shippingEstimateDate) {
    // Keep the offset published by checkout, including when the client is in another time zone.
    const [date,time] = method.shippingEstimateDate.split('T');
    return date.split('-').reverse().join('/') + ' às ' + time.slice(0,5) + ' (' + (time.endsWith('Z') ? 'UTC' : 'UTC'+time.slice(-6)) + ')';
  }
  const parts = /^(\d+)(m|h|d|bd)$/.exec(method.shippingEstimate ?? '');
  return parts ? parts[1]+' '+units[parts[2]][Number(parts[1])===1 ? 0 : 1] : null;
}
