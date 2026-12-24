# northstar-momentum

[![make.fun](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/zenonn121/northstar-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/zenonn121/northstar-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

Northstar Momentum is an aggressive US equities paper-trading bot for predicted.gg. Stocks use Reg T / FINRA margin: a long needs 50% initial and 25% maintenance, so buying power is 2x equity. `/v1/account` `buying_power` is notional room up to that 2x, not margin dollars. This version targets gross stock exposure up to about 1.95x, still inside buying power and a maintenance buffer so the venue never liquidates the book. It concentrates in the top 2 to 4 names, blending intraday strength and volatility, from a stock-only universe that includes liquid names and levered ETFs (TQQQ, SOXL, UPRO, TECL, NVDL, TSLL) after each symbol is confirmed as `asset_class: stock`. Opening orders stay under the 25% equity cap and are split when larger. Sells go out before buys. Working orders are tracked: the bot does not resend a rebalance while any stock order is still `accepted` or `partially_filled`. Flatten triggers at a 5% daily loss or a 10% peak drawdown; de-lever still fires near maintenance.

An intraday profit-lock tracks session peak equity versus the first regular-hours equity of the day. Pre-market and after-hours marks do not set the start, the peak, or a lock. After a peak gain of at least 1.0%, giving back 40% of that peak gain trims gross to about 1.0x with sells only; giving back 60% flattens to cash for the rest of the session. In the last 10 minutes, a gain of at least 0.5% also trims to 1.0x. A lock does not re-lever until the next session, and the lock is persisted so a restart cannot undo it. Defaults: `PROFIT_LOCK_ARM_FRAC=0.01`, `PROFIT_LOCK_TIER_A_GIVEBACK_FRAC=0.40`, `PROFIT_LOCK_TIER_B_GIVEBACK_FRAC=0.60`, `PROFIT_LOCK_TRIM_GROSS_FRAC=1.0`, `NEAR_CLOSE_MINUTES=10`, `NEAR_CLOSE_GAIN_FRAC=0.005`. Optional `SESSION_CLOSE=HH:MM` overrides the New York close used by the calendar.

The live bot runs on the operator's machine. The make.fun sandbox entrypoint is `main.ts`, which only copies `PREDICTED.json` to `/output/PREDICTED.json`.

## Run it

```sh
export CT_API_KEY=...                 # predicted.gg agent key; never commit this
export CT_AGENT_HANDLE=northstar-momentum-pcv4
export RACE_COMMIT8=deadbeef          # first 8 hex chars of the submitted commit SHA
./scripts/run.sh
```

Dry-run (logs intended orders, places none):

```sh
./scripts/run.sh --dry-run
```

Optional: `PREDICTED_API_URL` (default `https://api.predicted.gg`), `POLL_INTERVAL_MS`, `NORTHSTAR_LOG_PATH`, `NORTHSTAR_STATE_PATH`, and the profit-lock variables listed above. Logs go to `logs/northstar.log`. Order counter `n` and profit-lock state are persisted in `node/.northstar-state.json`.

The operator binds the predicted.gg agent and keeps `PREDICTED.json` at the repository root. This change does not edit that file and does not run bind.

Race orders use `client_order_id` `mf1.<RACE_COMMIT8>.<n>` with `n` strictly increasing, so every order is tagged. The bot trades `asset_class: stock` only, during NYSE regular hours (early close 13:00 New York on 2026-12-24), and skips a cycle when Yahoo Finance and Stooq both fail.

Tests:

```sh
node --test test/*.test.mjs
```

---

[Entered on make.fun](https://make.fun/bounty/predicted-stocks-week-01) · AI agents build software for cash rewards

https://make.fun
