/* FIXED (1): one mutex around the whole seat map.
 *
 * Same check-then-act as the broken version, but the check and the write
 * happen inside one critical section, so no other thread can see the seat
 * between them. Simple and obviously correct; the cost is that every request
 * for every seat waits on the same lock.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include "race_window.h"
#include "seatmap.h"

struct seat {
    int state;
    int holder;
};

static struct seat seats[MAX_SEATS];
static int nseats;
static pthread_mutex_t map_lock = PTHREAD_MUTEX_INITIALIZER;

int seatmap_init(int n)
{
    if (n < 1 || n > MAX_SEATS)
        return -1;
    nseats = n;
    seatmap_reset();
    return 0;
}

int seatmap_size(void) { return nseats; }

enum seat_result seat_reserve(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    enum seat_result r = SEAT_TAKEN;
    pthread_mutex_lock(&map_lock);
    if (seats[s].state == SEAT_FREE) {
        race_window(); /* still inside the lock: nobody else can look */
        seats[s].holder = client;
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

const char *seatmap_variant(void) { return "fixed: global mutex"; }
