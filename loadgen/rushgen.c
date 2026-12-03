/* rushgen.c - the handout's scenario: 5,000 seats, 50,000 buyers at once.
 *
 * B buyers (default 50,000) each want one ticket. They are spread over C
 * connections (default 128), each served by one client thread: opening
 * 50,000 sockets and 50,000 server threads would measure the operating system,
 * not the seat map. All C threads wait on a pthread_barrier_t and then work
 * through their buyers as fast as the server answers. A buyer picks a random
 * seat, sends RESERVE; on OK HELD it sends CONFIRM, on TAKEN it tries another
 * random seat, up to -k tries, then gives up (sold out for them).
 *
 * Holds never expire during a run (hold timer is 5 s, the run takes well
 * under that) and nobody cancels, so each seat may be granted at most once.
 * After the run main checks:
 *   - OVERSELL:    more than one buyer was told OK HELD for the same seat
 *   - SOLD TWICE:  more than one buyer was told OK SOLD for the same seat
 *   - tickets issued (OK SOLD replies) vs. the server's own sold count and its
 *     double_grants / double_sales audit
 * With -m it also prints "SEATMAP " and one digit per seat: how many buyers
 * were told OK SOLD for it (9 means 9 or more), or 'h' if two buyers were told
 * OK HELD but at most one CONFIRM succeeded. The web demo draws this.
 *
 * Exit: 0 = no oversell, 1 = oversell seen, 2 = error.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "net.h"

#define MAX_CONNS 256
#define MAX_SEATS_RG 32768
#define MAX_EXAMPLES 5

struct worker {
    int idx, fd, failed;
    struct linebuf lb;
    pthread_t tid;
    unsigned seed;
    long requests, tickets, gave_up;
};

static const char *host = "127.0.0.1";
static int port = 5555, nconns = 128, nseats = 5000, nbuyers = 50000, tries = 8;
static struct worker workers[MAX_CONNS];
static pthread_barrier_t start_barrier;
/* per seat: how many buyers were told OK HELD / OK SOLD, and the first two */
static atomic_int held_n[MAX_SEATS_RG], sold_n[MAX_SEATS_RG];
static atomic_int held_by[MAX_SEATS_RG][2];

static double now_s(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + ts.tv_nsec / 1e9;
}

static int request(struct worker *w, const char *req, char *reply, size_t sz)
{
    char line[LINE_MAX_LEN];
    int n = snprintf(line, sizeof line, "%s\n", req);
    w->requests++;
    if (write_all(w->fd, line, (size_t)n) < 0 || read_line(&w->lb, reply, sz) < 0)
        return -1;
    return 0;
}

static void *worker_main(void *arg)
{
    struct worker *w = arg;
    char req[64], reply[LINE_MAX_LEN];

    pthread_barrier_wait(&start_barrier);
    /* buyers idx+1, idx+1+C, idx+1+2C, ... belong to this connection */
    for (int buyer = w->idx + 1; buyer <= nbuyers && !w->failed; buyer += nconns) {
        int got = 0;
        for (int t = 0; t < tries && !got; t++) {
            int s = (int)(rand_r(&w->seed) % (unsigned)nseats);
            snprintf(req, sizeof req, "RESERVE %d %d", s, buyer);
            if (request(w, req, reply, sizeof reply) < 0) {
                w->failed = 1;
                break;
            }
            if (strncmp(reply, "OK HELD", 7) != 0)
                continue;
            int k = atomic_fetch_add(&held_n[s], 1);
            if (k < 2)
                atomic_store(&held_by[s][k], buyer);
            snprintf(req, sizeof req, "CONFIRM %d %d", s, buyer);
            if (request(w, req, reply, sizeof reply) < 0) {
                w->failed = 1;
                break;
            }
            if (strncmp(reply, "OK SOLD", 7) == 0) {
                atomic_fetch_add(&sold_n[s], 1);
                w->tickets++;
            }
            got = 1; /* told HELD: this buyer is done either way */
        }
        if (!got)
            w->gave_up++;
    }
    return NULL;
}

static int seatmap_out; /* -m: print one digit per seat (tickets issued, 9 = 9+) */

static long status_field(const char *reply, const char *key)
{
    const char *p = strstr(reply, key);
    return p ? atol(p + strlen(key)) : -1;
}

