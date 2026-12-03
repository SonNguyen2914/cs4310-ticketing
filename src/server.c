/* server.c - concert ticketing server.
 *
 * Line protocol (one request per line, one reply per line):
 *   RESERVE <seat> <client>        -> OK HELD <seat>   | TAKEN <seat>
 *   CONFIRM <seat> <client>        -> OK SOLD <seat>   | NOTHOLDER <seat>
 *   CANCEL  <seat> <client>        -> OK FREE <seat>   | NOTHOLDER <seat>
 *   GROUP <client> <s1> <s2> ...   -> OK GROUP <n>     | TAKEN GROUP
 *                                     (all seats held, or none; 2..16 seats)
 *   SEAT <seat>                    -> OK SEAT <seat> <FREE|HELD|SOLD> <holder>
 *   MAP                            -> OK MAP <one letter per seat: F, H or S>
 *                                     (read-only snapshot; seats are read one
 *                                     at a time, so it is not one instant)
 *   STATUS                         -> OK seats=N free=F held=H sold=S
 *                                     double_grants=D double_sales=X
 *                                     expired=E retries=R
 *   RESET                          -> OK RESET   (admin: all seats FREE again)
 *   QUIT                           -> BYE
 * Bad input gets "ERR <reason>".
 *
 * Modes:
 *   default  thread-per-connection (one detached pthread per accepted socket)
 *   -s       single-threaded: serve one connection to the end, then accept
 *            the next (milestone 1)
 *
 * Hold timer (milestone 4): a timer thread wakes every -P ms (default 100)
 * and releases holds older than -T ms (default 5000). It sleeps in
 * nanosleep between scans, so it is not a busy loop.
 *
 * The seat map itself comes from whichever seatmap.c was linked in. The
 * server adds its own independent audit, using atomics so it is correct even
 * when the seat map under test is not:
 *   holders[seat]  live grants for the seat; a RESERVE that succeeds while it
 *                  is already >= 1 is an oversell (double_grants)
 *   sold[seat]     confirmed sales; a CONFIRM that succeeds while it is
 *                  already >= 1 means one seat was sold twice (double_sales)
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "net.h"
#include "seatmap.h"

static atomic_int holders[MAX_SEATS]; /* audit: live grants per seat */
static atomic_int sold[MAX_SEATS];    /* audit: confirmed sales per seat */
static atomic_long double_grants;     /* audit: oversells seen */
static atomic_long double_sales;      /* audit: seat confirmed twice */
static atomic_long expired_total;
static int verbose;
static struct timespec t_start;

static unsigned now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (unsigned)((ts.tv_sec - t_start.tv_sec) * 1000 +
                      (ts.tv_nsec - t_start.tv_nsec) / 1000000);
}

static void audit_reset(void)
{
    for (int i = 0; i < MAX_SEATS; i++) {
        atomic_store(&holders[i], 0);
        atomic_store(&sold[i], 0);
    }
    atomic_store(&double_grants, 0);
    atomic_store(&double_sales, 0);
    atomic_store(&expired_total, 0);
}

static void audit_granted(int seat, int client)
{
    if (atomic_fetch_add(&holders[seat], 1) > 0) {
        atomic_fetch_add(&double_grants, 1);
        if (verbose)
            fprintf(stderr, "AUDIT: seat %d granted again, to client %d\n", seat, client);
    }
}

static void audit_released(int seat)
{
    atomic_fetch_sub(&holders[seat], 1);
}

static void audit_sold(int seat, int client)
{
    audit_released(seat); /* a sold seat is no longer a live hold */
    if (atomic_fetch_add(&sold[seat], 1) > 0) {
        atomic_fetch_add(&double_sales, 1);
        if (verbose)
            fprintf(stderr, "AUDIT: seat %d sold again, to client %d\n", seat, client);
    }
}

static void on_expire(int seat)
{
    audit_released(seat);
    atomic_fetch_add(&expired_total, 1);
}

static int parse_seat_client(const char *args, int *seat, int *client)
{
    char extra;
    if (sscanf(args, "%d %d %c", seat, client, &extra) != 2)
        return -1;
    if (*client < 1 || *client > MAX_CLIENT_ID)
        return -1;
    return 0;
}

