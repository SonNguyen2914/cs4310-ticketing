#!/bin/sh
# ThreadSanitizer check of every server build.  Run inside Linux:
#     ./linux sh -c 'make tsan all && bench/tsan_test.sh'
#
# Each bin/tsan/server-* runs the loads that exercise its code (oversell,
# hold timer, groups) at reduced size, since TSan slows code 5-15x. TSan
# reports two kinds of finding:
#   data race             two threads touch the same memory, at least one
#                         writes, with no lock or atomic ordering them
#   lock-order-inversion  two locks taken in opposite orders by different
#                         threads (a potential deadlock), even if the run
#                         itself did not deadlock
# Pass = no fixed build has any report. The broken builds are expected to be
# flagged, except where the bug is not a data race (see the summary).
# Reports: bench/results/tsan-<variant>.txt; summary: bench/results/tsan-summary.txt
set -u
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p "$OUT"
PORT=${PORT:-9300}
LOG=$(mktemp -d)
fail=0

load() { # name -> run that load against $PORT
    case $1 in
    oversell) bin/loadgen -p $PORT -c 8 -n 4 -r 300 ;;
    hold)     bin/holdgen -p $PORT -c 8 -n 16 -r 10 -k 4 -T 20 ;;
    groups)   bin/groupgen -p $PORT -c 8 -n 8 -g 4 -r 20 -k 10 -w 5 ;;
    esac
}

check() { # variant "loads" "server args" expected(clean|race|inversion)
    v=$1; f="$OUT/tsan-$v.txt"
    : > "$f"
    for l in $2; do
        PORT=$((PORT + 1))
        TSAN_OPTIONS="log_path=$LOG/$v-$l halt_on_error=0 second_deadlock_stack=1" \
            bin/tsan/server-$v -p $PORT $3 > /dev/null 2>&1 &
        s=$!
        sleep 1
        echo "## load: $l   server: bin/tsan/server-$v $3" >> "$f"
        load $l >> "$f" 2>&1
        echo "load exit=$?" >> "$f"
        kill $s; wait $s 2>/dev/null
        cat "$LOG/$v-$l".* >> "$f" 2>/dev/null
    done
    races=$(grep -c 'WARNING: ThreadSanitizer: data race' "$f")
    inv=$(grep -c 'WARNING: ThreadSanitizer: lock-order-inversion' "$f")
    other=$(grep 'WARNING: ThreadSanitizer' "$f" | grep -vc -e 'data race' -e 'lock-order-inversion')
    case $4 in
        clean)     [ $((races + inv + other)) -eq 0 ] && verdict=ok || { verdict=FAIL; fail=1; } ;;
        race)      [ "$races" -gt 0 ] && verdict="flagged (expected)" || verdict="not flagged" ;;
        inversion) [ "$inv" -gt 0 ] && verdict="flagged (expected)" || verdict="not flagged" ;;
        none)      verdict="no report (expected: see note)" ;;
    esac
    printf '%-10s %-22s %-11s %-10s %-6s %s\n' "$v" "$2" "$races" "$inv" "$other" "$verdict" | tee -a "$OUT/tsan-summary.txt"
}

{ echo "# $(date -u +%FT%TZ) $(uname -sr) nproc=$(nproc) $(gcc --version | head -1)"
  printf '%-10s %-22s %-11s %-10s %-6s %s\n' variant loads data_races inversions other verdict; } > "$OUT/tsan-summary.txt"
cat "$OUT/tsan-summary.txt"
check broken    "oversell groups"      "-n 64"           race
check holdrace  "hold"                 "-n 16 -T 20 -P 1" none
check deadlock  "groups"               "-n 64"           inversion
check livelock  "groups"               "-n 64"           none
check watchdog  "groups"               "-n 64"           inversion
check mutex     "oversell hold groups" "-n 64 -T 20 -P 1" clean
check cas       "oversell hold groups" "-n 64 -T 20 -P 1" clean
check lockorder "hold groups"          "-n 64 -T 20 -P 1" clean
check backoff   "hold groups"          "-n 64 -T 20 -P 1" clean
rm -rf "$LOG"
if [ $fail -eq 0 ]; then echo "PASS: ThreadSanitizer found nothing in any fixed build" | tee -a "$OUT/tsan-summary.txt"
else echo "FAIL" | tee -a "$OUT/tsan-summary.txt"; fi
exit $fail
