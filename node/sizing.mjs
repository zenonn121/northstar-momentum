/** Volatility-scaled long-only sizing. Caps sit well under the venue 25% order limit. */

export function realizedVol(closes) {
  const xs = (closes ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (xs.length < 6) return null;
  const rets = [];
  for (let i = 1; i < xs.length; i += 1) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const vol = Math.sqrt(Math.max(varSum, 0));
  return Number.isFinite(vol) && vol > 0 ? vol : null;
}

export function sma(closes, n) {
  const xs = (closes ?? []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
  if (xs.length < n) return null;
  const slice = xs.slice(-n);
  return slice.reduce((a, b) => a + b, 0) / n;
}

export function momentumOn(closes) {
  const last = Number(closes?.[closes.length - 1]);
  const fast = sma(closes, 5);
  const slow = sma(closes, 10);
  if (!Number.isFinite(last) || fast == null || slow == null) return false;
  return last > slow && fast >= slow;
}

/** Intraday trend: last print above the session open, or above the prior close. */
export function intradayStrength(quote) {
  const openRet = Number(quote?.openReturn);
  const dayRet = Number(quote?.dayReturn);
  if (Number.isFinite(openRet)) return openRet;
  if (Number.isFinite(dayRet)) return dayRet;
  return null;
}

export function trendEntry(quote, closes) {
  const strength = intradayStrength(quote);
  if (!(strength > 0)) return false;
  return momentumOn(closes) || strength > 0.004;
}

export function clip(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Inverse-vol weights for names whose momentum is on, scaled so portfolio
 * daily vol stays near targetDailyVol, then clipped by name and gross caps.
 */
export function targetWeights({ symbols, vols, momentum, limits }) {
  const inv = [];
  for (const symbol of symbols) {
    const vol = vols[symbol];
    if (!momentum[symbol] || !Number.isFinite(vol) || vol <= 0) continue;
    inv.push({ symbol, invVol: 1 / vol, vol });
  }
  const weights = Object.fromEntries(symbols.map((s) => [s, 0]));
  if (inv.length === 0) return weights;

  const invSum = inv.reduce((a, b) => a + b.invVol, 0);
  let raw = inv.map((row) => ({ ...row, w: row.invVol / invSum }));

  const portVol = Math.sqrt(raw.reduce((a, b) => a + (b.w * b.vol) ** 2, 0));
  const grossTarget = portVol > 0
    ? clip(limits.targetDailyVol / portVol, 0, limits.maxGrossFrac)
    : 0;
  raw = raw.map((row) => ({ ...row, w: row.w * grossTarget }));

  for (const row of raw) {
    weights[row.symbol] = clip(row.w, 0, limits.maxNameFrac);
  }
  const cappedGross = symbols.reduce((a, s) => a + weights[s], 0);
  if (cappedGross > limits.maxGrossFrac && cappedGross > 0) {
    const g = limits.maxGrossFrac / cappedGross;
    for (const s of symbols) weights[s] *= g;
  }
  return weights;
}

export function sharesForNotional(notional, price, qtyIncrement = 1, minQty = 1) {
  if (!(notional > 0) || !(price > 0)) return 0;
  const inc = qtyIncrement > 0 ? qtyIncrement : 1;
  let qty = Math.floor(notional / price / inc) * inc;
  if (qty > 0 && qty < minQty) qty = 0;
  return qty;
}

export function formatQty(qty, increment = 1) {
  const n = Number(qty);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (increment >= 1) return String(Math.round(n));
  const decimals = Math.max(0, Math.min(8, Math.ceil(-Math.log10(increment))));
  return n.toFixed(decimals).replace(/\.?0+$/, '');
}

export function formatMoney(n) {
  return (Math.round(Number(n) * 100) / 100).toFixed(2);
}

/** Hard clip so no opening order approaches the venue 25% equity cap. */
export function clipOrderNotional(notional, equity, limits) {
  if (!(equity > 0) || !(notional > 0)) return 0;
  const cap = Math.min(limits.maxOrderFrac, limits.venueOrderCap * 0.8) * equity;
  return Math.min(notional, cap);
}

/** Split a share quantity into chunks that each stay under the per-order cap. */
export function splitQty(totalQty, price, equity, limits, qtyIncrement = 1, minQty = 1) {
  const qty = Number(totalQty);
  if (!(qty > 0) || !(price > 0) || !(equity > 0)) return [];
  const maxNotional = clipOrderNotional(equity * limits.maxOrderFrac, equity, limits);
  const maxShares = Math.max(minQty, sharesForNotional(maxNotional, price, qtyIncrement, minQty) || minQty);
  const chunks = [];
  let left = qty;
  while (left >= minQty) {
    const take = Math.min(left, maxShares);
    const rounded = qtyIncrement >= 1 ? Math.floor(take) : take;
    if (!(rounded >= minQty)) break;
    chunks.push(rounded);
    left -= rounded;
  }
  return chunks;
}

/**
 * predicted.gg buying_power is notional room up to 2x equity (2*equity - gross),
 * not margin dollars. Allowed new buys = buying_power * buyingPowerUseFrac.
 */
export function maxBuyNotionalFromBuyingPower(buyingPower, limits) {
  const bp = Number(buyingPower);
  if (!Number.isFinite(bp) || bp <= 0) return 0;
  return bp * (limits.buyingPowerUseFrac ?? 1);
}

/** Cap gross so implied 25% maintenance stays above the flatten cushion. */
export function maintenanceSafeGrossFrac(limits) {
  const maint = limits.maintenanceMarginRate ?? 0.25;
  const flatten = limits.maintenanceFlattenRatio ?? 1.25;
  const safe = 1 / (maint * flatten);
  return Math.min(limits.maxGrossFrac, limits.venueMaxLeverage ?? 2, safe);
}

export function grossExposureCap(equity, buyingPower, longMarketValue, limits) {
  const eq = Number(equity);
  if (!(eq > 0)) return 0;
  const hard = Math.min(limits.maxGrossFrac, limits.venueMaxLeverage ?? 2, limits.safeGrossFrac ?? limits.maxGrossFrac) * eq;
  const room = maxBuyNotionalFromBuyingPower(buyingPower, limits);
  const current = Math.max(0, Number(longMarketValue) || 0);
  return Math.min(hard, current + room);
}

export function isReduceOrder(order) {
  return order?.side === 'sell' || order?.reduceOnly === true;
}

/** Sells and reduce-only orders first. Truncation keeps every sell. */
export function prioritizeOrders(orders, maxOrders) {
  const sells = [];
  const buys = [];
  for (const order of orders ?? []) {
    if (isReduceOrder(order)) sells.push(order);
    else buys.push(order);
  }
  const cap = Number.isInteger(maxOrders) && maxOrders > 0 ? maxOrders : sells.length + buys.length;
  const keptBuys = buys.slice(0, Math.max(0, cap - sells.length));
  return [...sells, ...keptBuys];
}

export function orderWouldBreachVenueCap(notional, equity, venueCap = 0.25) {
  if (!(equity > 0)) return true;
  return notional / equity > venueCap - 1e-12;
}
