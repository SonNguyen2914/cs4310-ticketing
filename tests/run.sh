#!/bin/sh
# Every correctness test with one command (inside Linux: ./linux tests/run.sh).
# Builds all servers (default and race-window builds), then runs the oversell,
# hold-timer, group and 50,000-buyer tests against every build. Each test
# prints one PASS or FAIL line; the exit status is 0 only if all four pass.
#   tests/run.sh          the four tests (about 2 minutes)
#   tests/run.sh all      also 50 runs of every test (tests/stress.sh) and
#                         ThreadSanitizer on every build (tests/tsan_test.sh)
set -u
cd "$(dirname "$0")/.."
make -s all window || exit 2
rc=0
for t in oversell holdtimer group rush; do tests/${t}_test.sh || rc=1; done
if [ "${1:-}" = all ]; then
    tests/stress.sh || rc=1
    make -s tsan && tests/tsan_test.sh || rc=1
fi
exit $rc
