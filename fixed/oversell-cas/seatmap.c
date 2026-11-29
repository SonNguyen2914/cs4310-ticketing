/* FIXED (2): per-seat compare-and-swap, no locks.
 *
 * Each seat is one atomic word holding both the state and the holder:
 *
 *     word = (holder << 2) | state
 *
 * Reserve is a single atomic_compare_exchange_strong from FREE (word 0) to
 * (client << 2) | HELD. If two threads race, the hardware lets exactly one
 * exchange succeed; the other sees the new value and reports TAKEN. Because
 * the holder is in the same word, there is no moment where the seat is HELD
 * but the holder is not written yet.
 *
 * Confirm and cancel are also one CAS each, from "HELD by me" to SOLD/FREE.
 * The later hold-timer milestone reuses this: the timer expires a hold with
 * the same CAS, so timer and client cannot both win.
 *
 * No loop retries the CAS: a failed exchange is a real answer (somebody else
 * changed the seat), so there is no busy-waiting here.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdatomic.h>
#include "race_window.h"
#include "seatmap.h"

#define WORD(holder, state) (((unsigned)(holder) << 2) | (unsigned)(state))
#define STATE_OF(w) ((int)((w) & 3u))

static _Atomic unsigned seats[MAX_SEATS];
static int nseats;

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
    /* Cheap early-out; it may be stale, which is fine because the CAS below
     * re-checks atomically. */
    if (atomic_load(&seats[s]) != WORD(0, SEAT_FREE))
        return SEAT_TAKEN;
    race_window();
    unsigned expected = WORD(0, SEAT_FREE);
    if (atomic_compare_exchange_strong(&seats[s], &expected,
                                       WORD(client, SEAT_HELD)))
        return SEAT_OK;
    return SEAT_TAKEN;
}

enum seat_result seat_confirm(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    unsigned expected = WORD(client, SEAT_HELD);
    if (atomic_compare_exchange_strong(&seats[s], &expected,
                                       WORD(client, SEAT_SOLD)))
        return SEAT_OK;
    return SEAT_NOT_HOLDER;
}

enum seat_result seat_cancel(int s, int client)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    unsigned expected = WORD(client, SEAT_HELD);
    if (atomic_compare_exchange_strong(&seats[s], &expected,
                                       WORD(0, SEAT_FREE)))
        return SEAT_OK;
    return SEAT_NOT_HOLDER;
}

void seatmap_reset(void)
{
    for (int i = 0; i < nseats; i++)
        atomic_store(&seats[i], WORD(0, SEAT_FREE));
}

void seatmap_counts(int *nfree, int *nheld, int *nsold)
{
    int f = 0, h = 0, so = 0;
    for (int i = 0; i < nseats; i++) {
        int st = STATE_OF(atomic_load(&seats[i]));
        if (st == SEAT_FREE) f++;
        else if (st == SEAT_HELD) h++;
        else so++;
    }
    *nfree = f; *nheld = h; *nsold = so;
}

const char *seatmap_variant(void) { return "fixed: per-seat CAS"; }
