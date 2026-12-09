# Concert Ticketing Server (CS4310 Project 4 + 7)

Team: Son Nguyen, Craig, Ashley.

This is all of Project 4 plus the deadlock half of Project 7. The group-seat
part (M5 to M7 below) is Project 7's deadlock material: the detector, lock
ordering, trylock with backoff and a single global lock. The other half of
Project 7, the Banker's algorithm, is not here, and the measurements use
Project 4's 8, 32 and 128 clients.

A TCP ticketing server where many clients reserve, confirm and cancel seats at
the same time. Selling one seat twice is the failure. The project shows four
concurrency bugs, each with a broken build that fails on camera and one or
more fixed builds that pass the same test:

| Bug | Milestone | Broken build | Fixed build(s) |
|---|---|---|---|
| Oversell (check-then-act on the seat map) | M2–M3 | `server-broken` | `server-mutex`, `server-cas` |
| Hold timer releases a seat the client just bought | M4 | `server-holdrace` | `server-cas` (also `server-mutex`, `server-lockorder`) |
| Deadlock: group reservations lock seats in request order | M5 | `server-deadlock` | `server-lockorder`, `server-backoff` (+ `server-mutex` = one global lock, `server-cas` = claim and roll back) |
| Livelock: trylock and retry with no backoff | M6 | `server-livelock` | `server-backoff` |
| Deadlock detector (optional) | M7 | `server-watchdog` = `server-deadlock` + wait-for-graph watchdog | |

The report is [`report/analysis.pdf`](report/analysis.pdf): the two-page
analysis ([`report/analysis.md`](report/analysis.md)), Appendix A with the
captured failing output of every bug ([`report/appendix.md`](report/appendix.md)),
and Appendix B with the measurement tables ([`report/tables.md`](report/tables.md)).
`report/make_pdf.py` rebuilds it.

## Team

The handout's proposed split, which the team can still change:

| Member | Parts |
|---|---|
| Son Nguyen | server, seat map, oversell fixes (M1–M3) |
| Craig | client, load generators, hold timer (M4) |
| Ashley | group reservations, deadlock and livelock fixes (M5–M7), measurement scripts |
| All three | bug demos and the analysis |

## Layout

```
src/            server.c      TCP server: protocol, thread per connection, hold timer thread, audit
                client.c      command-line client
                net.c/.h      sockets, line reader, timeouts
                seatmap.h     the interface every seat map implements
                lockmap.c/.h  per-seat-mutex seat map for group reservations (+ strategy hook)
                lockdebug.c   M7 wait-for graph + watchdog (only in server-watchdog)
                race_window.h optional demo delay at each race point (off by default)
broken/         oversell/seatmap.c     unprotected check-then-act
                holdtimer/seatmap.c    CAS map whose timer does load-then-store
                deadlock/strategy.c    lock group seats in request order
                livelock/strategy.c    trylock, release, retry at once
fixed/          oversell-mutex/seatmap.c   one mutex around the seat map
                oversell-cas/seatmap.c     one 64-bit atomic word per seat, every change is a CAS
                lock-order/strategy.c      lock group seats in seat-number order
                trylock-backoff/strategy.c trylock, release, random exponential backoff
loadgen/        loadgen.c (oversell), holdgen.c (hold timer), groupgen.c (groups),
                rushgen.c (5,000 seats, 50,000 buyers);
                all release their client threads together with a pthread_barrier_t
bench/          *_test.sh pass/fail tests, stress.sh, tsan_test.sh, deadlock_demo.sh,
                measure.sh, summarize.py,
                seatbench.c (seat map without network), stuck_groups.gdb, results/
report/         analysis.pdf = analysis.md + appendix.md + tables.md (make_pdf.py), NOTES.md
docker/         Dockerfile for the Linux build environment
web/            the web app: public/ (page, seat map), gateway/ (live sale), api/run.js (rush),
                tools/make-venue.js (venue.json)
linux           wrapper: run any command inside the Linux container
```

## Building (Linux)

Builds and measurements must run on Linux (macOS has no `pthread_barrier_t`).
On a Linux machine just run `make`. From a Mac, use Docker Desktop and the
`linux` wrapper. It builds a small Ubuntu 24.04 image (gcc, make, gdb) the
first time, pins the container to `CPUS` cores (default 4), and allows ptrace
so gdb can attach:

