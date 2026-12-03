/* client.c - talk to the ticket server.
 *
 *   client [-h host] [-p port] CMD ARGS...   send one request, print the reply
 *   client [-h host] [-p port]               read requests from stdin, one
 *                                            per line, print each reply
 *
 * Example:
 *   client RESERVE 7 42
 *   client CONFIRM 7 42
 */
#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "net.h"

static int round_trip(int fd, struct linebuf *lb, const char *req)
{
    char line[LINE_MAX_LEN + 2], reply[32768 + 32]; /* a MAP reply has one byte per seat (MAX_SEATS) */
    snprintf(line, sizeof line, "%s\n", req);
    if (write_all(fd, line, strlen(line)) < 0 || read_line(lb, reply, sizeof reply) < 0) {
        fprintf(stderr, "connection closed\n");
        return -1;
    }
    printf("%s\n", reply);
    fflush(stdout);
    return 0;
}

int main(int argc, char **argv)
{
    const char *host = "127.0.0.1";
    int port = 5555, opt;

    while ((opt = getopt(argc, argv, "h:p:")) != -1) {
        switch (opt) {
        case 'h': host = optarg; break;
        case 'p': port = atoi(optarg); break;
        default:
            fprintf(stderr, "usage: %s [-h host] [-p port] [CMD ARGS...]\n", argv[0]);
            return 2;
        }
    }

    int fd = connect_to(host, port);
    if (fd < 0)
        return 1;
    struct linebuf lb;
    linebuf_init(&lb, fd);

    int rc = 0;
    if (optind < argc) {
        char req[LINE_MAX_LEN] = "";
        for (int i = optind; i < argc; i++) {
            if (i > optind)
                strncat(req, " ", sizeof req - strlen(req) - 1);
            strncat(req, argv[i], sizeof req - strlen(req) - 1);
        }
        rc = round_trip(fd, &lb, req) < 0;
    } else {
        char req[LINE_MAX_LEN];
        while (fgets(req, sizeof req, stdin)) {
            req[strcspn(req, "\r\n")] = '\0';
            if (req[0] == '\0')
                continue;
            if (round_trip(fd, &lb, req) < 0) {
                rc = 1;
                break;
            }
            if (strcmp(req, "QUIT") == 0)
                break;
        }
    }
    close(fd);
    return rc;
}
