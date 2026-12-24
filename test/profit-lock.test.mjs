import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS, applyLimitOverrides } from '../node/config.mjs';
import { profitLockDecision, updateSessionPeak } from '../node/profit-lock.mjs';
import { proportionalTrimOrders } from '../node/risk.mjs';
import { buildPlan } from '../node/strategy.mjs';
import { cycle } from '../node/bot.mjs';
import { loadState, saveState } from '../node/state.mjs';
import { minutesToClose, setSessionCloseOverride } from '../node/session.mjs';
import { parseClientOrderId } from '../node/tags.mjs';

function closes(start) {
  return Array.from({ length: 20 }, (_, i) => start + i * 0.5);
}

const quotes = {
  TQQQ: { symbol: 'TQQQ', price: 55, closes: closes(50), openReturn: 0.03, dayReturn: 0.03 },
  NVDL: { symbol: 'NVDL', price: 12, closes: closes(11), openReturn: 0.02, dayReturn: 0.02 },
};

const instruments = {
  TQQQ: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
  NVDL: { asset_class: 'stock', qty_increment: '1', min_qty: '1' },
};

function decide( partial ) {
  return profitLockDecision({
    equity: 100_000,
    sessionOpenEquity: 100_000,
    sessionPeakEquity: 100_000,
    lockState: null,
    minutesToClose: 120,
    limits: LIMITS,
    ...partial,
  });
}

describe('intraday profit lock', () => {
  it('does not arm before a 1% session peak gain', () => {
    const d = decide({
      sessionPeakEquity: 100_900,
      equity: 100_200,
    });
    assert.equal(d.armed, false);
    assert.equal(d.lockState, null);
    assert.equal(d.action, 'none');
  });

  it('tier A trims after giving back 40% of a peak gain of at least 1%', () => {
    const armedPeak = updateSessionPeak(100_000, 101_200);
    assert.equal(armedPeak, 101_200);
    const hold = decide({
      sessionPeakEquity: 101_200,
      equity: 100_721,
    });
    assert.equal(hold.armed, true);
    assert.equal(hold.lockState, null);

    const tierA = decide({
      sessionPeakEquity: 101_200,
      equity: 100_720,
    });
    assert.equal(tierA.lockState, 'trim');
    assert.equal(tierA.action, 'trim');
    assert.equal(tierA.reason, 'profit_lock_tier_a');
    assert.ok(tierA.givebackFrac + 1e-12 >= 0.4);
  });

  it('tier B flattens after giving back 60% of the peak gain', () => {
    const tierB = decide({
      sessionPeakEquity: 101_200,
      equity: 100_480,
    });
    assert.equal(tierB.lockState, 'flatten');
    assert.equal(tierB.action, 'flatten');
    assert.equal(tierB.reason, 'profit_lock_tier_b');

    const plan = buildPlan({
      equity: 100_480,
      buyingPower: 8_000,
      longMarketValue: 194_000,
      positions: [
        { symbol: 'TQQQ', qty: '2000', asset_class: 'stock', mark_price: '55' },
        { symbol: 'NVDL', qty: '7000', asset_class: 'stock', mark_price: '12' },
      ],
      quotes,
      instruments,
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      profitLock: 'flatten',
      limits: LIMITS,
    });
    assert.equal(plan.action, 'flatten');
    assert.ok(plan.orders.length >= 2);
    assert.ok(plan.orders.every((o) => o.side === 'sell' && o.reduceOnly));
  });

  it('does not re-lever after a trim lock even if equity recovers', () => {
    const locked = decide({
      sessionPeakEquity: 101_200,
      equity: 101_200,
      lockState: 'trim',
    });
    assert.equal(locked.lockState, 'trim');
    assert.equal(locked.action, 'trim');

    const plan = buildPlan({
      equity: 101_200,
      buyingPower: 80_000,
      longMarketValue: 101_200,
      positions: [{ symbol: 'TQQQ', qty: '1840', asset_class: 'stock', mark_price: '55' }],
      quotes,
      instruments,
      sessionFills: 8,
      windowFills: 12,
      halted: false,
      delever: false,
      profitLock: 'trim',
      limits: LIMITS,
    });
    assert.equal(plan.orders.some((o) => o.side === 'buy'), false);
  });

  it('trims near the close when the session is still up at least 0.5%', () => {
    const d = decide({
      equity: 100_500,
      sessionPeakEquity: 100_500,
      minutesToClose: 10,
    });
    assert.equal(d.lockState, 'trim');
    assert.equal(d.reason, 'profit_lock_near_close');

    const early = decide({
      equity: 100_500,
      sessionPeakEquity: 100_500,
      minutesToClose: 11,
    });
    assert.equal(early.lockState, null);

    const small = decide({
      equity: 100_400,
      sessionPeakEquity: 100_400,
      minutesToClose: 8,
    });
    assert.equal(small.lockState, null);
  });

  it('uses the early-close calendar for minutes to close', () => {
    assert.equal(minutesToClose(new Date('2026-12-24T17:52:00Z')), 8);
    assert.equal(minutesToClose(new Date('2026-12-23T20:52:00Z')), 8);
  });

  it('emits proportional sells only when trimming to 1.0x', () => {
    const positions = [
      { symbol: 'TQQQ', qty: '2000', asset_class: 'stock', mark_price: '55' },
      { symbol: 'NVDL', qty: '7000', asset_class: 'stock', mark_price: '12' },
    ];
    const orders = proportionalTrimOrders(positions, quotes, 100_000, 1.0, instruments);
    assert.ok(orders.length >= 1);
    assert.ok(orders.every((o) => o.side === 'sell' && o.reduceOnly));
    const sold = orders.reduce((sum, o) => {
      const px = quotes[o.symbol].price;
      return sum + Number(o.qty) * px;
    }, 0);
    const gross = 2000 * 55 + 7000 * 12;
    assert.ok(sold > 0);
    assert.ok(gross - sold <= 100_000 * 1.02);
    assert.ok(gross - sold >= 100_000 * 0.95);
  });

  it('reads configurable thresholds from the environment', () => {
    applyLimitOverrides({
      PROFIT_LOCK_ARM_FRAC: '0.02',
      NEAR_CLOSE_MINUTES: '12',
    });
    assert.equal(LIMITS.profitLockArmFrac, 0.02);
    assert.equal(LIMITS.nearCloseMinutes, 12);
    applyLimitOverrides({});
    assert.equal(LIMITS.profitLockArmFrac, 0.01);
    assert.equal(LIMITS.profitLockTierAGivebackFrac, 0.4);
    assert.equal(LIMITS.profitLockTierBGivebackFrac, 0.6);
    assert.equal(LIMITS.profitLockTrimGrossFrac, 1);
    assert.equal(LIMITS.nearCloseMinutes, 10);
    assert.equal(LIMITS.nearCloseGainFrac, 0.005);
    setSessionCloseOverride(null);
  });
});

