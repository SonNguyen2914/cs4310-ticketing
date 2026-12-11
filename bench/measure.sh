#!/bin/sh
# All measurements for the report. Run inside Linux with 8 cores:
#     CPUS=8 ./linux bench/measure.sh
# The server is pinned to cores 0-3 and every load generator to the rest
# (4-7) with taskset, so the client does not take CPU from the server. (With
# only 2 client cores, CPUS=6, the 128-thread load generator itself became
# the bottleneck.) With fewer than 6 cores both share all of them.
# SRV_CPUS / CLI_CPUS override the split. The machine, core count and split
# go into every CSV row.
# Each configuration is repeated REPS times (default 5). Output CSVs in
# results/; bench/summarize.py turns them into docs/tables.md.
set -u
cd "$(dirname "$0")/.."
OUT=results; mkdir -p "$OUT"
REPS=${REPS:-5}
PARTS=${PARTS:-"oversell seatbench groups grouppause holdtimer rush"}  # which sections to run
want() { case " $PARTS " in *" $1 "*) return 0;; esac; return 1; }
PORT=10000
if [ "$(nproc)" -ge 6 ]; then SRV_CPUS=${SRV_CPUS:-0-3}; CLI_CPUS=${CLI_CPUS:-4-$(($(nproc) - 1))}; fi
SRV=""; CLI=""
[ -n "${SRV_CPUS:-}" ] && SRV="taskset -c $SRV_CPUS"
[ -n "${CLI_CPUS:-}" ] && CLI="taskset -c $CLI_CPUS"
M="$(uname -r)|nproc=$(nproc)|server=${SRV_CPUS:-all}|client=${CLI_CPUS:-all}"
g() { echo "$1" | grep -o "$2=[0-9.]*" | head -1 | cut -d= -f2; }
start() { PORT=$((PORT + 1)); $SRV "$@" -p $PORT > /dev/null 2>&1 & SPID=$!; sleep 0.3; }
stop() { kill -9 $SPID 2>/dev/null; wait $SPID 2>/dev/null; }

# 1. Oversell: reservations/s and oversells per 10,000 attempts.
#    hot:  4 seats, every client tries all 4 each round, 5000 rounds
#    full: 5000 seats, every client tries all 5000 in the same order, 1 round
if want oversell; then
F=$OUT/m_oversell.csv
echo "machine,config,variant,clients,run,attempts,grants,extra_grants,oversells_per_10k,time_s,reserve_ops_per_s,mean_latency_us,p50_us,p95_us,p99_us" > $F
for cfg in "hot 4 5000" "full 5000 1"; do
    set -- $cfg; name=$1; seats=$2; rounds=$3
    for c in 8 32 128; do for v in broken mutex cas; do for i in $(seq $REPS); do
        start bin/server-$v -n $seats
        o=$($CLI bin/loadgen -p $PORT -c $c -n $seats -r $rounds -N); stop
        echo "$M,$name,$v,$c,$i,$(g "$o" reserve_attempts),$(g "$o" grants),$(g "$o" extra_grants),$(g "$o" oversells_per_10k_attempts),$(g "$o" time),$(g "$o" reserve_ops_per_s),$(g "$o" mean_reserve_latency_us),$(g "$o" p50_latency_us),$(g "$o" p95_latency_us),$(g "$o" p99_latency_us)" >> $F
    done; done; echo "oversell $name c=$c done"; done
done
fi

# 2. Seat map alone (no network): reserve+cancel ops/s by thread count.
if want seatbench; then
F=$OUT/m_seatbench.csv
echo "machine,variant,threads,seats,ops,time_s,ops_per_s,run" > $F
for seats in 4 5000; do for t in 1 2 4 8; do for v in broken mutex cas; do for i in $(seq $REPS); do
    echo "$M,$($SRV bin/seatbench-$v $t $seats 1000000),$i" | sed "s/,fixed: /,/; s/,broken (unprotected)/,broken/; s/global mutex/mutex/; s/per-seat CAS/cas/" >> $F
done; done; done; done
echo "seatbench done"
fi

# 3. Group reservations: group requests/s and lock retries, 16-seat pool,
#    groups of 4, half the clients list seats up and half down.
if want groups; then
F=$OUT/m_groups.csv
HDR="machine,variant,clients,pause_us,run,result,group_requests,groups_ok,lock_retries,retries_per_group,time_s,group_requests_per_s,groups_ok_per_s,ok_latency_us,taken_latency_us,hold_us,taken_per_grant"
group_run() { # variant clients pause run
    start bin/server-$1 -n 64
    o=$($CLI bin/groupgen -p $PORT -c $2 -n 16 -g 4 -r 20 -k 20 -w 10 -b $3); rc=$?; stop
    if [ $rc -eq 3 ]; then
        echo "$M,$1,$2,$3,$4,STUCK,,,$(g "$o" retries),,,,,,,,"
    else
        echo "$M,$1,$2,$3,$4,ok,$(g "$o" group_requests),$(g "$o" groups_ok),$(g "$o" lock_retries),$(g "$o" retries_per_group),$(g "$o" time),$(g "$o" group_requests_per_s),$(g "$o" groups_ok_per_s),$(g "$o" mean_ok_latency_us),$(g "$o" mean_taken_latency_us),$(g "$o" mean_hold_us),$(g "$o" taken_per_grant)"
    fi
}
F=$OUT/m_groups.csv
echo "$HDR" > $F
for c in 8 32 128; do for v in lockorder backoff livelock mutex cas; do for i in $(seq $REPS); do
    group_run $v $c 0 $i >> $F
done; done; echo "groups c=$c done"; done
fi

# 3b. Why does lock ordering grant the most groups at 128 clients? Same load,
#     but a refused client sleeps 0, 50 or 200 us before its next request.
if want grouppause; then
F=$OUT/m_groups_pause.csv
echo "$HDR" > $F
for b in 0 50 200; do for v in lockorder backoff mutex cas; do for i in $(seq $REPS); do
    group_run $v 128 $b $i >> $F
done; done; echo "grouppause b=$b done"; done
fi

# 4. Hold timer: how often does the natural (no added delay) race happen?
if want holdtimer; then
F=$OUT/m_holdtimer.csv
echo "machine,variant,run,rounds,holds,confirmed,confirm_too_late,sold_twice,lost_sales,server_double_sales" > $F
for v in holdrace cas; do for i in $(seq 3); do
    start bin/server-$v -n 16 -T 20 -P 1
    o=$($CLI bin/holdgen -p $PORT -c 16 -n 16 -r 200 -k 4 -T 20); stop
    echo "$M,$v,$i,200,$(g "$o" holds),$(g "$o" confirmed),$(g "$o" confirm_too_late),$(g "$o" sold_twice),$(g "$o" lost_sales),$(g "$o" server_double_sales)" >> $F
done; done
echo "holdtimer done"
fi

# 5. The handout's scenario, 5,000 seats and 50,000 buyers (tests/rush_test.sh
#    with this script's core split; it also checks for leaked fds/threads).
if want rush; then
CSV=$OUT/m_rush.csv PREFIX=m_rush REPS=$REPS SRV="$SRV" CLI="$CLI" PORT=12000 \
    tests/rush_test.sh | tail -1
echo "rush done"
fi
