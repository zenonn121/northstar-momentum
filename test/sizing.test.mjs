import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../node/config.mjs';
import {
  clipOrderNotional,
  grossExposureCap,
  maxBuyNotionalFromBuyingPower,
  momentumOn,
  orderWouldBreachVenueCap,
  realizedVol,
  sharesForNotional,
  splitQty,
  targetWeights,
} from '../node/sizing.mjs';
import { flattenOrders, marginDecision, riskDecision } from '../node/risk.mjs';
import { maintenanceSafeGrossFrac, prioritizeOrders, trendEntry } from '../node/sizing.mjs';
import { inRegularHours, inTradeWindow } from '../node/session.mjs';

function trendCloses(start, step, n = 20) {
  return Array.from({ length: n }, (_, i) => start + i * step);
}

describe('sizing', () => {
  it('computes a positive realized vol on a moving series', () => {
    const closes = [100, 101, 99, 102, 100, 103, 101, 104];
    const vol = realizedVol(closes);
    assert.ok(vol > 0);
  });

  it('turns momentum on for a rising series and off for a falling one', () => {
    assert.equal(momentumOn(trendCloses(100, 0.8)), true);
    assert.equal(momentumOn(trendCloses(100, -0.8)), false);
  });

  it('sizes inverse to volatility and can use leverage up to 1.95x', () => {
    const symbols = ['SPY', 'AAPL', 'MSFT'];
    const weights = targetWeights({
      symbols,
      vols: { SPY: 0.008, AAPL: 0.016, MSFT: 0.012 },
      momentum: { SPY: true, AAPL: true, MSFT: true },
      limits: LIMITS,
    });
    assert.ok(weights.SPY > weights.AAPL);
    for (const s of symbols) {
      assert.ok(weights[s] <= LIMITS.maxNameFrac + 1e-12);
      assert.ok(weights[s] >= 0);
    }
    const gross = symbols.reduce((a, s) => a + weights[s], 0);
    assert.ok(gross <= LIMITS.maxGrossFrac + 1e-12);
    assert.ok(gross <= LIMITS.venueMaxLeverage + 1e-12);
    assert.ok(LIMITS.maxGrossFrac >= 1.9);
  });

  it('goes to cash when momentum is off', () => {
    const weights = targetWeights({
      symbols: ['SPY', 'AAPL'],
      vols: { SPY: 0.01, AAPL: 0.02 },
      momentum: { SPY: false, AAPL: false },
      limits: LIMITS,
    });
    assert.equal(weights.SPY, 0);
    assert.equal(weights.AAPL, 0);
  });

  it('clips every opening order under the venue 25% cap', () => {
    const equity = 100_000;
    const clipped = clipOrderNotional(40_000, equity, LIMITS);
    assert.ok(clipped <= equity * LIMITS.maxOrderFrac);
    assert.ok(clipped < equity * 0.25);
    assert.equal(orderWouldBreachVenueCap(clipped, equity), false);
    assert.equal(orderWouldBreachVenueCap(30_000, equity), true);
  });

  it('splits a large add into several orders each under the 25% cap', () => {
    const chunks = splitQty(80, 500, 100_000, LIMITS, 1, 1);
    assert.ok(chunks.length >= 2);
    for (const qty of chunks) {
      assert.equal(orderWouldBreachVenueCap(qty * 500, 100_000), false);
      assert.ok(qty * 500 <= 100_000 * LIMITS.maxOrderFrac + 1e-6);
    }
    assert.equal(chunks.reduce((a, b) => a + b, 0), 80);
  });

  it('caps new buys by Reg T buying power', () => {
    assert.equal(LIMITS.initialMarginRate, 0.5);
    const funded = maxBuyNotionalFromBuyingPower(50_000, LIMITS);
    assert.equal(funded, 50_000 * LIMITS.buyingPowerUseFrac);
    const cap = grossExposureCap(100_000, 10_000, 180_000, LIMITS);
    assert.ok(cap <= 195_000);
    assert.ok(cap <= 180_000 + funded + 1e-6);
  });

  it('requires intraday strength for a trend entry', () => {
    const closes = trendCloses(100, 0.8);
    assert.equal(trendEntry({ openReturn: 0.01, dayReturn: 0.01 }, closes), true);
    assert.equal(trendEntry({ openReturn: -0.01, dayReturn: -0.01 }, closes), false);
  });

  it('treats buying_power as notional room and keeps sells when truncating', () => {
    assert.equal(maxBuyNotionalFromBuyingPower(20_000, { buyingPowerUseFrac: 1 }), 20_000);
    const kept = prioritizeOrders([
      { symbol: 'TQQQ', side: 'buy', qty: '10' },
      { symbol: 'SPY', side: 'sell', qty: '2', reduceOnly: true },
      { symbol: 'NVDA', side: 'buy', qty: '3' },
    ], 2);
    assert.equal(kept[0].side, 'sell');
    assert.equal(kept.filter((o) => o.side === 'sell').length, 1);
    assert.ok(kept.length <= 2);
  });

  it('caps safe gross with the plain 25% maintenance buffer', () => {
    const safe = maintenanceSafeGrossFrac(LIMITS);
    assert.ok(safe >= LIMITS.maxGrossFrac - 1e-12);
  });

  it('converts notional to whole shares', () => {
    assert.equal(sharesForNotional(1500, 500, 1, 1), 3);
    assert.equal(sharesForNotional(100, 500, 1, 1), 0);
  });
});

