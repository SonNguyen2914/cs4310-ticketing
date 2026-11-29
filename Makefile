# CS4310 concert ticketing server
#
#   make            build everything (broken + fixed servers, client, loadgen)
#   make broken     only the broken server build(s)
#   make fixed      only the fixed server build(s)
#   make test       run the oversell load test against every server build
#   make clean
#
# Each bug has a broken build and one or more fixed builds. The server, client
# and load generator sources are shared; only the seat map implementation
# changes:
#   bin/server-broken   broken/oversell/seatmap.c
#   bin/server-mutex    fixed/oversell-mutex/seatmap.c
#   bin/server-cas      fixed/oversell-cas/seatmap.c

CC      ?= gcc
CFLAGS  ?= -O2 -g
CFLAGS  += -std=c11 -Wall -Wextra -pthread -Isrc
LDFLAGS += -pthread

BIN    ?= bin
BUILD  ?= build
WINDOW ?= 100
CFLAGS += $(EXTRA)

BROKEN_SERVERS := $(BIN)/server-broken
FIXED_SERVERS  := $(BIN)/server-mutex $(BIN)/server-cas
TOOLS          := $(BIN)/client $(BIN)/loadgen

.PHONY: all broken fixed tools servers window test clean
all: broken fixed tools
servers: $(BROKEN_SERVERS) $(FIXED_SERVERS)

# Demo aid: the same three servers with a RACE_WINDOW_US sleep at the race
# point (see src/race_window.h), in bin/window/.
window:
	$(MAKE) BIN=bin/window BUILD=build/window EXTRA=-DRACE_WINDOW_US=$(WINDOW) servers
broken: $(BROKEN_SERVERS) tools
fixed: $(FIXED_SERVERS) tools
tools: $(TOOLS)

$(BIN) $(BUILD):
	mkdir -p $@

# shared objects
$(BUILD)/net.o: src/net.c src/net.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/server.o: src/server.c src/net.h src/seatmap.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

# one seat map object per variant
$(BUILD)/seatmap-broken.o: broken/oversell/seatmap.c src/seatmap.h src/race_window.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/seatmap-mutex.o: fixed/oversell-mutex/seatmap.c src/seatmap.h src/race_window.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@
$(BUILD)/seatmap-cas.o: fixed/oversell-cas/seatmap.c src/seatmap.h src/race_window.h | $(BUILD)
	$(CC) $(CFLAGS) -c $< -o $@

$(BIN)/server-%: $(BUILD)/server.o $(BUILD)/net.o $(BUILD)/seatmap-%.o | $(BIN)
	$(CC) $(LDFLAGS) $^ -o $@

$(BIN)/client: src/client.c $(BUILD)/net.o src/net.h | $(BIN)
	$(CC) $(CFLAGS) src/client.c $(BUILD)/net.o -o $@ $(LDFLAGS)
$(BIN)/loadgen: loadgen/loadgen.c $(BUILD)/net.o src/net.h | $(BIN)
	$(CC) $(CFLAGS) loadgen/loadgen.c $(BUILD)/net.o -o $@ $(LDFLAGS)

test: all window
	bench/oversell_test.sh

clean:
	rm -rf $(BIN) $(BUILD)
