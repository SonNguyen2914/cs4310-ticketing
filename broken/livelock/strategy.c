/* BROKEN (livelock): trylock every seat; if any is busy, release the ones we
 * got and try again immediately.
 *
 * This removes hold-and-wait, so it cannot deadlock. But two clients that
 * want the same seats in opposite order can keep doing the same thing at the
 * same time: each grabs its first seat, fails on the other's, lets go, and
 * starts over. Both threads stay busy and neither makes progress.
 *
 * Busy-wait note: the retry loop below spins with no sleep. That is the bug
 * this build demonstrates; it is kept only as the broken version. The fixed
 * version (fixed/trylock-backoff) sleeps for a random, growing time between
 * attempts.
 */
#define _POSIX_C_SOURCE 200809L
#include "lockmap.h"
#include "race_window.h"

void lock_group(const int *g, int n)
{
    for (;;) {
        int i;
        for (i = 0; i < n; i++) {
            if (seat_trylock(g[i]) != 0)
                break;
            if (i + 1 < n)
                race_window();
        }
        if (i == n)
            return;                       /* got them all */
        while (--i >= 0)
            seat_unlock(g[i]);            /* give back what we had */
        atomic_fetch_add(&group_lock_retries, 1);
        /* ...and retry at once: no backoff */
    }
}

void unlock_group(const int *g, int n)
{
    for (int i = n - 1; i >= 0; i--)
        seat_unlock(g[i]);
}

const char *lock_strategy_name(void) { return "trylock, retry with no backoff"; }
