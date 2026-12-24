import { LIMITS } from './config.mjs';
import {
  clipOrderNotional,
  formatQty,
  grossExposureCap,
  maintenanceSafeGrossFrac,
  maxBuyNotionalFromBuyingPower,
  prioritizeOrders,
  realizedVol,
  sharesForNotional,
  splitQty,
  trendEntry,
  intradayStrength,
} from './sizing.mjs';
import { deleverOrders, flattenOrders, proportionalTrimOrders } from './risk.mjs';
import { pendingSymbols } from './pending.mjs';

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

function blendedScore(strength, vol) {
  return Math.max(strength, 0) * (1 + Math.max(vol, 0));
}

export function rankCandidates(quotes, instruments, limits) {
  const qualified = [];
  const rest = [];
  for (const [symbol, quote] of Object.entries(quotes)) {
    const inst = instruments[symbol];
    if (inst?.asset_class && inst.asset_class !== 'stock') continue;
    const strength = intradayStrength(quote) ?? 0;
    const vol = realizedVol(quote.closes) ?? 0.02;
    const row = { symbol, strength, vol, score: blendedScore(strength, vol), quote };
    if (trendEntry(quote, quote.closes)) qualified.push(row);
    else rest.push(row);
  }
  qualified.sort((a, b) => b.score - a.score || b.vol - a.vol);
  rest.sort((a, b) => b.score - a.score || b.vol - a.vol);
  const maxNames = limits.maxNames ?? 4;
  const minNames = limits.minNames ?? 2;
  const picked = qualified.slice(0, maxNames);
  if (picked.length < minNames) {
    for (const row of rest) {
      if (picked.length >= minNames) break;
      if (!(row.strength > 0)) continue;
      picked.push(row);
    }
  }
  return picked.slice(0, maxNames);
}

