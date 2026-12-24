#!/usr/bin/env bash
# Start Northstar Momentum. Secrets stay in the environment; nothing is read from git.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

: "${CT_API_KEY:?Set CT_API_KEY to the predicted.gg agent key}"
: "${CT_AGENT_HANDLE:?Set CT_AGENT_HANDLE (northstar-momentum-pcv4)}"
: "${RACE_COMMIT8:?Set RACE_COMMIT8 to the first 8 hex characters of the submitted commit SHA}"

mkdir -p "$ROOT/logs"
exec node "$ROOT/node/bot.mjs" "$@"
