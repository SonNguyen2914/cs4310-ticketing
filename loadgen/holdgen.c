/* holdgen.c - load generator for the hold timer race (milestone 4).
 *
 * Start the server with a short hold and a fast timer, e.g.
 *     bin/server-cas -n 16 -T 20 -P 1
 * Each round, C client threads wait on a pthread_barrier_t, then each makes
 * K attempts: RESERVE a random seat; if it is held, wait a random time close
 * to the hold limit (between -d and -D microseconds, default T-1 ms .. T+2 ms)
 * and then CONFIRM. Some confirms land before the timer releases the hold
 * (OK SOLD), some after (NOTHOLDER), and some right while the timer is
 * releasing it, which is the race.
 *
 * After the round main checks two things:
 *   - SOLD TWICE: more than one client got "OK SOLD" for the same seat
 *   - LOST SALE:  a client got "OK SOLD" but the seat is not SOLD to anyone
 *                 at the end of the round (the timer freed a sold seat)
 * plus the server's own double_sales audit.
 *
 * Exit: 0 = no failure, 1 = failure seen, 2 = error.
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
#define MAX_SEATS_HG 1024
#define MAX_EXAMPLES 5

struct worker {
    int id, fd, failed;
    struct linebuf lb;
    pthread_t tid;
    unsigned seed;
    unsigned char *sold; /* per seat, this round: 1 if this client got OK SOLD */
    long reserves_ok, confirms_ok, confirms_late;
};

static const char *host = "127.0.0.1";
static int port = 5555, nclients = 16, nseats = 16, nrounds = 50, attempts = 4;
static long delay_lo_us = -1, delay_hi_us = -1;
static int hold_ms = 20;
static struct worker workers[MAX_CLIENTS];
static pthread_barrier_t start_barrier, end_barrier;

static int request(int fd, struct linebuf *lb, const char *req, char *reply, size_t sz)
{
    char line[LINE_MAX_LEN];
    int n = snprintf(line, sizeof line, "%s\n", req);
    if (write_all(fd, line, (size_t)n) < 0 || read_line(lb, reply, sz) < 0)
        return -1;
    return 0;
}

static void sleep_us(long us)
{
    struct timespec ts = { us / 1000000, (us % 1000000) * 1000 };
    nanosleep(&ts, NULL);
}

static void *worker_main(void *arg)
{
    struct worker *w = arg;
    char req[64], reply[LINE_MAX_LEN];

    for (int r = 0; r < nrounds; r++) {
        pthread_barrier_wait(&start_barrier);
        memset(w->sold, 0, (size_t)nseats);
        for (int a = 0; a < attempts && !w->failed; a++) {
            int s = rand_r(&w->seed) % nseats;
            snprintf(req, sizeof req, "RESERVE %d %d", s, w->id);
            if (request(w->fd, &w->lb, req, reply, sizeof reply) < 0) {
                w->failed = 1;
                break;
            }
            if (strncmp(reply, "OK HELD", 7) != 0)
                continue;
            w->reserves_ok++;
            long span = delay_hi_us - delay_lo_us;
            sleep_us(delay_lo_us + (span > 0 ? rand_r(&w->seed) % span : 0));
            snprintf(req, sizeof req, "CONFIRM %d %d", s, w->id);
            if (request(w->fd, &w->lb, req, reply, sizeof reply) < 0) {
                w->failed = 1;
                break;
            }
            if (strncmp(reply, "OK SOLD", 7) == 0) {
                w->sold[s] = 1;
                w->confirms_ok++;
            } else {
                w->confirms_late++;
            }
        }
        pthread_barrier_wait(&end_barrier);
    }
    return NULL;
}

