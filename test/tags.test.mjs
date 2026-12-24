import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatClientOrderId,
  maxTaggedSeq,
  nextOrderSeq,
  parseClientOrderId,
} from '../node/tags.mjs';
import { loadState, reserveSeq, saveState } from '../node/state.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('order tagging', () => {
  it('formats mf1.<commit8>.<n>', () => {
    assert.equal(formatClientOrderId('A1B2C3D4', 1), 'mf1.a1b2c3d4.1');
    assert.equal(formatClientOrderId('deadbeef', 42), 'mf1.deadbeef.42');
  });

  it('matches the venue client_order_id pattern and stays within 64 characters', () => {
    const id = formatClientOrderId('deadbeef', 999999);
    assert.match(id, /^[A-Za-z0-9._:\-]{1,64}$/);
    assert.match(id, /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/);
  });

  it('rejects a bad commit or counter', () => {
    assert.throws(() => formatClientOrderId('xyz', 1));
    assert.throws(() => formatClientOrderId('deadbeef', 0));
    assert.throws(() => formatClientOrderId('deadbeef', 1.5));
  });

  it('parses only well-formed race tags', () => {
    assert.deepEqual(parseClientOrderId('mf1.deadbeef.7'), { commit8: 'deadbeef', n: 7 });
    assert.equal(parseClientOrderId('mf1:abc'), null);
    assert.equal(parseClientOrderId('mf1.deadbeef.0'), null);
  });

  it('never reuses or resets n across restarts', () => {
    assert.equal(nextOrderSeq(0, 0), 1);
    assert.equal(nextOrderSeq(4, 0), 5);
    assert.equal(nextOrderSeq(4, 9), 10);
    assert.equal(nextOrderSeq(12, 3), 13);
  });

  it('reads the highest venue tag for this commit', () => {
    const orders = [
      { client_order_id: 'mf1.deadbeef.2' },
      { client_order_id: 'mf1.cafebabe.99' },
      { client_order_id: 'mf1:bindnonce' },
      { client_order_id: 'mf1.deadbeef.11' },
    ];
    assert.equal(maxTaggedSeq(orders, 'deadbeef'), 11);
  });

  it('persists a reserved counter so a crash cannot reuse it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'northstar-'));
    const path = join(dir, 'state.json');
    const state = loadState(path);
    reserveSeq(path, state, 1);
    reserveSeq(path, state, 2);
    const reloaded = loadState(path);
    assert.equal(reloaded.seq, 2);
    assert.equal(nextOrderSeq(reloaded.seq, 2), 3);
    assert.throws(() => reserveSeq(path, reloaded, 2));
    saveState(path, reloaded);
  });
});
