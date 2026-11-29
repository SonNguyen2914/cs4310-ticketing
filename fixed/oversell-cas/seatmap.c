/* FIXED (2): per-seat compare-and-swap, no locks.
 *
 * Each seat is one 64-bit atomic word holding everything about it:
 *
 *     word = (expires << 32) | (holder << 2) | state      (FREE seat = 0)
 *
 * Reserve is a single atomic_compare_exchange_strong from 0 (FREE) to
 * HELD-by-client-until-expires. If two threads race, the hardware lets exactly
 * one exchange succeed; the other sees the new value and reports TAKEN.
 * Because holder and expiry live in the same word, there is no moment where
 * the seat is HELD but the holder or deadline is not written yet.
 *
 * Confirm and cancel are one CAS each, from the exact word "HELD by me" to
 * SOLD / FREE. The hold timer (milestone 4) releases an expired hold with a
 * CAS from that same exact word to FREE. Timer and client both try to change
 * the same word from the same expected value, so exactly one of them wins:
 * either the client confirms (and the timer's CAS fails) or the timer frees
 * the seat (and the client's CONFIRM gets NOTHOLDER). Check-still-held and
 * release are one atomic step.
 *
 * No loop retries a CAS: a failed exchange is a real answer (somebody else
 * changed the seat), so there is no busy-waiting here.
 *
 * broken/holdtimer/seatmap.c #includes this file with BROKEN_HOLD_TIMER
 * defined, which swaps the timer's CAS for a separate load and store.
 */
#define _POSIX_C_SOURCE 200809L
#include <stdatomic.h>
#include <stdint.h>
#include "race_window.h"
#include "seatmap.h"

#define WORD(exp, holder, state) \
    (((uint64_t)(exp) << 32) | ((uint64_t)(holder) << 2) | (uint64_t)(state))
#define STATE_OF(w) ((int)((w) & 3u))
#define HOLDER_OF(w) ((int)(((w) >> 2) & 0x3fffffffu))
#define EXPIRES_OF(w) ((unsigned)((w) >> 32))
#define FREE_WORD ((uint64_t)0)

static _Atomic uint64_t seats[MAX_SEATS];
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
    /* Cheap early-out; it may be stale, which is fine because the CAS below
     * re-checks atomically. */
    if (atomic_load(&seats[s]) != FREE_WORD)
        return SEAT_TAKEN;
    race_window();
    uint64_t expected = FREE_WORD;
    if (atomic_compare_exchange_strong(&seats[s], &expected,
                                       WORD(now + hold_ms, client, SEAT_HELD)))
        return SEAT_OK;
    return SEAT_TAKEN;
}

/* HELD(client) -> new_word, as one CAS. */
static enum seat_result change_my_hold(int s, int client, int to_state)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    uint64_t w = atomic_load(&seats[s]);
    if (STATE_OF(w) != SEAT_HELD || HOLDER_OF(w) != client)
        return SEAT_NOT_HOLDER;
    uint64_t to = (to_state == SEAT_FREE) ? FREE_WORD : WORD(0, client, SEAT_SOLD);
    /* Fails only if the word changed since the load: the timer released the
     * hold (the only other writer of a seat this client holds). */
    if (atomic_compare_exchange_strong(&seats[s], &w, to))
        return SEAT_OK;
    return SEAT_NOT_HOLDER;
}

enum seat_result seat_confirm(int s, int client)
{
    return change_my_hold(s, client, SEAT_SOLD);
}

enum seat_result seat_cancel(int s, int client)
{
    return change_my_hold(s, client, SEAT_FREE);
}

/* Claim seats one CAS at a time; if one is taken, give back the ones already
 * claimed. Never blocks, so it cannot deadlock. Another client may briefly
 * see part of the group held before the roll-back. */
enum seat_result seat_reserve_group(const int *g, int n, int client, unsigned now)
{
    uint64_t mine = WORD(now + hold_ms, client, SEAT_HELD);
    for (int i = 0; i < n; i++) {
        uint64_t expected = FREE_WORD;
        if (!atomic_compare_exchange_strong(&seats[g[i]], &expected, mine)) {
            for (int j = 0; j < i; j++) {
                uint64_t back = mine;
                atomic_compare_exchange_strong(&seats[g[j]], &back, FREE_WORD);
            }
            return SEAT_TAKEN;
        }
        if (i + 1 < n)
            race_window();
    }
    return SEAT_OK;
}

int seatmap_expire(unsigned now, void (*on_expire)(int))
{
    int n = 0;
    if (hold_ms == 0)
        return 0;
    for (int s = 0; s < nseats; s++) {
        uint64_t w = atomic_load(&seats[s]);
        if (STATE_OF(w) != SEAT_HELD || !hold_expired(EXPIRES_OF(w), now))
            continue;
        race_window(); /* a CONFIRM can arrive right here */
#ifdef BROKEN_HOLD_TIMER
        /* BROKEN: "still held?" was the load above; the release is a
         * separate store. If the client confirmed in between, the store
         * wipes out SOLD and the seat goes back on sale. */
        atomic_store(&seats[s], FREE_WORD);
#else
        /* FIXED: release only if the word is still exactly the expired hold
         * we looked at. If the client confirmed first, this CAS fails. */
        if (!atomic_compare_exchange_strong(&seats[s], &w, FREE_WORD))
            continue;
#endif
        on_expire(s);
        n++;
    }
    return n;
}

enum seat_result seat_get(int s, int *state, int *holder)
{
    if (s < 0 || s >= nseats)
        return SEAT_BAD;
    uint64_t w = atomic_load(&seats[s]);
    *state = STATE_OF(w);
    *holder = HOLDER_OF(w);
    return SEAT_OK;
}

void seatmap_reset(void)
{
    for (int i = 0; i < nseats; i++)
        atomic_store(&seats[i], FREE_WORD);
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

long seatmap_retries(void) { return 0; }

#ifdef BROKEN_HOLD_TIMER
const char *seatmap_variant(void) { return "broken hold timer (load, then store)"; }
#else
const char *seatmap_variant(void) { return "fixed: per-seat CAS"; }
#endif
