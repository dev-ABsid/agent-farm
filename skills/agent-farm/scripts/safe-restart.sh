#!/usr/bin/env bash
# Restart farmd only when no `farm run`, until-done loop, meeting or Moonshot session is active (they live in its memory). --force skips the check.
set -u
PORT="${FARM_PORT:-4800}"
HERE="$(cd "$(dirname "$0")" && pwd)"
NODE="$(grep -oE '"/[^"]*/bin/node"' "$HOME/.local/bin/farm" | tr -d '"' | head -1)"

if [ "${1:-}" != "--force" ] && curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/state"; then
  busy="$(curl -s "http://127.0.0.1:$PORT/api/runs" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).runs.filter(r=>r.status==="running").length)}catch{console.log(0)}})')"
  mtg="$(curl -s "http://127.0.0.1:$PORT/api/meetings" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).meetings.filter(m=>m&&!["wrapped","finalized","ended"].includes(m.state)).length)}catch{console.log(0)}})')"
  loops="$(curl -s "http://127.0.0.1:$PORT/api/loops" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).loops.filter(l=>l.state!=="stopped").length)}catch{console.log(0)}})')"
  ideas="$(curl -s "http://127.0.0.1:$PORT/api/ideas" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).active||0)}catch{console.log(0)}})')"
  if [ "$busy" != "0" ] || [ "$mtg" != "0" ] || [ "$loops" != "0" ] || [ "$ideas" != "0" ]; then
    echo "not restarting: $busy run(s), $mtg meeting(s), $loops until-done loop(s) and $ideas Moonshot session(s) are active and would be lost. Wait, or pass --force." >&2
    exit 1
  fi
fi

pid="$(ss -ltnp 2>/dev/null | grep "127.0.0.1:$PORT " | grep -oE 'pid=[0-9]+' | cut -d= -f2 | head -1)"
if [ -n "$pid" ]; then
  if ! ps -o args= -p "$pid" | grep -q "agent-farm/src/cli.ts start"; then
    echo "port $PORT belongs to another program (pid $pid); not touching it" >&2
    exit 1
  fi
  kill -TERM "$pid"
  for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && { echo "farmd (pid $pid) did not stop within 20s" >&2; exit 1; }
fi
exec "$HERE/ensure-farmd.sh"
