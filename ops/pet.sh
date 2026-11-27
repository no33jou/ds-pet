#!/bin/zsh
# Start / stop / restart the pet in the background (nohup, no launchd). The pet starts its IM
# server (config `im.command`) and closes it on SIGTERM; both log to ~/.ds-pet/logs/ds-pet-<day>.log
# (14 days kept). bot.log only catches what escapes the logger: a crash trace, Node's warnings.
# Machine-specific settings go in ops/pet.local.sh (not committed), sourced when present:
#   clean_dirs=(…)   build caches `start` / `clean` may delete when they grow too big
#   im_pattern=…     `pgrep -f` pattern of the IM server, waited for (then killed) on stop
# Usage: ops/pet.sh start|stop|restart|status|log|clean
set -u
cd "${0:A:h}/.."
dir=$HOME/.ds-pet
pidfile=$dir/pet.pid
log=$dir/bot.log
clean_dirs=()
im_pattern=""
[[ -f ops/pet.local.sh ]] && source ops/pet.local.sh

pid() {
  local p
  p=$(cat "$pidfile" 2>/dev/null) && kill -0 "$p" 2>/dev/null && print -- "$p"
}

# Drop the `clean_dirs` caches bigger than $1 GB.
clean() {
  local d kb
  for d in "${clean_dirs[@]}"; do
    [[ -d $d ]] || continue
    kb=$(du -sk "$d" | cut -f1)
    (( kb > $1 * 1024 * 1024 )) && rm -rf "$d" && print "cleaned ${d:A} ($(( kb / 1024 / 1024 ))G)"
  done
  return 0
}

start() {
  if p=$(pid); then print "already running (pid $p)"; return 0; fi
  clean 5
  if launchctl print "gui/$(id -u)/com.dspet.agent" >/dev/null 2>&1; then
    print "launchd agent com.dspet.agent is loaded; use launchctl instead" >&2; return 1
  fi
  mkdir -p "$dir"
  nohup node src/main.ts >>"$log" 2>&1 </dev/null &
  print -- $! >"$pidfile"
  sleep 3
  if p=$(pid); then print "started (pid $p), log: $log"
  else print "exited right after start; last log lines:" >&2; tail -n 20 "$log" >&2; return 1; fi
}

stop() {
  local p
  if ! p=$(pid); then print "not running"; rm -f "$pidfile"; return 0; fi
  kill -TERM "$p"
  for _ in {1..30}; do kill -0 "$p" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$p" 2>/dev/null && { print "pid $p ignored SIGTERM for 15s, killing"; kill -KILL "$p"; }
  # An IM server may hold a per-account lock; wait for it so a restart can take the lock.
  if [[ -n $im_pattern ]]; then
    for _ in {1..20}; do pgrep -f "$im_pattern" >/dev/null || break; sleep 0.5; done
    pkill -KILL -f "$im_pattern" 2>/dev/null && print "killed leftover IM server"
  fi
  rm -f "$pidfile"
  print "stopped (pid $p)"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop && start ;;
  status) if p=$(pid); then print "running (pid $p)"; else print "not running"; exit 1; fi ;;
  log) tail -n 50 -F "$dir/logs/ds-pet-$(date +%F).log" ;;
  clean) clean 0 ;;
  *) print "usage: $0 start|stop|restart|status|log|clean" >&2; exit 2 ;;
esac
