import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../node/config.mjs';
import { buildPlan, rankCandidates } from '../node/strategy.mjs';

function closes(start) {
  return Array.from({ length: 20 }, (_, i) => start + i * 0.5);
}

describe('order priority and ranking', () => {
  it('emits sells before buys on a rotation', () => {
    const quotes = {
      TQQQ: { symbol: 'TQQQ', price: 55, closes: closes(50), openReturn: 0.02, dayReturn: 0.02 },
      SPY: { symbol: 'SPY', price: 740, closes: closes(730), openReturn: -0.01, dayReturn: -0.01 },
    };
    const plan = buildPlan({
      equity: 100_000,
      buyingPower: 50_000,
      longMarketValue: 40_000,
      positions: [{ symbol: 'SPY', qty: '50', asset_class: 'stock', mark_price: '740' }],
      quotes,
      instruments: {
        TQQQ: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
        SPY: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
      },
      sessionFills: 6,
      windowFills: 12,
      halted: false,
      delever: false,
      limits: { ...LIMITS, maxOrdersPerCycle: 3 },
    });
    const firstBuy = plan.orders.findIndex((o) => o.side === 'buy');
    const lastSell = plan.orders.map((o) => o.side).lastIndexOf('sell');
    assert.ok(plan.orders.some((o) => o.side === 'sell'));
    if (firstBuy >= 0 && lastSell >= 0) assert.ok(lastSell < firstBuy);
  });

  it('keeps every sell when the cycle order cap is tight', () => {
    const quotes = {
      AAA: { symbol: 'AAA', price: 10, closes: closes(9), openReturn: 0.03, dayReturn: 0.03 },
      BBB: { symbol: 'BBB', price: 10, closes: closes(9), openReturn: 0.02, dayReturn: 0.02 },
    };
    const plan = buildPlan({
      equity: 100_000,
      buyingPower: 80_000,
      longMarketValue: 30_000,
      positions: [
        { symbol: 'OLD1', qty: '100', asset_class: 'stock', mark_price: '20' },
        { symbol: 'OLD2', qty: '100', asset_class: 'stock', mark_price: '20' },
      ],
      quotes: {
        ...quotes,
        OLD1: { symbol: 'OLD1', price: 20, closes: closes(20), openReturn: -0.02, dayReturn: -0.02 },
        OLD2: { symbol: 'OLD2', price: 20, closes: closes(20), openReturn: -0.02, dayReturn: -0.02 },
      },
      instruments: {
        AAA: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
        BBB: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
        OLD1: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
        OLD2: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
      },
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      limits: { ...LIMITS, maxOrdersPerCycle: 2, minTradeNotional: 50 },
    });
    assert.ok(plan.orders.filter((o) => o.side === 'sell').length >= 2);
    assert.ok(plan.orders.every((o, i, arr) => o.side === 'sell' || arr.slice(0, i).every((p) => p.side === 'sell')));
  });

  it('skips a buy when remaining buying power is below minTradeNotional', () => {
    const quotes = {
      TQQQ: { symbol: 'TQQQ', price: 55, closes: closes(50), openReturn: 0.03, dayReturn: 0.03 },
      NVDL: { symbol: 'NVDL', price: 12, closes: closes(11), openReturn: 0.02, dayReturn: 0.02 },
    };
    const instruments = {
      TQQQ: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
      NVDL: { asset_class: 'stock', qty_increment: '0.00000001', min_qty: '0.00000001' },
    };
    const limits = { ...LIMITS, minTradeNotional: 250, buyingPowerUseFrac: 1 };

    const dustPlan = buildPlan({
      equity: 100_000,
      buyingPower: 0.0002,
      longMarketValue: 180_000,
      positions: [{ symbol: 'TQQQ', qty: '3272', asset_class: 'stock', mark_price: '55' }],
      quotes,
      instruments,
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      limits,
    });
    assert.equal(dustPlan.orders.filter((o) => o.side === 'buy').length, 0);
    assert.equal(dustPlan.orders.some((o) => Number(o.qty) > 0 && Number(o.qty) < 0.001), false);

    const leftoverPlan = buildPlan({
      equity: 100_000,
      buyingPower: 40_000,
      longMarketValue: 0,
      positions: [],
      quotes,
      instruments,
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      limits,
    });
    const buys = leftoverPlan.orders.filter((o) => o.side === 'buy');
    assert.ok(buys.length >= 1);
    for (const order of buys) {
      const px = quotes[order.symbol].price;
      assert.ok(Number(order.qty) * px + 1e-9 >= limits.minTradeNotional);
    }
    assert.equal(buys.some((o) => Number(o.qty) > 0 && Number(o.qty) < 0.001), false);
  });

  it('still targets about 1.95x when only one name qualifies', () => {
    const quotes = {
      TQQQ: { symbol: 'TQQQ', price: 55, closes: closes(50), openReturn: 0.02, dayReturn: 0.02 },
      SPY: { symbol: 'SPY', price: 740, closes: closes(740), openReturn: -0.01, dayReturn: -0.01 },
    };
    const instruments = {
      TQQQ: { asset_class: 'stock' },
      SPY: { asset_class: 'stock' },
    };
    const picked = rankCandidates(quotes, instruments, LIMITS);
    assert.ok(picked.length >= 1);
    const plan = buildPlan({
      equity: 100_000,
      buyingPower: 200_000,
      longMarketValue: 0,
      positions: [],
      quotes,
      instruments: {
        TQQQ: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
        SPY: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
      },
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      limits: LIMITS,
    });
    const gross = Object.values(plan.weights).reduce((a, b) => a + b, 0);
    assert.ok(gross > 1.8);
    assert.ok(gross <= LIMITS.maxGrossFrac + 1e-9);
  });
});
