/** Intraday trailing profit-lock. Session peak resets each NYSE day. */

const EPS = 1e-12;

export function updateSessionPeak(sessionPeakEquity, equity) {
  if (!Number.isFinite(equity) || equity <= 0) return sessionPeakEquity;
  if (!Number.isFinite(sessionPeakEquity) || sessionPeakEquity <= 0) return equity;
  return Math.max(sessionPeakEquity, equity);
}

function lockedState(lockState) {
  return lockState === 'trim' || lockState === 'flatten' ? lockState : null;
}

/**
 * Arm after the session peak gain reaches profitLockArmFrac.
 * Tier A: give back profitLockTierAGivebackFrac of that peak gain → trim.
 * Tier B: give back profitLockTierBGivebackFrac of that peak gain → flatten.
 * Near close: if still up nearCloseGainFrac inside the last nearCloseMinutes, trim.
 * A lock never loosens in the same session.
 */
export function profitLockDecision({
  equity,
  sessionOpenEquity,
  sessionPeakEquity,
  lockState,
  minutesToClose,
  limits,
}) {
  const prev = lockedState(lockState);
  if (prev === 'flatten') {
    return {
      lockState: 'flatten',
      action: 'flatten',
      reason: 'profit_lock_flatten_hold',
      armed: true,
      peakGainFrac: null,
      givebackFrac: null,
    };
  }

  const start = Number(sessionOpenEquity);
  const peak = Number(sessionPeakEquity);
  const eq = Number(equity);
  const armFrac = limits.profitLockArmFrac ?? 0.01;
  const tierA = limits.profitLockTierAGivebackFrac ?? 0.4;
  const tierB = limits.profitLockTierBGivebackFrac ?? 0.6;
  const nearMins = limits.nearCloseMinutes ?? 10;
  const nearGain = limits.nearCloseGainFrac ?? 0.005;

  let peakGainFrac = null;
  let givebackFrac = null;
  let armed = false;
  let next = prev;
  let reason = prev === 'trim' ? 'profit_lock_trim_hold' : null;

  if (start > 0 && peak > 0 && eq > 0) {
    const peakGain = peak - start;
    peakGainFrac = peakGain / start;
    armed = peakGainFrac + EPS >= armFrac && peakGain > 0;
    if (armed) {
      givebackFrac = (peak - eq) / peakGain;
      if (givebackFrac + EPS >= tierB) {
        next = 'flatten';
        reason = 'profit_lock_tier_b';
      } else if (prev !== 'trim' && givebackFrac + EPS >= tierA) {
        next = 'trim';
        reason = 'profit_lock_tier_a';
      }
    }

    const currentGainFrac = (eq - start) / start;
    const inNearClose =
      Number.isFinite(minutesToClose) && minutesToClose <= nearMins && minutesToClose >= 0;
    if (next !== 'flatten' && inNearClose && currentGainFrac + EPS >= nearGain) {
      if (next !== 'trim') {
        next = 'trim';
        reason = 'profit_lock_near_close';
      } else if (prev !== 'trim' && reason !== 'profit_lock_tier_a') {
        reason = 'profit_lock_near_close';
      }
    }
  }

  if (next === 'flatten') {
    return { lockState: 'flatten', action: 'flatten', reason, armed, peakGainFrac, givebackFrac };
  }
  if (next === 'trim') {
    return { lockState: 'trim', action: 'trim', reason, armed, peakGainFrac, givebackFrac };
  }
  return { lockState: null, action: 'none', reason: null, armed, peakGainFrac, givebackFrac };
}
