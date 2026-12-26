#!/usr/bin/env bash
# CI diagnostic: dump the process tree of any pi-workflow.sh or pi-task.sh run
# that outlives its normal sub-second runtime. Test timeouts kill the script and
# its evidence, so this has to look while the process is still stuck.
#
#   bash scripts/watch-hangs.sh <seconds> &
set -u
LIMIT="${1:-6}"
SUDO=""; if sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi
seen=" "

descendants() {
  local child
  echo "$1"
  for child in $(pgrep -P "$1"); do descendants "$child"; done
}

while sleep 1; do
  for pid in $(pgrep -f '^bash .*/pi-(workflow|task)\.sh'); do
    case "$seen" in *" $pid "*) continue ;; esac
    age="$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')"
    [ "${age:-0}" -ge "$LIMIT" ] || continue
    tree="$(descendants "$pid")"
    seen="$seen$(echo $tree) "
    echo "=== HANG: pid $pid after ${age}s"
    # shellcheck disable=SC2086
    ps -o pid,ppid,stat,etimes,wchan:24,args -p "$(echo $tree | tr ' ' ',')" | cut -c1-200
    for p in $tree; do
      echo "--- $p fds: $(ls -l "/proc/$p/fd" 2>/dev/null | awk 'NR>1 {printf "%s%s ", $9, $11}')"
      echo "    syscall: $($SUDO cat "/proc/$p/syscall" 2>/dev/null)"
      $SUDO cat "/proc/$p/stack" 2>/dev/null | sed 's/^/    /'
    done
    # Anything else holding one of these pipes keeps its reader waiting.
    for pipe in $(for p in $tree; do ls -l "/proc/$p/fd" 2>/dev/null; done | grep -oE 'pipe:\[[0-9]+\]|/[^ ]+/pipe$' | sort -u); do
      echo "$pipe held by: $(ls -l /proc/[0-9]*/fd 2>/dev/null | awk -v p="$pipe" '/^\/proc/ {split($0, a, "/"); id=a[3]} $NF==p {printf "%s:%s ", id, $9}')"
    done
    echo "=== END HANG"
  done
done
