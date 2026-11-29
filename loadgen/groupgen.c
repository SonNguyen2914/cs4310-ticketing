/* groupgen.c - load generator for group-seat reservations (milestones 5-6).
 *
 * C client threads, each with its own connection. Every round, after a
 * pthread_barrier_t releases them together, each client sends K requests
 *     GROUP <client> s1 s2 ... sG
 * for G distinct random seats out of a small pool of N, so groups overlap a
 * lot. Even-numbered clients list their seats in increasing order and
 * odd-numbered clients in decreasing order (-O turns this off), which is what
 * lets per-seat locks taken "in request order" deadlock. A client that gets
 * OK GROUP cancels those seats again right away, so the pool stays contended.
 *
 * Every socket has a receive timeout (-w seconds, default 5). If the server
 * stops answering, the client reports which request is stuck and main prints
 * STUCK and exits with status 3 without shutting the server down, so it can
 * be inspected (gdb, top) while still deadlocked.
 *
 * Output: group requests per second, how many succeeded, the server's lock
 * retry count (trylock builds) and retries per group request, and the
 * server's oversell audit. Also, to explain why some fixes grant more groups
 * than others: the mean GROUP round-trip time for granted and refused
 * requests, and the mean time a granted group's seats stay held (from the
 * OK GROUP reply until the client's last CANCEL is answered).
 *
 * -b US makes a client sleep US microseconds after each TAKEN GROUP before
 * its next request (default 0: ask again at once).
 *
 * Exit: 0 = ok, 1 = oversell, 2 = error, 3 = stuck (no reply within -w s).
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "net.h"

#define MAX_CLIENTS 256
#define MAX_G 16

struct worker {
    int id, fd, failed;
    struct linebuf lb;
    pthread_t tid;
    unsigned seed;
    long sent, ok, taken;
    double lat_ok_us, lat_taken_us, hold_us;
    char pending[LINE_MAX_LEN]; /* last request sent, for STUCK reports */
};

static const char *host = "127.0.0.1";
static int port = 5555, nclients = 8, npool = 8, gsize = 4, nrounds = 50, per_round = 20;
static int same_order, timeout_s = 5;
static long taken_pause_us;
static struct worker workers[MAX_CLIENTS];
static pthread_barrier_t start_barrier, end_barrier;

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec + ts.tv_nsec / 1e9;
}

static void sleep_us(long us)
{
    struct timespec ts = { us / 1000000, (us % 1000000) * 1000 };
    nanosleep(&ts, NULL);
}

static int request(int fd, struct linebuf *lb, const char *req, char *reply, size_t sz)
{
    char line[LINE_MAX_LEN + 2];
    int n = snprintf(line, sizeof line, "%s\n", req);
    if (write_all(fd, line, (size_t)n) < 0 || read_line(lb, reply, sz) < 0)
        return -1;
    return 0;
}

/* G distinct random seats from the pool, sorted up (or down if desc). */
static void pick_group(unsigned *seed, int *g, int desc)
{
    int n = 0;
    while (n < gsize) {
        int s = rand_r(seed) % npool, dup = 0;
        for (int i = 0; i < n; i++)
            dup |= (g[i] == s);
        if (!dup)
            g[n++] = s;
    }
    for (int i = 1; i < n; i++) {
        int v = g[i], j = i;
        while (j > 0 && (desc ? g[j - 1] < v : g[j - 1] > v)) {
            g[j] = g[j - 1];
            j--;
        }
        g[j] = v;
    }
}

static void *worker_main(void *arg)
{
    struct worker *w = arg;
    char reply[LINE_MAX_LEN], req[32];
    int g[MAX_G];
    int desc = !same_order && (w->id % 2 == 1);

    for (int r = 0; r < nrounds; r++) {
        pthread_barrier_wait(&start_barrier);
        for (int k = 0; k < per_round && !w->failed; k++) {
            pick_group(&w->seed, g, desc);
            int len = snprintf(w->pending, sizeof w->pending, "GROUP %d", w->id);
            for (int i = 0; i < gsize; i++)
                len += snprintf(w->pending + len, sizeof w->pending - (size_t)len, " %d", g[i]);
            w->sent++;
            double t0 = now_s();
            if (request(w->fd, &w->lb, w->pending, reply, sizeof reply) < 0) {
                w->failed = 1;
                break;
            }
            double t1 = now_s();
            if (strncmp(reply, "OK GROUP", 8) != 0) {
                w->taken++;
                w->lat_taken_us += (t1 - t0) * 1e6;
                if (taken_pause_us > 0)
                    sleep_us(taken_pause_us);
                continue;
            }
            w->ok++;
            w->lat_ok_us += (t1 - t0) * 1e6;
            for (int i = 0; i < gsize; i++) {
                snprintf(req, sizeof req, "CANCEL %d %d", g[i], w->id);
                snprintf(w->pending, sizeof w->pending, "%s", req);
                if (request(w->fd, &w->lb, req, reply, sizeof reply) < 0) {
                    w->failed = 1;
                    break;
                }
            }
            w->hold_us += (now_s() - t1) * 1e6;
        }
        pthread_barrier_wait(&end_barrier);
    }
    return NULL;
}

static long stat_field(const char *reply, const char *key)
{
    const char *p = strstr(reply, key);
    return p ? atol(p + strlen(key)) : 0;
}

