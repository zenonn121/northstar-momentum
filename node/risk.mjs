/** Daily-loss, peak-drawdown, and margin-safety stops. Flatten stays long-only. */

export function updatePeak(peakEquity, equity) {
  if (!Number.isFinite(equity) || equity <= 0) return peakEquity;
  if (!Number.isFinite(peakEquity) || peakEquity <= 0) return equity;
  return Math.max(peakEquity, equity);
}

export function riskDecision({ equity, sessionOpenEquity, peakEquity, limits }) {
  if (!Number.isFinite(equity) || equity <= 0) {
    return { halt: true, flatten: true, delever: true, reason: 'equity_unavailable' };
  }
  if (Number.isFinite(sessionOpenEquity) && sessionOpenEquity > 0) {
    const dayRet = equity / sessionOpenEquity - 1;
    if (dayRet <= -limits.dailyLossFrac + 1e-12) {
      return { halt: true, flatten: true, delever: true, reason: `daily_loss_${(dayRet * 100).toFixed(3)}pct` };
    }
  }
  if (Number.isFinite(peakEquity) && peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd + 1e-12 >= limits.peakDrawdownFrac) {
      return { halt: true, flatten: true, delever: true, reason: `peak_drawdown_${(dd * 100).toFixed(3)}pct` };
    }
  }
  return { halt: false, flatten: false, delever: false, reason: null };
}

/**
 * Stay well clear of predicted.gg liquidation (equity below maintenance).
 * Long stock maintenance is 25% of market value.
 */
export function marginDecision({
  equity,
  buyingPower,
  maintenanceRequirement,
  longMarketValue,
  limits,
}) {
  if (!Number.isFinite(equity) || equity <= 0) {
    return { flatten: true, delever: true, reason: 'equity_unavailable' };
  }
  const maint = Number(maintenanceRequirement);
  if (Number.isFinite(maint) && maint > 0) {
    const cushion = equity / maint;
    if (cushion < limits.maintenanceFlattenRatio) {
      return { flatten: true, delever: true, reason: `maintenance_critical_${cushion.toFixed(3)}` };
    }
    if (cushion < limits.maintenanceDeleverRatio) {
      return { flatten: false, delever: true, reason: `maintenance_buffer_${cushion.toFixed(3)}` };
    }
  } else if (Number(longMarketValue) > 0) {
    const impliedMaint = Number(longMarketValue) * (limits.maintenanceMarginRate ?? 0.25);
    if (impliedMaint > 0 && equity / impliedMaint < limits.maintenanceFlattenRatio) {
      return { flatten: true, delever: true, reason: 'implied_maintenance_critical' };
    }
  }
  const bp = Number(buyingPower);
  if (Number.isFinite(bp) && bp < equity * limits.minBuyingPowerFrac) {
    return { flatten: false, delever: true, reason: 'buying_power_low' };
  }
  const gross = Number(longMarketValue);
  if (Number.isFinite(gross) && gross > equity * limits.maxGrossFrac * 1.02) {
    return { flatten: false, delever: true, reason: 'gross_over_target' };
  }
  return { flatten: false, delever: false, reason: null };
}

export function flattenOrders(positions) {
  const out = [];
  for (const pos of positions ?? []) {
    const qty = Number(pos.qty);
    if (!Number.isFinite(qty) || qty === 0) continue;
    if (pos.asset_class && pos.asset_class !== 'stock') continue;
    out.push({
      symbol: pos.symbol,
      side: qty > 0 ? 'sell' : 'buy',
      qty: String(pos.qty).replace(/^-/, ''),
      reduceOnly: true,
    });
  }
  return out;
}

function markedLongs(positions, quotes) {
  const marked = [];
  let gross = 0;
  for (const pos of positions ?? []) {
    if (pos.asset_class && pos.asset_class !== 'stock') continue;
    const qty = Number(pos.qty);
    if (!(qty > 0)) continue;
    const px = Number(pos.mark_price ?? quotes?.[pos.symbol]?.price);
    if (!(px > 0)) continue;
    const value = qty * px;
    gross += value;
    marked.push({ pos, qty, px, value });
  }
  return { marked, gross };
}

function floorToIncrement(qty, increment) {
  const inc = increment > 0 ? increment : 1;
  if (inc >= 1) return Math.floor(qty / inc) * inc;
  const steps = Math.floor(qty / inc + 1e-12);
  return steps * inc;
}

/** Sell each long down by the same fraction so gross lands near targetGrossFrac. */
export function proportionalTrimOrders(positions, quotes, equity, targetGrossFrac, instruments = {}, reason = 'profit_lock_trim') {
  const eq = Number(equity);
  if (!(eq > 0)) return flattenOrders(positions);
  const { marked, gross } = markedLongs(positions, quotes);
  const targetGross = eq * targetGrossFrac;
  if (!(gross > targetGross + 1e-6)) return [];
  const scale = targetGross / gross;
  const orders = [];
  for (const row of marked) {
    const inst = instruments[row.pos.symbol] ?? {};
    const inc = Number(inst.qty_increment ?? 1) || 1;
    const minQty = Number(inst.min_qty ?? 1) || 1;
    const keep = floorToIncrement(row.qty * scale, inc);
    let sellQty = row.qty - keep;
    sellQty = floorToIncrement(sellQty, inc);
    if (sellQty < minQty) continue;
    if (row.qty - sellQty < minQty) sellQty = row.qty;
    orders.push({
      symbol: row.pos.symbol,
      side: 'sell',
      qty: String(sellQty),
      reduceOnly: true,
      reason,
    });
  }
  return orders;
}

/** Sell down toward a lower gross exposure without flattening the whole book. */
export function deleverOrders(positions, quotes, equity, targetGrossFrac, limits) {
  const eq = Number(equity);
  if (!(eq > 0)) return flattenOrders(positions);
  const targetGross = eq * targetGrossFrac;
  const marked = [];
  let gross = 0;
  for (const pos of positions ?? []) {
    if (pos.asset_class && pos.asset_class !== 'stock') continue;
    const qty = Number(pos.qty);
    if (!(qty > 0)) continue;
    const px = Number(pos.mark_price ?? quotes?.[pos.symbol]?.price);
    if (!(px > 0)) continue;
    const value = qty * px;
    gross += value;
    marked.push({ pos, qty, px, value });
  }
  if (gross <= targetGross) return [];
  let need = gross - targetGross;
  const orders = [];
  marked.sort((a, b) => b.value - a.value);
  for (const row of marked) {
    if (need <= 0) break;
    const sellValue = Math.min(row.value, need);
    let sellQty = sellValue / row.px;
    if (row.qty - sellQty < 1 || sellQty >= row.qty) {
      orders.push({
        symbol: row.pos.symbol,
        side: 'sell',
        qty: String(row.pos.qty),
        reduceOnly: true,
        reason: 'margin_delever',
      });
      need -= row.value;
    } else {
      const whole = Math.max(1, Math.floor(sellQty));
      orders.push({
        symbol: row.pos.symbol,
        side: 'sell',
        qty: String(whole),
        reduceOnly: true,
        reason: 'margin_delever',
      });
      need -= whole * row.px;
    }
  }
  return orders;
}
