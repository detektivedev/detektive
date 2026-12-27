# ReviewBench Prototypes

> **Experimental research harnesses.** These scripts are kept in the repository for reproducible ablation studies against [ReviewBench](https://github.com/review-bench/ReviewBench) and are **not** published in Detektive's npm packages.

## Scripts

- `reviewbench-poc.mjs` — runs Detektive's production pipeline and archived strategies from `packages/engine/src/prototypes/` against ReviewBench PRs and scores them with ReviewBench's judge.
- `run-crg-bench.mjs` — A/B benchmark comparing Detektive baseline against code-graph-augmented variants.
- `run-revengine-poc.mjs` — runs upstream `laude-institute/rev-engine` on the same PRs for apples-to-apples comparisons.
- `reviewbench-ui.mjs` — zero-dependency local HTTP dashboard for inspecting run artifacts.

## Prerequisites

Build the workspace first so `packages/engine/dist` and `packages/llm/dist` exist:

```bash
pnpm build
```

All temporary clones and run outputs default to `$TMPDIR/detektive-reviewbench` (override with `DETEKTIVE_BENCH_TMP` or `--out-dir` / `--reviewbench-dir`).

```bash
# Dry-run with 0 LLM calls
node prototypes/reviewbench/reviewbench-poc.mjs --dry-run
```