describe('risk and session', () => {
  it('does not halt on a 1.5% daily dip under the 5% stop', () => {
    const d = riskDecision({
      equity: 98_500,
      sessionOpenEquity: 100_000,
      peakEquity: 100_000,
      limits: LIMITS,
    });
    assert.equal(d.halt, false);
  });

  it('halts and asks to flatten on a 5% daily loss', () => {
    const d = riskDecision({
      equity: 94_900,
      sessionOpenEquity: 100_000,
      peakEquity: 100_000,
      limits: LIMITS,
    });
    assert.equal(d.halt, true);
    assert.equal(d.flatten, true);
  });

  it('halts on a 10% peak drawdown even if the day is flat', () => {
    const d = riskDecision({
      equity: 89_900,
      sessionOpenEquity: 90_000,
      peakEquity: 100_000,
      limits: LIMITS,
    });
    assert.equal(d.halt, true);
  });

  it('de-levers when equity nears maintenance and flattens closer to liquidation', () => {
    const soft = marginDecision({
      equity: 100_000,
      buyingPower: 20_000,
      maintenanceRequirement: 70_000,
      longMarketValue: 150_000,
      limits: LIMITS,
    });
    assert.equal(soft.delever, true);
    assert.equal(soft.flatten, false);

    const hard = marginDecision({
      equity: 100_000,
      buyingPower: 20_000,
      maintenanceRequirement: 90_000,
      longMarketValue: 150_000,
      limits: LIMITS,
    });
    assert.equal(hard.flatten, true);
  });

  it('builds flatten sells from long stock positions only', () => {
    const orders = flattenOrders([
      { symbol: 'SPY', qty: '2', asset_class: 'stock' },
      { symbol: 'BTC-USD', qty: '0.01', asset_class: 'crypto' },
    ]);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].symbol, 'SPY');
    assert.equal(orders[0].side, 'sell');
    assert.equal(orders[0].qty, '2');
  });

  it('treats 2026-12-24 12:00 New York as regular hours and 13:00 as closed', () => {
    const noon = new Date('2026-12-24T17:00:00Z'); // 12:00 EST
    const close = new Date('2026-12-24T18:00:00Z'); // 13:00 EST
    const before = new Date('2026-12-24T14:00:00Z'); // 09:00 EST
    assert.equal(inRegularHours(noon), true);
    assert.equal(inRegularHours(close), false);
    assert.equal(inRegularHours(before), false);
    assert.equal(inTradeWindow(noon), true);
  });

  it('is closed on Christmas and weekends', () => {
    assert.equal(inRegularHours(new Date('2026-12-25T16:00:00Z')), false);
    assert.equal(inRegularHours(new Date('2026-12-26T16:00:00Z')), false);
  });
});
