#!/usr/bin/env bash
# Start farmd if it isn't answering on :4800; reuse it otherwise. Never starts a second copy.
set -u
PORT="${FARM_PORT:-4800}"
REPO="$HOME/agent-farm"
LOG="$HOME/.agent-farm/farmd.log"
NODE="$(grep -oE '"/[^"]*/bin/node"' "$HOME/.local/bin/farm" | tr -d '"' | head -1)"
[ -x "${NODE:-}" ] || NODE="$(command -v node)"

if curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/state"; then
  echo "farmd: up on http://localhost:$PORT/?live"
  exit 0
fi
if ss -ltn 2>/dev/null | grep -q "127.0.0.1:$PORT "; then
  echo "farmd: port $PORT is taken by something that isn't answering /state; not starting a second server" >&2
  exit 1
fi
mkdir -p "$(dirname "$LOG")"
# setsid -f always forks into a new session, so this script returns instead of waiting on the daemon.
(cd "$REPO" && exec setsid -f "$NODE" --no-warnings "$REPO/src/cli.ts" start >> "$LOG" 2>&1 < /dev/null)
for _ in $(seq 1 30); do
  curl -s -m 1 -o /dev/null "http://127.0.0.1:$PORT/state" && { echo "farmd: started on http://localhost:$PORT/?live (log: $LOG)"; exit 0; }
  sleep 0.5
done
echo "farmd: failed to start; last log lines:" >&2
tail -15 "$LOG" >&2
exit 1
