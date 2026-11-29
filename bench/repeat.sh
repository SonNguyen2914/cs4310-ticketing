#!/bin/sh
# Repeat the natural (no added delay) load test REPS times per server build
# and per client count (8, 32, 128 per the handout), and write one CSV row per run to bench/results/repeat.csv.
#   ./linux bench/repeat.sh          (CPUS=4 by default; CPUS=2 ./linux ... to change)
set -u
cd "$(dirname "$0")/.."
REPS=${REPS:-5}; CLIENT_COUNTS=${CLIENT_COUNTS:-"8 32 128"}; SEATS=${SEATS:-4}; ROUNDS=${ROUNDS:-5000}
PORT=${PORT:-7400}
CSV=bench/results/repeat.csv
echo "variant,run,nproc,clients,seats,rounds,oversold_seats,extra_grants,oversells_per_10k,time_s,reserve_ops_per_s,mean_latency_us" > "$CSV"
for CLIENTS in $CLIENT_COUNTS; do
for v in broken mutex cas; do
    for i in $(seq 1 "$REPS"); do
        PORT=$((PORT + 1))
        bin/server-$v -p $PORT -n $SEATS >/dev/null & s=$!; sleep 0.3
        o=$(bin/loadgen -p $PORT -c $CLIENTS -n $SEATS -r $ROUNDS -N)
        kill $s; wait $s 2>/dev/null
        g() { echo "$o" | grep -o "$1=[0-9.]*" | head -1 | cut -d= -f2; }
        echo "$v,$i,$(nproc),$CLIENTS,$SEATS,$ROUNDS,$(g oversold_seats),$(g extra_grants),$(g oversells_per_10k_attempts),$(g time),$(g reserve_ops_per_s),$(g mean_reserve_latency_us)" >> "$CSV"
    done
done
done
cat "$CSV"
