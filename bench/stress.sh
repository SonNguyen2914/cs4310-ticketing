#!/bin/sh
# "Survives the stress test every time": every fixed build runs every test
# that applies to it REPS times (default 50), each run on a freshly started
# server, natural and window builds. Run inside Linux:
#     ./linux sh -c 'make all window && bench/stress.sh'
# Output: bench/results/m_stress.csv (one line per test/build/setting) and,
# for any failing run, its full output in bench/results/stress-fail-*.txt.
set -u
cd "$(dirname "$0")/.."
OUT=bench/results; mkdir -p "$OUT"
REPS=${REPS:-50}
PORT=${PORT:-11000}
CSV=$OUT/m_stress.csv
echo "test,variant,setting,runs,failures,seconds" > "$CSV"
total_fail=0

one() { # test variant setting
    t=$1; v=$2; s=$3
    case $s in natural) bin=bin/server-$v ;; window) bin=bin/window/server-$v ;; esac
    case $t in
    oversell) sargs="-n 4";            [ $s = natural ] && r=5000 || r=200
              cmd="bin/loadgen -c 32 -n 4 -r $r -N" ;;
    holdtimer) sargs="-n 16 -T 20 -P 1"
              cmd="bin/holdgen -c 16 -n 16 -r 20 -k 4 -T 20" ;;
    groups)   sargs="-n 64";           [ $s = natural ] && r=200 || r=10
              cmd="bin/groupgen -c 8 -n 8 -g 4 -r $r -k 20 -w 5" ;;
    rush)     sargs="-n 5000"
              cmd="bin/rushgen -b 50000 -n 5000 -c 128" ;;
    esac
    fails=0; t0=$(date +%s)
    for i in $(seq "$REPS"); do
        PORT=$((PORT + 1)); [ $PORT -gt 30000 ] && PORT=11000
        "$bin" -p $PORT $sargs > /dev/null 2>&1 &
        spid=$!
        sleep 0.2
        o=$($cmd -p $PORT 2>&1); rc=$?
        kill -9 $spid; wait $spid 2>/dev/null
        if [ $rc -ne 0 ]; then
            fails=$((fails + 1))
            { echo "# $bin $sargs; $cmd -p $PORT; run $i; exit $rc"; echo "$o"; } \
                > "$OUT/stress-fail-$t-$v-$s-$i.txt"
        fi
    done
    secs=$(( $(date +%s) - t0 ))
    echo "$t,$v,$s,$REPS,$fails,$secs" >> "$CSV"
    printf '%-9s %-9s %-7s %d/%d runs failed (%ds)\n' "$t" "$v" "$s" "$fails" "$REPS" "$secs"
    total_fail=$((total_fail + fails))
}

for s in natural window; do
    for v in mutex cas; do one oversell $v $s; done
    for v in cas mutex lockorder; do one holdtimer $v $s; done
    for v in lockorder backoff mutex cas; do one groups $v $s; done
    for v in mutex cas; do one rush $v $s; done
done
if [ $total_fail -eq 0 ]; then echo "PASS: every fixed build passed all $REPS runs of every test"
else echo "FAIL: $total_fail failed runs"; fi
exit $total_fail
