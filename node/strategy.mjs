import { LIMITS } from './config.mjs';
import {
  clipOrderNotional,
  formatQty,
  momentumOn,
  realizedVol,
  sharesForNotional,
  targetWeights,
} from './sizing.mjs';
import { flattenOrders } from './risk.mjs';

function posMap(positions) {
  const map = new Map();
  for (const p of positions ?? []) {
    if (p.asset_class && p.asset_class !== 'stock') continue;
    map.set(p.symbol, p);
  }
  return map;
}

function markPrice(pos, quote) {
  const mark = Number(pos?.mark_price);
  if (Number.isFinite(mark) && mark > 0) return mark;
  const px = Number(quote?.price);
  return Number.isFinite(px) && px > 0 ? px : null;
}

export function buildPlan({
  equity,
  cash,
  positions,
  quotes,
  instruments,
  sessionFills,
  windowFills,
  halted,
  limits = LIMITS,
}) {
  const held = posMap(positions);
  if (halted) {
    return { action: 'flatten', orders: flattenOrders(positions), reason: 'risk_halt' };
  }

  const missing = [];
  const vols = {};
  const momentum = {};
  for (const symbol of Object.keys(quotes)) {
    const q = quotes[symbol];
    const vol = realizedVol(q.closes);
    vols[symbol] = vol;
    momentum[symbol] = momentumOn(q.closes);
    if (vol == null) missing.push(symbol);
  }
  if (Object.keys(quotes).length === 0) {
    return { action: 'hold', orders: [], reason: 'no_prices' };
  }

  const symbols = Object.keys(quotes);
  const weights = targetWeights({ symbols, vols, momentum, limits });
  const orders = [];

  for (const symbol of symbols) {
    const quote = quotes[symbol];
    const pos = held.get(symbol);
    const price = markPrice(pos, quote);
    if (!price) continue;
    const qtyHeld = Number(pos?.qty ?? 0);
    const currentNotional = qtyHeld * price;
    const targetNotional = equity * (weights[symbol] ?? 0);
    const delta = targetNotional - currentNotional;
    const inst = instruments[symbol] ?? { qty_increment: '1', min_qty: '1' };
    const inc = Number(inst.qty_increment ?? 1) || 1;
    const minQty = Number(inst.min_qty ?? 1) || 1;

    if (delta > limits.minTradeNotional) {
      const room = Math.max(0, equity * limits.maxNameFrac - currentNotional);
      const spend = clipOrderNotional(Math.min(delta, room, Number(cash) * 0.5), equity, limits);
      const qty = sharesForNotional(spend, price, inc, minQty);
      if (qty >= minQty) {
        orders.push({ symbol, side: 'buy', qty: formatQty(qty, inc), reason: 'rebalance_up' });
      }
    } else if (delta < -limits.minTradeNotional && qtyHeld > 0) {
      const sellNotional = clipOrderNotional(Math.min(-delta, currentNotional), equity, limits);
      let qty = sharesForNotional(sellNotional, price, inc, minQty);
      qty = Math.min(qty, qtyHeld);
      if (qty >= minQty) {
        const closeAll = qtyHeld - qty < minQty;
        orders.push({
          symbol,
          side: 'sell',
          qty: closeAll ? String(pos.qty) : formatQty(qty, inc),
          reason: 'rebalance_down',
        });
      }
    }
  }

  const needFills =
    sessionFills < limits.fillsPerSessionMin ||
    (windowFills < limits.windowFillFloor && sessionFills < limits.fillsPerSessionTarget);

  if (needFills && sessionFills < limits.fillsPerSessionMax && orders.length === 0) {
    const spy = quotes.SPY;
    const spyPos = held.get('SPY');
    const price = markPrice(spyPos, spy);
    if (price) {
      const inst = instruments.SPY ?? { qty_increment: '1', min_qty: '1' };
      const inc = Number(inst.qty_increment ?? 1) || 1;
      const minQty = Number(inst.min_qty ?? 1) || 1;
      const heldQty = Number(spyPos?.qty ?? 0);
      const notional = clipOrderNotional(limits.activityNotional, equity, limits);
      const qty = Math.max(minQty, sharesForNotional(notional, price, inc, minQty) || minQty);
      if (heldQty >= qty && sessionFills % 2 === 1) {
        orders.push({
          symbol: 'SPY',
          side: 'sell',
          qty: formatQty(Math.min(qty, heldQty), inc),
          reason: 'activity_round_trip',
        });
      } else if (Number(cash) > price * qty) {
        orders.push({
          symbol: 'SPY',
          side: 'buy',
          qty: formatQty(qty, inc),
          reason: 'activity_round_trip',
        });
      }
    }
  }

  return {
    action: orders.length ? 'trade' : 'hold',
    orders: orders.slice(0, 3),
    weights,
    vols,
    momentum,
    reason: orders.length ? 'rebalance_or_activity' : 'on_target',
  };
}