```bash
./linux make
```

```bash
./linux make window
```

`make` builds all nine servers, `bin/client`, the four load generators and
`bin/seatbench-{broken,mutex,cas}` with `-std=c11 -Wall -Wextra -pthread`, with
zero warnings. `make broken` / `make fixed` build one side only. `make window`
builds the same servers into `bin/window/` with a 100 µs sleep at each race
point (`make window WINDOW=50` to change it); see "Race window" below.

## Running

```bash
./linux sh -c 'bin/server-cas -n 10 & sleep 0.2; bin/client RESERVE 3 7; bin/client CONFIRM 3 7; bin/client GROUP 8 1 2 4; bin/client STATUS'
```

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

```bash
./linux make test
```

runs the four pass/fail tests below (each also runs alone), and writes every
run's full output to `bench/results/`.

| Script | What it does | Pass condition |
|---|---|---|
| `bench/oversell_test.sh` | `loadgen`: 32 clients, 4 seats, 5000 rounds; every round all clients pass a barrier and reserve seats 0..3 | mutex and CAS: 0 oversells, natural and window; broken must oversell in window |
| `bench/holdtimer_test.sh` | `holdgen`: 16 clients, 16 seats, 20 ms holds, timer every 1 ms, clients confirm 19–22 ms after reserving | CAS, mutex, lock-order: no seat sold twice, no sold seat freed |
| `bench/rush_test.sh` | `rushgen`: the handout's scenario, 50,000 buyers spread over 128 connections, 5,000 seats; each buyer tries up to 8 random seats and confirms the first one it gets; 5 runs per build | mutex and CAS: 0 oversells and exactly 5,000 tickets in every run, natural and window; broken must oversell in window; the server's open descriptors and thread count are back to their idle values after each run (no leaks) |
| `bench/group_test.sh` | `groupgen`: 8 clients, groups of 4 from 8 seats, half list seats up and half down; a client that gets a group cancels it at once | lock-order, backoff, mutex, CAS finish every round with no oversell |

`./linux bench/deadlock_demo.sh` captures the deadlock (load generator STUCK,
server CPU, per-thread kernel state, full gdb backtraces and a gdb summary of
which seats each stuck thread holds and waits for), the watchdog's report,
and the livelock vs. backoff comparison.

Two further checks back up "the fixed version survives the stress test every
time":

```bash
./linux sh -c 'make all window && bench/stress.sh'
```

```bash
./linux sh -c 'make tsan all && bench/tsan_test.sh'
```

`bench/stress.sh` runs every fixed build through every test that applies to
it 50 times (`REPS`), each run on a freshly started server, in the natural and
the window build, and counts failed runs. `bench/tsan_test.sh` builds every
server with ThreadSanitizer (`make tsan`, into `bin/tsan/`) and runs the
oversell, hold-timer and group loads against it. TSan reports data races and
lock-order inversions (potential deadlocks); it must find nothing in any
fixed build. It does flag `server-broken` (data races in the seat map) and
`server-deadlock` (lock-order inversion), but not `server-holdrace` or
`server-livelock`: those bugs use only atomics or trylock, so they are logic
errors rather than data races, and only the load tests catch them.

```bash
CPUS=6 ./linux bench/measure.sh
```

then `python3 bench/summarize.py` produce the measurement CSVs and
`report/tables.md`. With 6 cores the server is pinned to cores 0–3 and the
load generators to cores 4–5 (`taskset`), so the client does not take CPU
from the server.

## What the bugs look like

**Oversell, no added delay** (`bench/results/oversell-broken-natural.txt`):

```
OVERSELL round 262 seat 1: 2 clients were told they hold it
    client 14: RESERVE 1 14 -> OK HELD 1
    client 17: RESERVE 1 17 -> OK HELD 1
```

With the window build every seat is oversold, and only the last writer's
CONFIRM works (`bench/results/oversell-demo*.txt`):

