import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  filterDraftsAgainstPending,
  pendingStockOrders,
  shouldHoldForPending,
} from '../node/pending.mjs';

describe('pending-order guard', () => {
  it('treats accepted and partially filled stock orders as pending', () => {
    const orders = [
      { symbol: 'TQQQ', asset_class: 'stock', status: 'accepted', client_order_id: 'mf1.deadbeef.1' },
      { symbol: 'SOXL', asset_class: 'stock', status: 'partially_filled', client_order_id: 'mf1.deadbeef.2' },
      { symbol: 'UPRO', asset_class: 'stock', status: 'filled', client_order_id: 'mf1.deadbeef.3' },
      { symbol: 'BTC-USD', asset_class: 'crypto', status: 'accepted', client_order_id: 'mf1:bind' },
    ];
    const pending = pendingStockOrders(orders);
    assert.equal(pending.length, 2);
    assert.equal(shouldHoldForPending(orders), true);
  });

  it('does not hold when every stock order is final', () => {
    const orders = [
      { symbol: 'TQQQ', asset_class: 'stock', status: 'filled' },
      { symbol: 'SOXL', asset_class: 'stock', status: 'cancelled' },
      { symbol: 'UPRO', asset_class: 'stock', status: 'expired' },
    ];
    assert.equal(shouldHoldForPending(orders), false);
  });

  it('ignores rejected and expired orders', () => {
    assert.equal(shouldHoldForPending([
      { symbol: 'TQQQ', asset_class: 'stock', status: 'rejected' },
      { symbol: 'SOXL', asset_class: 'stock', status: 'expired' },
    ]), false);
  });

  it('drops drafts for symbols that still have a working order', () => {
    const drafts = [
      { symbol: 'TQQQ', side: 'buy', qty: '10' },
      { symbol: 'NVDL', side: 'buy', qty: '20' },
    ];
    const kept = filterDraftsAgainstPending(drafts, [
      { symbol: 'TQQQ', asset_class: 'stock', status: 'accepted' },
    ]);
    assert.deepEqual(kept.map((d) => d.symbol), ['NVDL']);
  });
});
