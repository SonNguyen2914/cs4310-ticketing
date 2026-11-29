#!/bin/sh
# Oversell load test: the same loadgen run against every server build.
#
#   bench/oversell_test.sh            (run inside Linux: ./linux bench/oversell_test.sh)
#
# Two settings:
#   natural   bin/server-*         no added delay; the race shows up rarely
#   window    bin/window/server-*  RACE_WINDOW_US sleep at the race point
# Pass = fixed builds show zero oversells in both settings. The broken build
# is expected to oversell (always in "window", usually in "natural").
# Full output goes to bench/results/oversell-<variant>-<setting>.txt.
set -u
cd "$(dirname "$0")/.."
OUT=bench/results
mkdir -p "$OUT"
PORT=${PORT:-7100}
CLIENTS=${CLIENTS:-32}
SEATS=${SEATS:-4}
ROUNDS_NATURAL=${ROUNDS_NATURAL:-5000}
ROUNDS_WINDOW=${ROUNDS_WINDOW:-200}
fail=0

run() { # bin setting rounds
    bin=$1; setting=$2; rounds=$3
    v=$(basename "$bin" | sed 's/server-//')
    f="$OUT/oversell-$v-$setting.txt"
    PORT=$((PORT + 1))
    "$bin" -p "$PORT" -n "$SEATS" > /dev/null &
    spid=$!
    sleep 0.3
    {
        echo "# $(date -u +%FT%TZ) $(uname -sr) nproc=$(nproc) build=$bin setting=$setting"
        echo "# bin/loadgen -p $PORT -c $CLIENTS -n $SEATS -r $rounds -N"
        bin/loadgen -p "$PORT" -c "$CLIENTS" -n "$SEATS" -r "$rounds" -N
        echo "exit=$?"
    } > "$f" 2>&1
    kill "$spid"; wait "$spid" 2>/dev/null
    result=$(grep '^RESULT' "$f" | cut -d' ' -f2-)
    over=$(grep -o 'oversold_seats=[0-9]*' "$f")
    printf '%-8s %-8s %-14s %s\n' "$v" "$setting" "$result" "$over"
    case "$v:$result" in
        broken:*) ;;
        *:"no oversell") ;;
        *) fail=1 ;;
    esac
    if [ "$v:$setting" = "broken:window" ] && [ "$result" != "OVERSELL" ]; then fail=1; fi
}

echo "variant  setting  result         oversold"
for v in broken mutex cas; do run "bin/server-$v" natural "$ROUNDS_NATURAL"; done
for v in broken mutex cas; do run "bin/window/server-$v" window "$ROUNDS_WINDOW"; done
if [ $fail -eq 0 ]; then echo "PASS: fixed builds never oversold"; else echo "FAIL"; fi
exit $fail
