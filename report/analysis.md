# Analysis: Concert Ticketing Server

Son Nguyen, Craig, Ashley. CS4310, Project 4. Group seats (section 3) borrow Project 7's deadlock material; this is not a Project 7 submission (no Banker's algorithm).

**Setup.** All numbers come from `bench/measure.sh` on a Docker Desktop Linux
VM (kernel 7.0.14-linuxkit, aarch64) on an Apple M4 Mac mini. The server is
pinned to 4 vCPUs and the load generator to 4 others, so the client does not
take CPU from the server. Each configuration ran 5 times; we give mean ±
standard deviation. Every load generator starts its client threads together
with a `pthread_barrier_t`. Captured failing output for every bug is in
Appendix A, and the full tables are in Appendix B.

**Correctness evidence.** Every fixed build passed every test that applies
to it in 50 of 50 runs, with and without the demo delay (Appendix B, table 6),
and ThreadSanitizer found no data race or lock-order inversion in any fixed
build (table 7).

## 1. Oversell: the bug, the two fixes, and which we would ship

The unprotected map does `if (state == FREE) { holder = c; state = HELD; }`.
Two threads can both pass the check before either writes, and both clients
get `OK HELD` for the same seat. With 4 hot seats this happened **with no
added delay** in all 15 runs at 8, 32 and 128 clients. The mutex and CAS
builds had zero oversells in all 60 of their runs. In the CAS build each seat
is one 64-bit atomic word (`expires<<32 | holder<<2 | state`), and reserving
is one `compare_exchange` from FREE to "HELD by me until T". Exactly one of
the racing exchanges can succeed. ThreadSanitizer flags the broken map's
reads and writes as data races.

**Unexpected 1: more clients gave fewer oversells per 10,000 attempts**
(0.81 at 8, 0.22 at 32, 0.09 at 128). Only the first few requests for a seat
in each round arrive before HELD is written, and only those can race; the
window is the few nanoseconds between the load and the store. Every later
request sees HELD and adds a harmless attempt to the denominator. With 16
times as many clients there are 16 times as many attempts but not more
"first arrivals", and with 128 threads on 4 server vCPUs at most 4 are
*running* at any instant.

**Unexpected 2: the handout's own scenario barely exposes the bug.** With
5,000 seats the broken server oversold in only 4 of 15 runs, and with 50,000
buyers on 5,000 seats (`rushgen`) in 1 of 5 (one seat sold to two buyers,
Appendix A3). With server and clients sharing 4 vCPUs it never oversold in
20 such runs: the race needs two server threads *running* at the same instant
on the same seat. A realistic-looking test would usually pass the broken
server; many clients held at a barrier and aimed at a few hot seats expose it
every time.

**Unexpected 3: over the network, mutex and CAS are equally fast**: 303k vs.
299k reservations/s at 32 clients, 406k vs. 404k at 128. One request costs a
TCP round trip between cores (37–190 µs), while the lock or the CAS costs tens
of nanoseconds. `seatbench` removes the network and calls the map directly.
With 5,000 seats the mutex falls from 79 M ops/s on one thread to 12–16 M
with 2–8 threads: every operation fights for one lock's cache line, and
losers sleep in the kernel (futex) and must be woken. CAS stays at 157–249 M
because different seats are different words. With 4 hot seats CAS drops to
54–72 M, since all four 8-byte words share one 64-byte cache line, but that is
still 3–4 times the mutex. The rush shows the same once the server does real
work: with 100 µs of work per sale (window build) the mutex needed 1.95 s for
50,000 buyers, missing the one-second rush, while CAS took 0.57 s, as fast as
with no work, because work on different seats runs in parallel.

**We would ship CAS.** It is never slower, it is far faster once the server
is not network-bound, and it makes the hold timer correct without a lock
(section 2). The mutex is easier to review.

## 2. Hold timer

An unconfirmed hold goes back on sale when it expires. The broken timer
checks "still HELD and expired?" with one atomic load and frees the seat with
a separate atomic store. If a CONFIRM lands in between, the client gets
`OK SOLD`, and then the store turns SOLD back into FREE. With the 100 µs
window, one 40-round test lost 71 sales and sold 13 seats twice. Without it
we saw it once in about 3,900 confirms over six runs: rare, which is what
makes it dangerous. ThreadSanitizer does not flag it either, because every
access is atomic; the bug is that two atomic steps are not one. The fix frees
the seat with `compare_exchange(expected = the exact expired word, desired =
FREE)`. If the client confirmed first, the word has changed and the timer's
CAS fails; if the timer won, the client's CONFIRM CAS fails with `NOTHOLDER`.

## 3. Group reservations: deadlock, livelock, fixes

With one mutex per seat, locking a group "in request order" deadlocked within
four rounds with no added delay. The server then used **0 CPU ticks over
2 s**, and every connection thread slept in `futex_do_wait`. gdb shows the
cycle: one thread held seats 6, 5, 2 and waited for 1; another held 1, 4 and
waited for 5. All four Coffman conditions hold. ThreadSanitizer reports the
lock-order inversion, and our M7 watchdog, built from lock/unlock wrappers
and a wait-for graph, reported such a cycle on its own.

**Lock ordering** (increasing seat number) removes circular wait.
**Trylock with release-and-retry** removes hold-and-wait instead. With no
backoff it livelocks in the window build: 589 of a possible 800 CPU ticks in
2 s, over 200 million retries, no request finished. A random sleep whose
bound doubles after each failure (1 µs to 1 ms) breaks the lockstep: the
same load finished with 10.6 retries per request and the server idle.

**Unexpected 4: without the window, no-backoff trylock mostly works, then
suddenly does not.** 14 of 15 runs finished, at 0.07–0.53 retries per
request (backoff: 0.01–0.05). But one run at 8 clients needed 61 retries per
request, and one at 128 never finished: 715 million retries, no progress.
Livelock needs threads to fail *in step*, which scheduling jitter usually
breaks, but not always. We would not ship it without backoff.

**Unexpected 5: at 128 clients, lock ordering granted the most groups**
(10.6k/s vs. about 7.1k/s for the other fixes) while serving *half* as many
requests (206k/s vs. about 400k/s). The other fixes answer `TAKEN GROUP` at
once and the client asks again; we measured 56 refusals per granted group
against 18, and a granted group's seats stayed held 480 µs instead of 300 µs,
most likely because the winner's CANCELs queue behind the refusals. Blocking on a seat
mutex makes the client wait instead. To test this we made refused clients
pause before asking again: with 200 µs all four fixes reach 9.6–10.2k
groups/s, and lock ordering's lead disappears. **We would ship lock
ordering**: zero retries by construction, no tuning constants, no livelock,
and the most groups under load. A global lock is as safe but serializes
unrelated seats; CAS claim-and-roll-back cannot deadlock, but others can
briefly see half a group held.

## 4. Limits

Server and client sit on different cores, so every request crosses cores:
at 8 clients this gave 147k reservations/s against 245k when both shared 4
vCPUs. The VM does not say which M4 core type backs a vCPU. The window builds
show the races reliably but not their natural rates, which we report
separately.
