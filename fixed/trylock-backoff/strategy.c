/* FIXED: trylock every seat; if any is busy, release the ones we got, sleep
 * for a random time, and try again. The upper bound on the sleep doubles after
 * each failure (1 us, 2 us, ... capped at 1 ms), as in Ethernet backoff.
 *
 * Releasing everything breaks hold-and-wait, so no deadlock. The random sleep
 * breaks the lockstep that makes the no-backoff version livelock: after a
 * collision the two clients wake at different times, and one of them gets
 * all its seats.
 *
 * Retry-loop justification: the loop is not a busy-wait. Between attempts the
 * thread sleeps in nanosleep(), so it gives up the CPU; the expected number
 * of attempts is small and is counted (group_lock_retries) and reported.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <time.h>
#include "lockmap.h"
#include "race_window.h"

#define BACKOFF_MIN_NS 1000L
#define BACKOFF_MAX_NS 1000000L

static _Thread_local unsigned seed;

static void backoff(long bound_ns)
{
    if (seed == 0)
        seed = (unsigned)(uintptr_t)&seed ^ (unsigned)time(NULL);
    struct timespec ts = { 0, (long)(rand_r(&seed) % bound_ns) + 1 };
    nanosleep(&ts, NULL);
}

void lock_group(const int *g, int n)
{
    long bound = BACKOFF_MIN_NS;
    for (;;) {
        int i;
        for (i = 0; i < n; i++) {
            if (seat_trylock(g[i]) != 0)
                break;
            if (i + 1 < n)
                race_window();
        }
        if (i == n)
            return;
        while (--i >= 0)
            seat_unlock(g[i]);
        atomic_fetch_add(&group_lock_retries, 1);
        backoff(bound);
        if (bound < BACKOFF_MAX_NS)
            bound *= 2;
    }
}

void unlock_group(const int *g, int n)
{
    for (int i = n - 1; i >= 0; i--)
        seat_unlock(g[i]);
}

const char *lock_strategy_name(void) { return "trylock + random exponential backoff"; }