int main(int argc, char **argv)
{
    int opt;
    while ((opt = getopt(argc, argv, "h:p:c:n:r:k:T:d:D:")) != -1) {
        switch (opt) {
        case 'h': host = optarg; break;
        case 'p': port = atoi(optarg); break;
        case 'c': nclients = atoi(optarg); break;
        case 'n': nseats = atoi(optarg); break;
        case 'r': nrounds = atoi(optarg); break;
        case 'k': attempts = atoi(optarg); break;
        case 'T': hold_ms = atoi(optarg); break;
        case 'd': delay_lo_us = atol(optarg); break;
        case 'D': delay_hi_us = atol(optarg); break;
        default:
            fprintf(stderr, "usage: %s [-h host] [-p port] [-c clients] [-n seats] [-r rounds]\n"
                            "          [-k attempts] [-T server_hold_ms] [-d min_us] [-D max_us]\n",
                    argv[0]);
            return 2;
        }
    }
    if (nclients < 1 || nclients > MAX_CLIENTS || nseats < 1 || nseats > MAX_SEATS_HG ||
        nrounds < 1 || attempts < 1)
        return 2;
    if (delay_lo_us < 0)
        delay_lo_us = hold_ms * 1000L - 1000;
    if (delay_lo_us < 0)
        delay_lo_us = 0;
    if (delay_hi_us < 0)
        delay_hi_us = hold_ms * 1000L + 2000;

    int admin = connect_to(host, port);
    if (admin < 0)
        return 2;
    struct linebuf alb;
    linebuf_init(&alb, admin);
    char reply[LINE_MAX_LEN], req[64];

    for (int i = 0; i < nclients; i++) {
        struct worker *w = &workers[i];
        w->id = i + 1;
        w->seed = (unsigned)(i * 7919 + 17);
        w->fd = connect_to(host, port);
        w->sold = calloc((size_t)nseats, 1);
        if (w->fd < 0 || !w->sold)
            return 2;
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

    long sold_twice = 0, lost = 0, server_double_sales = 0, expired = 0;
    int examples = 0;
    for (int r = 0; r < nrounds; r++) {
        if (request(admin, &alb, "RESET", reply, sizeof reply) < 0)
            return 2;
        pthread_barrier_wait(&start_barrier);
        pthread_barrier_wait(&end_barrier);

        for (int s = 0; s < nseats; s++) {
            int buyers = 0;
            for (int i = 0; i < nclients; i++)
                buyers += workers[i].sold[s];
            if (buyers == 0)
                continue;
            snprintf(req, sizeof req, "SEAT %d", s);
            if (request(admin, &alb, req, reply, sizeof reply) < 0)
                return 2;
            char state[8] = "";
            int holder = 0;
            sscanf(reply, "OK SEAT %*d %7s %d", state, &holder);
            int bad_lost = strcmp(state, "SOLD") != 0;
            if (buyers > 1)
                sold_twice++;
            if (bad_lost)
                lost++;
            if ((buyers > 1 || bad_lost) && examples < MAX_EXAMPLES) {
                examples++;
                printf("%s round %d seat %d: told 'OK SOLD' to client(s)",
                       buyers > 1 ? "SOLD TWICE" : "LOST SALE", r, s);
                for (int i = 0; i < nclients; i++)
                    if (workers[i].sold[s])
                        printf(" %d", workers[i].id);
                printf("; seat now: %s holder %d\n", state, holder);
            }
        }
        if (request(admin, &alb, "STATUS", reply, sizeof reply) < 0)
            return 2;
        const char *p = strstr(reply, "double_sales=");
        if (p)
            server_double_sales += atol(p + 13);
        p = strstr(reply, "expired=");
        if (p)
            expired += atol(p + 8);
    }
    for (int i = 0; i < nclients; i++)
        pthread_join(workers[i].tid, NULL);

    long res = 0, conf = 0, late = 0;
    int failed = 0;
    for (int i = 0; i < nclients; i++) {
        res += workers[i].reserves_ok;
        conf += workers[i].confirms_ok;
        late += workers[i].confirms_late;
        failed |= workers[i].failed;
        close(workers[i].fd);
        free(workers[i].sold);
    }
    printf("clients=%d seats=%d rounds=%d hold_ms=%d confirm_delay_us=%ld..%ld\n", nclients,
           nseats, nrounds, hold_ms, delay_lo_us, delay_hi_us);
    printf("holds=%ld confirmed=%ld confirm_too_late=%ld timer_expired=%ld\n", res, conf, late,
           expired);
    printf("sold_twice=%ld lost_sales=%ld server_double_sales=%ld\n", sold_twice, lost,
           server_double_sales);
    int bad = sold_twice || lost || server_double_sales;
    printf("RESULT: %s\n", failed ? "ERROR (connection failed)"
                          : bad ? "HOLD-TIMER RACE (sold seat went back on sale)"
                                : "no double sale");
    request(admin, &alb, "QUIT", reply, sizeof reply);
    close(admin);
    pthread_barrier_destroy(&start_barrier);
    pthread_barrier_destroy(&end_barrier);
    return failed ? 2 : bad ? 1 : 0;
}
