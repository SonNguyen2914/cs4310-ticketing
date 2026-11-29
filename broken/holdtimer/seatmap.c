/* BROKEN: hold timer race (milestone 4).
 *
 * Exactly the CAS seat map from fixed/oversell-cas/seatmap.c, except that the
 * hold timer checks "still held and expired?" with one atomic load and then
 * releases the seat with a separate atomic store. Each step is atomic on its
 * own, but the pair is not: if the client's CONFIRM lands between them, the
 * seat is SOLD to that client and the timer's store puts it straight back on
 * sale, so a second buyer can reserve and confirm it too.
 *
 * See seatmap_expire() in fixed/oversell-cas/seatmap.c for the two versions
 * side by side (#ifdef BROKEN_HOLD_TIMER).
 */
#define BROKEN_HOLD_TIMER 1
#include "../../fixed/oversell-cas/seatmap.c"
