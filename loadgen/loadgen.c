/* loadgen.c - many clients hitting the same seats at the same moment.
 *
 * Each of C client threads opens its own connection to the server. Every
 * round:
 *   1. main sends RESET on its admin connection (all seats FREE),
 *   2. all C threads and main wait on a pthread_barrier_t ("start"), so every
 *      client is released at the same instant,
 *   3. each client sends RESERVE 0..N-1 in the same order (all clients fight
 *      over the same seats), then CONFIRMs every seat it was told it holds,
 *   4. everyone waits on a second barrier ("end"); main then checks the
 *      replies: a seat for which more than one client got "OK HELD" has been
 *      oversold.
 *
 * Output: a summary line per run, the first few oversells as transcripts
 * (which clients were told they hold the same seat), and the server's own
 * audit counter (double_grants from STATUS). With -t FILE every request and
 * reply is written to FILE.
 *
 * Exit status: 0 = no oversell, 1 = oversell seen, 2 = usage/connection error.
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
#define MAX_SEATS_LG 8192
#define MAX_EXAMPLES 5

enum reply_kind { R_NONE = 0, R_HELD, R_TAKEN, R_OTHER };
enum confirm_kind { C_NONE = 0, C_SOLD, C_NOTHOLDER, C_OTHER };

struct worker {
    int id;            /* client id sent to the server (1..C) */
    int fd;
    struct linebuf lb;
    pthread_t tid;
    unsigned char *reserve;  /* per seat, this round */
    unsigned char *confirm;  /* per seat, this round */
    double lat_sum_us;       /* RESERVE round-trip latency, all rounds */
    long lat_n;
    float *lat_us;           /* every RESERVE latency, for the percentiles */
    int failed;
};

static const char *host = "127.0.0.1";
static int port = 5555, nclients = 8, nseats = 8, nrounds = 200, no_confirm;
static struct worker workers[MAX_CLIENTS];
static pthread_barrier_t start_barrier, end_barrier;
static FILE *transcript;
static pthread_mutex_t transcript_lock = PTHREAD_MUTEX_INITIALIZER;
static int current_round;

static int cmp_float(const void *a, const void *b)
{
    float x = *(const float *)a, y = *(const float *)b;
    return (x > y) - (x < y);
}

static double now_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}

static int request(struct worker *w, const char *req, char *reply, size_t sz)
{
    char line[LINE_MAX_LEN];
    int n = snprintf(line, sizeof line, "%s\n", req);
    if (write_all(w->fd, line, (size_t)n) < 0 || read_line(&w->lb, reply, sz) < 0)
        return -1;
    if (transcript) {
        pthread_mutex_lock(&transcript_lock);
        fprintf(transcript, "round %d client %d: %s -> %s\n", current_round, w->id,
                req, reply);
        pthread_mutex_unlock(&transcript_lock);
    }
    return 0;
}

static void *worker_main(void *arg)
{
    struct worker *w = arg;
    char req[64], reply[LINE_MAX_LEN];

    for (int r = 0; r < nrounds; r++) {
        pthread_barrier_wait(&start_barrier);
        if (!w->failed) {
            memset(w->reserve, R_NONE, (size_t)nseats);
            memset(w->confirm, C_NONE, (size_t)nseats);
            for (int s = 0; s < nseats; s++) {
                snprintf(req, sizeof req, "RESERVE %d %d", s, w->id);
                double t0 = now_us();
                if (request(w, req, reply, sizeof reply) < 0) {
                    w->failed = 1;
                    break;
                }
                double d = now_us() - t0;
                w->lat_sum_us += d;
                w->lat_us[w->lat_n++] = (float)d;
                if (strncmp(reply, "OK HELD", 7) == 0) w->reserve[s] = R_HELD;
                else if (strncmp(reply, "TAKEN", 5) == 0) w->reserve[s] = R_TAKEN;
                else w->reserve[s] = R_OTHER;
            }
            for (int s = 0; s < nseats && !w->failed && !no_confirm; s++) {
                if (w->reserve[s] != R_HELD)
                    continue;
                snprintf(req, sizeof req, "CONFIRM %d %d", s, w->id);
                if (request(w, req, reply, sizeof reply) < 0) {
                    w->failed = 1;
                    break;
                }
                if (strncmp(reply, "OK SOLD", 7) == 0) w->confirm[s] = C_SOLD;
                else if (strncmp(reply, "NOTHOLDER", 9) == 0) w->confirm[s] = C_NOTHOLDER;
                else w->confirm[s] = C_OTHER;
            }
        }
        pthread_barrier_wait(&end_barrier);
    }
    return NULL;
}

