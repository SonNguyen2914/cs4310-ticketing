/* lockmap.h - per-seat mutex seat map used by the group-reservation builds.
 *
 * src/lockmap.c implements seatmap.h with one pthread_mutex_t per seat. How a
 * group of seats gets locked is left to a "strategy" file, one per build:
 *
 *   broken/deadlock/strategy.c        lock in request order (deadlocks)
 *   broken/livelock/strategy.c        trylock all, release and retry at once
 *   fixed/lock-order/strategy.c       lock in seat-number order
 *   fixed/trylock-backoff/strategy.c  trylock, release, random backoff, retry
 *
 * Strategies lock and unlock seats only through seat_lock / seat_trylock /
 * seat_unlock below, so the M7 watchdog build can track who waits for whom.
 */
#ifndef LOCKMAP_H
#define LOCKMAP_H

#include <stdatomic.h>

/* Provided by lockmap.c (or lockdebug.c wrappers in the watchdog build). */
void seat_lock(int seat);
int seat_trylock(int seat); /* 0 on success, like pthread_mutex_trylock */
void seat_unlock(int seat);

/* Counts every failed attempt to take a whole group (trylock strategies). */
extern atomic_long group_lock_retries;

/* Provided by the strategy file. */
void lock_group(const int *seats, int n);   /* returns with all n locked */
void unlock_group(const int *seats, int n);
const char *lock_strategy_name(void);

#endif