```
    client 1: RESERVE 0 1 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 2: RESERVE 0 2 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 3: RESERVE 0 3 -> OK HELD 0 ; CONFIRM -> OK SOLD
    client 4: RESERVE 0 4 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
```

**5,000 seats, 50,000 buyers** (`bench/results/rush-broken-window.txt`): all
50,000 buyers are served in about 0.46 s, and the broken build issues more
tickets than the hall has seats:

```
OVERSELL seat 8: 2 buyers were told OK HELD, e.g. buyer 5639 and buyer 3885
...
tickets_issued=5018 server_sold=5000 buyers_without_ticket=44982
oversold_seats=66 extra_grants=66 seats_sold_twice=18 server_double_grants=48 server_double_sales=18 gave_up=44934
RESULT: OVERSELL
```

**Hold timer** (`bench/results/holdtimer-holdrace-window.txt`): clients were
told `OK SOLD`, and then the timer put the seat back on sale. Some seats were
then sold a second time:

```
LOST SALE round 0 seat 0: told 'OK SOLD' to client(s) 9; seat now: FREE holder 0
LOST SALE round 0 seat 11: told 'OK SOLD' to client(s) 3; seat now: FREE holder 0
...
holds=883 confirmed=433 confirm_too_late=450 timer_expired=534
sold_twice=13 lost_sales=71 server_double_sales=13
```

**Deadlock, no added delay** (`bench/results/deadlock-*.txt`): all clients
stop getting replies, the server uses 0 CPU and every connection thread sleeps
in `futex_do_wait`. gdb shows the cycle:

```
group (request order): {6, 5, 2, 1}   locked so far: 3  -> waiting for seat 1
group (request order): {1, 4, 5, 6}   locked so far: 2  -> waiting for seat 5
```

(the first thread holds 6, 5, 2 and waits for 1; the second holds 1, 4 and
waits for 5). The watchdog build finds such cycles by itself:

```
WATCHDOG: deadlock, 2 threads in a cycle:
  thread LWP 78 holds seat 5, waits for seat 2 (held by LWP 84)
  thread LWP 84 holds seat 2, waits for seat 5 (held by LWP 78)
```

**Livelock** (`bench/results/livelock.txt`, window build): with no backoff the
server uses 589 of a possible 800 CPU ticks in 2 s (4 vCPUs), the retry counter
climbs by about 40 million per second, and no group request finishes. With
backoff the same load finishes with 10.6 retries per group request and the
server nearly idle (5 ticks).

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

## Web app (cs4310.namson.dev)

