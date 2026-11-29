/* seatbench.c - seat map micro-benchmark, no network.
 *
 * T threads call the seat map directly: reserve a random seat, and if that
 * worked, cancel it again. A pthread_barrier_t starts all threads at once.
 * This isolates the cost of the synchronization itself (mutex vs. CAS), which
 * the network load test cannot show because a TCP round trip (~15-140 us) is
 * thousands of times longer than a lock or a CAS (~tens of ns).
 *
 * usage: seatbench-<map> threads seats ops_per_thread
 * prints: map threads seats ops seconds ops_per_s
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#include "seatmap.h"

static int nthreads, nseats;
static long nops;
static pthread_barrier_t go;

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec + ts.tv_nsec / 1e9;
}

static void *run(void *arg)
{
    int id = (int)(long)arg;
    unsigned seed = (unsigned)id * 2654435761u + 1;
    pthread_barrier_wait(&go);
    for (long i = 0; i < nops; i++) {
        int s = rand_r(&seed) % nseats;
        if (seat_reserve(s, id, 0) == SEAT_OK)
            seat_cancel(s, id);
    }
    pthread_barrier_wait(&go);
    return NULL;
}

int main(int argc, char **argv)
{
    if (argc != 4) {
        fprintf(stderr, "usage: %s threads seats ops_per_thread\n", argv[0]);
        return 2;
    }
    nthreads = atoi(argv[1]);
    nseats = atoi(argv[2]);
    nops = atol(argv[3]);
    if (nthreads < 1 || nthreads > 256 || seatmap_init(nseats, 0) < 0 || nops < 1)
        return 2;
    pthread_t tid[256];
    if (pthread_barrier_init(&go, NULL, (unsigned)nthreads + 1) != 0)
        return 2;
    for (int i = 0; i < nthreads; i++)
        if (pthread_create(&tid[i], NULL, run, (void *)(long)(i + 1)) != 0) {
            perror("pthread_create");
            return 2;
        }
    pthread_barrier_wait(&go);
    double t0 = now_s();
    pthread_barrier_wait(&go);
    double dt = now_s() - t0;
    for (int i = 0; i < nthreads; i++)
        pthread_join(tid[i], NULL);
    long total = nops * nthreads;
    printf("%s,%d,%d,%ld,%.4f,%.0f\n", seatmap_variant(), nthreads, nseats, total, dt,
           total / dt);
    pthread_barrier_destroy(&go);
    return 0;
}
