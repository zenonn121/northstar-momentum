import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cycle } from '../node/bot.mjs';
import { parseYahooCharts } from '../node/prices.mjs';
import { loadState } from '../node/state.mjs';

function load(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

describe('bot cycle replay', () => {
  it('parses recorded Yahoo charts and submits tagged stock orders only after sells', async () => {
    const daily = {
      TQQQ: load('yahoo-tqqq-daily.json'),
      TSLA: load('yahoo-tsla-daily.json'),
    };
    const intra = {
      TQQQ: load('yahoo-tqqq-5m.json'),
      TSLA: load('yahoo-tsla-5m.json'),
    };
    const submitted = [];
    const dir = mkdtempSync(join(tmpdir(), 'northstar-cycle-'));
    const client = {
      async getAccount() {
        return {
          equity: '100000',
          cash: '100000',
          buying_power: '200000',
          maintenance_requirement: '0',
          initial_requirement: '0',
          long_market_value: '0',
        };
      },
      async getPositions() {
        return { items: [{ symbol: 'SPY', qty: '10', asset_class: 'stock', mark_price: '740' }] };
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
        return { symbol, asset_class: 'stock', qty_increment: '1', min_qty: '1', leverage_factor: '1' };
      },
      async placeOrder(body) {
        submitted.push(body);
        return { order: { status: 'accepted', filled_qty: '0', id: `ord_${submitted.length}` } };
      },
      async cancelOrder() {
        return {};
      },
    };

    const ctx = {
      client,
      cfg: {
        symbols: ['TQQQ', 'TSLA', 'SPY'],
        commit8: 'deadbeef',
        dryRun: false,
        statePath: join(dir, 'state.json'),
      },
      state: loadState(join(dir, 'state.json')),
      instruments: null,
      symbols: null,
      instrumentsLoadedAt: 0,
      now: new Date('2026-12-24T15:00:00Z'),
      fetchUniverse: async (symbols) => {
        const quotes = {};
        for (const symbol of symbols) {
          if (!daily[symbol]) {
            quotes[symbol] = {
              symbol,
              price: 740,
              closes: Array.from({ length: 20 }, (_, i) => 730 + i * 0.2),
              openReturn: -0.01,
              dayReturn: -0.01,
            };
            continue;
          }
          const lastTs = daily[symbol].chart.result[0].timestamp.at(-1);
          quotes[symbol] = parseYahooCharts(daily[symbol], symbol, intra[symbol], lastTs);
        }
        return { quotes, failed: [] };
      },
    };

    await cycle(ctx);
    assert.ok(submitted.length >= 1);
    for (const order of submitted) {
      assert.equal(order.asset_class, 'stock');
      assert.match(order.client_order_id, /^mf1\.deadbeef\.[1-9][0-9]*$/);
    }
    const firstBuy = submitted.findIndex((o) => o.side === 'buy');
    const lastSell = submitted.map((o) => o.side).lastIndexOf('sell');
    if (firstBuy >= 0 && lastSell >= 0) assert.ok(lastSell < firstBuy);
  });

  it('retries instrument lookup after a failed startup', async () => {
    let calls = 0;
    const dir = mkdtempSync(join(tmpdir(), 'northstar-inst-'));
    const client = {
      async getAccount() {
        return { equity: '100000', cash: '100000', buying_power: '200000', maintenance_requirement: '0', initial_requirement: '0', long_market_value: '0' };
      },
      async getPositions() { return { items: [] }; },
      async listOrders() { return []; },
      async getStatus() { return { classes: [{ asset_class: 'stock', open: true, state: 'open' }] }; },
      async getClock() { return { classes: [{ asset_class: 'stock', session: 'regular' }] }; },
      async getInstrument(symbol) {
        calls += 1;
        if (calls <= 2) throw new Error('temporary lookup failure');
        return { symbol, asset_class: 'stock', qty_increment: '1', min_qty: '1' };
      },
      async placeOrder() { return { order: { status: 'filled', filled_qty: '1' } }; },
    };
    const ctx = {
      client,
      cfg: { symbols: ['TQQQ', 'TSLA'], commit8: 'deadbeef', dryRun: true, statePath: join(dir, 'state.json') },
      state: loadState(join(dir, 'state.json')),
      instruments: null,
      symbols: null,
      instrumentsLoadedAt: 0,
      now: new Date('2026-12-24T15:00:00Z'),
      fetchUniverse: async () => ({ quotes: {}, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(ctx.symbols?.length ?? 0, 0);
    await cycle(ctx);
    assert.ok((ctx.symbols ?? []).length >= 1);
  });

  it('does not recheck a confirmed non-stock symbol on the next cycle', async () => {
    const seen = [];
    const dir = mkdtempSync(join(tmpdir(), 'northstar-reject-'));
    const client = {
      async getAccount() {
        return { equity: '100000', cash: '100000', buying_power: '200000', maintenance_requirement: '0', initial_requirement: '0', long_market_value: '0' };
      },
      async getPositions() { return { items: [] }; },
      async listOrders() { return []; },
      async getStatus() { return { classes: [{ asset_class: 'stock', open: true, state: 'open' }] }; },
      async getClock() { return { classes: [{ asset_class: 'stock', session: 'regular' }] }; },
      async getInstrument(symbol) {
        seen.push(symbol);
        if (symbol === 'BTC-USD') return { symbol, asset_class: 'crypto' };
        return { symbol, asset_class: 'stock', qty_increment: '1', min_qty: '1' };
      },
      async placeOrder() { return { order: { status: 'filled', filled_qty: '1' } }; },
    };
    const ctx = {
      client,
      cfg: { symbols: ['TQQQ', 'BTC-USD'], commit8: 'deadbeef', dryRun: true, statePath: join(dir, 'state.json') },
      state: loadState(join(dir, 'state.json')),
      instruments: null,
      symbols: null,
      instrumentsLoadedAt: 0,
      now: new Date('2026-12-24T15:00:00Z'),
      fetchUniverse: async () => ({ quotes: {}, failed: [] }),
    };
    await cycle(ctx);
    assert.equal(seen.filter((s) => s === 'BTC-USD').length, 1);
    ctx.instrumentsLoadedAt = Date.now() - (5 * 60_000 + 1);
    await cycle(ctx);
    assert.equal(seen.filter((s) => s === 'BTC-USD').length, 1);
    assert.deepEqual(ctx.symbols, ['TQQQ']);
  });
});