int main(int argc, char **argv)
{
    int opt;
    while ((opt = getopt(argc, argv, "h:p:c:n:g:r:k:w:b:O")) != -1) {
        switch (opt) {
        case 'h': host = optarg; break;
        case 'p': port = atoi(optarg); break;
        case 'c': nclients = atoi(optarg); break;
        case 'n': npool = atoi(optarg); break;
        case 'g': gsize = atoi(optarg); break;
        case 'r': nrounds = atoi(optarg); break;
        case 'k': per_round = atoi(optarg); break;
        case 'w': timeout_s = atoi(optarg); break;
        case 'b': taken_pause_us = atol(optarg); break;
        case 'O': same_order = 1; break;
        default:
            fprintf(stderr,
                    "usage: %s [-h host] [-p port] [-c clients] [-n pool_seats] [-g group]\n"
                    "          [-r rounds] [-k groups_per_round] [-w timeout_s] [-b us] [-O]\n"
                    "  -O  every client lists its seats in increasing order\n"
                    "  -b  sleep this many microseconds after each TAKEN GROUP\n", argv[0]);
            return 2;
        }
    }
    if (nclients < 1 || nclients > MAX_CLIENTS || gsize < 2 || gsize > MAX_G ||
        npool < gsize || nrounds < 1 || per_round < 1)
        return 2;

    int admin = connect_to(host, port);
    if (admin < 0)
        return 2;
    set_recv_timeout(admin, timeout_s);
    struct linebuf alb;
    linebuf_init(&alb, admin);
    char reply[LINE_MAX_LEN];

    for (int i = 0; i < nclients; i++) {
        struct worker *w = &workers[i];
        w->id = i + 1;
        w->seed = (unsigned)(i * 104729 + 7);
        w->fd = connect_to(host, port);
        if (w->fd < 0)
            return 2;
        set_recv_timeout(w->fd, timeout_s);
        linebuf_init(&w->lb, w->fd);
    }
    if (pthread_barrier_init(&start_barrier, NULL, (unsigned)nclients + 1) != 0 ||
        pthread_barrier_init(&end_barrier, NULL, (unsigned)nclients + 1) != 0)
        return 2;
    for (int i = 0; i < nclients; i++)
        if (pthread_create(&workers[i].tid, NULL, worker_main, &workers[i]) != 0) {
            fprintf(stderr, "pthread_create failed\n");
            exit(2);
        }

    double busy = 0;
    long retries = 0, double_grants = 0;
    for (int r = 0; r < nrounds; r++) {
        if (request(admin, &alb, "RESET", reply, sizeof reply) < 0) {
            fprintf(stderr, "admin RESET got no reply\n");
            exit(3);
        }
        double t0 = now_s();
        pthread_barrier_wait(&start_barrier);
        pthread_barrier_wait(&end_barrier);
        double dt = now_s() - t0;
        busy += dt;

        int stuck = 0;
        for (int i = 0; i < nclients; i++)
            stuck += workers[i].failed;
        if (request(admin, &alb, "STATUS", reply, sizeof reply) < 0) {
            fprintf(stderr, "admin STATUS got no reply\n");
            exit(3);
        }
        retries += stat_field(reply, "retries=");
        double_grants += stat_field(reply, "double_grants=");
        if (stuck) {
            printf("STUCK in round %d: %d of %d clients got no reply within %d s\n", r, stuck,
                   nclients, timeout_s);
            int shown = 0;
            for (int i = 0; i < nclients && shown < 8; i++)
                if (workers[i].failed) {
                    printf("    client %d waiting on: %s\n", workers[i].id, workers[i].pending);
                    shown++;
                }
            printf("server STATUS: %s\n", reply);
            printf("RESULT: STUCK (server stopped answering; deadlock or livelock)\n");
            fflush(stdout);
            exit(3); /* leave the server as it is so it can be inspected */
        }
    }
    for (int i = 0; i < nclients; i++)
        pthread_join(workers[i].tid, NULL);

    long sent = 0, ok = 0, taken = 0;
    double lat_ok = 0, lat_taken = 0, hold = 0;
    for (int i = 0; i < nclients; i++) {
        sent += workers[i].sent;
        ok += workers[i].ok;
        taken += workers[i].taken;
        lat_ok += workers[i].lat_ok_us;
        lat_taken += workers[i].lat_taken_us;
        hold += workers[i].hold_us;
        close(workers[i].fd);
    }
    printf("clients=%d pool=%d group=%d rounds=%d order=%s\n", nclients, npool, gsize, nrounds,
           same_order ? "all increasing" : "even up, odd down");
    printf("group_requests=%ld groups_ok=%ld lock_retries=%ld retries_per_group=%.2f "
           "double_grants=%ld\n", sent, ok, retries, sent ? (double)retries / sent : 0.0,
           double_grants);
    printf("time=%.3f s group_requests_per_s=%.0f groups_ok_per_s=%.0f\n", busy, sent / busy,
           ok / busy);
    printf("mean_ok_latency_us=%.1f mean_taken_latency_us=%.1f mean_hold_us=%.1f "
           "taken_per_grant=%.2f taken_pause_us=%ld\n", ok ? lat_ok / ok : 0.0,
           taken ? lat_taken / taken : 0.0, ok ? hold / ok : 0.0, ok ? (double)taken / ok : 0.0,
           taken_pause_us);
    printf("RESULT: %s\n", double_grants ? "OVERSELL" : "ok");
    request(admin, &alb, "QUIT", reply, sizeof reply);
    close(admin);
    pthread_barrier_destroy(&start_barrier);
    pthread_barrier_destroy(&end_barrier);
    return double_grants ? 1 : 0;
}
