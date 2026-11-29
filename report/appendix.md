# Appendix A: captured failures

Every excerpt below is copied unchanged from a file in `bench/results/`,
written by the test scripts. "Natural" means the default build with no added
delay; "window" means `make window`, which puts a 100 µs sleep at the race
point in every build, broken and fixed alike.

## A1. Oversell, natural build (`oversell-broken-natural.txt`)

32 clients, 4 seats, 5,000 rounds, all clients released by a barrier each
round. The same seat was handed to two clients four times, and the server's own audit agrees:

```
OVERSELL round 262 seat 1: 2 clients were told they hold it
    client 14: RESERVE 1 14 -> OK HELD 1 ; CONFIRM -> (not sent)
    client 17: RESERVE 1 17 -> OK HELD 1 ; CONFIRM -> (not sent)
...
oversold_seats=4 extra_grants=4 rounds_with_oversell=4 seats_confirmed_twice=0 server_double_grants=4
RESULT: OVERSELL
```

## A2. Oversell, both clients' transcripts (`oversell-demo.txt`, window build)

Four clients, each with its full request/reply transcript for seat 0. All four
were told they hold the seat; only the last one to write could confirm:

```
OVERSELL round 0 seat 0: 4 clients were told they hold it
    client 1: RESERVE 0 1 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 2: RESERVE 0 2 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
    client 3: RESERVE 0 3 -> OK HELD 0 ; CONFIRM -> OK SOLD
    client 4: RESERVE 0 4 -> OK HELD 0 ; CONFIRM -> NOTHOLDER
```

## A3. 5,000 seats, 50,000 buyers (`m_rush-broken-natural.txt`, `rush-broken-window.txt`)

With no added delay, one of five runs of the handout's scenario sold a seat
to two buyers:

```
OVERSELL seat 407: 2 buyers were told OK HELD, e.g. buyer 2170 and buyer 3720
oversold_seats=1 extra_grants=1 seats_sold_twice=0 server_double_grants=1 server_double_sales=0 gave_up=44999
RESULT: OVERSELL
```

With the window build every run oversold:

```
OVERSELL seat 8: 2 buyers were told OK HELD, e.g. buyer 5639 and buyer 3885
tickets_issued=5018 server_sold=5000 buyers_without_ticket=44982
oversold_seats=66 extra_grants=66 seats_sold_twice=18 server_double_grants=48 server_double_sales=18 gave_up=44934
RESULT: OVERSELL
```

5,018 buyers were told `OK SOLD` for a 5,000-seat hall. Mutex and CAS: 0
oversells and exactly 5,000 tickets in all 20 of their runs (natural and window).

## A4. Hold timer frees a sold seat (`holdtimer-holdrace-window.txt`)

```
LOST SALE round 0 seat 0: told 'OK SOLD' to client(s) 9; seat now: FREE holder 0
holds=883 confirmed=433 confirm_too_late=450 timer_expired=534
sold_twice=13 lost_sales=71 server_double_sales=13
RESULT: HOLD-TIMER RACE (sold seat went back on sale)
```

## A5. Deadlock, natural build (`deadlock-groupgen.txt`, `deadlock-cpu.txt`, `deadlock-gdb*.txt`)

The load generator stopped getting replies in round 3 of 200:

```
STUCK in round 3: 8 of 8 clients got no reply within 3 s
    client 1 waiting on: GROUP 1 6 5 2 1
RESULT: STUCK (server stopped answering; deadlock or livelock)
```

The server was idle, every connection thread asleep on a futex:

```
server CPU over 2 s: 0 ticks (100 ticks = one core busy for 1 s)
    LWP STAT WCHAN                %CPU
      9 Sl   inet_csk_accept       0.0
     11 Sl   hrtimer_nanosleep     0.0
     24 Sl   futex_do_wait         0.0
     ...
     29 Sl   futex_do_wait         0.0
```

gdb, the two threads that form the cycle, both sitting in `pthread_mutex_lock`:

```
Thread 9 (Thread 0xffffb8c1f1a0 (LWP 24) "server-deadlock"):
#1  pthread_mutex_lock () from /lib/aarch64-linux-gnu/libc.so.6
#2  seat_lock (s=<optimized out>) at src/lockmap.c:44
#3  lock_group (g=g@entry=0xffffb8c1d600, n=n@entry=4) at broken/deadlock/strategy.c:15
#4  seat_reserve_group (..., n=n@entry=4, client=1, ...) at src/lockmap.c:107
group (request order): {6, 5, 2, 1}
locked so far / waiting on index: 3  -> waiting for seat 1

Thread 4 (Thread 0xffffb1fbf1a0 (LWP 29) "server-deadlock"):
#1  pthread_mutex_lock () from /lib/aarch64-linux-gnu/libc.so.6
#2  seat_lock (s=<optimized out>) at src/lockmap.c:44
#3  lock_group (g=g@entry=0xffffb1fbd600, n=n@entry=4) at broken/deadlock/strategy.c:15
#4  seat_reserve_group (..., n=n@entry=4, client=6, ...) at src/lockmap.c:107
group (request order): {1, 4, 5, 6}
locked so far / waiting on index: 2  -> waiting for seat 5
```

LWP 24 holds 6, 5, 2 and waits for 1; LWP 29 holds 1, 4 and waits for 5
(addresses trimmed; all backtraces are in `deadlock-gdb.txt`).

## A6. Watchdog (M7) report (`deadlock-watchdog.txt`)

```
WATCHDOG: deadlock, 2 threads in a cycle:
  thread LWP 78 holds seat 5, waits for seat 2 (held by LWP 84)
  thread LWP 84 holds seat 2, waits for seat 5 (held by LWP 78)
```

## A7. Livelock, then backoff (`livelock.txt`, window build)

No backoff: busy, no progress.

```
-- bin/window/server-livelock; bin/groupgen -c 8 -n 8 -g 4 -r 20 -k 10 -w 5
server CPU over 2 s: 589 ticks (100 ticks = one core busy for 1 s)
STUCK in round 0: 8 of 8 clients got no reply within 5 s
server STATUS: OK seats=64 free=64 ... retries=211316702
```

Random exponential backoff, same load:

```
-- bin/window/server-backoff; bin/groupgen -c 8 -n 8 -g 4 -r 20 -k 10 -w 5
server CPU over 2 s: 5 ticks (100 ticks = one core busy for 1 s)
group_requests=1600 groups_ok=1179 lock_retries=16925 retries_per_group=10.58 double_grants=0
RESULT: ok
```
