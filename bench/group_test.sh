#!/bin/sh
# Group reservation test (milestones 5-6). Run inside Linux: ./linux bench/group_test.sh
# 8 clients, groups of 4 out of 8 seats, half listing seats up and half down.
# Pass = every fixed build finishes all rounds with no oversell, natural and
# window; the deadlock build is expected to get STUCK.
set -u
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p "$OUT"
PORT=${PORT:-8000}
fail=0
run() { # bin setting rounds
    v=$(basename "$1" | sed 's/server-//'); f="$OUT/group-$v-$2.txt"
    PORT=$((PORT + 1))
    "$1" -p $PORT -n 64 > /dev/null & s=$!
    sleep 0.3
    { echo "# $(uname -sr) nproc=$(nproc) build=$1"
      echo "# bin/groupgen -c 8 -n 8 -g 4 -r $3 -k 20 -w 5"
      bin/groupgen -p $PORT -c 8 -n 8 -g 4 -r "$3" -k 20 -w 5; echo "exit=$?"; } > "$f" 2>&1
    kill -9 $s; wait $s 2>/dev/null
    res=$(grep '^RESULT' "$f" | cut -d' ' -f2-)
    printf '%-10s %-8s %-30s %s\n' "$v" "$2" "$(echo "$res" | cut -c1-30)" \
        "$(grep -o 'groups_ok=[0-9]* lock_retries=[0-9]*' "$f")"
    case "$v:$res" in
        deadlock:*|livelock:*) ;;
        *:ok) ;;
        *) fail=1 ;;
    esac
}
echo "variant    setting  result                         counts"
for v in deadlock livelock lockorder backoff mutex cas; do run bin/server-$v natural 200; done
for v in deadlock livelock lockorder backoff mutex cas; do run bin/window/server-$v window 10; done
[ $fail -eq 0 ] && echo "PASS: fixed builds never deadlocked, livelocked or oversold" || echo FAIL
exit $fail
