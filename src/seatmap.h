/* seatmap.h - interface every seat map variant implements.
 *
 * The server links against exactly one implementation:
 *   broken/oversell/seatmap.c        unprotected check-then-act (oversells)
 *   fixed/oversell-mutex/seatmap.c   one mutex around the whole map
 *   fixed/oversell-cas/seatmap.c     per-seat compare-and-swap
 *   broken/holdtimer/seatmap.c       CAS map whose hold timer checks and
 *                                    releases in two steps (sold seat resold)
 *   src/lockmap.c + a strategy       per-seat mutexes for group reservations
 *                                    (deadlock / livelock / fixes)
 *
 * Times are milliseconds since server start, as an unsigned 32-bit value
 * (wraps after ~49 days; comparisons use signed differences).
 */
#ifndef SEATMAP_H
#define SEATMAP_H

#define MAX_SEATS 32768
#define MAX_CLIENT_ID ((1 << 28) - 1)
#define MAX_GROUP 16

enum seat_state { SEAT_FREE = 0, SEAT_HELD = 1, SEAT_SOLD = 2 };

enum seat_result {
    SEAT_OK = 0,
    SEAT_TAKEN,      /* reserve: a seat is not free */
    SEAT_NOT_HOLDER, /* confirm/cancel: caller does not hold the seat */
    SEAT_BAD         /* seat number out of range */
};

/* Set up nseats free seats and the hold time. Called once before any
 * thread starts. hold_ms = 0 means holds never expire. */
int seatmap_init(int nseats, unsigned hold_ms);
int seatmap_size(void);

/* FREE -> HELD(client), hold expires at now_ms + hold_ms */
enum seat_result seat_reserve(int seat, int client, unsigned now_ms);
/* HELD(client) -> SOLD */
enum seat_result seat_confirm(int seat, int client);
/* HELD(client) -> FREE */
enum seat_result seat_cancel(int seat, int client);

/* All-or-nothing: hold every seat in seats[0..n-1] for client, or none.
 * Seats are distinct and in range (the server checks). */
enum seat_result seat_reserve_group(const int *seats, int n, int client,
                                    unsigned now_ms);

/* Hold timer: put every HELD seat whose hold has run out back to FREE.
 * Calls on_expire(seat) for each seat it released. Returns the count. */
int seatmap_expire(unsigned now_ms, void (*on_expire)(int seat));

/* Current state and holder of one seat. */
enum seat_result seat_get(int seat, int *state, int *holder);

/* Admin: set every seat back to FREE. Only call when no request is in
 * flight (the load generators do this between rounds, behind a barrier). */
void seatmap_reset(void);

/* Snapshot of how many seats are in each state. */
void seatmap_counts(int *nfree, int *nheld, int *nsold);

/* Group-lock retries so far (trylock strategies; 0 for the others). */
long seatmap_retries(void);

/* Name of the linked variant, printed by the server at start-up. */
const char *seatmap_variant(void);

/* Helper shared by all variants: has a hold that expires at `expires`
 * run out at time `now`? */
static inline int hold_expired(unsigned expires, unsigned now)
{
    return (int)(now - expires) >= 0;
}

#endif
