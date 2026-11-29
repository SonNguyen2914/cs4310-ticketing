/* server.c - concert ticketing server.
 *
 * Line protocol (one request per line, one reply per line):
 *   RESERVE <seat> <client>  -> OK HELD <seat>   | TAKEN <seat>
 *   CONFIRM <seat> <client>  -> OK SOLD <seat>   | NOTHOLDER <seat>
 *   CANCEL  <seat> <client>  -> OK FREE <seat>   | NOTHOLDER <seat>
 *   STATUS                   -> OK seats=N free=F held=H sold=S double_grants=D
 *   RESET                    -> OK RESET   (admin: all seats FREE again)
 *   QUIT                     -> BYE
 * Bad input gets "ERR <reason>".
 *
 * Modes:
 *   default  thread-per-connection (one detached pthread per accepted socket)
 *   -s       single-threaded: serve one connection to the end, then accept
 *            the next (milestone 1)
 *
 * The seat map itself comes from whichever seatmap.c was linked in (broken or
 * fixed). The server adds its own independent audit: a per-seat atomic count
 * of how many clients currently hold a grant for that seat. If a RESERVE
 * succeeds while that count is already >= 1, the seat has been sold twice and
 * double_grants goes up. The audit uses atomics, so it is correct even when
 * the seat map under test is not.
 */
#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "net.h"
#include "seatmap.h"

static atomic_int holders[MAX_SEATS]; /* audit: live grants per seat */
static atomic_long double_grants;     /* audit: oversells seen */
static atomic_long requests_served;
static int verbose;

static void audit_reset(void)
{
    for (int i = 0; i < MAX_SEATS; i++)
        atomic_store(&holders[i], 0);
    atomic_store(&double_grants, 0);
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
    atomic_fetch_add(&requests_served, 1);

    if (strcmp(cmd, "RESERVE") == 0 || strcmp(cmd, "CONFIRM") == 0 ||
        strcmp(cmd, "CANCEL") == 0) {
        if (parse_seat_client(args, &seat, &client) < 0) {
            snprintf(out, outsz, "ERR usage: %s <seat> <client>\n", cmd);
            return 1;
        }
        enum seat_result r;
        if (cmd[0] == 'R') {
            r = seat_reserve(seat, client);
            if (r == SEAT_OK) {
                if (atomic_fetch_add(&holders[seat], 1) > 0) {
                    atomic_fetch_add(&double_grants, 1);
                    if (verbose)
                        fprintf(stderr, "AUDIT: seat %d granted again, to client %d\n",
                                seat, client);
                }
                snprintf(out, outsz, "OK HELD %d\n", seat);
            } else if (r == SEAT_TAKEN) {
                snprintf(out, outsz, "TAKEN %d\n", seat);
            } else {
                snprintf(out, outsz, "ERR bad seat %d\n", seat);
            }
        } else {
            int is_confirm = (cmd[1] == 'O');
            r = is_confirm ? seat_confirm(seat, client) : seat_cancel(seat, client);
            if (r == SEAT_OK) {
                if (!is_confirm)
                    atomic_fetch_sub(&holders[seat], 1);
                snprintf(out, outsz, "OK %s %d\n", is_confirm ? "SOLD" : "FREE", seat);
            } else if (r == SEAT_NOT_HOLDER) {
                snprintf(out, outsz, "NOTHOLDER %d\n", seat);
            } else {
                snprintf(out, outsz, "ERR bad seat %d\n", seat);
            }
        }
        return 1;
    }
    if (strcmp(cmd, "STATUS") == 0) {
        int f, h, so;
        seatmap_counts(&f, &h, &so);
        snprintf(out, outsz, "OK seats=%d free=%d held=%d sold=%d double_grants=%ld\n",
                 seatmap_size(), f, h, so, atomic_load(&double_grants));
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
    char line[LINE_MAX_LEN], reply[LINE_MAX_LEN];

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

static void usage(const char *prog)
{
    fprintf(stderr, "usage: %s [-p port] [-n seats] [-s] [-v]\n"
                    "  -s  single-threaded (one connection at a time)\n"
                    "  -v  log audit violations to stderr\n", prog);
    exit(2);
}

int main(int argc, char **argv)
{
    int port = 5555, nseats = 5000, single = 0, opt;

    while ((opt = getopt(argc, argv, "p:n:sv")) != -1) {
        switch (opt) {
        case 'p': port = atoi(optarg); break;
        case 'n': nseats = atoi(optarg); break;
        case 's': single = 1; break;
        case 'v': verbose = 1; break;
        default: usage(argv[0]);
        }
    }
    if (seatmap_init(nseats) < 0) {
        fprintf(stderr, "seats must be 1..%d\n", MAX_SEATS);
        return 2;
    }
    audit_reset();

    int lfd = listen_on(port, 128);
    if (lfd < 0)
        return 1;
    printf("ticket server: port %d, %d seats, %s, seat map = %s\n", port, nseats,
           single ? "single-threaded" : "thread-per-connection", seatmap_variant());
    fflush(stdout);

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
