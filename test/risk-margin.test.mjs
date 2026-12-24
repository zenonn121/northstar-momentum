import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../node/config.mjs';
import { marginDecision, riskDecision } from '../node/risk.mjs';
import { maintenanceSafeGrossFrac } from '../node/sizing.mjs';

describe('margin buffer', () => {
  it('does not delever a 1.95x plain-stock book with healthy maintenance', () => {
    const equity = 100_000;
    const long = 195_000;
    const maintenance = long * 0.25;
    const buyingPower = equity - 0.5 * long;
    const d = marginDecision({
      equity,
      buyingPower,
      maintenanceRequirement: maintenance,
      longMarketValue: long,
      limits: LIMITS,
    });
    assert.equal(d.flatten, false);
    assert.equal(d.delever, false);
  });

  it('de-levers before maintenance liquidation', () => {
    const d = marginDecision({
      equity: 100_000,
      buyingPower: 8_000,
      maintenanceRequirement: 70_000,
      longMarketValue: 190_000,
      limits: LIMITS,
    });
    assert.equal(d.delever, true);
    assert.equal(d.flatten, false);
    assert.ok(100_000 / 70_000 > 1);
  });

  it('flattens when equity is close to the maintenance line', () => {
    const d = marginDecision({
      equity: 100_000,
      buyingPower: 2_000,
      maintenanceRequirement: 85_000,
      longMarketValue: 195_000,
      limits: LIMITS,
    });
    assert.equal(d.flatten, true);
  });

  it('keeps a 3x fund book inside maintenance after the levered-fund rule starts', () => {
    const safe = maintenanceSafeGrossFrac(
      ['TQQQ', 'SOXL'],
      { TQQQ: { leverage_factor: '3' }, SOXL: { leverage_factor: '3' } },
      LIMITS,
      new Date('2026-12-29T15:00:00Z'),
    );
    const impliedMaint = safe * 0.75;
    assert.ok(1 / impliedMaint >= LIMITS.maintenanceFlattenRatio - 1e-9);
  });
});

describe('stop logic', () => {
  it('holds through a 4.9% daily loss and flattens at 5%', () => {
    assert.equal(riskDecision({
      equity: 95_100,
      sessionOpenEquity: 100_000,
      peakEquity: 100_000,
      limits: LIMITS,
    }).halt, false);
    assert.equal(riskDecision({
      equity: 95_000,
      sessionOpenEquity: 100_000,
      peakEquity: 100_000,
      limits: LIMITS,
    }).halt, true);
  });

  it('holds through a 9.9% peak drawdown and halts at 10%', () => {
    assert.equal(riskDecision({
      equity: 90_100,
      sessionOpenEquity: 90_200,
      peakEquity: 100_000,
      limits: LIMITS,
    }).halt, false);
    assert.equal(riskDecision({
      equity: 90_000,
      sessionOpenEquity: 90_200,
      peakEquity: 100_000,
      limits: LIMITS,
    }).halt, true);
  });
});
