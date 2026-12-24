/** Guard against re-sending rebalance orders while earlier ones are still working. */

export const PENDING_STATUSES = new Set(['accepted', 'partially_filled']);

export function isPendingStockOrder(order) {
  if (!order || typeof order !== 'object') return false;
  if (order.asset_class && order.asset_class !== 'stock') return false;
  return PENDING_STATUSES.has(String(order.status ?? ''));
}

export function pendingStockOrders(orders) {
  return (orders ?? []).filter(isPendingStockOrder);
}

export function pendingSymbols(orders) {
  return new Set(pendingStockOrders(orders).map((o) => String(o.symbol)));
}

/**
 * True when the bot must wait: any working stock order means positions and
 * buying power are not final, so a fresh rebalance would double-count.
 */
export function shouldHoldForPending(orders) {
  return pendingStockOrders(orders).length > 0;
}

export function filterDraftsAgainstPending(drafts, orders) {
  const busy = pendingSymbols(orders);
  if (busy.size === 0) return drafts ?? [];
  return (drafts ?? []).filter((d) => !busy.has(d.symbol));
}
