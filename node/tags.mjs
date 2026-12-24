/** Repo-to-tape client_order_id helpers: mf1.<commit8>.<n> */

export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const TAG_RE = /^mf1\.([0-9a-f]{8})\.([1-9][0-9]*)$/;

export function formatClientOrderId(commit8, n) {
  const c = String(commit8 ?? '').toLowerCase();
  if (!COMMIT8_RE.test(c)) {
    throw new Error('commit8 must be 8 lowercase hex characters');
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('order counter n must be a positive integer');
  }
  const id = `mf1.${c}.${n}`;
  if (id.length > 64) throw new Error('client_order_id exceeds 64 characters');
  return id;
}

export function parseClientOrderId(id) {
  const m = TAG_RE.exec(String(id ?? ''));
  if (!m) return null;
  return { commit8: m[1], n: Number(m[2]) };
}

export function maxTaggedSeq(orders, commit8) {
  const want = String(commit8 ?? '').toLowerCase();
  let max = 0;
  for (const order of orders ?? []) {
    const parsed = parseClientOrderId(order?.client_order_id);
    if (parsed && parsed.commit8 === want && parsed.n > max) max = parsed.n;
  }
  return max;
}

/**
 * Next counter value. Never decreases, never reuses, and stays ahead of any
 * tagged order already accepted by the venue.
 */
export function nextOrderSeq(persistedSeq, venueMaxSeq) {
  const persisted = Number.isInteger(persistedSeq) && persistedSeq > 0 ? persistedSeq : 0;
  const venue = Number.isInteger(venueMaxSeq) && venueMaxSeq > 0 ? venueMaxSeq : 0;
  return Math.max(persisted, venue) + 1;
}