static const char *confirm_name(int c)
{
    switch (c) {
    case C_SOLD: return "OK SOLD";
    case C_NOTHOLDER: return "NOTHOLDER";
    case C_NONE: return "(not sent)";
    default: return "?";
    }
}

static void usage(const char *prog)
{
    fprintf(stderr,
            "usage: %s [-h host] [-p port] [-c clients] [-n seats] [-r rounds]\n"
            "          [-t transcript_file] [-N]\n"
            "  -N  skip the CONFIRM phase (reserve only)\n", prog);
    exit(2);
}

int main(int argc, char **argv)
{
    const char *tpath = NULL;
    int opt;
    while ((opt = getopt(argc, argv, "h:p:c:n:r:t:N")) != -1) {
        switch (opt) {
        case 'h': host = optarg; break;
        case 'p': port = atoi(optarg); break;
        case 'c': nclients = atoi(optarg); break;
        case 'n': nseats = atoi(optarg); break;
        case 'r': nrounds = atoi(optarg); break;
        case 't': tpath = optarg; break;
        case 'N': no_confirm = 1; break;
        default: usage(argv[0]);
        }
    }
    if (nclients < 1 || nclients > MAX_CLIENTS || nseats < 1 || nseats > MAX_SEATS_LG ||
        nrounds < 1)
        usage(argv[0]);
    if (tpath && !(transcript = fopen(tpath, "w"))) {
        perror(tpath);
        return 2;
    }

    int admin = connect_to(host, port);
    if (admin < 0)
        return 2;
    struct linebuf alb;
    linebuf_init(&alb, admin);
    char reply[LINE_MAX_LEN];

    for (int i = 0; i < nclients; i++) {
        struct worker *w = &workers[i];
        w->id = i + 1;
        w->fd = connect_to(host, port);
        if (w->fd < 0)
            return 2;
        linebuf_init(&w->lb, w->fd);
        w->reserve = calloc((size_t)nseats, 1);
        w->confirm = calloc((size_t)nseats, 1);
        w->lat_us = malloc(sizeof(float) * (size_t)nseats * (size_t)nrounds);
        if (!w->reserve || !w->confirm || !w->lat_us)
            return 2;
    }
    if (pthread_barrier_init(&start_barrier, NULL, (unsigned)nclients + 1) != 0 ||
        pthread_barrier_init(&end_barrier, NULL, (unsigned)nclients + 1) != 0) {
        fprintf(stderr, "pthread_barrier_init failed\n");
        return 2;
    }
    for (int i = 0; i < nclients; i++) {
        int rc = pthread_create(&workers[i].tid, NULL, worker_main, &workers[i]);
        if (rc != 0) {
            /* threads already started would wait on the barrier forever */
            fprintf(stderr, "pthread_create: %s\n", strerror(rc));
            exit(2);
        }
    }

    long grants = 0, oversold_seats = 0, extra_grants = 0, double_sold = 0;
    long server_double = 0, rounds_with_oversell = 0;
    int examples = 0;
    double busy_us = 0;

    for (int r = 0; r < nrounds; r++) {
        current_round = r;
        if (write_all(admin, "RESET\n", 6) < 0 || read_line(&alb, reply, sizeof reply) < 0) {
            fprintf(stderr, "admin connection lost\n");
            return 2;
        }
        double t0 = now_us();
        pthread_barrier_wait(&start_barrier); /* release all clients at once */
        pthread_barrier_wait(&end_barrier);   /* wait until all are done */
        busy_us += now_us() - t0;

        int round_bad = 0;
        for (int s = 0; s < nseats; s++) {
            int held = 0, sold = 0;
            for (int i = 0; i < nclients; i++) {
                if (workers[i].reserve[s] == R_HELD) held++;
                if (workers[i].confirm[s] == C_SOLD) sold++;
            }
            grants += held;
            if (held > 1) {
                oversold_seats++;
                extra_grants += held - 1;
                round_bad = 1;
                if (examples < MAX_EXAMPLES) {
                    examples++;
                    printf("OVERSELL round %d seat %d: %d clients were told they hold it\n",
                           r, s, held);
                    for (int i = 0; i < nclients; i++)
                        if (workers[i].reserve[s] == R_HELD)
                            printf("    client %d: RESERVE %d %d -> OK HELD %d ; "
                                   "CONFIRM -> %s\n", workers[i].id, s, workers[i].id, s,
                                   confirm_name(workers[i].confirm[s]));
                }
            }
            if (sold > 1)
                double_sold++;
        }
        rounds_with_oversell += round_bad;

        if (write_all(admin, "STATUS\n", 7) < 0 || read_line(&alb, reply, sizeof reply) < 0)
            return 2;
        const char *dg = strstr(reply, "double_grants=");
        if (dg)
            server_double += atol(dg + 14);
    }

    for (int i = 0; i < nclients; i++)
        pthread_join(workers[i].tid, NULL);

    double lat_sum = 0;
    long lat_n = 0;
    int failed = 0;
    for (int i = 0; i < nclients; i++) {
        lat_sum += workers[i].lat_sum_us;
        lat_n += workers[i].lat_n;
        failed |= workers[i].failed;
    }
    long attempts = (long)nclients * nseats * nrounds;
    long expected = (long)nseats * nrounds;

    printf("clients=%d seats=%d rounds=%d reserve_attempts=%ld grants=%ld (expected %ld)\n",
           nclients, nseats, nrounds, attempts, grants, expected);
    printf("oversold_seats=%ld extra_grants=%ld rounds_with_oversell=%ld "
           "seats_confirmed_twice=%ld server_double_grants=%ld\n",
           oversold_seats, extra_grants, rounds_with_oversell, double_sold, server_double);
    printf("oversells_per_10k_attempts=%.2f\n", attempts ? extra_grants * 10000.0 / attempts : 0.0);
    printf("time=%.3f s reserve_ops_per_s=%.0f mean_reserve_latency_us=%.1f\n",
           busy_us / 1e6, lat_n / (busy_us / 1e6), lat_n ? lat_sum / lat_n : 0.0);
    /* percentiles over every RESERVE of the run (nearest rank) */
    float *all = malloc(sizeof(float) * (size_t)(lat_n ? lat_n : 1));
    if (all && lat_n) {
        long k = 0;
        for (int i = 0; i < nclients; i++) {
            memcpy(all + k, workers[i].lat_us, sizeof(float) * (size_t)workers[i].lat_n);
            k += workers[i].lat_n;
        }
        qsort(all, (size_t)lat_n, sizeof(float), cmp_float);
        printf("p50_latency_us=%.1f p95_latency_us=%.1f p99_latency_us=%.1f\n",
               all[(long)(0.50 * (lat_n - 1))], all[(long)(0.95 * (lat_n - 1))],
               all[(long)(0.99 * (lat_n - 1))]);
    }
    free(all);
    printf("RESULT: %s\n", failed ? "ERROR (connection failed)"
                          : oversold_seats ? "OVERSELL" : "no oversell");

    write_all(admin, "QUIT\n", 5);
    close(admin);
    for (int i = 0; i < nclients; i++) {
        close(workers[i].fd);
        free(workers[i].reserve);
        free(workers[i].confirm);
        free(workers[i].lat_us);
    }
    if (transcript)
        fclose(transcript);
    pthread_barrier_destroy(&start_barrier);
    pthread_barrier_destroy(&end_barrier);
    return failed ? 2 : (oversold_seats ? 1 : 0);
}
