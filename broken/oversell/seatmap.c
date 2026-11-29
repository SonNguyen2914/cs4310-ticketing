/* BROKEN: unprotected seat map.
 *
 * seat_reserve() checks the state and then writes it as two separate steps.
 * Two server threads can both see FREE before either writes HELD, so both
 * clients are told they hold the same seat (an oversell). This is a data
 * race on plain ints, which C11 calls undefined behaviour; it is kept here on
 * purpose as the "broken build" for the oversell bug.
 */
#define _POSIX_C_SOURCE 200809L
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
    if (seats[s].state != SEAT_FREE)  /* check ...                     */
        return SEAT_TAKEN;
    /* <-- another thread can run the same check right here */
    race_window();
    seats[s].holder = client;         /* ... then act (not atomic)     */
    seats[s].expires = now + hold_ms;
    seats[s].state = SEAT_HELD;
    return SEAT_OK;
}

enum seat_result seat_confirm(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    if (seats[s].state != SEAT_HELD || seats[s].holder != client)
        return SEAT_NOT_HOLDER;
    seats[s].state = SEAT_SOLD;
    return SEAT_OK;
}

enum seat_result seat_cancel(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    if (seats[s].state != SEAT_HELD || seats[s].holder != client)
        return SEAT_NOT_HOLDER;
    seats[s].holder = 0;
    seats[s].state = SEAT_FREE;
    return SEAT_OK;
}

enum seat_result seat_reserve_group(const int *g, int n, int client, unsigned now)
{
    for (int i = 0; i < n; i++)       /* check all ...  */
        if (seats[g[i]].state != SEAT_FREE)
            return SEAT_TAKEN;
    race_window();
    for (int i = 0; i < n; i++) {     /* ... then take all (not atomic) */
        seats[g[i]].holder = client;
        seats[g[i]].expires = now + hold_ms;
        seats[g[i]].state = SEAT_HELD;
    }
    return SEAT_OK;
}

int seatmap_expire(unsigned now, void (*on_expire)(int))
{
    int n = 0;
    if (hold_ms == 0)
        return 0;
    for (int s = 0; s < nseats; s++) {
        if (seats[s].state == SEAT_HELD && hold_expired(seats[s].expires, now)) {
            seats[s].holder = 0;
            seats[s].state = SEAT_FREE;
            on_expire(s);
            n++;
        }
    }
    return n;
}

enum seat_result seat_get(int s, int *state, int *holder)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    *state = seats[s].state;
    *holder = seats[s].holder;
    return SEAT_OK;
}

void seatmap_reset(void)
{
    for (int i = 0; i < nseats; i++) {
        seats[i].state = SEAT_FREE;
        seats[i].holder = 0;
    }
}

void seatmap_counts(int *nfree, int *nheld, int *nsold)
{
    int f = 0, h = 0, so = 0;
    for (int i = 0; i < nseats; i++) {
        if (seats[i].state == SEAT_FREE) f++;
        else if (seats[i].state == SEAT_HELD) h++;
        else so++;
    }
    *nfree = f; *nheld = h; *nsold = so;
}

long seatmap_retries(void) { return 0; }

const char *seatmap_variant(void) { return "broken (unprotected)"; }