function fakeClient({ equity, positions, submitted }) {
  return {
    async getAccount() {
      const long = positions.reduce((sum, p) => sum + Number(p.qty) * Number(p.mark_price), 0);
      return {
        equity: String(equity.value),
        cash: String(equity.value - long),
        buying_power: String(Math.max(0, 2 * equity.value - long)),
        maintenance_requirement: String(long * 0.25),
        initial_requirement: String(long * 0.5),
        long_market_value: String(long),
      };
    },
    async getPositions() {
      return { items: positions };
    },
    async listOrders() {
      return [];
    },
    async getStatus() {
      return { classes: [{ asset_class: 'stock', open: true, state: 'open' }] };
    },
    async getClock() {
      return { classes: [{ asset_class: 'stock', session: 'regular' }] };
    },
    async getInstrument(symbol) {
      return { symbol, asset_class: 'stock', qty_increment: '1', min_qty: '1' };
    },
    async placeOrder(body) {
      submitted.push(body);
      return { order: { status: 'accepted', filled_qty: '0', id: `ord_${submitted.length}` } };
    },
    async cancelOrder() {
      return {};
    },
  };
}

describe('profit lock session wiring', () => {
  it('persists a trim lock so a restart does not re-lever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-lock-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const equity = { value: 100_720 };
    const positions = [
      { symbol: 'TQQQ', qty: '2000', asset_class: 'stock', mark_price: '55' },
      { symbol: 'NVDL', qty: '7000', asset_class: 'stock', mark_price: '12' },
    ];
    const state = loadState(statePath);
    state.sessionDate = '2026-12-24';
    state.sessionOpenEquity = 100_000;
    state.sessionPeakEquity = 101_200;
    state.peakEquity = 101_200;
    saveState(statePath, state);

    const ctx = {
      client: fakeClient({ equity, positions, submitted }),
      cfg: { symbols: ['TQQQ', 'NVDL'], commit8: 'deadbeef', dryRun: false, statePath },
      state,
      instruments: { ...instruments },
      symbols: ['TQQQ', 'NVDL'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-24T16:00:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.state.profitLock, 'trim');
    assert.ok(submitted.length >= 1);
    assert.ok(submitted.every((o) => o.side === 'sell'));

    const restarted = loadState(statePath);
    assert.equal(restarted.profitLock, 'trim');
    assert.equal(restarted.sessionPeakEquity, 101_200);
    const submitted2 = [];
    const ctx2 = {
      ...ctx,
      client: fakeClient({ equity: { value: 101_200 }, positions, submitted: submitted2 }),
      state: restarted,
      now: new Date('2026-12-24T16:05:00Z'),
    };
    await cycle(ctx2);
    assert.equal(ctx2.state.profitLock, 'trim');
    assert.equal(submitted2.some((o) => o.side === 'buy'), false);
  });

  it('resets the lock on a new session and tags every generated order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-reset-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const state = loadState(statePath);
    state.sessionDate = '2026-12-24';
    state.sessionOpenEquity = 100_000;
    state.sessionPeakEquity = 101_200;
    state.profitLock = 'flatten';
    state.profitLockReason = 'profit_lock_tier_b';
    state.seq = 4;
    saveState(statePath, state);

    const ctx = {
      client: fakeClient({
        equity: { value: 100_000 },
        positions: [],
        submitted,
      }),
      cfg: { symbols: ['TQQQ', 'NVDL'], commit8: 'deadbeef', dryRun: false, statePath },
      state: loadState(statePath),
      instruments: { ...instruments },
      symbols: ['TQQQ', 'NVDL'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-28T15:00:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.state.sessionDate, '2026-12-28');
    assert.equal(ctx.state.profitLock, null);
    assert.ok(submitted.length >= 1);
    assert.ok(submitted.some((o) => o.side === 'buy'));
    for (const order of submitted) {
      assert.equal(order.asset_class, 'stock');
      assert.match(order.client_order_id, /^mf1\.deadbeef\.[1-9][0-9]*$/);
      assert.ok(parseClientOrderId(order.client_order_id));
    }
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(persisted.profitLock, null);
  });

  it('ignores pre-market equity swings and captures start equity at the first regular-hours tick', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-premarket-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const equity = { value: 100_200 };
    const ctx = {
      client: fakeClient({ equity, positions: [], submitted }),
      cfg: { symbols: ['TQQQ', 'NVDL'], commit8: 'deadbeef', dryRun: false, statePath },
      state: loadState(statePath),
      instruments: { ...instruments },
      symbols: ['TQQQ', 'NVDL'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-28T14:00:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };

    await cycle(ctx);
    equity.value = 101_300;
    ctx.now = new Date('2026-12-28T14:10:00Z');
    await cycle(ctx);
    equity.value = 100_700;
    ctx.now = new Date('2026-12-28T14:20:00Z');
    await cycle(ctx);

    assert.equal(ctx.state.sessionOpenEquity, null);
    assert.equal(ctx.state.sessionPeakEquity, null);
    assert.equal(ctx.state.profitLock, null);
    assert.equal(submitted.length, 0);

    equity.value = 100_000;
    ctx.now = new Date('2026-12-28T14:30:00Z');
    await cycle(ctx);
    assert.equal(ctx.state.sessionOpenEquity, 100_000);
    assert.equal(ctx.state.sessionPeakEquity, 100_000);
    assert.equal(ctx.state.profitLock, null);
    assert.equal(submitted.some((o) => o.side === 'sell' && String(o.reason ?? '').includes('profit_lock')), false);
  });

  it('does not halt on a pre-market mark and measures the daily stop from regular-session start equity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-dailystop-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const equity = { value: 100_000 };
    const ctx = {
      client: fakeClient({ equity, positions: [], submitted }),
      cfg: { symbols: ['TQQQ'], commit8: 'deadbeef', dryRun: true, statePath },
      state: loadState(statePath),
      instruments: { TQQQ: instruments.TQQQ },
      symbols: ['TQQQ'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-28T14:00:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    equity.value = 94_000;
    ctx.now = new Date('2026-12-28T14:20:00Z');
    await cycle(ctx);
    assert.equal(ctx.state.halted, false);
    assert.equal(ctx.state.sessionOpenEquity, null);

    equity.value = 100_000;
    ctx.now = new Date('2026-12-28T14:30:00Z');
    await cycle(ctx);
    assert.equal(ctx.state.sessionOpenEquity, 100_000);
    assert.equal(ctx.state.halted, false);

    equity.value = 95_000;
    ctx.now = new Date('2026-12-28T15:00:00Z');
    await cycle(ctx);
    assert.equal(ctx.state.halted, true);
  });

  it('does not update the session peak when the venue session is not regular', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-venue-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const client = fakeClient({ equity: { value: 101_300 }, positions: [], submitted });
    client.getClock = async () => ({ classes: [{ asset_class: 'stock', session: 'pre_market' }] });
    const state = loadState(statePath);
    state.sessionDate = '2026-12-28';
    saveState(statePath, state);
    const ctx = {
      client,
      cfg: { symbols: ['TQQQ'], commit8: 'deadbeef', dryRun: true, statePath },
      state,
      instruments: { TQQQ: instruments.TQQQ },
      symbols: ['TQQQ'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-28T15:00:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.state.sessionOpenEquity, null);
    assert.equal(ctx.state.sessionPeakEquity, null);
    assert.equal(ctx.state.profitLock, null);
  });

  it('keeps start, peak, and lock across a mid-session restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-restart-keep-'));
    const statePath = join(dir, 'state.json');
    const state = loadState(statePath);
    state.sessionDate = '2026-12-24';
    state.sessionOpenEquity = 100_000;
    state.sessionPeakEquity = 101_200;
    state.profitLock = 'trim';
    state.profitLockReason = 'profit_lock_tier_a';
    state.peakEquity = 101_200;
    saveState(statePath, state);

    const submitted = [];
    const ctx = {
      client: fakeClient({
        equity: { value: 100_900 },
        positions: [{ symbol: 'TQQQ', qty: '1800', asset_class: 'stock', mark_price: '55' }],
        submitted,
      }),
      cfg: { symbols: ['TQQQ', 'NVDL'], commit8: 'deadbeef', dryRun: false, statePath },
      state: loadState(statePath),
      instruments: { ...instruments },
      symbols: ['TQQQ', 'NVDL'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-24T16:10:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.state.sessionOpenEquity, 100_000);
    assert.equal(ctx.state.sessionPeakEquity, 101_200);
    assert.equal(ctx.state.profitLock, 'trim');
    const persisted = loadState(statePath);
    assert.equal(persisted.sessionOpenEquity, 100_000);
    assert.equal(persisted.sessionPeakEquity, 101_200);
    assert.equal(persisted.profitLock, 'trim');
  });

  it('near-close trim still runs inside the close buffer and tags sells', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-close-'));
    const statePath = join(dir, 'state.json');
    const submitted = [];
    const positions = [
      { symbol: 'TQQQ', qty: '2000', asset_class: 'stock', mark_price: '55' },
      { symbol: 'NVDL', qty: '7000', asset_class: 'stock', mark_price: '12' },
    ];
    const state = loadState(statePath);
    state.sessionDate = '2026-12-24';
    state.sessionOpenEquity = 100_000;
    state.sessionPeakEquity = 100_600;
    saveState(statePath, state);

    const ctx = {
      client: fakeClient({ equity: { value: 100_600 }, positions, submitted }),
      cfg: { symbols: ['TQQQ', 'NVDL'], commit8: 'deadbeef', dryRun: false, statePath },
      state,
      instruments: { ...instruments },
      symbols: ['TQQQ', 'NVDL'],
      instrumentsLoadedAt: Date.now(),
      now: new Date('2026-12-24T17:52:00Z'),
      fetchUniverse: async () => ({ quotes, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.state.profitLock, 'trim');
    assert.ok(submitted.length >= 1);
    assert.ok(submitted.every((o) => o.side === 'sell'));
    for (const order of submitted) {
      assert.match(order.client_order_id, /^mf1\.deadbeef\.[1-9][0-9]*$/);
    }
  });
});
