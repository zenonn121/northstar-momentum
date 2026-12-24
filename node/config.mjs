/** Runtime configuration. Secrets come only from the environment. */

export const DEFAULT_API_URL = 'https://api.predicted.gg';
export const DEFAULT_HANDLE = 'northstar-momentum-pcv4';

/** Candidate book: liquid stocks and levered ETFs. Runtime keeps only asset_class stock. */
export const UNIVERSE = [
  'TQQQ',
  'SOXL',
  'UPRO',
  'TECL',
  'NVDL',
  'TSLL',
  'NVDA',
  'TSLA',
  'QQQ',
  'SPY',
];

export const LIMITS = {
  maxOrderFrac: 0.20,
  venueOrderCap: 0.25,
  maxNameFrac: 0.90,
  maxNames: 4,
  minNames: 2,
  maxGrossFrac: 1.95,
  venueMaxLeverage: 2.0,
  initialMarginRate: 0.50,
  maintenanceMarginRate: 0.25,
  buyingPowerUseFrac: 0.975,
  dailyLossFrac: 0.05,
  peakDrawdownFrac: 0.10,
  maintenanceDeleverRatio: 1.50,
  maintenanceFlattenRatio: 1.25,
  minBuyingPowerFrac: 0.015,
  deleverGrossFrac: 1.40,
  targetDailyVol: 0.08,
  minTradeNotional: 250,
  activityNotional: 500,
  fillsPerSessionTarget: 6,
  fillsPerSessionMin: 4,
  fillsPerSessionMax: 8,
  windowFillFloor: 10,
  maxOrdersPerCycle: 12,
  instrumentRetryMs: 300_000,
  pendingHaltMaxTries: 3,
  pendingHaltTimeoutMs: 180_000,
  pollMs: 60_000,
  openBufferMin: 5,
  closeBufferMin: 8,
  profitLockArmFrac: 0.01,
  profitLockTierAGivebackFrac: 0.40,
  profitLockTierBGivebackFrac: 0.60,
  profitLockTrimGrossFrac: 1.0,
  nearCloseMinutes: 10,
  nearCloseGainFrac: 0.005,
};

const PROFIT_LOCK_DEFAULTS = {
  profitLockArmFrac: 0.01,
  profitLockTierAGivebackFrac: 0.40,
  profitLockTierBGivebackFrac: 0.60,
  profitLockTrimGrossFrac: 1.0,
  nearCloseMinutes: 10,
  nearCloseGainFrac: 0.005,
};

function envNumber(env, name, fallback) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Overlay optional profit-lock env vars onto LIMITS. */
export function applyLimitOverrides(env = process.env) {
  LIMITS.profitLockArmFrac = envNumber(env, 'PROFIT_LOCK_ARM_FRAC', PROFIT_LOCK_DEFAULTS.profitLockArmFrac);
  LIMITS.profitLockTierAGivebackFrac = envNumber(env, 'PROFIT_LOCK_TIER_A_GIVEBACK_FRAC', PROFIT_LOCK_DEFAULTS.profitLockTierAGivebackFrac);
  LIMITS.profitLockTierBGivebackFrac = envNumber(env, 'PROFIT_LOCK_TIER_B_GIVEBACK_FRAC', PROFIT_LOCK_DEFAULTS.profitLockTierBGivebackFrac);
  LIMITS.profitLockTrimGrossFrac = envNumber(env, 'PROFIT_LOCK_TRIM_GROSS_FRAC', PROFIT_LOCK_DEFAULTS.profitLockTrimGrossFrac);
  LIMITS.nearCloseMinutes = envNumber(env, 'NEAR_CLOSE_MINUTES', PROFIT_LOCK_DEFAULTS.nearCloseMinutes);
  LIMITS.nearCloseGainFrac = envNumber(env, 'NEAR_CLOSE_GAIN_FRAC', PROFIT_LOCK_DEFAULTS.nearCloseGainFrac);
  return LIMITS;
}

function required(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

export function loadConfig(argv = process.argv.slice(2)) {
  applyLimitOverrides();
  const closeOverride = process.env.SESSION_CLOSE?.trim() || null;
  const dryRun = argv.includes('--dry-run') || process.env.DRY_RUN === '1';
  const once = argv.includes('--once') || process.env.ONCE === '1';
  const apiKey = required('CT_API_KEY');
  const handle = required('CT_AGENT_HANDLE');
  const commit8 = required('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const baseUrl = (
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    DEFAULT_API_URL
  ).replace(/\/+$/, '');
  const pollMs = Math.max(15_000, Number(process.env.POLL_INTERVAL_MS ?? LIMITS.pollMs));
  return {
    dryRun,
    once,
    apiKey,
    handle,
    commit8,
    baseUrl,
    pollMs: Number.isFinite(pollMs) ? pollMs : LIMITS.pollMs,
    symbols: UNIVERSE.slice(),
    statePath: process.env.NORTHSTAR_STATE_PATH?.trim() || new URL('./.northstar-state.json', import.meta.url).pathname,
    logPath: process.env.NORTHSTAR_LOG_PATH?.trim() || new URL('../logs/northstar.log', import.meta.url).pathname,
    sessionClose: closeOverride || null,
  };
}