/* GROUP <client> <s1> ... : distinct, in-range seats, 2..MAX_GROUP of them */
static int parse_group(const char *args, int *client, int *g, int *n)
{
    char *end;
    long v = strtol(args, &end, 10);
    if (end == args || v < 1 || v > MAX_CLIENT_ID)
        return -1;
    *client = (int)v;
    *n = 0;
    for (;;) {
        args = end;
        v = strtol(args, &end, 10);
        if (end == args)
            break;
        if (*n == MAX_GROUP || v < 0 || v >= seatmap_size())
            return -1;
        for (int i = 0; i < *n; i++)
            if (g[i] == v)
                return -1;
        g[(*n)++] = (int)v;
    }
    while (*args == ' ')
        args++;
    return (*args == '\0' && *n >= 2) ? 0 : -1;
}

/* Handle one request line, write the reply into out. Returns 1 to keep the
 * connection open, 0 to close it. */
static int handle_line(const char *line, char *out, size_t outsz)
{
    char cmd[16];
    int consumed = 0;
    int seat, client;

    if (sscanf(line, "%15s%n", cmd, &consumed) != 1) {
        snprintf(out, outsz, "ERR empty\n");
        return 1;
    }
    const char *args = line + consumed;

    if (strcmp(cmd, "RESERVE") == 0 || strcmp(cmd, "CONFIRM") == 0 ||
        strcmp(cmd, "CANCEL") == 0) {
        if (parse_seat_client(args, &seat, &client) < 0) {
            snprintf(out, outsz, "ERR usage: %s <seat> <client>\n", cmd);
            return 1;
        }
        enum seat_result r;
        if (cmd[0] == 'R') {
            r = seat_reserve(seat, client, now_ms());
            if (r == SEAT_OK) {
                audit_granted(seat, client);
                snprintf(out, outsz, "OK HELD %d\n", seat);
            } else if (r == SEAT_TAKEN) {
                snprintf(out, outsz, "TAKEN %d\n", seat);
            } else {
                snprintf(out, outsz, "ERR bad seat %d\n", seat);
            }
        } else {
            int is_confirm = (cmd[1] == 'O');
            /* Audit a cancel *before* the seat becomes FREE: once it is
             * free another client may reserve it at once, and counting the
             * release afterwards would look like two live grants. Undone
             * below if the cancel fails. */
            if (!is_confirm && seat >= 0 && seat < seatmap_size())
                audit_released(seat);
            r = is_confirm ? seat_confirm(seat, client) : seat_cancel(seat, client);
            if (!is_confirm && r == SEAT_NOT_HOLDER)
                atomic_fetch_add(&holders[seat], 1);
            if (r == SEAT_OK) {
                if (is_confirm)
                    audit_sold(seat, client);
                snprintf(out, outsz, "OK %s %d\n", is_confirm ? "SOLD" : "FREE", seat);
            } else if (r == SEAT_NOT_HOLDER) {
                snprintf(out, outsz, "NOTHOLDER %d\n", seat);
            } else {
                snprintf(out, outsz, "ERR bad seat %d\n", seat);
            }
        }
        return 1;
    }
    if (strcmp(cmd, "GROUP") == 0) {
        int g[MAX_GROUP], n;
        if (parse_group(args, &client, g, &n) < 0) {
            snprintf(out, outsz, "ERR usage: GROUP <client> <seat> <seat> ... "
                                 "(2..%d distinct seats)\n", MAX_GROUP);
            return 1;
        }
        if (seat_reserve_group(g, n, client, now_ms()) == SEAT_OK) {
            for (int i = 0; i < n; i++)
                audit_granted(g[i], client);
            snprintf(out, outsz, "OK GROUP %d\n", n);
        } else {
            snprintf(out, outsz, "TAKEN GROUP\n");
        }
        return 1;
    }
    if (strcmp(cmd, "SEAT") == 0) {
        int st, holder;
        char extra;
        if (sscanf(args, "%d %c", &seat, &extra) != 1 ||
            seat_get(seat, &st, &holder) != SEAT_OK) {
            snprintf(out, outsz, "ERR usage: SEAT <seat>\n");
            return 1;
        }
        static const char *names[] = { "FREE", "HELD", "SOLD", "?" };
        snprintf(out, outsz, "OK SEAT %d %s %d\n", seat, names[st & 3], holder);
        return 1;
    }
    if (strcmp(cmd, "MAP") == 0) {
        int n = seatmap_size(), st, holder;
        if (outsz < (size_t)n + 16) {
            snprintf(out, outsz, "ERR map too large\n");
            return 1;
        }
        size_t k = (size_t)snprintf(out, outsz, "OK MAP ");
        for (int i = 0; i < n; i++) {
            if (seat_get(i, &st, &holder) != SEAT_OK)
                st = 3;
            out[k++] = "FHS?"[st & 3];
        }
        out[k++] = '\n';
        out[k] = '\0';
        return 1;
    }
    if (strcmp(cmd, "STATUS") == 0) {
        int f, h, so;
        seatmap_counts(&f, &h, &so);
        snprintf(out, outsz,
                 "OK seats=%d free=%d held=%d sold=%d double_grants=%ld double_sales=%ld "
                 "expired=%ld retries=%ld\n",
                 seatmap_size(), f, h, so, atomic_load(&double_grants),
                 atomic_load(&double_sales), atomic_load(&expired_total), seatmap_retries());
        return 1;
    }
    if (strcmp(cmd, "RESET") == 0) {
        seatmap_reset();
        audit_reset();
        snprintf(out, outsz, "OK RESET\n");
        return 1;
    }
    if (strcmp(cmd, "QUIT") == 0) {
        snprintf(out, outsz, "BYE\n");
        return 0;
    }
    snprintf(out, outsz, "ERR unknown command %s\n", cmd);
    return 1;
}

