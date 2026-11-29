# CS4310 concert ticketing server
#
#   make            build everything (all broken + fixed servers, client, load generators)
#   make broken     only the broken server builds
#   make fixed      only the fixed server builds
#   make window     the same servers with a RACE_WINDOW_US sleep at each race point
#                   (demo aid, see src/race_window.h), into bin/window/
#   make tsan       the same servers built with ThreadSanitizer, into bin/tsan/
#   make test       oversell, hold-timer, group and 50,000-buyer tests against every build
#   make clean
#
# Each bug has a broken build and one or more fixed builds. server.c, net.c,
# the client and the load generators are shared; only the seat map (and for
# groups, the lock strategy) changes:
#
#   bug                 broken build           fixed build(s)
#   oversell (M2-M3)    server-broken          server-mutex, server-cas
#   hold timer (M4)     server-holdrace        server-cas (and server-mutex)
#   deadlock (M5-M6)    server-deadlock        server-lockorder, server-backoff
#                                              (server-mutex = one global lock,
#                                               server-cas = claim/roll back)
#   livelock (M6)       server-livelock        server-backoff
#   detector (M7)       server-watchdog = server-deadlock + wait-for-graph watchdog

CC      = gcc
CFLAGS  ?= -O2 -g
CFLAGS  += -std=c11 -Wall -Wextra -pthread -Isrc $(EXTRA)
LDFLAGS += -pthread

BIN    ?= bin
BUILD  ?= build
WINDOW ?= 100

BROKEN_SERVERS := $(addprefix $(BIN)/server-,broken holdrace deadlock livelock watchdog)
FIXED_SERVERS  := $(addprefix $(BIN)/server-,mutex cas lockorder backoff)
TOOLS          := $(BIN)/client $(BIN)/loadgen $(BIN)/holdgen $(BIN)/groupgen $(BIN)/rushgen \
                  $(addprefix $(BIN)/seatbench-,broken mutex cas)

.PHONY: all broken fixed tools servers window tsan test clean
all: broken fixed tools
broken: $(BROKEN_SERVERS) tools
fixed: $(FIXED_SERVERS) tools
tools: $(TOOLS)
servers: $(BROKEN_SERVERS) $(FIXED_SERVERS)

window:
	$(MAKE) BIN=bin/window BUILD=build/window EXTRA=-DRACE_WINDOW_US=$(WINDOW) servers

# ThreadSanitizer (data races and lock-order inversions); see bench/tsan_test.sh
tsan:
	$(MAKE) BIN=bin/tsan BUILD=build/tsan EXTRA="-O1 -fsanitize=thread" \
		LDFLAGS="-pthread -fsanitize=thread" servers

$(BIN) $(BUILD):
	mkdir -p $@

HDRS := src/seatmap.h src/race_window.h src/lockmap.h src/net.h

# shared objects
$(BUILD)/%.o: src/%.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/lockmap-wd.o: src/lockmap.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -DWATCHDOG -c $< -o $@

# seat maps
$(BUILD)/seatmap-broken.o: broken/oversell/seatmap.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/seatmap-mutex.o: fixed/oversell-mutex/seatmap.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/seatmap-cas.o: fixed/oversell-cas/seatmap.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/seatmap-holdrace.o: broken/holdtimer/seatmap.c fixed/oversell-cas/seatmap.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

# group lock strategies
$(BUILD)/strategy-deadlock.o: broken/deadlock/strategy.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/strategy-livelock.o: broken/livelock/strategy.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/strategy-lockorder.o: fixed/lock-order/strategy.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/strategy-backoff.o: fixed/trylock-backoff/strategy.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

SRV := $(BUILD)/server.o $(BUILD)/net.o

$(BIN)/server-broken:    $(SRV) $(BUILD)/seatmap-broken.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-mutex:     $(SRV) $(BUILD)/seatmap-mutex.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-cas:       $(SRV) $(BUILD)/seatmap-cas.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-holdrace:  $(SRV) $(BUILD)/seatmap-holdrace.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-deadlock:  $(SRV) $(BUILD)/lockmap.o $(BUILD)/strategy-deadlock.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-livelock:  $(SRV) $(BUILD)/lockmap.o $(BUILD)/strategy-livelock.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-lockorder: $(SRV) $(BUILD)/lockmap.o $(BUILD)/strategy-lockorder.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-backoff:   $(SRV) $(BUILD)/lockmap.o $(BUILD)/strategy-backoff.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@
$(BIN)/server-watchdog:  $(SRV) $(BUILD)/lockmap-wd.o $(BUILD)/lockdebug.o $(BUILD)/strategy-deadlock.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@

# tools
$(BIN)/client:   src/client.c $(BUILD)/net.o $(HDRS) | $(BIN)
	$(CC) $(CFLAGS) $< $(BUILD)/net.o -o $@ $(LDFLAGS)
$(BIN)/loadgen:  loadgen/loadgen.c $(BUILD)/net.o $(HDRS) | $(BIN)
	$(CC) $(CFLAGS) $< $(BUILD)/net.o -o $@ $(LDFLAGS)
$(BIN)/holdgen:  loadgen/holdgen.c $(BUILD)/net.o $(HDRS) | $(BIN)
	$(CC) $(CFLAGS) $< $(BUILD)/net.o -o $@ $(LDFLAGS)
$(BIN)/groupgen: loadgen/groupgen.c $(BUILD)/net.o $(HDRS) | $(BIN)
	$(CC) $(CFLAGS) $< $(BUILD)/net.o -o $@ $(LDFLAGS)
$(BIN)/rushgen:  loadgen/rushgen.c $(BUILD)/net.o $(HDRS) | $(BIN)
	$(CC) $(CFLAGS) $< $(BUILD)/net.o -o $@ $(LDFLAGS)
# seat map micro-benchmark (no network), one binary per map
$(BUILD)/seatbench.o: bench/seatbench.c $(HDRS) | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BIN)/seatbench-%: $(BUILD)/seatbench.o $(BUILD)/seatmap-%.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@

test: all window
	bench/oversell_test.sh
	bench/holdtimer_test.sh
	bench/group_test.sh
	bench/rush_test.sh

clean:
	rm -rf bin build
