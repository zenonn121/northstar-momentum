/** Daily-loss and peak-drawdown stops. A flatten is long-only: sell what is held. */

export function updatePeak(peakEquity, equity) {
  if (!Number.isFinite(equity) || equity <= 0) return peakEquity;
  if (!Number.isFinite(peakEquity) || peakEquity <= 0) return equity;
  return Math.max(peakEquity, equity);
}

export function riskDecision({ equity, sessionOpenEquity, peakEquity, limits }) {
  if (!Number.isFinite(equity) || equity <= 0) {
    return { halt: true, flatten: true, reason: 'equity_unavailable' };
  }
  if (Number.isFinite(sessionOpenEquity) && sessionOpenEquity > 0) {
    const dayRet = equity / sessionOpenEquity - 1;
    if (dayRet <= -limits.dailyLossFrac) {
      return { halt: true, flatten: true, reason: `daily_loss_${(dayRet * 100).toFixed(3)}pct` };
    }
  }
  if (Number.isFinite(peakEquity) && peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd >= limits.peakDrawdownFrac) {
      return { halt: true, flatten: true, reason: `peak_drawdown_${(dd * 100).toFixed(3)}pct` };
    }
  }
  return { halt: false, flatten: false, reason: null };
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
