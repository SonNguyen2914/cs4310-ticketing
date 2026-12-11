# Details

Reference material behind the README: protocol, what each test does, what
each bug looks like when it fails, the race-window build and busy-waiting.

## Server options and protocol

Server options: `-p port` (5555), `-n seats` (5000), `-T hold_ms` (5000; 0 = holds
never expire), `-P scan_ms` hold-timer period (100), `-s` single-threaded
(milestone 1: serve one connection to the end, then accept the next), `-v` print
audit violations.

Protocol, one line per request and per reply:

| Request | Replies |
|---|---|
| `RESERVE <seat> <client>` | `OK HELD <seat>` / `TAKEN <seat>` |
| `CONFIRM <seat> <client>` | `OK SOLD <seat>` / `NOTHOLDER <seat>` |
| `CANCEL <seat> <client>` | `OK FREE <seat>` / `NOTHOLDER <seat>` |
| `GROUP <client> <s1> <s2> ...` | `OK GROUP <n>` / `TAKEN GROUP` (2–16 distinct seats, all or none) |
| `SEAT <seat>` | `OK SEAT <seat> FREE\|HELD\|SOLD <holder>` |
| `MAP` | `OK MAP FFHS...` one letter per seat (free, held, sold); read-only, used by the web app |
| `STATUS` | `OK seats= free= held= sold= double_grants= double_sales= expired= retries=` |
| `RESET` | `OK RESET` (admin: all seats free) |
| `QUIT` | `BYE` |

`client` sends one request given on the command line, or reads requests from
stdin, one per line.

The server keeps its own audit, separate from the seat map under test and
built from atomics: a live-grant count per seat (`double_grants` goes up if a
reserve succeeds while someone already holds the seat) and a sale count per
seat (`double_sales` goes up if a seat is confirmed twice).

## Tests

`tests/run.sh` (or `make test`) runs the four pass/fail tests below; each also
runs alone and writes its full output to `results/`.

| Script | What it does | Pass condition |
|---|---|---|
| `tests/oversell_test.sh` | `loadgen`: 32 clients, 4 seats, 5000 rounds; every round all clients pass a barrier and reserve seats 0..3 | mutex and CAS: 0 oversells, natural and window; broken must oversell in window |
| `tests/holdtimer_test.sh` | `holdgen`: 16 clients, 16 seats, 20 ms holds, timer every 1 ms, clients confirm 19–22 ms after reserving | CAS, mutex, lock-order: no seat sold twice, no sold seat freed |
| `tests/rush_test.sh` | `rushgen`: the handout's scenario, 50,000 buyers spread over 128 connections, 5,000 seats; each buyer tries up to 8 random seats and confirms the first one it gets; 5 runs per build | mutex and CAS: 0 oversells and exactly 5,000 tickets in every run, natural and window; broken must oversell in window; the server's open descriptors and thread count are back to their idle values after each run (no leaks) |
| `tests/group_test.sh` | `groupgen`: 8 clients, groups of 4 from 8 seats, half list seats up and half down; a client that gets a group cancels it at once | lock-order, backoff, mutex, CAS finish every round with no oversell |

`./linux bench/deadlock_demo.sh` captures the deadlock (load generator STUCK,
server CPU, per-thread kernel state, full gdb backtraces and a gdb summary of
which seats each stuck thread holds and waits for), the watchdog's report,
and the livelock vs. backoff comparison.

Two further checks back up "the fixed version survives the stress test every
time":

```bash
./linux sh -c 'make all window && tests/stress.sh'
```

```bash
./linux sh -c 'make tsan all && tests/tsan_test.sh'
```

`tests/stress.sh` runs every fixed build through every test that applies to
it 50 times (`REPS`), each run on a freshly started server, in the natural and
the window build, and counts failed runs. `tests/tsan_test.sh` builds every
server with ThreadSanitizer (`make tsan`, into `bin/tsan/`) and runs the
oversell, hold-timer and group loads against it. TSan reports data races and
lock-order inversions (potential deadlocks); it must find nothing in any
fixed build. It does flag `server-broken` (data races in the seat map) and
`server-deadlock` (lock-order inversion), but not `server-holdrace` or
`server-livelock`: those bugs use only atomics or trylock, so they are logic
errors rather than data races, and only the load tests catch them.

