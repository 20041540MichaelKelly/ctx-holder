#!/usr/bin/env python3
"""Draw the paper's figures from bench/results/summary.json into docs/figures/.
Usage: python3 bench/figures.py   (needs matplotlib)"""
import json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "docs", "figures")
os.makedirs(OUT, exist_ok=True)
S = json.load(open(os.path.join(HERE, "results", "summary.json")))

BLUE, GREY, INK, QUIET = "#2f6fdb", "#a3a3a3", "#1f1f1f", "#6b6b6b"
plt.rcParams.update({"font.size": 11, "axes.spines.top": False, "axes.spines.right": False,
                     "axes.edgecolor": "#cccccc", "axes.labelcolor": QUIET, "xtick.color": QUIET, "ytick.color": QUIET})

# 1. recall vs budget, two panels
budgets = [1000, 2000, 4000, 8000, 16000]
series = [("wholeBm25", "Whole files, BM25", GREY, "-"), ("wholeFused", "Whole files, fused ranking", GREY, "--"),
          ("frugalPrune", "Frugal Context", BLUE, "-")]
fig, axes = plt.subplots(1, 2, figsize=(11, 4.4), sharey=True)
for ax, (key, title) in zip(axes, [("fileRecall", "File recall: changed files in context"),
                                   ("evidenceRecall", "Evidence recall: edited identifiers in context")]):
    for m, name, col, ls in series:
        ys = [S["byBudget"][str(b)][m][key] * 100 for b in budgets]
        ax.plot(budgets, ys, ls, color=col, lw=2.6 if m == "frugalPrune" else 1.8, marker="o", ms=5, label=name)
        if m in ("frugalPrune", "wholeBm25"):
            for b, y in zip(budgets, ys):
                ax.annotate(f"{y:.0f}%", (b, y), textcoords="offset points", xytext=(0, 8 if m == "frugalPrune" else -15),
                            ha="center", fontsize=9, color=INK if m == "frugalPrune" else QUIET,
                            fontweight="bold" if m == "frugalPrune" else "normal")
    ax.set_xscale("log", base=2)
    ax.set_xticks(budgets, ["1k", "2k", "4k", "8k", "16k"])
    ax.set_ylim(0, 100)
    ax.set_title(title, loc="left", fontsize=11, color=INK)
    ax.grid(axis="y", color="#eeeeee")
    ax.set_xlabel("Token budget (estimated, 4 chars per token)")
axes[0].set_ylabel("%")
axes[0].legend(frameon=False, loc="upper left", fontsize=9)
fig.suptitle("Frugal Context holds about twice as much of the needed code at 4,000 tokens", x=0.01, ha="left", fontsize=13, color=INK)
fig.text(0.01, 0.005, "900 commits from express, flask, cobra, hono, requests, gin. Source: bench/results/summary.json", fontsize=8, color=QUIET)
fig.tight_layout(rect=(0, 0.03, 1, 0.95))
fig.savefig(os.path.join(OUT, "recall-vs-budget.png"), dpi=160)

# 2. tokens until every changed file is present
repos = ["flask", "cobra", "requests", "gin", "express", "hono"]
rows = [("All 900 commits", S["need"]["wholeBm25"]["median"], S["need"]["skelFused"]["median"])] + \
       [(r, S["need"]["wholeBm25"]["perRepo"][r], S["need"]["skelFused"]["perRepo"][r]) for r in repos]
fig, ax = plt.subplots(figsize=(10, 4.6))
for i, (name, whole, skel) in enumerate(rows):
    y = len(rows) - 1 - i
    ax.plot([skel, whole], [y, y], color=GREY, lw=2, zorder=1)
    ax.scatter([whole], [y], color=GREY, s=60, zorder=2)
    ax.scatter([skel], [y], color=BLUE, s=70, zorder=3)
    ax.annotate(f"{whole:,}", (whole, y), xytext=(8, -4), textcoords="offset points", fontsize=9, color=QUIET)
    ax.annotate(f"{skel:,}", (skel, y), xytext=(0, 8), textcoords="offset points", ha="center", fontsize=9, color=INK, fontweight="bold")
    ax.annotate(f"{whole / skel:.1f}x fewer", (1.0, y), xycoords=("axes fraction", "data"), xytext=(10, -4),
                textcoords="offset points", fontsize=10, color=INK, fontweight="bold" if i == 0 else "normal")
ax.set_yticks(range(len(rows)), [r[0] for r in reversed(rows)])
ax.set_xlim(0, 30000)
ax.set_xlabel("Median estimated tokens until every changed file is in context")
ax.grid(axis="x", color="#eeeeee")
ax.scatter([], [], color=GREY, label="Whole files, BM25 ranking")
ax.scatter([], [], color=BLUE, label="Skeletons, fused ranking (Frugal Context)")
ax.legend(frameon=False, loc="lower right", fontsize=9)
ax.set_title("Skeletons need about a quarter of the tokens to include every changed file", loc="left", fontsize=13, color=INK)
fig.tight_layout(rect=(0, 0, 0.9, 1))
fig.savefig(os.path.join(OUT, "tokens-to-full-recall.png"), dpi=160)
print("wrote", os.listdir(OUT))
