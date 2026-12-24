import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../node/config.mjs';
import { runSession } from './replay.mjs';
import { shouldHoldForPending } from '../node/pending.mjs';

describe('simulated session replay', () => {
  it('does not resend while delayed or partial fills are still working', () => {
    const result = runSession({ cycles: 10, fillMode: 'delayed_partial' });
    assert.equal(result.resentWhilePending, 0);
    assert.equal(result.tagsOk, true);
    assert.equal(result.uniqueTags, true);
    assert.ok(result.submissions.length >= 1);
    assert.equal(shouldHoldForPending(result.venue.orders), false);
  });

  it('keeps settled gross inside the 1.95x target after the book fills', () => {
    const result = runSession({ cycles: 10, fillMode: 'delayed_partial' });
    const gross = result.venue.longMarketValue / result.venue.equity;
    assert.ok(gross <= LIMITS.maxGrossFrac + 0.05);
    assert.ok(result.maxGross < 2.05);
  });

  it('tags every simulated order as mf1.deadbeef.n with rising n', () => {
    const result = runSession({ cycles: 8, fillMode: 'delayed_partial' });
    let prev = 0;
    for (const order of result.submissions) {
      assert.match(order.client_order_id, /^mf1\.deadbeef\.[1-9][0-9]*$/);
      const n = Number(order.client_order_id.split('.')[2]);
      assert.ok(n > prev);
      prev = n;
      assert.equal(order.asset_class, 'stock');
    }
  });
});
