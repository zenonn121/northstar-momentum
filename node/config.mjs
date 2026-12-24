/** Runtime configuration. Secrets come only from the environment. */

export const DEFAULT_API_URL = 'https://api.predicted.gg';
export const DEFAULT_HANDLE = 'northstar-momentum-pcv4';
export const UNIVERSE = ['SPY', 'AAPL', 'MSFT', 'JPM', 'XOM'];

export const LIMITS = {
  maxOrderFrac: 0.08,
  venueOrderCap: 0.25,
  maxNameFrac: 0.04,
  maxGrossFrac: 0.12,
  cashBufferFrac: 0.85,
  dailyLossFrac: 0.004,
  peakDrawdownFrac: 0.008,
  targetDailyVol: 0.0015,
  minTradeNotional: 150,
  activityNotional: 400,
  fillsPerSessionTarget: 6,
  fillsPerSessionMin: 4,
  fillsPerSessionMax: 8,
  windowFillFloor: 10,
  pollMs: 120_000,
  openBufferMin: 5,
  closeBufferMin: 8,
};

function required(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

export function loadConfig(argv = process.argv.slice(2)) {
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
  };
}
