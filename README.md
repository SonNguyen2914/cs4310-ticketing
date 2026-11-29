# Concert Ticketing Server (CS4310 Project 4 + Project 7 extension)

Team: Son Nguyen, Craig, Ashley.

A TCP ticketing server where many clients reserve, confirm and cancel seats at
the same time. Week 1 shows the classic oversell race (two clients told they
hold the same seat) and two fixes. Later milestones add a 5-second hold timer
and group-seat reservations that can deadlock (the Project 7 extension).

## Layout

```
src/        server.c, client.c, net.c/.h (TCP + line reader), seatmap.h (interface),
            race_window.h (optional demo delay, off by default)
loadgen/    loadgen.c: N client threads, released together by a pthread_barrier_t
broken/     broken/oversell/seatmap.c        unprotected check-then-act
fixed/      fixed/oversell-mutex/seatmap.c   one mutex around the seat map
            fixed/oversell-cas/seatmap.c     per-seat atomic compare-and-swap
bench/      oversell_test.sh (pass/fail), repeat.sh (repeated runs -> CSV), results/
report/     measurement notes and the analysis
docker/     Dockerfile for the Linux build environment
linux       wrapper: run any command inside the Linux container
```

The server, client and load generator are shared. Each server build links a
different `seatmap.c`, so the broken and fixed builds differ only in the seat map.

## Building (Linux)

Builds and measurements must run on Linux (macOS has no `pthread_barrier_t`).
On a Linux machine just run `make`. From a Mac, use Docker Desktop and the
`linux` wrapper, which builds a small Ubuntu 24.04 image the first time and pins
the container to `CPUS` cores (default 4):

```bash
./linux make
```

```bash
./linux make window
```

`make` builds `bin/server-broken`, `bin/server-mutex`, `bin/server-cas`,
`bin/client` and `bin/loadgen` with `-std=c11 -Wall -Wextra -pthread`, with zero
warnings. `make broken` / `make fixed` build only one side. `make window`
builds the same three servers into `bin/window/` with a 100 µs sleep at the
race point (`make window WINDOW=50` to change it); see "Race window" below.

## Running

Server (default port 5555, 5000 seats, thread-per-connection):

```bash
./linux sh -c 'bin/server-cas -n 10 & sleep 0.2; bin/client RESERVE 3 7; bin/client CONFIRM 3 7; bin/client STATUS'
```

Options: `-p port`, `-n seats`, `-s` single-threaded (milestone 1: serve one
connection to the end, then accept the next), `-v` print audit violations.

Protocol, one line per request and per reply:

| Request | Replies |
|---|---|
| `RESERVE <seat> <client>` | `OK HELD <seat>` / `TAKEN <seat>` |
| `CONFIRM <seat> <client>` | `OK SOLD <seat>` / `NOTHOLDER <seat>` |
| `CANCEL <seat> <client>` | `OK FREE <seat>` / `NOTHOLDER <seat>` |
| `STATUS` | `OK seats=N free=F held=H sold=S double_grants=D` |
| `RESET` | `OK RESET` (admin: all seats free) |
| `QUIT` | `BYE` |

`client` sends one request given on the command line, or reads requests from
stdin, one per line.

The server also keeps its own audit, separate from the seat map under test: an
atomic count per seat of live grants. A `RESERVE` that succeeds while the count
is already 1 or more bumps `double_grants`.

## Load test

```bash
./linux bench/oversell_test.sh
```

`loadgen -c 32 -n 4 -r 5000 -N`: 32 client threads, each with its own
connection. Each round, main resets the seats and all threads wait on a
`pthread_barrier_t`; then they all send `RESERVE 0..3` in the same order. After
a second barrier main counts, for each seat, how many clients got `OK HELD`. More
than one is an oversell, and it is printed with the clients involved. Without
`-N`, each client also `CONFIRM`s every seat it was told it holds. `-t FILE`
writes every request and reply to FILE.

Result on our machine (`bench/results/`):

```
variant  setting  result         oversold
broken   natural  OVERSELL       oversold_seats=7
mutex    natural  no oversell    oversold_seats=0
cas      natural  no oversell    oversold_seats=0
broken   window   OVERSELL       oversold_seats=800
mutex    window   no oversell    oversold_seats=0
cas      window   no oversell    oversold_seats=0
PASS: fixed builds never oversold
```

The broken build oversells with **no added delay**: in `bench/results/repeat.csv`
(5 runs each at 8, 32 and 128 clients, 4 seats, 5000 rounds) it oversold 1 to 7
seats in 14 of 15 runs; mutex and CAS had 0 in all 30. For example
(`bench/results/oversell-broken-natural.txt`):

```
OVERSELL round 8 seat 0: 2 clients were told they hold it
    client 2: RESERVE 0 2 -> OK HELD 0
    client 12: RESERVE 0 12 -> OK HELD 0
```

### Race window

In the natural run the gap between "seat is free" and "mark it held" is a few
nanoseconds, so the race hits only about once per 2000 rounds. `make window`
puts a sleep at that point in **all three** variants (inside the lock for the
mutex build, between a plain load and the CAS for the CAS build), standing in
for real work a server might do there. With the window, the broken build
oversells every seat in every round, and both fixes still pass. A full
transcript with 4 clients is in `bench/results/oversell-demo*.txt`: in round 0
all four clients got `OK HELD 0`, and only the last writer's `CONFIRM` worked:

```
    client 1: RESERVE 0 1 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 2: RESERVE 0 2 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 3: RESERVE 0 3 -> OK HELD 0 ; CONFIRM -> OK SOLD
    client 4: RESERVE 0 4 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
```

## The bug and the fixes

**Broken** (`broken/oversell/seatmap.c`): `if (state == FREE) { holder = c;
state = HELD; }` on plain ints. Two server threads can both read FREE before
either writes HELD. (It is also a C11 data race, which is undefined behaviour;
it is kept on purpose as the broken build.)

**Fix 1, mutex** (`fixed/oversell-mutex/seatmap.c`): the check and the write
happen inside one `pthread_mutex_t` critical section. Simple; every request
for every seat goes through the same lock.

**Fix 2, CAS** (`fixed/oversell-cas/seatmap.c`): each seat is one
`_Atomic unsigned` holding `(holder << 2) | state`. Reserve is a single
`atomic_compare_exchange_strong` from FREE to `(client << 2) | HELD`; exactly one
racing thread can win. Confirm and cancel are one CAS each from "held by me".
A failed CAS is a real answer (someone else has the seat), so nothing loops or
spins. The hold timer milestone will expire holds with the same CAS, so the
timer and the client cannot both win.

## Machine

| | |
|---|---|
| Host | Mac mini (Mac16,10), Apple M4: 4 performance + 6 efficiency cores, 16 GB RAM, macOS 27.0.1 |
| Linux | Docker Desktop 29.9.2 VM, kernel 7.0.14-linuxkit (aarch64), Ubuntu 24.04, gcc 13.3.0 |
| Cores used | container pinned to 4 cores (`--cpuset-cpus=0-3`, `nproc` = 4); server and loadgen share them |

## Status

Done (week 1, milestones 1–3): single-threaded server and client; thread-per-
connection server with an unprotected seat map; barrier load generator that
reproduces a real oversell; mutex and CAS fixes passing the same test.

Next: 5-second hold timer (timer vs. client as one atomic step), group-seat
reservations that deadlock, lock-ordering and trylock-with-backoff fixes
(livelock first), optional wait-for-graph watchdog, fuller measurements and
the two-page analysis.
