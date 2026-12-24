/** Simulated session with delayed and partial fills. No network, no live orders. */

import { LIMITS } from '../node/config.mjs';
import { buildPlan } from '../node/strategy.mjs';
import { pendingStockOrders, shouldHoldForPending } from '../node/pending.mjs';
import { formatClientOrderId, nextOrderSeq, parseClientOrderId } from '../node/tags.mjs';
import { marginDecision, riskDecision, updatePeak } from '../node/risk.mjs';

function trendCloses(start) {
  return Array.from({ length: 20 }, (_, i) => start + i * 0.6);
}

export function makeQuotes() {
  return {
    TQQQ: { symbol: 'TQQQ', price: 55, closes: trendCloses(48), openReturn: 0.018, dayReturn: 0.02 },
    SOXL: { symbol: 'SOXL', price: 41, closes: trendCloses(36), openReturn: 0.015, dayReturn: 0.016 },
    NVDA: { symbol: 'NVDA', price: 140, closes: trendCloses(130), openReturn: 0.012, dayReturn: 0.013 },
    SPY: { symbol: 'SPY', price: 740, closes: trendCloses(730), openReturn: 0.004, dayReturn: 0.005 },
  };
}

export function makeInstruments() {
  return {
    TQQQ: { symbol: 'TQQQ', asset_class: 'stock', leverage_factor: '3', qty_increment: '1', min_qty: '1' },
    SOXL: { symbol: 'SOXL', asset_class: 'stock', leverage_factor: '3', qty_increment: '1', min_qty: '1' },
    NVDA: { symbol: 'NVDA', asset_class: 'stock', leverage_factor: '1', qty_increment: '1', min_qty: '1' },
    SPY: { symbol: 'SPY', asset_class: 'stock', leverage_factor: '1', qty_increment: '1', min_qty: '1' },
  };
}

export class FakeVenue {
  constructor() {
    this.cash = 100_000;
    this.equity = 100_000;
    this.positions = new Map();
    this.orders = [];
    this.seq = 0;
    this.commit8 = 'deadbeef';
    this.now = '2026-12-24T15:00:00Z';
  }

  mark(quotes) {
    let long = 0;
    for (const [symbol, qty] of this.positions) {
      long += qty * quotes[symbol].price;
    }
    this.longMarketValue = long;
    this.equity = this.cash + long;
    this.maintenance = long * LIMITS.maintenanceMarginRate;
    this.initial = long * LIMITS.initialMarginRate;
    this.buyingPower = Math.max(0, this.equity * LIMITS.venueMaxLeverage - long) * LIMITS.initialMarginRate;
    // buying power left for new longs: 2x equity minus current long, times... 
    // Reg T: BP ~= equity - 0.5 * long, floored at 0, and cannot exceed remaining to 2x.
    this.buyingPower = Math.max(0, this.equity - 0.5 * long);
  }

  submit(draft) {
    this.seq = nextOrderSeq(this.seq, 0);
    const id = formatClientOrderId(this.commit8, this.seq);
    const order = {
      id: `ord_${this.seq}`,
      client_order_id: id,
      symbol: draft.symbol,
      asset_class: 'stock',
      side: draft.side,
      qty: String(draft.qty),
      filled_qty: '0',
      status: 'accepted',
      accepted_at: this.now,
      updated_at: this.now,
    };
    this.orders.push(order);
    return order;
  }

  /** Apply delayed fills: first tick partial, second tick completes. */
  advanceFills(quotes, mode = 'delayed_partial') {
    for (const order of this.orders) {
      if (order.status !== 'accepted' && order.status !== 'partially_filled') continue;
      const qty = Number(order.qty);
      const already = Number(order.filled_qty);
      let fillNow = qty - already;
      if (mode === 'delayed_partial' && order.status === 'accepted') {
        fillNow = Math.max(1, Math.floor(qty / 2));
        if (fillNow >= qty) fillNow = qty;
      }
      const px = quotes[order.symbol].price;
      const signed = order.side === 'buy' ? fillNow : -fillNow;
      const held = this.positions.get(order.symbol) ?? 0;
      const next = held + signed;
      if (next <= 0) this.positions.delete(order.symbol);
      else this.positions.set(order.symbol, next);
      this.cash -= signed * px;
      order.filled_qty = String(already + fillNow);
      order.status = already + fillNow + 1e-9 >= qty ? 'filled' : 'partially_filled';
      order.updated_at = this.now;
    }
    this.mark(quotes);
  }

  snapshotPositions(quotes) {
    return [...this.positions.entries()].map(([symbol, qty]) => ({
      symbol,
      qty: String(qty),
      asset_class: 'stock',
      mark_price: String(quotes[symbol].price),
    }));
  }
}

export function runSession({ cycles = 8, fillMode = 'delayed_partial' } = {}) {
  const venue = new FakeVenue();
  const quotes = makeQuotes();
  const instruments = makeInstruments();
  venue.mark(quotes);
  let peak = venue.equity;
  let sessionOpen = venue.equity;
  let halted = false;
  const submissions = [];
  let resentWhilePending = 0;
  let maxGross = 0;

  for (let i = 0; i < cycles; i += 1) {
    peak = updatePeak(peak, venue.equity);
    const pending = pendingStockOrders(venue.orders);
    if (shouldHoldForPending(venue.orders)) {
      venue.advanceFills(quotes, fillMode);
      continue;
    }

    const risk = riskDecision({
      equity: venue.equity,
      sessionOpenEquity: sessionOpen,
      peakEquity: peak,
      limits: LIMITS,
    });
    const margin = marginDecision({
      equity: venue.equity,
      buyingPower: venue.buyingPower,
      maintenanceRequirement: venue.maintenance,
      longMarketValue: venue.longMarketValue,
      limits: LIMITS,
    });
    if (risk.halt || margin.flatten) halted = true;

    const filled = venue.orders.filter((o) => Number(o.filled_qty) > 0).length;
    const plan = buildPlan({
      equity: venue.equity,
      buyingPower: venue.buyingPower,
      longMarketValue: venue.longMarketValue,
      positions: venue.snapshotPositions(quotes),
      quotes,
      instruments,
      sessionFills: filled,
      windowFills: filled,
      halted,
      delever: !halted && margin.delever,
      pendingOrders: pending,
      now: new Date(venue.now),
      limits: LIMITS,
    });

    if (shouldHoldForPending(venue.orders) && plan.orders.length) resentWhilePending += 1;

    for (const draft of plan.orders) {
      const order = venue.submit(draft);
      submissions.push(order);
    }
    venue.advanceFills(quotes, fillMode);
    const gross = venue.equity > 0 ? venue.longMarketValue / venue.equity : 0;
    if (gross > maxGross) maxGross = gross;
  }

  // Drain remaining working orders.
  for (let i = 0; i < 4; i += 1) venue.advanceFills(quotes, 'complete');

  return {
    venue,
    submissions,
    resentWhilePending,
    maxGross,
    tagsOk: submissions.every((o) => parseClientOrderId(o.client_order_id)),
    uniqueTags: new Set(submissions.map((o) => o.client_order_id)).size === submissions.length,
  };
}