static void serve_connection(int fd)
{
    struct linebuf lb;
    char line[LINE_MAX_LEN], reply[MAX_SEATS + 32]; /* MAP needs one byte per seat */

    linebuf_init(&lb, fd);
    while (read_line(&lb, line, sizeof line) >= 0) {
        int keep = handle_line(line, reply, sizeof reply);
        if (write_all(fd, reply, strlen(reply)) < 0 || !keep)
            break;
    }
    close(fd);
}

static void *connection_thread(void *arg)
{
    int fd = *(int *)arg;
    free(arg);
    serve_connection(fd);
    return NULL;
}

static unsigned scan_ms = 100;

static void *timer_thread(void *arg)
{
    (void)arg;
    struct timespec ts = { scan_ms / 1000, (long)(scan_ms % 1000) * 1000000L };
    for (;;) {
        nanosleep(&ts, NULL); /* sleeps: not a busy loop */
        seatmap_expire(now_ms(), on_expire);
    }
    return NULL;
}

static void usage(const char *prog)
{
    fprintf(stderr, "usage: %s [-p port] [-n seats] [-T hold_ms] [-P scan_ms] [-s] [-v]\n"
                    "  -T  hold time before an unconfirmed seat is released (5000; 0 = never)\n"
                    "  -P  hold-timer scan period (100)\n"
                    "  -s  single-threaded (one connection at a time)\n"
                    "  -v  log audit violations to stderr\n", prog);
    exit(2);
}

int main(int argc, char **argv)
{
    int port = 5555, nseats = 5000, single = 0, opt;
    unsigned hold_ms = 5000;

    while ((opt = getopt(argc, argv, "p:n:T:P:sv")) != -1) {
        switch (opt) {
        case 'p': port = atoi(optarg); break;
        case 'n': nseats = atoi(optarg); break;
        case 'T': hold_ms = (unsigned)atoi(optarg); break;
        case 'P': scan_ms = (unsigned)atoi(optarg); break;
        case 's': single = 1; break;
        case 'v': verbose = 1; break;
        default: usage(argv[0]);
        }
    }
    if (scan_ms < 1)
        scan_ms = 1;
    clock_gettime(CLOCK_MONOTONIC, &t_start);
    if (seatmap_init(nseats, hold_ms) < 0) {
        fprintf(stderr, "seats must be 1..%d\n", MAX_SEATS);
        return 2;
    }
    audit_reset();

    int lfd = listen_on(port, 512);
    if (lfd < 0)
        return 1;
    printf("ticket server: port %d, %d seats, hold %u ms, %s, seat map = %s\n", port,
           nseats, hold_ms, single ? "single-threaded" : "thread-per-connection",
           seatmap_variant());
    fflush(stdout);

    if (hold_ms > 0) {
        pthread_t tt;
        if (pthread_create(&tt, NULL, timer_thread, NULL) != 0) {
            perror("pthread_create timer");
            return 1;
        }
        pthread_detach(tt);
    }

    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            perror("accept");
            continue;
        }
        set_nodelay(cfd);
        if (single) {
            serve_connection(cfd);
            continue;
        }
        int *arg = malloc(sizeof *arg);
        if (!arg) {
            close(cfd);
            continue;
        }
        *arg = cfd;
        pthread_t tid;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        if (pthread_create(&tid, &attr, connection_thread, arg) != 0) {
            perror("pthread_create");
            close(cfd);
            free(arg);
        }
        pthread_attr_destroy(&attr);
    }
}