export function buildPlan({
  equity,
  buyingPower,
  longMarketValue,
  positions,
  quotes,
  instruments,
  sessionFills,
  windowFills,
  halted,
  delever,
  profitLock = null,
  pendingOrders = [],
  limits = LIMITS,
}) {
  const held = posMap(positions);
  if (halted) {
    return { action: 'flatten', orders: prioritizeOrders(flattenOrders(positions), limits.maxOrdersPerCycle), reason: 'risk_halt' };
  }
  if (profitLock === 'flatten') {
    const orders = flattenOrders(positions).map((order) => ({ ...order, reason: 'profit_lock_flatten' }));
    return { action: orders.length ? 'flatten' : 'hold', orders: prioritizeOrders(orders, limits.maxOrdersPerCycle), reason: 'profit_lock_flatten' };
  }
  if (profitLock === 'trim') {
    const raw = proportionalTrimOrders(
      positions,
      quotes,
      equity,
      limits.profitLockTrimGrossFrac ?? 1,
      instruments,
      'profit_lock_trim',
    );
    const orders = [];
    for (const draft of raw) {
      const price = markPrice(held.get(draft.symbol), quotes[draft.symbol]);
      if (!price) {
        orders.push(draft);
        continue;
      }
      pushSplit(orders, {
        symbol: draft.symbol,
        side: 'sell',
        qty: Number(draft.qty),
        price,
        equity,
        limits,
        instruments,
        reason: 'profit_lock_trim',
        reduceOnly: true,
      });
    }
    return {
      action: orders.length ? 'trim' : 'hold',
      orders: prioritizeOrders(orders, limits.maxOrdersPerCycle),
      reason: 'profit_lock_trim',
    };
  }
  if (delever) {
    const orders = deleverOrders(positions, quotes, equity, limits.deleverGrossFrac, limits);
    return { action: orders.length ? 'delever' : 'hold', orders: prioritizeOrders(orders, limits.maxOrdersPerCycle), reason: 'margin_delever' };
  }
  if (Object.keys(quotes).length === 0) {
    return { action: 'hold', orders: [], reason: 'no_prices' };
  }

  const busy = pendingSymbols(pendingOrders);
  const picked = rankCandidates(quotes, instruments, limits);
  const pickedSymbols = picked.map((r) => r.symbol);
  const safeGross = maintenanceSafeGrossFrac(limits);
  const sizedLimits = { ...limits, safeGrossFrac: safeGross };
  const leaders = picked.filter((r) => r.strength > 0);
  const nameCap = Math.max(limits.maxNameFrac, safeGross / Math.max(1, leaders.length || picked.length));

  const weights = Object.fromEntries(Object.keys(quotes).map((s) => [s, 0]));
  if (picked.length > 0) {
    const scoreSum = picked.reduce((a, r) => a + Math.max(r.score, 0.001), 0);
    for (const row of picked) {
      weights[row.symbol] = Math.min((Math.max(row.score, 0.001) / scoreSum) * safeGross, nameCap);
    }
    let allocated = picked.reduce((a, r) => a + weights[r.symbol], 0);
    if (allocated > 0 && allocated < safeGross) {
      const scale = safeGross / allocated;
      for (const row of picked) {
        weights[row.symbol] = Math.min(weights[row.symbol] * scale, nameCap);
      }
    }
  }

  const grossCap = grossExposureCap(equity, buyingPower, longMarketValue, sizedLimits);
  const weightGross = Object.values(weights).reduce((a, b) => a + b, 0);
  if (weightGross > 0 && equity * weightGross > grossCap) {
    const scale = grossCap / (equity * weightGross);
    for (const s of Object.keys(weights)) weights[s] *= scale;
  }

  const orders = [];
  let bpLeft = maxBuyNotionalFromBuyingPower(buyingPower, limits);

  const symbols = new Set([...Object.keys(quotes), ...held.keys()]);
  for (const symbol of symbols) {
    if (busy.has(symbol)) continue;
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
      const room = Math.max(0, equity * nameCap - currentNotional);
      const spend = Math.min(delta, room, bpLeft);
      if (spend < limits.minTradeNotional) continue;
      const qty = sharesForNotional(spend, price, inc, minQty);
      if (qty >= minQty && qty * price >= limits.minTradeNotional) {
        pushSplit(orders, {
          symbol,
          side: 'buy',
          qty,
          price,
          equity,
          limits,
          instruments,
          reason: 'trend_rebalance_up',
        });
        bpLeft = Math.max(0, bpLeft - qty * price);
      }
    } else if ((delta < -limits.minTradeNotional || !(weights[symbol] > 0)) && qtyHeld > 0) {
      const sellNotional = weights[symbol] > 0 ? Math.min(-delta, currentNotional) : currentNotional;
      let qty = sharesForNotional(sellNotional, price, inc, minQty);
      qty = Math.min(qty || qtyHeld, qtyHeld);
      if (qty >= minQty) {
        const closeAll = qtyHeld - qty < minQty || !(weights[symbol] > 0);
        if (closeAll) {
          orders.push({
            symbol,
            side: 'sell',
            qty: String(pos.qty),
            reason: 'trend_rebalance_down',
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
            reason: 'trend_rebalance_down',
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
    const lead = picked[0]?.symbol ?? Object.keys(quotes)[0];
    if (lead && !busy.has(lead)) {
      const quote = quotes[lead];
      const pos = held.get(lead);
      const price = markPrice(pos, quote);
      if (price) {
        const inst = instruments[lead] ?? { qty_increment: '1', min_qty: '1' };
        const inc = Number(inst.qty_increment ?? 1) || 1;
        const minQty = Number(inst.min_qty ?? 1) || 1;
        const heldQty = Number(pos?.qty ?? 0);
        const notional = clipOrderNotional(limits.activityNotional, equity, limits);
        const qty = Math.max(minQty, sharesForNotional(notional, price, inc, minQty) || minQty);
        if (heldQty >= qty && sessionFills % 2 === 1) {
          orders.push({
            symbol: lead,
            side: 'sell',
            qty: formatQty(Math.min(qty, heldQty), inc),
            reason: 'activity_round_trip',
            reduceOnly: true,
          });
        } else if (bpLeft >= price * qty) {
          orders.push({
            symbol: lead,
            side: 'buy',
            qty: formatQty(qty, inc),
            reason: 'activity_round_trip',
          });
        }
      }
    }
  }

  const ordered = prioritizeOrders(orders, limits.maxOrdersPerCycle ?? 12);
  return {
    action: ordered.length ? 'trade' : 'hold',
    orders: ordered,
    weights,
    picked: pickedSymbols,
    safeGross,
    reason: ordered.length ? 'trend_or_activity' : 'on_target',
  };
}
