#!/usr/bin/env bash
# farm-brave.sh — the Agent Farm browser: its own Brave profile (~/.config/brave-agent-farm), CDP on 127.0.0.1:9333.
# Never the QA Brave (9222) or a personal browser. farmd starts it hidden on first use; it stays up across farmd restarts.
#   farm-brave.sh start    start hidden (headed Brave on an invisible Xvfb display) if not running
#   farm-brave.sh show     restart with a visible window, e.g. to log into YouTube or Reddit
#   farm-brave.sh hide     restart hidden again
#   farm-brave.sh status   up/down, tabs, memory
#   farm-brave.sh stop
set -uo pipefail
PORT=9333
PROFILE="$HOME/.config/brave-agent-farm"
LOG="$HOME/.agent-farm/browser/brave.log"
BRAVE=$(command -v brave-browser || command -v brave-browser-stable || echo /opt/brave.com/brave/brave)
mkdir -p "$(dirname "$LOG")" "$PROFILE"
up() { curl -s --max-time 2 "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; }
# match the Brave binary with this profile, never a shell whose text happens to contain the path
pids() { ps -eo pid,args | awk -v p="--user-data-dir=$PROFILE" '$2 ~ /brave$/ && index($0, p) && !/--type=/ {print $1}'; }
FLAGS=(--user-data-dir="$PROFILE" --remote-debugging-port=$PORT --remote-debugging-address=127.0.0.1
  --no-first-run --no-default-browser-check --window-size=1440,900 --disable-background-timer-throttling
  --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --hide-crash-restore-bubble
  --disable-session-crashed-bubble --restore-last-session=false)
start_hidden() {
  up && return 0
  env -u WAYLAND_DISPLAY setsid nohup xvfb-run -a -s "-screen 0 1440x900x24" "$BRAVE" "${FLAGS[@]}" --ozone-platform=x11 about:blank >>"$LOG" 2>&1 </dev/null &
  wait_up
}
start_shown() {
  up && return 0
  setsid nohup "$BRAVE" "${FLAGS[@]}" about:blank >>"$LOG" 2>&1 </dev/null &
  wait_up
}
# session restore reopens the last tabs on every start: keep one blank tab
trim_tabs() {
  sleep 2
  curl -s "http://127.0.0.1:$PORT/json/list" | jq -r '[.[] | select(.type=="page")] | .[1:][] | .id' |
    while read -r id; do curl -s -o /dev/null "http://127.0.0.1:$PORT/json/close/$id"; done
}
wait_up() { for _ in $(seq 1 40); do up && { trim_tabs; status; return 0; }; sleep 0.5; done; echo "farm-brave: CDP did not come up on :$PORT (see $LOG)" >&2; return 1; }
stop() {
  local p; p=$(pids)
  [ -n "$p" ] && kill $p 2>/dev/null
  for _ in $(seq 1 20); do up || return 0; sleep 0.5; done
  p=$(pids); [ -n "$p" ] && kill -9 $p 2>/dev/null; sleep 1
  up && { echo "farm-brave: port $PORT still answering" >&2; return 1; }; return 0
}
status() {
  if up; then
    local tabs mem
    tabs=$(curl -s "http://127.0.0.1:$PORT/json/list" | jq '[.[] | select(.type=="page")] | length')
    mem=$(ps -eo rss,args | awk -v p="--user-data-dir=$PROFILE" 'index($0, p) {s+=$1} END {printf "%d", s/1024}')
    echo "farm browser up on :$PORT · $tabs tab(s) · ${mem} MB"
  else echo "farm browser down"; fi
}
case "${1:-start}" in
  start) start_hidden ;;
  show) stop && start_shown ;;
  hide) stop && start_hidden ;;
  status) status ;;
  stop) stop ;;
  *) echo "usage: farm-brave.sh start|show|hide|status|stop" >&2; exit 2 ;;
esac
