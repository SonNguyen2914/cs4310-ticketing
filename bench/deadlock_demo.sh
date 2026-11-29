#!/bin/sh
# Deadlock and livelock demonstrations (milestones 5-7). Run inside Linux:
#   ./linux bench/deadlock_demo.sh
# Writes bench/results/:
#   deadlock-groupgen.txt   load generator output (STUCK)
#   deadlock-cpu.txt        server CPU use while stuck (should be ~0)
#   deadlock-gdb.txt        gdb "thread apply all bt" of the stuck server
#   deadlock-watchdog.txt   M7: watchdog build finding the cycle
#   livelock.txt            trylock with no backoff vs. with backoff
set -u
cd "$(dirname "$0")/.."
OUT=bench/results
mkdir -p "$OUT"

ticks() { awk '{print $14+$15}' /proc/"$1"/stat; }  # utime+stime, 1/100 s
cpu_over_2s() { # pid -> line
    c0=$(ticks "$1"); sleep 2; c1=$(ticks "$1")
    echo "server CPU over 2 s: $((c1 - c0)) ticks (100 ticks = one core busy for 1 s)"
}

echo "== deadlock: bin/server-deadlock (no added delay)"
bin/server-deadlock -p 7801 -n 64 > /dev/null & S=$!
sleep 0.3
{
    echo "# $(uname -sr) nproc=$(nproc)"
    echo "# bin/groupgen -p 7801 -c 8 -n 8 -g 4 -r 200 -k 20 -w 3"
    bin/groupgen -p 7801 -c 8 -n 8 -g 4 -r 200 -k 20 -w 3
    echo "exit=$?"
} > "$OUT/deadlock-groupgen.txt" 2>&1
cat "$OUT/deadlock-groupgen.txt"
{
    echo "# server pid $S, still deadlocked; groupgen has exited"
    cpu_over_2s "$S"
    ps -o pid,stat,nlwp,%cpu,cmd -p "$S"
    echo "# per-thread state (S = sleeping):"
    ps -L -o lwp,stat,wchan:20,%cpu -p "$S"
} > "$OUT/deadlock-cpu.txt" 2>&1
cat "$OUT/deadlock-cpu.txt"
gdb -p "$S" -batch -ex "set pagination off" -ex "thread apply all bt" \
    > "$OUT/deadlock-gdb.txt" 2>&1
gdb -p "$S" -batch -ex "set pagination off" -x bench/stuck_groups.gdb \
    2>&1 | grep -v "^\[New LWP" > "$OUT/deadlock-gdb-groups.txt"
echo "-- gdb: what each thread stuck in lock_group holds and waits for:"
grep -E "^Thread|^#|^group|^locked" "$OUT/deadlock-gdb-groups.txt"
kill -9 "$S"; wait "$S" 2>/dev/null

echo "== watchdog: bin/server-watchdog"
bin/server-watchdog -p 7802 -n 64 > /dev/null 2> "$OUT/deadlock-watchdog.txt" & S=$!
sleep 0.3
bin/groupgen -p 7802 -c 8 -n 8 -g 4 -r 200 -k 20 -w 3 > "$OUT/deadlock-watchdog-groupgen.txt" 2>&1
sleep 1.5
kill -9 "$S"; wait "$S" 2>/dev/null
cat "$OUT/deadlock-watchdog.txt"

echo "== livelock: window builds, trylock without and with backoff"
{
for v in livelock backoff; do
    bin/window/server-$v -p 7803 -n 64 > /dev/null & S=$!
    sleep 0.3
    echo "-- bin/window/server-$v; bin/groupgen -c 8 -n 8 -g 4 -r 20 -k 10 -w 5"
    bin/groupgen -p 7803 -c 8 -n 8 -g 4 -r 20 -k 10 -w 5 > /tmp/gg.txt 2>&1 & G=$!
    sleep 1
    echo "t=1s  $(bin/client -p 7803 STATUS)"
    cpu_over_2s "$S"
    echo "t=3s  $(bin/client -p 7803 STATUS)"
    wait $G; echo "groupgen exit=$?"
    cat /tmp/gg.txt
    kill -9 "$S"; wait "$S" 2>/dev/null
done
} > "$OUT/livelock.txt" 2>&1
cat "$OUT/livelock.txt"
