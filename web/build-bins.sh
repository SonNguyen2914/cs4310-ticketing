#!/bin/sh
# Build the server and load-generator binaries the web demo runs, as static
# x86-64 Linux executables (Vercel functions run on x86-64 Linux with an older
# glibc, so the binaries carry their own). Run from the repo root on any
# machine with Docker:   web/build-bins.sh
# Output: web/bin/natural/* (default build) and web/bin/window/* (100 us demo
# delay at each race point, as in `make window`).
set -e
cd "$(dirname "$0")/.."
docker run --rm --platform linux/amd64 -v "$PWD":/work -w /work ubuntu:24.04 sh -c '
  apt-get update -qq && apt-get install -y -qq --no-install-recommends gcc make libc6-dev >/dev/null
  S="servers web/bin/natural/loadgen web/bin/natural/holdgen web/bin/natural/groupgen web/bin/natural/rushgen"
  make -s BIN=web/bin/natural BUILD=build/web-natural LDFLAGS="-pthread -static" $S
  make -s BIN=web/bin/window  BUILD=build/web-window  LDFLAGS="-pthread -static" \
       EXTRA=-DRACE_WINDOW_US=100 servers
  file web/bin/natural/server-cas 2>/dev/null || true'
ls -l web/bin/natural web/bin/window
