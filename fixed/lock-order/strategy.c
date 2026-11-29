/* FIXED: always lock a group's seats in increasing seat number, no matter
 * what order the client listed them.
 *
 * Every thread acquires locks in the same global order, so there can be no
 * cycle in the wait-for graph (a thread holding seat i only ever waits for a
 * seat j > i). This breaks the circular-wait condition. Threads still block
 * (no spinning), they just can never block on each other in a circle.
 */
#define _POSIX_C_SOURCE 200809L
#include "lockmap.h"
#include "race_window.h"
#include "seatmap.h"

static void sorted_copy(const int *g, int n, int *out)
{
    for (int i = 0; i < n; i++) {   /* insertion sort; n <= MAX_GROUP */
        int v = g[i], j = i;
        while (j > 0 && out[j - 1] > v) {
            out[j] = out[j - 1];
            j--;
        }
        out[j] = v;
    }
}

void lock_group(const int *g, int n)
{
    int order[MAX_GROUP];
    sorted_copy(g, n, order);
    for (int i = 0; i < n; i++) {
        seat_lock(order[i]);
        if (i + 1 < n)
            race_window();
    }
}

void unlock_group(const int *g, int n)
{
    for (int i = 0; i < n; i++)
        seat_unlock(g[i]);
}

const char *lock_strategy_name(void) { return "global seat-number order"; }
