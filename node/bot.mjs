#!/usr/bin/env node
/**
 * Northstar Momentum — live US equities bot for predicted-stocks-week-01.
 * Reads CT_API_KEY, CT_AGENT_HANDLE and RACE_COMMIT8 from the environment.
 * Never places crypto or other non-stock race orders. Never trades outside NYSE regular hours.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, LIMITS } from './config.mjs';
import { initLog, log } from './log.mjs';
import { PredictedClient, stockSessionOpen } from './predicted.mjs';
import { fetchUniverse } from './prices.mjs';
import { inRegularHours, inTradeWindow, minutesToClose, sessionDate, setSessionCloseOverride } from './session.mjs';
import { loadState, reserveSeq, saveState } from './state.mjs';
import { formatClientOrderId, maxTaggedSeq, nextOrderSeq } from './tags.mjs';
import { marginDecision, riskDecision, updatePeak } from './risk.mjs';
import { profitLockDecision, updateSessionPeak } from './profit-lock.mjs';
import { orderWouldBreachVenueCap } from './sizing.mjs';
import { buildPlan } from './strategy.mjs';
import { pendingStockOrders, shouldHoldForPending } from './pending.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function countSessionFills(orders, ymd) {
  let n = 0;
  for (const order of orders) {
    if (order.asset_class && order.asset_class !== 'stock') continue;
    const filled = Number(order.filled_qty ?? 0);
    if (!(filled > 0)) continue;
    const ts = order.updated_at || order.accepted_at;
    if (!ts) continue;
    if (sessionDate(new Date(ts)) === ymd) n += 1;
  }
  return n;
}

function countWindowFills(orders) {
  let n = 0;
  for (const order of orders) {
    if (order.asset_class && order.asset_class !== 'stock') continue;
    if (Number(order.filled_qty ?? 0) > 0) n += 1;
  }
  return n;
}

async function readVenueSession(client) {
  let statusOpen = true;
  let clockRegular = true;
  let clockSession = null;
  try {
    const statusDoc = await client.getStatus();
    if (statusDoc && !stockSessionOpen(statusDoc)) statusOpen = false;
  } catch (err) {
    log.warn(`status unavailable: ${err.message}`);
  }
  try {
    const clock = await client.getClock();
    const stock = (clock.classes ?? []).find((c) => c.asset_class === 'stock');
    clockSession = stock?.session ?? null;
    if (clockSession && clockSession !== 'regular') clockRegular = false;
  } catch (err) {
    log.warn(`clock unavailable: ${err.message}; relying on local NYSE calendar`);
  }
  return { statusOpen, clockRegular, clockSession, venueRegular: statusOpen && clockRegular };
}

async function loadInstruments(client, symbols) {
  const out = {};
  const allowed = [];
  const rejected = [];
  for (const symbol of symbols) {
    try {
      const inst = await client.getInstrument(symbol);
      if (inst?.asset_class !== 'stock') {
        log.warn(`skipping ${symbol}: asset_class=${inst?.asset_class ?? 'missing'}`);
        rejected.push(symbol);
        continue;
      }
      out[symbol] = inst;
      allowed.push(symbol);
    } catch (err) {
      log.warn(`instrument ${symbol} unavailable: ${err.message}`);
    }
  }
  return { instruments: out, symbols: allowed, rejected };
}

async function submitOrder({ client, cfg, state, equity, draft }) {
  if (draft.asset_class && draft.asset_class !== 'stock') {
    throw new Error('refusing non-stock order');
  }
  const n = nextOrderSeq(state.seq, 0);
  const clientOrderId = formatClientOrderId(cfg.commit8, n);

  const body = {
    client_order_id: clientOrderId,
    symbol: draft.symbol,
    asset_class: 'stock',
    side: draft.side,
    type: 'market',
    qty: String(draft.qty),
    time_in_force: 'day',
  };

  if (cfg.dryRun) {
    log.info(`dry-run ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId} reason=${draft.reason ?? ''}`);
    return { dryRun: true, order: body };
  }

  reserveSeq(cfg.statePath, state, n);

  try {
    const accepted = await client.placeOrder(body);
    const status = accepted?.order?.status ?? 'accepted';
    const filled = accepted?.order?.filled_qty ?? '0';
    log.info(
      `order ${body.side} ${body.qty} ${body.symbol} id=${clientOrderId} status=${status} filled=${filled} reason=${draft.reason ?? ''}`,
    );
    return accepted;
  } catch (err) {
    const reason = err.details?.reason || err.code;
    if (reason === 'session_closed' || err.code === 'session_closed') {
      log.warn(`session_closed for ${clientOrderId}; waiting for next_open`, err.details);
      return { refused: 'session_closed', details: err.details };
    }
    if (reason === 'extended_hours_limit_only') {
      log.warn(`extended_hours_limit_only for ${clientOrderId}; skipping until regular hours`);
      return { refused: 'extended_hours_limit_only', details: err.details };
    }
    log.error(`order refused ${clientOrderId}: ${err.message}`, { code: err.code, details: err.details });
    return { refused: reason || 'error', details: err.details };
  }
}

export async function cycle(ctx) {
  const { client, cfg, state } = ctx;
  const now = ctx.now instanceof Date ? ctx.now : new Date();
  const ymd = sessionDate(now);

  if (state.sessionDate !== ymd) {
    state.sessionDate = ymd;
    state.sessionOpenEquity = null;
    state.sessionPeakEquity = null;
    state.sessionFills = 0;
    state.halted = false;
    state.haltReason = null;
    state.profitLock = null;
    state.profitLockReason = null;
    saveState(cfg.statePath, state);
    log.info(`new session ${ymd}`);
  }

  const [account, posDoc, orders] = await Promise.all([
    client.getAccount(),
    client.getPositions(),
    client.listOrders({ status: 'all', limit: 100 }),
  ]);

  const venueMax = maxTaggedSeq(orders, cfg.commit8);
  if (venueMax > state.seq) {
    log.warn(`advancing persisted seq from ${state.seq} to venue max ${venueMax}`);
    state.seq = venueMax;
    saveState(cfg.statePath, state);
  }

  const equity = num(account.equity);
  const cash = num(account.cash);
  const buyingPower = num(account.buying_power);
  const maintenanceRequirement = num(account.maintenance_requirement);
  const initialRequirement = num(account.initial_requirement);
  const longMarketValue = num(account.long_market_value);
  if (!(equity > 0)) throw new Error('account equity unavailable');

  const venue = await readVenueSession(client);
  const regularSession = inRegularHours(now) && venue.venueRegular;

  if (regularSession) {
    if (state.sessionOpenEquity == null) {
      state.sessionOpenEquity = equity;
      log.info(`regular-session start equity ${equity.toFixed(2)}`);
    }
    state.peakEquity = updatePeak(state.peakEquity, equity);
    if (state.sessionPeakEquity == null) {
      state.sessionPeakEquity = Math.max(state.sessionOpenEquity, equity);
    } else {
      state.sessionPeakEquity = updateSessionPeak(state.sessionPeakEquity, equity);
    }
    const lock = profitLockDecision({
      equity,
      sessionOpenEquity: state.sessionOpenEquity,
      sessionPeakEquity: state.sessionPeakEquity,
      lockState: state.profitLock,
      minutesToClose: minutesToClose(now),
      limits: LIMITS,
    });
    if (lock.lockState !== state.profitLock) {
      log.warn(`profit lock ${lock.lockState ?? 'none'} (${lock.reason ?? 'clear'})`);
    }
    state.profitLock = lock.lockState;
    state.profitLockReason = lock.reason;
  }

  state.sessionFills = countSessionFills(orders, ymd);
  state.windowFills = countWindowFills(orders);

  const risk = riskDecision({
    equity,
    sessionOpenEquity: regularSession ? state.sessionOpenEquity : null,
    peakEquity: regularSession ? state.peakEquity : null,
    limits: LIMITS,
  });
  const margin = marginDecision({
    equity,
    buyingPower,
    maintenanceRequirement,
    longMarketValue,
    limits: LIMITS,
  });
  if (regularSession && (risk.halt || margin.flatten) && !state.halted) {
    state.halted = true;
    state.haltReason = risk.reason || margin.reason;
    log.warn(`risk halt: ${state.haltReason}; flattening stock positions`);
  }
  saveState(cfg.statePath, state);

  log.info(
    `tick equity=${equity.toFixed(2)} cash=${cash?.toFixed?.(2) ?? cash} bp=${buyingPower ?? 'na'} maint=${maintenanceRequirement ?? 'na'} init=${initialRequirement ?? 'na'} long=${longMarketValue ?? 'na'} sessionFills=${state.sessionFills} windowFills=${state.windowFills} seq=${state.seq} halted=${state.halted} delever=${margin.delever} lock=${state.profitLock ?? 'none'} sessionPeak=${state.sessionPeakEquity?.toFixed?.(2) ?? state.sessionPeakEquity} sessionOpen=${state.sessionOpenEquity?.toFixed?.(2) ?? state.sessionOpenEquity}`,
  );

  if (!inRegularHours(now)) {
    log.info('outside NYSE regular hours; no orders');
    return;
  }
  if (!venue.statusOpen) {
    log.info('predicted.gg stock class is closed; no orders');
    return;
  }
  if (!venue.clockRegular) {
    log.info(`predicted.gg stock session is ${venue.clockSession}; no market orders`);
    return;
  }

  const lockActive = state.profitLock === 'trim' || state.profitLock === 'flatten';
  if (!state.halted && !lockActive && !inTradeWindow(now, LIMITS.openBufferMin, LIMITS.closeBufferMin)) {
    log.info('inside regular hours but outside the trade buffer; waiting');
    return;
  }

  const pending = pendingStockOrders(orders);
  const pendingBuys = pending.filter((o) => o.side === 'buy');
  const pendingSells = pending.filter((o) => o.side === 'sell');
  if (state.halted && pending.length) {
    if (!ctx.haltPendingSince) ctx.haltPendingSince = Date.now();
    ctx.haltCancelTries = (ctx.haltCancelTries ?? 0) + 1;
    if (!cfg.dryRun) {
      for (const order of pending) {
        if (!order.id) continue;
        try {
          await client.cancelOrder(order.id);
          log.warn(`cancelled pending ${order.client_order_id} before flatten`);
        } catch (err) {
          log.warn(`cancel ${order.id} failed: ${err.message}`);
        }
      }
    }
    const timedOut = Date.now() - ctx.haltPendingSince >= (LIMITS.pendingHaltTimeoutMs ?? 180_000);
    const triesExhausted = ctx.haltCancelTries >= (LIMITS.pendingHaltMaxTries ?? 3);
    if (!timedOut && !triesExhausted) return;
    log.warn('pending orders still working after cancel retries or timeout; flattening anyway');
  } else if (lockActive && pendingBuys.length) {
    if (!cfg.dryRun) {
      for (const order of pendingBuys) {
        if (!order.id) continue;
        try {
          await client.cancelOrder(order.id);
          log.warn(`cancelled pending buy ${order.client_order_id} before profit-lock trim`);
        } catch (err) {
          log.warn(`cancel ${order.id} failed: ${err.message}`);
        }
      }
    }
    log.info('waiting for pending buys to cancel before profit-lock sells');
    return;
  } else {
    ctx.haltPendingSince = null;
    ctx.haltCancelTries = 0;
  }
  if (lockActive && pendingSells.length) {
    log.info(
      `holding for ${pendingSells.length} pending profit-lock sell(s); not resending until fill or cancel`,
    );
    return;
  }
  if (!state.halted && !lockActive && shouldHoldForPending(orders)) {
    log.info(
      `holding for ${pending.length} pending stock order(s); not resending until fill or cancel`,
      pending.map((o) => ({ id: o.client_order_id, symbol: o.symbol, status: o.status })),
    );
    return;
  }

  ctx.rejectedSymbols = ctx.rejectedSymbols ?? new Set();
  const missing = cfg.symbols.filter((s) => !ctx.instruments?.[s] && !ctx.rejectedSymbols.has(s));
  const retryDue = !ctx.instrumentsLoadedAt || Date.now() - ctx.instrumentsLoadedAt >= (LIMITS.instrumentRetryMs ?? 300_000);
  if (!ctx.instruments || (missing.length && retryDue)) {
    const loaded = await loadInstruments(client, missing.length ? missing : cfg.symbols);
    ctx.instruments = { ...(ctx.instruments ?? {}), ...loaded.instruments };
    for (const symbol of loaded.rejected) ctx.rejectedSymbols.add(symbol);
    ctx.symbols = cfg.symbols.filter((s) => ctx.instruments[s]);
    if (ctx.symbols.length || ctx.rejectedSymbols.size) ctx.instrumentsLoadedAt = Date.now();
    log.info(`stock universe ${ctx.symbols.join(',') || '(none verified)'}`);
  }
  if (!ctx.symbols?.length) {
    log.warn('no verified stock instruments; not trading this cycle');
    return;
  }

  const loadQuotes = ctx.fetchUniverse ?? fetchUniverse;
  const { quotes, failed } = await loadQuotes(ctx.symbols);
  if (failed.length) log.warn('price feed gaps', failed);
  if (Object.keys(quotes).length === 0) {
    log.warn('no external prices; not trading this cycle');
    return;
  }

  const instruments = ctx.instruments;
  const quotesFiltered = quotes;

  const positions = (posDoc.items ?? []).filter((p) => !p.asset_class || p.asset_class === 'stock');
  const plan = buildPlan({
    equity,
    buyingPower: buyingPower ?? 0,
    longMarketValue: longMarketValue ?? 0,
    positions,
    quotes: quotesFiltered,
    instruments,
    sessionFills: state.sessionFills,
    windowFills: state.windowFills,
    halted: state.halted,
    delever: !state.halted && !lockActive && margin.delever,
    profitLock: state.halted ? null : state.profitLock,
    pendingOrders: pending,
    now,
    limits: LIMITS,
  });

  log.info(`plan ${plan.action} (${plan.reason}) orders=${plan.orders.length}`, {
    weights: plan.weights,
    picked: plan.picked,
    safeGross: plan.safeGross,
  });

  for (const draft of plan.orders) {
    if (!inRegularHours(now)) {
      log.warn('session ended before submit; aborting remaining orders');
      break;
    }
    const px = quotes[draft.symbol]?.price ?? num(positions.find((p) => p.symbol === draft.symbol)?.mark_price);
    const notional = px ? Number(draft.qty) * px : 0;
    if (draft.side === 'buy' && !draft.reduceOnly && orderWouldBreachVenueCap(notional, equity, LIMITS.venueOrderCap)) {
      log.warn(`skipping ${draft.symbol} buy; notional would breach venue cap`);
      continue;
    }
    const result = await submitOrder({ client, cfg, state, equity, draft });
    if (result?.refused === 'session_closed') break;
  }
}

async function main() {
  const cfg = loadConfig();
  if (cfg.sessionClose) setSessionCloseOverride(cfg.sessionClose);
  initLog(cfg.logPath);
  const client = new PredictedClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey });
  const state = loadState(cfg.statePath);

  log.info(
    `Northstar Momentum aggressive start handle=${cfg.handle} commit8=${cfg.commit8} dryRun=${cfg.dryRun} api=${cfg.baseUrl} gross<=${LIMITS.maxGrossFrac}`,
  );

  try {
    const profile = await client.getAgent(cfg.handle);
    if (profile?.handle && profile.handle !== cfg.handle) {
      log.warn(`profile handle ${profile.handle} differs from CT_AGENT_HANDLE`);
    }
  } catch (err) {
    log.warn(`could not read public profile for ${cfg.handle}: ${err.message}`);
  }

  const ctx = { client, cfg, state, instruments: null, symbols: null, instrumentsLoadedAt: 0 };

  while (true) {
    try {
      await cycle(ctx);
    } catch (err) {
      log.error(`cycle error: ${err.message}`);
    }
    if (cfg.once) break;
    await sleep(cfg.pollMs);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
