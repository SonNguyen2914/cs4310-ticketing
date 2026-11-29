/* net.h - small TCP helpers shared by the server, client and load generator. */
#ifndef NET_H
#define NET_H

#include <stddef.h>

#define LINE_MAX_LEN 256

/* Buffered line reader on a connected socket. One per connection, used by
 * one thread only. */
struct linebuf {
    int fd;
    size_t len;  /* bytes in buf */
    size_t off;  /* bytes already handed out */
    char buf[4096];
};

void linebuf_init(struct linebuf *lb, int fd);

/* Read one '\n'-terminated line into out (without the newline, '\r' also
 * stripped). Returns the length, 0 for an empty line, -1 on EOF/error. */
int read_line(struct linebuf *lb, char *out, size_t outsz);

/* Write all of buf (loops over short writes). Returns 0 or -1. */
int write_all(int fd, const char *buf, size_t n);

/* Listening socket on 0.0.0.0:port with SO_REUSEADDR. Returns fd or -1. */
int listen_on(int port, int backlog);

/* Connect to host:port with TCP_NODELAY. Returns fd or -1. */
int connect_to(const char *host, int port);

/* Make recv() give up after `seconds` (so a client notices a hung server
 * instead of blocking forever). 0 = no timeout. */
void set_recv_timeout(int fd, int seconds);

/* Turn off Nagle so one-line request/reply round trips are not delayed. */
void set_nodelay(int fd);

#endif
