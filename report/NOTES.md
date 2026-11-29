# Report notes

Working notes behind `analysis.md`. Raw data: `bench/results/m_*.csv`;
tables: `report/tables.md`.

- All runs: Docker Desktop Linux VM (kernel 7.0.14-linuxkit, aarch64) on an
  Apple M4 Mac mini, container pinned to 4 vCPUs. The VM's vCPUs are not tied
  to the M4's performance vs. efficiency cores. Server and load generator share
  the same 4 vCPUs, so client-side work competes with the server.
- Every configuration was run 5 times (hold-timer natural rate: 3 times).
- Oversells per 10,000 attempts go *down* as clients go up in the 4-seat test.
  Mechanism: only the first few arrivals at a seat can race (the race window
  is a few ns wide); every later arrival sees HELD and adds a safe attempt to
  the denominator. And with 128 threads on 4 vCPUs, fewer of them are truly
  running at the same instant.
- The network test hides mutex vs. CAS: one TCP round trip is ~13-150 us, and
  a lock or CAS is tens of ns. `seatbench` calls the seat map directly to show
  the difference.
- Livelock appears only with the window build. Without the delay, trylock
  with no backoff just shows more retries and still makes progress.
- Hold timer race: without the window, the load-then-store gap is a few ns;
  with the 100 us window it is common.
- The deadlock happens with no added delay within a few rounds (round 3 in
  the captured run).
- 50,000 buyers (rushgen): 0.46 s for every natural build; window mutex
  1.76 s because the 100 us sleep is inside the one global lock.
- Measurements moved to 8 vCPUs: server on 0-3, load generator on 4-7. A
  6-vCPU try (client on 4-5 only) made the 128-thread client the bottleneck
  (333k vs 470k reservations/s), so it was dropped. Cross-core requests cost
  more at low client counts (8 clients: 147k vs 245k shared).
- With dedicated server cores the natural oversell showed up with 5,000 seats
  (4/15 runs) and in the 50,000-buyer rush (1/5); with shared cores never.
- Natural livelock: one 128-client no-backoff run never finished (715 M
  retries); the 6-vCPU try also had one stuck run.
- Unexpected 5 tested: a 200 us client pause after TAKEN GROUP brings every
  fix to lock ordering's rate (m_groups_pause.csv).
- stress.sh (50 runs each) and tsan_test.sh ran on 4 shared vCPUs.
