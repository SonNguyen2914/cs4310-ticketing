#!/bin/sh
# Reproduce every number, table and figure of the report with one command:
#     CPUS=8 ./linux bench/run.sh
# 1. bench/measure.sh   all measurements, 5 runs each  -> results/m_*.csv
# 2. bench/summarize.py medians and min-max            -> docs/tables.md, docs/paper/gen/*.tex
# 3. bench/plot.py      figures                        -> docs/figures/*.pdf
# About 15 minutes on 8 cores. REPS=<n> changes the number of runs.
# The correctness table (50 runs per test) and the ThreadSanitizer table come
# from tests/run.sh all, and the captured deadlock from bench/deadlock_demo.sh.
set -eu
cd "$(dirname "$0")/.."
make -s all window
bench/measure.sh
python3 bench/summarize.py > /dev/null
python3 bench/plot.py
