/* lockmap.c - seat map with one mutex per seat (group-reservation builds).
 *
 * Single-seat requests lock just that seat. A group request asks the linked
 * strategy to lock every seat in the group, checks that all are FREE, takes
 * them all, and unlocks. With per-seat locks, two groups that share seats but
 * list them in opposite order can deadlock (broken/deadlock); the fixed
 * strategies avoid that.
 *
 * The hold timer uses trylock and skips a seat that is busy right now (it
 * looks again on the next scan), so the timer thread can never become part of
 * a deadlock.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#include "lockmap.h"
#include "seatmap.h"

struct seat {
    pthread_mutex_t lock;
    atomic_int state;   /* written under lock; read without it for counts */
    int holder;         /* under lock */
    unsigned expires;   /* under lock */
};

static struct seat seats[MAX_SEATS];
static int nseats;
static unsigned hold_ms;
atomic_long group_lock_retries;

#ifdef WATCHDOG
/* lockdebug.c: wrappers that keep the wait-for graph, plus the watchdog. */
void lockdebug_lock(pthread_mutex_t *m, int seat);
int lockdebug_trylock(pthread_mutex_t *m, int seat);
void lockdebug_unlock(pthread_mutex_t *m, int seat);
void lockdebug_start(int nseats);
void seat_lock(int s) { lockdebug_lock(&seats[s].lock, s); }
int seat_trylock(int s) { return lockdebug_trylock(&seats[s].lock, s); }
void seat_unlock(int s) { lockdebug_unlock(&seats[s].lock, s); }
#else
void seat_lock(int s) { pthread_mutex_lock(&seats[s].lock); }
int seat_trylock(int s) { return pthread_mutex_trylock(&seats[s].lock); }
void seat_unlock(int s) { pthread_mutex_unlock(&seats[s].lock); }
#endif

int seatmap_init(int n, unsigned hold)
{
    if (n < 1 || n > MAX_SEATS)
        return -1;
    nseats = n;
    hold_ms = hold;
    for (int i = 0; i < n; i++) {
        if (pthread_mutex_init(&seats[i].lock, NULL) != 0)
            return -1;
        atomic_store(&seats[i].state, SEAT_FREE);
        seats[i].holder = 0;
    }
#ifdef WATCHDOG
    lockdebug_start(n);
#endif
    return 0;
}

int seatmap_size(void) { return nseats; }

enum seat_result seat_reserve(int s, int client, unsigned now)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_TAKEN;
    seat_lock(s);
    if (atomic_load(&seats[s].state) == SEAT_FREE) {
        seats[s].holder = client;
        seats[s].expires = now + hold_ms;
        atomic_store(&seats[s].state, SEAT_HELD);
        r = SEAT_OK;
    }
    seat_unlock(s);
    return r;
}

static enum seat_result change_my_hold(int s, int client, int to_state)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_NOT_HOLDER;
    seat_lock(s);
    if (atomic_load(&seats[s].state) == SEAT_HELD && seats[s].holder == client) {
        if (to_state == SEAT_FREE)
            seats[s].holder = 0;
        atomic_store(&seats[s].state, to_state);
        r = SEAT_OK;
    }
    seat_unlock(s);
    return r;
}

enum seat_result seat_confirm(int s, int client) { return change_my_hold(s, client, SEAT_SOLD); }
enum seat_result seat_cancel(int s, int client) { return change_my_hold(s, client, SEAT_FREE); }

enum seat_result seat_reserve_group(const int *g, int n, int client, unsigned now)
{
    enum seat_result r = SEAT_OK;
    lock_group(g, n);
    for (int i = 0; i < n; i++)
        if (atomic_load(&seats[g[i]].state) != SEAT_FREE) {
            r = SEAT_TAKEN;
            break;
        }
    if (r == SEAT_OK)
        for (int i = 0; i < n; i++) {
            seats[g[i]].holder = client;
            seats[g[i]].expires = now + hold_ms;
            atomic_store(&seats[g[i]].state, SEAT_HELD);
        }
    unlock_group(g, n);
    return r;
}

int seatmap_expire(unsigned now, void (*on_expire)(int))
{
    int n = 0;
    if (hold_ms == 0)
        return 0;
    for (int s = 0; s < nseats; s++) {
        if (atomic_load(&seats[s].state) != SEAT_HELD)
            continue;           /* cheap pre-check, re-checked under the lock */
        if (seat_trylock(s) != 0)
            continue;           /* busy: try again next scan */
        if (atomic_load(&seats[s].state) == SEAT_HELD &&
            hold_expired(seats[s].expires, now)) {
            seats[s].holder = 0;
            atomic_store(&seats[s].state, SEAT_FREE);
            on_expire(s);
            n++;
        }
        seat_unlock(s);
    }
    return n;
}

enum seat_result seat_get(int s, int *state, int *holder)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    seat_lock(s);
    *state = atomic_load(&seats[s].state);
    *holder = seats[s].holder;
    seat_unlock(s);
    return SEAT_OK;
}

void seatmap_reset(void)
{
    for (int i = 0; i < nseats; i++) {
        seat_lock(i);
        seats[i].holder = 0;
        atomic_store(&seats[i].state, SEAT_FREE);
        seat_unlock(i);
    }
    atomic_store(&group_lock_retries, 0);
}

/* Lock-free snapshot so STATUS still answers while some seats are stuck in
 * a deadlock. */
void seatmap_counts(int *nfree, int *nheld, int *nsold)
{
    int f = 0, h = 0, so = 0;
    for (int i = 0; i < nseats; i++) {
        int st = atomic_load(&seats[i].state);
        if (st == SEAT_FREE) f++;
        else if (st == SEAT_HELD) h++;
        else so++;
    }
    *nfree = f; *nheld = h; *nsold = so;
}

long seatmap_retries(void) { return atomic_load(&group_lock_retries); }

const char *seatmap_variant(void)
{
    static char name[96];
    snprintf(name, sizeof name, "per-seat mutex, groups: %s%s", lock_strategy_name(),
#ifdef WATCHDOG
             " + wait-for-graph watchdog"
#else
             ""
#endif
    );
    return name;
}
