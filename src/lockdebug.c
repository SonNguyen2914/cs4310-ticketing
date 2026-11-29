/* lockdebug.c - wait-for graph and deadlock watchdog (milestone 7).
 *
 * Built only into bin/server-watchdog (-DWATCHDOG). lockmap.c routes every
 * seat lock/unlock through the wrappers below, which keep two tables:
 *
 *   owner[seat]    which thread holds that seat's mutex (-1 = nobody)
 *   waiting[slot]  which seat a thread is blocked on   (-1 = not waiting)
 *
 * Together these are the wait-for graph: thread T -> seat waiting[T] ->
 * thread owner[seat]. A watchdog thread wakes every 500 ms, follows those
 * edges from every waiting thread, and if it gets back to where it started
 * the threads on that path are deadlocked. It prints the threads (with their
 * Linux LWP ids, the same numbers gdb shows) and the seats involved.
 *
 * The tables are read without locks, so one scan can see a half-updated
 * graph. A real deadlock does not change, so a cycle is only reported after
 * it is seen in two scans in a row. The watchdog never touches the seat
 * mutexes itself, so it cannot get stuck in the deadlock it is looking for.
 */
#define _GNU_SOURCE
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include "seatmap.h"

#define MAX_SLOTS 1024
#define MAX_CYCLE 64

static atomic_int owner[MAX_SEATS];
static atomic_int waiting[MAX_SLOTS];
static atomic_int lwp[MAX_SLOTS];
static atomic_int next_slot;
static _Thread_local int my_slot = -1;
static int nseats_dbg;

static int slot(void)
{
    if (my_slot < 0) {
        int s = atomic_fetch_add(&next_slot, 1);
        if (s >= MAX_SLOTS) {
            fprintf(stderr, "lockdebug: more than %d threads, not tracking\n", MAX_SLOTS);
            s = MAX_SLOTS - 1; /* share the last slot; graph may be imprecise */
        }
        atomic_store(&waiting[s], -1);
        atomic_store(&lwp[s], (int)syscall(SYS_gettid));
        my_slot = s;
    }
    return my_slot;
}

void lockdebug_lock(pthread_mutex_t *m, int seat)
{
    int me = slot();
    atomic_store(&waiting[me], seat);
    pthread_mutex_lock(m);
    atomic_store(&waiting[me], -1);
    atomic_store(&owner[seat], me);
}

int lockdebug_trylock(pthread_mutex_t *m, int seat)
{
    int rc = pthread_mutex_trylock(m);
    if (rc == 0)
        atomic_store(&owner[seat], slot());
    return rc;
}

void lockdebug_unlock(pthread_mutex_t *m, int seat)
{
    atomic_store(&owner[seat], -1);
    pthread_mutex_unlock(m);
}

/* Follow wait-for edges from thread `start`. If they lead back to `start`,
 * fill cyc_slots/cyc_seats (thread i waits for seat cyc_seats[i]) and return
 * the cycle length; otherwise 0. */
static int find_cycle(int start, int *cyc_slots, int *cyc_seats)
{
    int cur = start, len = 0;
    while (len < MAX_CYCLE) {
        int seat = atomic_load(&waiting[cur]);
        if (seat < 0)
            return 0;
        int o = atomic_load(&owner[seat]);
        if (o < 0)
            return 0;
        cyc_slots[len] = cur;
        cyc_seats[len] = seat;
        len++;
        if (o == start)
            return len;
        cur = o;
    }
    return 0;
}

static void *watchdog(void *arg)
{
    (void)arg;
    long last_sig = -1, reported_sig = -1;
    for (;;) {
        struct timespec ts = { 0, 500 * 1000000L };
        nanosleep(&ts, NULL);

        int nslots = atomic_load(&next_slot);
        if (nslots > MAX_SLOTS)
            nslots = MAX_SLOTS;
        long sig = -1;
        int cs[MAX_CYCLE], cseat[MAX_CYCLE], len = 0;
        for (int t = 0; t < nslots && sig < 0; t++) {
            len = find_cycle(t, cs, cseat);
            if (len == 0)
                continue;
            int smallest = 1; /* report each cycle once: from its lowest slot */
            for (int i = 1; i < len; i++)
                if (cs[i] < t)
                    smallest = 0;
            if (!smallest)
                continue;
            sig = 0;
            for (int i = 0; i < len; i++)
                sig = sig * 31 + cs[i] * (long)nseats_dbg + cseat[i];
        }
        if (sig >= 0 && sig == last_sig && sig != reported_sig) {
            fprintf(stderr, "WATCHDOG: deadlock, %d threads in a cycle:\n", len);
            for (int i = 0; i < len; i++) {
                int held = cseat[(i + len - 1) % len]; /* what the previous one waits for */
                fprintf(stderr, "  thread LWP %d holds seat %d, waits for seat %d (held by LWP %d)\n",
                        atomic_load(&lwp[cs[i]]), held, cseat[i],
                        atomic_load(&lwp[cs[(i + 1) % len]]));
            }
            fflush(stderr);
            reported_sig = sig;
        }
        last_sig = sig;
    }
    return NULL;
}

void lockdebug_start(int nseats)
{
    nseats_dbg = nseats;
    for (int i = 0; i < MAX_SEATS; i++)
        atomic_store(&owner[i], -1);
    for (int i = 0; i < MAX_SLOTS; i++)
        atomic_store(&waiting[i], -1);
    pthread_t tid;
    if (pthread_create(&tid, NULL, watchdog, NULL) != 0) {
        perror("watchdog pthread_create");
        return;
    }
    pthread_detach(tid);
}
