# Report notes (draft material for the two-page analysis)

- Measurements run in the Docker Desktop Linux VM (kernel 7.0.14-linuxkit) on an
  Apple M4 Mac mini, container pinned to 4 vCPUs. The VM's vCPUs are not tied
  to the M4's performance vs. efficiency cores, so say that in the table.
- Week 1, natural race (no added delay), 32 clients, 4 seats, 5000 rounds, 5
  runs each (bench/results/repeat.csv): broken oversold 1–5 seats per run;
  mutex and CAS 0 in every run. Throughput was about the same for all three
  (~0.39–0.44 M reserves/s, ~40–45 µs mean latency): the cost is dominated by
  the TCP round trip and the server and load generator share the same 4 cores,
  so lock vs. CAS overhead (tens of ns) does not show at this scale.
- Idea for the measurement section: a no-network micro-benchmark of
  seat_reserve() itself (threads calling the seat map directly) to show where
  mutex and CAS actually differ, and vary threads 1/2/4.
- Client sweep (8/32/128, 5 runs each, 4 seats): broken oversold in 14/15 runs,
  but oversells per 10,000 attempts is tiny (0.00-0.38) because with 4 seats
  almost every attempt is TAKEN. The per-10k number depends on seats vs.
  clients; for the final table, pick a seat count closer to the handout's
  5,000 seats / 50,000 buyers ratio and say why. Throughput flattens at
  ~0.45-0.48 M reserves/s and latency grows with clients (17 -> 40 -> 140 us):
  4 cores shared by server and load generator are saturated.
