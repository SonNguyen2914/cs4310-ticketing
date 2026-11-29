/* BROKEN: lock a group's seats in the order the client listed them.
 *
 * Client A asks for seats 3 then 7, client B for 7 then 3. A locks 3, B locks
 * 7, then each blocks forever in pthread_mutex_lock waiting for the seat the
 * other holds. All four Coffman conditions hold: mutual exclusion, hold and
 * wait, no preemption, circular wait.
 */
#define _POSIX_C_SOURCE 200809L
#include "lockmap.h"
#include "race_window.h"

void lock_group(const int *g, int n)
{
    for (int i = 0; i < n; i++) {
        seat_lock(g[i]);
        if (i + 1 < n)
            race_window(); /* per-seat work between locks (demo aid, off by default) */
    }
}

void unlock_group(const int *g, int n)
{
    for (int i = n - 1; i >= 0; i--)
        seat_unlock(g[i]);
}

const char *lock_strategy_name(void) { return "request order (deadlock-prone)"; }
