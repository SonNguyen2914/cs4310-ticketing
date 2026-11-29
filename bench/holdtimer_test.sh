#!/bin/sh
# Hold-timer race test (milestone 4). Run inside Linux: ./linux bench/holdtimer_test.sh
# Server: 16 seats, 20 ms hold, timer scans every 1 ms. holdgen confirms
# between 19 and 22 ms after reserving, so confirms and expiries collide.
# Pass = every fixed build has no double sale and no lost sale, in both the
# natural and the window setting; the broken window build must fail.
set -u
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p "$OUT"
PORT=${PORT:-7900}; ROUNDS=${ROUNDS:-40}
fail=0
run() { # bin setting
    v=$(basename "$1" | sed 's/server-//'); f="$OUT/holdtimer-$v-$2.txt"
    PORT=$((PORT + 1))
    "$1" -p $PORT -n 16 -T 20 -P 1 > /dev/null & s=$!
    sleep 0.3
    { echo "# $(uname -sr) nproc=$(nproc) build=$1 server: -n 16 -T 20 -P 1"
      echo "# bin/holdgen -c 16 -n 16 -r $ROUNDS -k 4 -T 20"
      bin/holdgen -p $PORT -c 16 -n 16 -r "$ROUNDS" -k 4 -T 20; echo "exit=$?"; } > "$f" 2>&1
    kill $s; wait $s 2>/dev/null
    res=$(grep '^RESULT' "$f" | cut -d' ' -f2-)
    printf '%-9s %-8s %-48s %s\n' "$v" "$2" "$res" "$(grep -o 'sold_twice=[0-9]* lost_sales=[0-9]*' "$f")"
    case "$v:$res" in
        holdrace:*) ;;
        *:"no double sale") ;;
        *) fail=1 ;;
    esac
    if [ "$v:$2" = "holdrace:window" ] && [ "$res" = "no double sale" ]; then fail=1; fi
}
echo "variant   setting  result                                           counts"
for v in holdrace cas mutex lockorder; do run bin/server-$v natural; done
for v in holdrace cas mutex lockorder; do run bin/window/server-$v window; done
[ $fail -eq 0 ] && echo "PASS: fixed builds never sold a seat twice" || echo FAIL
exit $fail
