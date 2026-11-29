/* FIXED (1): one mutex around the whole seat map.
 *
 * Same check-then-act as the broken version, but the check and the write
 * happen inside one critical section, so no other thread can see the seat
 * between them. Simple and obviously correct; the cost is that every request
 * for every seat waits on the same lock.
 *
 * The same single lock also makes group reservations and the hold timer
 * trivially safe (and is the "single global lock" comparison for the
 * deadlock extension): one lock can never be taken in two orders.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include "race_window.h"
#include "seatmap.h"

struct seat {
    int state;
    int holder;
    unsigned expires;
};

static struct seat seats[MAX_SEATS];
static int nseats;
static unsigned hold_ms;
static pthread_mutex_t map_lock = PTHREAD_MUTEX_INITIALIZER;

int seatmap_init(int n, unsigned hold)
{
    if (n < 1 || n > MAX_SEATS)
        return -1;
    nseats = n;
    hold_ms = hold;
    seatmap_reset();
    return 0;
}

int seatmap_size(void) { return nseats; }

enum seat_result seat_reserve(int s, int client, unsigned now)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_TAKEN;
    pthread_mutex_lock(&map_lock);
    if (seats[s].state == SEAT_FREE) {
        race_window(); /* still inside the lock: nobody else can look */
        seats[s].holder = client;
        seats[s].expires = now + hold_ms;
        seats[s].state = SEAT_HELD;
        r = SEAT_OK;
    }
    pthread_mutex_unlock(&map_lock);
    return r;
}

enum seat_result seat_confirm(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_NOT_HOLDER;
    pthread_mutex_lock(&map_lock);
    if (seats[s].state == SEAT_HELD && seats[s].holder == client) {
        seats[s].state = SEAT_SOLD;
        r = SEAT_OK;
    }
    pthread_mutex_unlock(&map_lock);
    return r;
}

enum seat_result seat_cancel(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_NOT_HOLDER;
    pthread_mutex_lock(&map_lock);
    if (seats[s].state == SEAT_HELD && seats[s].holder == client) {
        seats[s].holder = 0;
        seats[s].state = SEAT_FREE;
        r = SEAT_OK;
    }
    pthread_mutex_unlock(&map_lock);
    return r;
}

enum seat_result seat_reserve_group(const int *g, int n, int client, unsigned now)
{
    enum seat_result r = SEAT_OK;
    pthread_mutex_lock(&map_lock);
    for (int i = 0; i < n; i++) {
        if (seats[g[i]].state != SEAT_FREE) {
            r = SEAT_TAKEN;
            break;
        }
        if (i + 1 < n)
            race_window(); /* same spot as the per-seat-lock builds */
    }
    if (r == SEAT_OK) {
        for (int i = 0; i < n; i++) {
            seats[g[i]].holder = client;
            seats[g[i]].expires = now + hold_ms;
            seats[g[i]].state = SEAT_HELD;
        }
    }
    pthread_mutex_unlock(&map_lock);
    return r;
}

int seatmap_expire(unsigned now, void (*on_expire)(int))
{
    int n = 0;
    if (hold_ms == 0)
        return 0;
    pthread_mutex_lock(&map_lock);
    for (int s = 0; s < nseats; s++) {
        /* check-still-held and release in one critical section */
        if (seats[s].state == SEAT_HELD && hold_expired(seats[s].expires, now)) {
            seats[s].holder = 0;
            seats[s].state = SEAT_FREE;
            on_expire(s);
            n++;
        }
    }
    pthread_mutex_unlock(&map_lock);
    return n;
}

enum seat_result seat_get(int s, int *state, int *holder)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    pthread_mutex_lock(&map_lock);
    *state = seats[s].state;
    *holder = seats[s].holder;
    pthread_mutex_unlock(&map_lock);
    return SEAT_OK;
}

void seatmap_reset(void)
{
    pthread_mutex_lock(&map_lock);
    for (int i = 0; i < nseats; i++) {
        seats[i].state = SEAT_FREE;
        seats[i].holder = 0;
    }
    pthread_mutex_unlock(&map_lock);
}

void seatmap_counts(int *nfree, int *nheld, int *nsold)
{
    int f = 0, h = 0, so = 0;
    pthread_mutex_lock(&map_lock);
    for (int i = 0; i < nseats; i++) {
        if (seats[i].state == SEAT_FREE) f++;
        else if (seats[i].state == SEAT_HELD) h++;
        else so++;
    }
    pthread_mutex_unlock(&map_lock);
    *nfree = f; *nheld = h; *nsold = so;
}

long seatmap_retries(void) { return 0; }

const char *seatmap_variant(void) { return "fixed: global mutex"; }
