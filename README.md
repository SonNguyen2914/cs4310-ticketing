# Concert Ticketing Server (CS4310 Project 4 + 7)

Team: Son Nguyen, Craig Chan, Ashley Jacobson.

## What this project is

A TCP ticketing server in C11 where many clients reserve, confirm and cancel
seats at the same time. Selling one seat twice is the failure. The project
shows four concurrency bugs, each with a broken build that fails on demand
and one or more fixed builds that pass the same test: an oversell
(check-then-act on the seat map), a hold timer that frees a seat the client
just bought, a deadlock in group reservations, and a livelock in the trylock
fix. It then measures what each fix costs.

The report is [`docs/CS4310_Final_Racetix.pdf`](docs/CS4310_Final_Racetix.pdf)
(IEEE conference format; source in `docs/paper/`).

```
README.md   this file
LICENSE     MIT
src/        the server: server.c (protocol, thread per connection, hold timer, audit),
            net.c, client.c, seatmap.h (the interface every seat map implements),
            lockmap.c (per-seat mutexes for groups), lockdebug.c (deadlock watchdog)
broken/     the four bugs: oversell/, holdtimer/, deadlock/, livelock/
fixed/      the fixes: oversell-mutex/, oversell-cas/, lock-order/, trylock-backoff/
loadgen/    load generators: loadgen.c, holdgen.c, groupgen.c, rushgen.c
tests/      correctness tests; tests/run.sh runs them all
bench/      the scripts that produced every number in the report; bench/run.sh runs them all
results/    raw output of the runs: m_*.csv and the captured failing and passing output
docs/       the report PDF, its LaTeX source (paper/), figures (figures/), tables.md, DETAILS.md
docker/     Dockerfile of the Linux build environment; ./linux runs a command inside it
web/        an extra: the live web demo (see web/README.md); not needed for the report
```

More detail (protocol, what each test does, what each failure looks like) is
in [`docs/DETAILS.md`](docs/DETAILS.md).

### Credits and generative AI

All code in this repository was written for this project; no third-party
library is linked or copied in (the server uses only libc, pthreads and
`<stdatomic.h>`; the web demo uses only Node's standard library). Claude Code
(Anthropic) was used to write and test code and to draft documentation; the
commits it helped with carry a `Co-Authored-By` trailer, and the report's
"Use of Generative AI" paragraph says what it was used for.

## Prerequisites

The server needs Linux: it uses `pthread_barrier_t`, which macOS does not have.

| To run on | You need |
|---|---|
| Linux directly | gcc 13.3 (any gcc with C11 atomics), GNU make 4.3, `taskset` (util-linux), gdb 15 for the deadlock capture, Python 3.12 with matplotlib 3.6 for the tables and figures |
| macOS or Windows | Docker Desktop 29 (or any Docker). `./linux <command>` builds an Ubuntu 24.04 image with all of the above the first time (about 2 minutes) and runs the command inside it with this folder mounted |
| The report PDF (optional) | [tectonic](https://tectonic-typesetting.github.io) 0.15 or newer, or any LaTeX with IEEEtran |

Our measurements used 8 cores (`CPUS=8`); the tests need 4.

## Build

```bash
./linux make
```

On Linux itself, drop the `./linux` prefix everywhere. This builds all nine
servers (five broken, four fixed), `bin/client`, the four load generators and
`bin/seatbench-*` with `-std=c11 -Wall -Wextra -pthread` and no warnings.
`make window` builds the same servers into `bin/window/` with a 100 µs sleep
at each race point (it stands in for real work there, and makes the rare
races happen every time); `make tsan` builds them with ThreadSanitizer.

## Run

Start a server and talk to it:

```bash
./linux sh -c 'bin/server-cas -n 10 & sleep 0.2; bin/client RESERVE 3 7; bin/client CONFIRM 3 7; bin/client GROUP 8 1 2 4; bin/client STATUS'
```

Run every correctness test (about 2 minutes; prints four `PASS` lines):

```bash
./linux tests/run.sh
```

`./linux tests/run.sh all` also runs every test 50 times on every fixed build
and ThreadSanitizer on every build (about 40 minutes).

## Reproduce the report's results

One command runs every measurement five times, then rebuilds the tables and
figures (about 15 minutes on 8 cores):

```bash
CPUS=8 ./linux bench/run.sh
```

| Step | Script | Writes |
|---|---|---|
| Measure | `bench/measure.sh` | `results/m_oversell.csv`, `m_seatbench.csv`, `m_groups.csv`, `m_groups_pause.csv`, `m_holdtimer.csv`, `m_rush.csv` |
| Summarize | `bench/summarize.py` | `docs/tables.md` and the report's tables, `docs/paper/gen/tab_*.tex` (median, min and max of the five runs) |
| Plot | `bench/plot.py` | `docs/figures/fig_seatbench.pdf`, `docs/figures/fig_groups.pdf` |

Where each part of the report's Section V comes from:

| In the report | Produced by | Raw data |
|---|---|---|
| Failing and passing output of the oversell race | `tests/oversell_test.sh` | `results/oversell-broken-natural.txt`, `results/oversell-cas-natural.txt` |
| Hold-timer failing and passing output | `tests/holdtimer_test.sh` | `results/holdtimer-holdrace-window.txt`, `results/holdtimer-cas-window.txt` |
| Deadlock stacks, idle CPU, watchdog report, livelock | `bench/deadlock_demo.sh` | `results/deadlock-*.txt`, `results/livelock.txt` |
| Throughput, oversells and latency over the network | `bench/measure.sh` | `results/m_oversell.csv` |
| Seat map alone (figure) | `bench/measure.sh`, `bench/plot.py` | `results/m_seatbench.csv` |
| Group reservations (figure and table) | `bench/measure.sh`, `bench/plot.py` | `results/m_groups.csv`, `results/m_groups_pause.csv` |
| 50,000 buyers | `bench/measure.sh` (calls `tests/rush_test.sh`) | `results/m_rush.csv` |
| Correctness table, 50 runs each | `tests/stress.sh` | `results/m_stress.csv` |
| ThreadSanitizer | `tests/tsan_test.sh` | `results/tsan-summary.txt` |

Then rebuild the PDF (outside the container):

```bash
tectonic docs/paper/main.tex --outdir docs && mv docs/main.pdf docs/CS4310_Final_Racetix.pdf
```

Timing numbers depend on the machine; ours was:

| | |
|---|---|
| Host | Mac mini (Mac16,10), Apple M4: 4 performance + 6 efficiency cores, 16 GB RAM, macOS 27.0.1 |
| Linux | Docker Desktop 29.9.2 VM (10 vCPUs, 8 GB), kernel 7.0.14-linuxkit (aarch64), Ubuntu 24.04, gcc 13.3.0, gdb 15.1 |
| Cores used | tests: container pinned to 4 vCPUs (`--cpuset-cpus=0-3`). Measurements: 8 vCPUs, server on 0–3 and load generator on 4–7 (`taskset`). The VM does not tie vCPUs to performance or efficiency cores. |

Counts (oversells, tickets issued, pass and fail) should match on any machine
for the fixed builds; the broken builds fail at rates that depend on core
count, as Section V of the report discusses.
