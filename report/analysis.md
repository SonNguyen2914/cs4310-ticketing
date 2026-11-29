# Analysis: Concert Ticketing Server

Son Nguyen, Craig, Ashley. CS4310, Project 4 with the Project 7 deadlock extension.

**Setup.** All numbers come from `bench/measure.sh` on a Docker Desktop Linux
VM (kernel 7.0.14-linuxkit, aarch64) on an Apple M4 Mac mini, with the
container pinned to 4 vCPUs that the server and load generator share. Each
configuration ran 5 times; we give mean ± standard deviation. The captured
failing output for every bug is in Appendix A and the full tables in
Appendix B. Every load generator starts its client threads together with a
`pthread_barrier_t`.

## 1. Oversell: the bug, the two fixes, and which we would ship

The unprotected map does `if (state == FREE) { holder = c; state = HELD; }`.
Two threads can both pass the check before either writes, and both clients
get `OK HELD` for the same seat. With 4 hot seats this happened **with no
added delay** in every run at 8 and 32 clients and in 4 of 5 runs at 128. The
mutex build and the CAS build had zero oversells in all 60 of their runs. In
the CAS build each seat is one 64-bit atomic word (`expires<<32 | holder<<2 |
state`), and reserving is one `compare_exchange` from FREE to "HELD by me
until T". Exactly one of the racing exchanges can succeed.

**Unexpected 1: more clients gave fewer oversells per 10,000 attempts**
(0.84 at 8, 0.13 at 32, 0.006 at 128). Only the first few requests for a seat
in each round arrive before HELD is written, and only those can race; the
window is the few nanoseconds between the load and the store. Every later
request sees HELD and adds a harmless attempt to the denominator. With 16
times as many clients there are 16 times as many attempts but not more
"first arrivals". And with 128 threads on 4 vCPUs, at most 4 are *running* at
any instant. The race needs two running threads, not just two runnable
ones.

**Unexpected 2: with 5,000 seats the broken server never oversold** (0 of 15
runs). Every client goes through the seats in the same order, but after the
first few seats the clients drift apart by microseconds, so two of them almost
never reach the same seat within the same few nanoseconds. A
realistic-looking test would have passed the broken server. Only many clients
held at a barrier and aimed at a few hot seats exposes the bug.

**Unexpected 3: over the network, mutex and CAS are equally fast**: 423k vs.
431k reservations/s at 32 clients, 462k vs. 465k at 128. One request costs a
TCP round trip through both kernels (13–140 µs), while the lock or the CAS
costs tens of nanoseconds. Every build, including the broken one, levels off
near 470k/s with 4 hot seats (840k/s with 5,000 seats and less barrier
waiting) because the 4 vCPUs are full. `seatbench` removes the network and
calls the map directly. With 5,000 seats the mutex falls from 78.6 M ops/s on
one thread to 12–16 M with 2–8 threads: every operation fights for one lock's
cache line, and losers sleep in the kernel (futex) and must be woken. CAS stays
at 158–245 M because different seats are different words. With 4 hot seats
CAS drops to 53–72 M, since all four 8-byte words share one 64-byte cache line
that bounces between cores, but that is still 3–4× the mutex.

**The handout's scenario** (5,000 seats, 50,000 buyers, `rushgen`): every
build served all 50,000 buyers in 0.46 s, and mutex and CAS sold exactly 5,000
tickets in all 20 runs. The broken build oversold in 0 of 5 natural runs but
in 5 of 5 window runs, issuing up to 5,030 tickets. The window also shows what
the network hides: with 100 µs of work per sale inside the global lock, the
mutex took 1.76 s and missed the one-second rush, while CAS, whose work on
different seats runs in parallel, stayed at 0.45 s.

**We would ship CAS.** It is never slower here, it is far faster once the
server is not network-bound, and a single global lock would become the
bottleneck long before the handout's 5,000 seats and 50,000 buyers. It also
makes the hold timer correct without a lock (section 2). The mutex is easier
to review, and at our scale it costs nothing.

## 2. Hold timer

An unconfirmed hold goes back on sale when it expires. The broken timer
checks "still HELD and expired?" with one atomic load and frees the seat with
a separate atomic store. If a CONFIRM lands in between, the client gets
`OK SOLD`, and then the store turns SOLD back into FREE. With the 100 µs window
build, one 40-round test lost 71 sales and sold 13 seats to two clients.
Without the window it happened once in about 3,000 confirms. That is rare, and
that is what makes it dangerous. The fix frees the seat with
`compare_exchange(expected = the exact expired word, desired = FREE)`. If the
client confirmed first, the word has changed and the timer's CAS fails. If the
timer won, the client's CONFIRM CAS fails and it gets `NOTHOLDER`. The fixed
builds never failed, with or without the window.

## 3. Group reservations: deadlock, livelock, fixes

With one mutex per seat, locking a group "in request order" deadlocked within
four rounds with no added delay. The server then used **0 CPU ticks over
2 s**, and every connection thread slept in `futex_do_wait`. gdb shows the
cycle: one thread had locked seats 6, 5, 2 and waited for 1, and another had
locked 1, 4 and waited for 5. All four Coffman conditions hold. The M7
watchdog builds a wait-for graph from lock/unlock wrappers and reported such a
cycle on its own, with both threads' LWP ids and seats.

**Lock ordering** (increasing seat number) removes circular wait: a thread
holding seat *i* only waits for some *j > i*. **Trylock with release-and-retry**
removes hold-and-wait instead. With no backoff it livelocks in the window
build: 589 of a possible 800 CPU ticks in 2 s, over 200 million retries, and
no request finished. Adding a random sleep whose upper bound doubles after
each failure (1 µs to 1 ms) breaks the lockstep. The same load then finished
with 10.6 retries per request and the server almost idle (5 ticks).

**Unexpected 4: without the window, no-backoff trylock did not livelock**
(15 of 15 runs finished). It did retry 3–6 times more often than backoff
(0.04–0.12 vs. 0.01–0.02 retries per request). Livelock needs threads to fail
*in step*, and with nanosecond critical sections scheduling jitter breaks the
symmetry. With longer per-seat work it is total, so we would not ship it.

**Unexpected 5: at 128 clients, lock ordering granted the most groups**
(14.5k/s vs. about 8.5k/s for backoff, global mutex and CAS), while serving
*fewer* requests (405k/s vs. about 465k/s). Our explanation from these two
numbers, not separately measured, is this. The other fixes answer
`TAKEN GROUP` at once, and the client immediately asks again while the seats'
holders have not cancelled yet, so much of the CPU goes to fast failures.
Blocking on the seat mutex spaces those retries out. At 8 and 32 clients all
four fixes are within noise. **We would ship lock ordering**: zero retries by
construction, no tuning constants, no livelock, and the most successful groups
under load. A global lock is just as safe but serializes unrelated seats. CAS
claim-and-roll-back cannot deadlock, but other clients can briefly see half a
group held.

## 4. Limits

The load generator shares the server's 4 vCPUs, so above about 32 clients we
partly measure the client. The VM does not say which M4 core type backs a
vCPU, which likely adds run-to-run spread (e.g. mutex at 8 clients ± 12k/s
vs. CAS ± 1.6k/s). The window builds show the races reliably but do not
represent their natural rates, which we report separately.