`web/` is a ticket-buying site in front of the real server: a demo sale of a
past show (ILLENIUM's ODYSSEY at Sphere, Las Vegas) with a map of the venue's
17,600 seats, 2,400 standing floor tickets and 23 suites of 12 (20,276 tickets), hold-with-countdown, checkout
and tickets. Section and row layout follows published seating guides; seats
per row are approximate, prices are made up, and the page says it is a demo.

- **Live sale.** `web/gateway/` runs one long-lived `server-cas -n 20276 -T 300000`
  (`MAX_SEATS` is 32,768; the course tests still use 5,000)
  and is the only thing that talks to it. A seat click is `RESERVE`, "best
  available" for several seats is `GROUP`, checkout is `CONFIRM`, removing a
  seat is `CANCEL`, the map everyone sees is `MAP` (new read-only command,
  one letter per seat), and holds end when the server's hold timer frees them.
  Visitors cannot send raw commands; `RESET` is internal (new show after a
  sell-out). Bot buyers use the same commands.
- **On-sale rush and Engineering drawer.** `web/api/run.js` (a Vercel function)
  starts a fresh broken or fixed build per request and runs `rushgen`
  (50,000 buyers, 20,276 tickets),
  `holdgen` or `groupgen` against it.
- **Two buyers, the same four seats.** The first panel of the Engineering
  drawer, opened from the On-sale rush page. Buyer A
  asks for seats 1 2 3 4 and buyer B for 4 3 2 1 at the same instant.
  `/api/run?demo=groups&pair=1` runs it on `server-watchdog` (deadlock) or
  `server-lockorder` (one wins) with `groupgen -c 2 -n 4 -g 4 -r 1 -k 1`;
  "This live sale" sends two real `GROUP` holds from two fresh visitor
  sessions to the live server and releases the winner's seats.
- **Bot buyers.** Before doors each section is sold down by how wanted it is
  (middle of a level over its ends, 200s and 300s over 100s and 400s, front
  rows first), and the most wanted sections sell out. During the sale bot
  shoppers hold 1 to 6 seats with `RESERVE`/`GROUP`, wait, then `CONFIRM` (82%)
  or `CANCEL`: about a dozen a second when a show opens, easing to two or
  three. The page shows tickets left, seats in carts and each change.
- **Accessible spaces.** 60 wheelchair spaces, each with a companion seat
  beside it, in the top row of 15 sections (`acc` and `comp` in `venue.json`).
  Bots and "best available" leave them alone until nothing else is left; the
  Accessible filter finds them.
- **Box-office rules** (all in `web/gateway/gateway.js`; the C server is unchanged).
  *Lone seat:* checkout, "best available", the bots and the pre-sale never
  strand one free seat when the same seats could be taken without doing so.
  *Companion seats:* sold only with the wheelchair space beside them.
  *Kills and holds:* 16 seats are never sold (behind the mix position, a
  camera position); blocks held by the production (client 997, real `GROUP`
  holds) are `CANCEL`led minutes into the sale or freed by the server's hold
  timer. *Parties:* "best available" splits a group only when asked.
  *Suites:* 23 boxes between the 200 and 300 Levels, each held, released and
  bought as one `GROUP` of 12; a suite is an order on its own (23 is the
  published count, 12 seats each is ours).
  *Waiting room:* whoever arrives in the first 90 s after doors gets a random
  place in a line of 1,000 to 2,500 simulated buyers, let in at 250 a second
  (4 to 10 s); until then holds and purchases are refused.
  *Sold out:* a show sells every ticket, counts down 15 s, then the next opens.
- **Prices** (page only, no payment anywhere). Each row has an all-in list
  price in `venue.json` (front rows more, back rows less, limited-view rows
  under the overhang least); a section costs 10% then 25% more as it sells
  through; a held seat keeps its price; the cart splits face value and fees.
- **After the sale.** The gateway keeps each ticket's current code. Barcodes
  change every 15 s (`/live/tickets`). A transfer (`/live/transfer`, then
  `/live/claim`) or a resale (`/live/resell`, capped at 10% over list price,
  then `/live/buy`) issues a new code, so the old one stops working; the seat
  stays `SOLD` on the C server. All sales are final: there is no refund,
  because the protocol has no way to un-sell a seat.
- **Venue.** `node web/tools/make-venue.js` writes `web/public/venue.json`
  (seat id = the server's seat number).

```
web/build-bins.sh                       # static x86-64 binaries into web/bin/ (after any C change)
docker run --rm --platform linux/amd64 -p 8310:8310 -v "$PWD/web":/app -w /app \
    node:22-slim node dev-server.js     # everything on http://localhost:8310
docker build -f web/gateway/Dockerfile -t cs4310-gateway .   # production gateway image
cd web && npx vercel deploy --prod      # the page and /api/run (deploy by hand, not from Git)
railway up --service gateway --ci       # the gateway, from the repo root (Railway project cs4310-ticketing)
```

The page is on Vercel; the gateway runs on Railway (service `gateway`, built
from `web/gateway/Dockerfile` via the service variable
`RAILWAY_DOCKERFILE_PATH`). `web/public/config.js` holds the gateway's address
and the Dockerfile lists the origins allowed to call it.

## Machine

| | |
|---|---|
| Host | Mac mini (Mac16,10), Apple M4: 4 performance + 6 efficiency cores, 16 GB RAM, macOS 27.0.1 |
| Linux | Docker Desktop 29.9.2 VM (10 vCPUs, 8 GB), kernel 7.0.14-linuxkit (aarch64), Ubuntu 24.04, gcc 13.3.0, gdb 15.1 |
| Cores used | tests: container pinned to 4 vCPUs (`--cpuset-cpus=0-3`). Measurements: 6 vCPUs, server on 0–3 and load generator on 4–5 (`taskset`). The VM does not tie vCPUs to performance or efficiency cores. |