## What the bugs look like

The report's Section V quotes the failing and the passing output of each bug.
The full files are in `results/`:

| Bug | Failing output | Passing output after the fix |
|---|---|---|
| Oversell, no added delay | `oversell-broken-natural.txt` | `oversell-mutex-natural.txt`, `oversell-cas-natural.txt` |
| Oversell, 100 µs window | `oversell-broken-window.txt`, `oversell-demo*.txt` (both clients' transcripts) | `oversell-*-window.txt` |
| 50,000 buyers on 5,000 seats | `rush-broken-window.txt` | `rush-mutex-*.txt`, `rush-cas-*.txt` |
| Hold timer frees a sold seat | `holdtimer-holdrace-window.txt` | `holdtimer-cas-window.txt` |
| Deadlock | `deadlock-groupgen.txt`, `deadlock-cpu.txt`, `deadlock-gdb.txt`, `deadlock-gdb-groups.txt`, `deadlock-watchdog.txt` | `group-lockorder-*.txt`, `group-backoff-*.txt` |
| Livelock | `livelock.txt`, `group-livelock-window.txt` | `group-backoff-window.txt` |
| ThreadSanitizer reports | `tsan-broken.txt`, `tsan-deadlock.txt` | `tsan-summary.txt` |

### Race window

The races are real without help (oversell, deadlock), but some windows are
only nanoseconds wide, so they show up rarely. `make window` puts a sleep at
the same point in **every** build: between the check and the write
(broken), inside the lock (mutex), between a plain load and the CAS (CAS),
between the timer's check and its release (hold timer), and between taking
one seat lock and the next (groups). It stands in for real work a server
might do there. Fixed builds pass in both settings. The default build has no
delay at all.

## Busy-waiting

No fixed build spins. The hold timer and the watchdog sleep in `nanosleep`
between scans. CAS operations are never retried in a loop: a failed CAS
means another thread changed the seat, which is the answer. The backoff
strategy's retry loop sleeps a random, growing time between attempts (see the
comment in `fixed/trylock-backoff/strategy.c`). The only spinning loop is in
`broken/livelock/strategy.c`, which is the livelock bug being demonstrated.

## Course scope

This is all of Project 4 plus the deadlock half of Project 7. The group-seat
part is Project 7's deadlock material: the detector, lock ordering, trylock
with backoff and a single global lock. The other half of Project 7, the
Banker's algorithm, is not here, and the measurements use Project 4's 8, 32
and 128 clients.

| Bug | Milestone | Broken build | Fixed build(s) |
|---|---|---|---|
| Oversell (check-then-act on the seat map) | M2–M3 | `server-broken` | `server-mutex`, `server-cas` |
| Hold timer releases a seat the client just bought | M4 | `server-holdrace` | `server-cas` (also `server-mutex`, `server-lockorder`) |
| Deadlock: group reservations lock seats in request order | M5 | `server-deadlock` | `server-lockorder`, `server-backoff` (+ `server-mutex` = one global lock, `server-cas` = claim and roll back) |
| Livelock: trylock and retry with no backoff | M6 | `server-livelock` | `server-backoff` |
| Deadlock detector (optional) | M7 | `server-watchdog` = `server-deadlock` + wait-for-graph watchdog | |

## Team

The handout's proposed split, which the team can still change:

| Member | Parts |
|---|---|
| Son Nguyen | server, seat map, oversell fixes (M1–M3) |
| Craig Chan | client, load generators, hold timer (M4) |
| Ashley Jacobson | group reservations, deadlock and livelock fixes (M5–M7), measurement scripts |
| All three | bug demos and the analysis |