int main(int argc, char **argv)
{
    int opt;
    while ((opt = getopt(argc, argv, "h:p:c:n:b:k:m")) != -1) {
        switch (opt) {
        case 'h': host = optarg; break;
        case 'p': port = atoi(optarg); break;
        case 'c': nconns = atoi(optarg); break;
        case 'n': nseats = atoi(optarg); break;
        case 'b': nbuyers = atoi(optarg); break;
        case 'k': tries = atoi(optarg); break;
        case 'm': seatmap_out = 1; break;
        default:
            fprintf(stderr, "usage: %s [-h host] [-p port] [-c connections] [-n seats]\n"
                            "          [-b buyers] [-k tries_per_buyer] [-m]\n", argv[0]);
            return 2;
        }
    }
    if (nconns < 1 || nconns > MAX_CONNS || nseats < 1 || nseats > MAX_SEATS_RG ||
        nbuyers < 1 || tries < 1) {
        fprintf(stderr, "bad arguments\n");
        return 2;
    }

    int admin = connect_to(host, port);
    if (admin < 0)
        return 2;
    struct linebuf alb;
    linebuf_init(&alb, admin);
    char reply[LINE_MAX_LEN];
    if (write_all(admin, "RESET\n", 6) < 0 || read_line(&alb, reply, sizeof reply) < 0)
        return 2;

    for (int i = 0; i < nconns; i++) {
        struct worker *w = &workers[i];
        w->idx = i;
        w->seed = (unsigned)(i * 2654435761u + 1);
        w->fd = connect_to(host, port);
        if (w->fd < 0)
            return 2;
        linebuf_init(&w->lb, w->fd);
    }
    if (pthread_barrier_init(&start_barrier, NULL, (unsigned)nconns + 1) != 0) {
        fprintf(stderr, "pthread_barrier_init failed\n");
        return 2;
    }
    for (int i = 0; i < nconns; i++) {
        int rc = pthread_create(&workers[i].tid, NULL, worker_main, &workers[i]);
        if (rc != 0) {
            fprintf(stderr, "pthread_create: %s\n", strerror(rc));
            exit(2);
        }
    }
    double t0 = now_s();
    pthread_barrier_wait(&start_barrier);
    for (int i = 0; i < nconns; i++)
        pthread_join(workers[i].tid, NULL);
    double secs = now_s() - t0;

    long reqs = 0, tickets = 0, gave_up = 0;
    int failed = 0;
    for (int i = 0; i < nconns; i++) {
        reqs += workers[i].requests;
        tickets += workers[i].tickets;
        gave_up += workers[i].gave_up;
        failed |= workers[i].failed;
        close(workers[i].fd);
    }

    long oversold = 0, extra = 0, sold_twice = 0;
    int examples = 0;
    for (int s = 0; s < nseats; s++) {
        int h = atomic_load(&held_n[s]);
        if (atomic_load(&sold_n[s]) > 1)
            sold_twice++;
        if (h > 1) {
            oversold++;
            extra += h - 1;
            if (examples++ < MAX_EXAMPLES)
                printf("OVERSELL seat %d: %d buyers were told OK HELD, e.g. buyer %d and "
                       "buyer %d\n", s, h, atomic_load(&held_by[s][0]),
                       atomic_load(&held_by[s][1]));
        }
    }

    if (write_all(admin, "STATUS\n", 7) < 0 || read_line(&alb, reply, sizeof reply) < 0)
        return 2;
    long srv_sold = status_field(reply, "sold="), srv_dg = status_field(reply, "double_grants=");
    long srv_ds = status_field(reply, "double_sales=");

    printf("buyers=%d seats=%d connections=%d tries_per_buyer=%d\n", nbuyers, nseats, nconns,
           tries);
    printf("time=%.3f s buyers_per_s=%.0f requests=%ld requests_per_s=%.0f\n", secs,
           nbuyers / secs, reqs, reqs / secs);
    printf("tickets_issued=%ld server_sold=%ld buyers_without_ticket=%ld\n", tickets, srv_sold,
           (long)nbuyers - tickets);
    printf("oversold_seats=%ld extra_grants=%ld seats_sold_twice=%ld "
           "server_double_grants=%ld server_double_sales=%ld gave_up=%ld\n",
           oversold, extra, sold_twice, srv_dg, srv_ds, gave_up);
    int bad = oversold || sold_twice || srv_dg > 0 || srv_ds > 0 || tickets > nseats ||
              (srv_sold >= 0 && tickets != srv_sold);
    if (seatmap_out) {
        printf("SEATMAP ");
        for (int s = 0; s < nseats; s++) {
            int n = atomic_load(&sold_n[s]);
            if (n <= 1 && atomic_load(&held_n[s]) > 1)
                putchar('h'); /* granted twice, but only one CONFIRM got OK SOLD */
            else
                putchar('0' + (n > 9 ? 9 : n));
        }
        putchar('\n');
    }
    printf("RESULT: %s\n", failed ? "ERROR (connection failed)" : bad ? "OVERSELL" : "no oversell");

    write_all(admin, "QUIT\n", 5);
    close(admin);
    pthread_barrier_destroy(&start_barrier);
    return failed ? 2 : bad ? 1 : 0;
}
