/* seatmap.h - interface every seat map variant implements.
 *
 * The server links against exactly one implementation:
 *   broken/oversell/seatmap.c        unprotected check-then-act (oversells)
 *   fixed/oversell-mutex/seatmap.c   one mutex around the whole map
 *   fixed/oversell-cas/seatmap.c     per-seat compare-and-swap FREE -> HELD
 */
#ifndef SEATMAP_H
#define SEATMAP_H

#define MAX_SEATS 4096
#define MAX_CLIENT_ID ((1 << 28) - 1)

enum seat_state { SEAT_FREE = 0, SEAT_HELD = 1, SEAT_SOLD = 2 };

enum seat_result {
    SEAT_OK = 0,
    SEAT_TAKEN,      /* reserve: seat is not free */
    SEAT_NOT_HOLDER, /* confirm/cancel: caller does not hold the seat */
    SEAT_BAD         /* seat number out of range */
};

/* Set up nseats free seats. Called once before any thread starts. */
int seatmap_init(int nseats);
int seatmap_size(void);

enum seat_result seat_reserve(int seat, int client); /* FREE -> HELD */
enum seat_result seat_confirm(int seat, int client); /* HELD(client) -> SOLD */
enum seat_result seat_cancel(int seat, int client);  /* HELD(client) -> FREE */

/* Admin: set every seat back to FREE. Only call when no request is in flight
 * (the load generator does this between rounds, behind a barrier). */
void seatmap_reset(void);

/* Snapshot of how many seats are in each state. */
void seatmap_counts(int *nfree, int *nheld, int *nsold);

/* Name of the linked variant, printed by the server at start-up. */
const char *seatmap_variant(void);

#endif
