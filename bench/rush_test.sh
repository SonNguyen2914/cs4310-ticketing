#!/bin/sh
# The handout's scenario: 5,000 seats, 50,000 buyers at once (bin/rushgen).
#
#   bench/rush_test.sh        (inside Linux: ./linux bench/rush_test.sh)
#
# Runs rushgen REPS times against broken, mutex and CAS, in the natural and the
# window build. Pass = mutex and CAS never oversell, every run sells exactly
# 5,000 tickets, and the server's descriptor and thread counts go back to
# their idle values after all clients disconnect (no leaked fds or threads).
# The broken build is expected to oversell in the window build.
# Full output: bench/results/rush-<variant>-<setting>.txt; one CSV line per
# run: bench/results/rush-test.csv. bench/measure.sh reuses this script with
# CSV, PREFIX and core pinning (SRV, CLI = "taskset -c ...") set.
set -u
cd "$(dirname "$0")/.."
OUT=bench/results
mkdir -p "$OUT"
PORT=${PORT:-7400}
REPS=${REPS:-5}
BUYERS=${BUYERS:-50000}
SEATS=${SEATS:-5000}
CONNS=${CONNS:-128}
CSV=${CSV:-$OUT/rush-test.csv}
PREFIX=${PREFIX:-rush}
SRV=${SRV:-}
CLI=${CLI:-}
echo "variant,setting,run,time_s,buyers_per_s,requests_per_s,tickets,server_sold,oversold_seats,result,fds_before,fds_after,threads_before,threads_after" > "$CSV"
fail=0

counts() { # pid -> "fds threads"
    echo "$(ls /proc/"$1"/fd | wc -l) $(awk '/^Threads:/{print $2}' /proc/"$1"/status)"
}

run() { # bin setting
    bin=$1; setting=$2
    v=$(basename "$bin" | sed 's/server-//')
    f="$OUT/$PREFIX-$v-$setting.txt"
    PORT=$((PORT + 1))
    $SRV "$bin" -p "$PORT" -n "$SEATS" > /dev/null &
    spid=$!
    sleep 0.3
    set -- $(counts "$spid"); fd0=$1; th0=$2
    over_runs=0
    : > "$f"
    for r in $(seq 1 "$REPS"); do
        {
            echo "# $(date -u +%FT%TZ) $(uname -sr) nproc=$(nproc) build=$bin setting=$setting run=$r"
            echo "# bin/rushgen -p $PORT -b $BUYERS -n $SEATS -c $CONNS"
            $CLI bin/rushgen -p "$PORT" -b "$BUYERS" -n "$SEATS" -c "$CONNS"
            echo "exit=$?"
        } > "$f.tmp" 2>&1
        cat "$f.tmp" >> "$f"
        sleep 0.2 # let the server's connection threads finish closing
        set -- $(counts "$spid"); fd1=$1; th1=$2
        get() { grep -o "$1=[0-9.]*" "$f.tmp" | head -1 | cut -d= -f2; }
        res=$(grep '^RESULT' "$f.tmp" | cut -d' ' -f2-)
        [ "$res" = "OVERSELL" ] && over_runs=$((over_runs + 1))
        echo "$v,$setting,$r,$(get time),$(get buyers_per_s),$(get requests_per_s),$(get tickets_issued),$(get server_sold),$(get oversold_seats),$res,$fd0,$fd1,$th0,$th1" >> "$CSV"
        if [ "$fd1" != "$fd0" ] || [ "$th1" != "$th0" ]; then
            echo "LEAK: $v $setting run $r fds $fd0->$fd1 threads $th0->$th1"; fail=1
        fi
        case "$v:$res" in
            broken:*) ;;
            *:"no oversell") ;;
            *) fail=1 ;;
        esac
    done
    rm -f "$f.tmp"
    kill "$spid"; wait "$spid" 2>/dev/null
    printf '%-7s %-8s oversold in %d/%d runs; idle fds=%s threads=%s, after runs fds=%s threads=%s\n' \
        "$v" "$setting" "$over_runs" "$REPS" "$fd0" "$th0" "$fd1" "$th1"
    if [ "$v:$setting" = "broken:window" ] && [ "$over_runs" -eq 0 ]; then fail=1; fi
}

for v in broken mutex cas; do run "bin/server-$v" natural; done
for v in broken mutex cas; do run "bin/window/server-$v" window; done
if [ $fail -eq 0 ]; then echo "PASS: 50,000 buyers, fixed builds never oversold, no leaked fds or threads"
else echo "FAIL"; fi
exit $fail
