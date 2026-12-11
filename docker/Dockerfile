# Linux build/run environment for the ticketing server.
# macOS has no pthread_barrier_t and no working sem_init, so everything is
# built and measured inside this container.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc make libc6-dev procps gdb python3 python3-matplotlib \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /work
