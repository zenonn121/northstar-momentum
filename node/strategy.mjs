import { LIMITS } from './config.mjs';
import {
  clipOrderNotional,
  formatQty,
  grossExposureCap,
  maxBuyNotionalFromBuyingPower,
  momentumOn,
  realizedVol,
  sharesForNotional,
  splitQty,
  targetWeights,
} from './sizing.mjs';
import { deleverOrders, flattenOrders } from './risk.mjs';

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

function pushSplit(orders, { symbol, side, qty, price, equity, limits, instruments, reason, reduceOnly }) {
  const inst = instruments[symbol] ?? { qty_increment: '1', min_qty: '1' };
  const inc = Number(inst.qty_increment ?? 1) || 1;
  const minQty = Number(inst.min_qty ?? 1) || 1;
  const chunks = splitQty(qty, price, equity, limits, inc, minQty);
  for (const chunk of chunks) {
    const formatted = formatQty(chunk, inc);
    if (!formatted) continue;
    orders.push({ symbol, side, qty: formatted, reason, reduceOnly: Boolean(reduceOnly) });
  }
}

export function buildPlan({
  equity,
  cash,
  buyingPower,
  longMarketValue,
  positions,
  quotes,
  instruments,
  sessionFills,
  windowFills,
  halted,
  delever,
  limits = LIMITS,
}) {
  const held = posMap(positions);
  if (halted) {
    return { action: 'flatten', orders: flattenOrders(positions), reason: 'risk_halt' };
  }
  if (delever) {
    const orders = deleverOrders(positions, quotes, equity, limits.deleverGrossFrac, limits);
    return { action: orders.length ? 'delever' : 'hold', orders, reason: 'margin_delever' };
  }

  const vols = {};
  const momentum = {};
  for (const symbol of Object.keys(quotes)) {
    const q = quotes[symbol];
    vols[symbol] = realizedVol(q.closes);
    momentum[symbol] = momentumOn(q.closes);
  }
  if (Object.keys(quotes).length === 0) {
    return { action: 'hold', orders: [], reason: 'no_prices' };
  }

  const symbols = Object.keys(quotes);
  const weights = targetWeights({ symbols, vols, momentum, limits });
  const grossCap = grossExposureCap(equity, buyingPower, longMarketValue, limits);
  const weightGross = symbols.reduce((a, s) => a + (weights[s] ?? 0), 0);
  if (weightGross > 0 && equity * weightGross > grossCap) {
    const scale = grossCap / (equity * weightGross);
    for (const s of symbols) weights[s] *= scale;
  }

  const orders = [];
  let bpLeft = maxBuyNotionalFromBuyingPower(buyingPower, limits);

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
      const spend = Math.min(delta, room, bpLeft);
      const qty = sharesForNotional(spend, price, inc, minQty);
      if (qty >= minQty) {
        pushSplit(orders, {
          symbol,
          side: 'buy',
          qty,
          price,
          equity,
          limits,
          instruments,
          reason: 'rebalance_up',
        });
        bpLeft = Math.max(0, bpLeft - qty * price);
      }
    } else if (delta < -limits.minTradeNotional && qtyHeld > 0) {
      const sellNotional = Math.min(-delta, currentNotional);
      let qty = sharesForNotional(sellNotional, price, inc, minQty);
      qty = Math.min(qty, qtyHeld);
      if (qty >= minQty) {
        const closeAll = qtyHeld - qty < minQty;
        if (closeAll) {
          orders.push({
            symbol,
            side: 'sell',
            qty: String(pos.qty),
            reason: 'rebalance_down',
            reduceOnly: true,
          });
        } else {
          pushSplit(orders, {
            symbol,
            side: 'sell',
            qty,
            price,
            equity,
            limits,
            instruments,
            reason: 'rebalance_down',
            reduceOnly: true,
          });
        }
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
          reduceOnly: true,
        });
      } else if (bpLeft > price * qty) {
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
    orders: orders.slice(0, limits.maxOrdersPerCycle ?? 10),
    weights,
    vols,
    momentum,
    reason: orders.length ? 'rebalance_or_activity' : 'on_target',
  };
}
