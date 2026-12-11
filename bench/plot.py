#!/usr/bin/env python3
"""Draw the report's figures from results/m_*.csv into docs/figures/ (vector PDF).

usage: python3 bench/plot.py        (inside Linux: ./linux python3 bench/plot.py)

Every point is the median of the repeated runs; the bars show min and max.
  fig_seatbench.pdf   seat map alone: throughput against thread count
  fig_groups.pdf      group reservations: groups granted per second by fix
"""
import csv
import statistics as st
from collections import defaultdict
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "results"
FIG = ROOT / "docs" / "figures"
FIG.mkdir(parents=True, exist_ok=True)

plt.rcParams.update({
    "font.family": "serif", "font.size": 8, "axes.labelsize": 8, "legend.fontsize": 8,
    "xtick.labelsize": 8, "ytick.labelsize": 8, "axes.linewidth": 0.6,
    "pdf.fonttype": 42, "figure.dpi": 150,
})
COL = {"broken": "#b3261e", "mutex": "#1f5fa8", "cas": "#1b7f3b",
       "lockorder": "#1b7f3b", "backoff": "#b8860b", "livelock": "#b3261e"}
MARK = {"broken": "x", "mutex": "s", "cas": "o"}
NAME = {"broken": "Unprotected", "mutex": "Mutex", "cas": "CAS", "lockorder": "Lock ordering",
        "backoff": "Trylock + backoff", "livelock": "Trylock, no backoff"}


def load(name):
    with open(RES / name) as f:
        return list(csv.DictReader(f))


def mmm(vals):
    return st.median(vals), min(vals), max(vals)


# ---- Fig: seat map alone, throughput against thread count ----
g = defaultdict(list)
for r in load("m_seatbench.csv"):
    g[(int(r["seats"]), r["variant"], int(r["threads"]))].append(float(r["ops_per_s"]) / 1e6)
fig, axes = plt.subplots(1, 2, figsize=(3.5, 2.05), sharey=True)
for ax, seats, title in ((axes[0], 5000, "5,000 seats"), (axes[1], 4, "4 hot seats")):
    for v in ("broken", "mutex", "cas"):
        ts = sorted({k[2] for k in g if k[0] == seats and k[1] == v})
        m = [mmm(g[(seats, v, t)]) for t in ts]
        med = [x[0] for x in m]
        err = [[x[0] - x[1] for x in m], [x[2] - x[0] for x in m]]
        ax.errorbar(ts, med, yerr=err, color=COL[v], marker=MARK[v], ms=3.5, lw=1, capsize=2,
                    elinewidth=0.7, label=NAME[v])
    ax.set_xscale("log", base=2)
    ax.set_yscale("log")
    ax.set_xticks([1, 2, 4, 8])
    ax.set_xticklabels(["1", "2", "4", "8"])
    ax.set_xlabel("Threads")
    ax.set_title(title, fontsize=8, pad=3)
    ax.grid(True, which="major", lw=0.3, alpha=0.6)
axes[0].set_ylabel("Throughput (M ops/s)")
h, l = axes[0].get_legend_handles_labels()
fig.legend(h, l, loc="upper center", ncol=3, frameon=False, handlelength=1.6, columnspacing=1.2,
           bbox_to_anchor=(0.55, 1.0))
fig.tight_layout(pad=0.3, w_pad=0.6, rect=(0, 0, 1, 0.9))
fig.savefig(FIG / "fig_seatbench.pdf")
plt.close(fig)

# ---- Fig: group reservations, groups granted per second ----
g = defaultdict(list)
stuck = defaultdict(int)
for r in load("m_groups.csv"):
    k = (r["variant"], int(r["clients"]))
    if r["result"] == "ok":
        g[k].append(float(r["groups_ok_per_s"]) / 1e3)
    else:
        stuck[k] += 1
order = ["lockorder", "backoff", "mutex", "cas", "livelock"]
names = {**NAME, "mutex": "Global lock", "cas": "CAS claim"}
hatch = {"lockorder": "", "backoff": "//", "mutex": "..", "cas": "xx", "livelock": ""}
col = {"lockorder": "#1b7f3b", "backoff": "#b8860b", "mutex": "#1f5fa8", "cas": "#6b4fa0", "livelock": "#b3261e"}
clients = [8, 32, 128]
fig, ax = plt.subplots(figsize=(3.5, 2.15))
wid = 0.16
for i, v in enumerate(order):
    xs, med, lo, hi = [], [], [], []
    for j, c in enumerate(clients):
        if not g[(v, c)]:
            continue
        m = mmm(g[(v, c)])
        xs.append(j + (i - 2) * wid); med.append(m[0]); lo.append(m[0] - m[1]); hi.append(m[2] - m[0])
    ax.bar(xs, med, wid * 0.92, yerr=[lo, hi], color=col[v], edgecolor="black", linewidth=0.4,
           hatch=hatch[v], label=names[v], error_kw={"elinewidth": 0.7, "capsize": 1.5})
ax.set_xticks(range(len(clients)))
ax.set_xticklabels([str(c) for c in clients])
ax.set_xlabel("Clients")
ax.set_ylabel("Groups granted (k/s)")
ax.grid(True, axis="y", lw=0.3, alpha=0.6)
ax.set_axisbelow(True)
ax.legend(loc="lower center", bbox_to_anchor=(0.45, 1.0), ncol=3, frameon=False,
          handlelength=1.2, columnspacing=0.8, handletextpad=0.4, borderaxespad=0.2)
fig.tight_layout(pad=0.3)
fig.savefig(FIG / "fig_groups.pdf", bbox_inches="tight", pad_inches=0.02)
plt.close(fig)

for k, n in sorted(stuck.items()):
    print(f"note: {k[0]} at {k[1]} clients never finished in {n} run(s); only finished runs are drawn")
print("wrote", ", ".join(p.name for p in sorted(FIG.glob("*.pdf"))))
