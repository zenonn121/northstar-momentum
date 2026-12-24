import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const EMPTY = {
  seq: 0,
  peakEquity: null,
  sessionDate: null,
  sessionOpenEquity: null,
  sessionPeakEquity: null,
  sessionFills: 0,
  windowFills: 0,
  halted: false,
  haltReason: null,
  profitLock: null,
  profitLockReason: null,
  lastActivityAt: null,
};

export function loadState(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return { ...EMPTY, ...raw, seq: Number.isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0 };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ...EMPTY };
    throw err;
  }
}

export function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
  renameSync(tmp, path);
}

/** Persist the next counter before the order is sent so a crash cannot reuse n. */
export function reserveSeq(path, state, n) {
  if (!Number.isInteger(n) || n <= state.seq) {
    throw new Error(`refusing to reserve non-increasing seq ${n} (persisted ${state.seq})`);
  }
  state.seq = n;
  saveState(path, state);
  return n;
}
