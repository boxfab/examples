# 01 — Parallel Coding-Agent Speculation (`fork × 4`)

Prepare a warm repository and dependency environment **once**, fork **4 isolated microVM branches in `<100 ms`** with distinct per-branch environment overrides, race four candidate patches concurrently, harvest the winning `git diff`, and destroy losing branches immediately.

- **Docs Guide:** [Parallel Coding-Agent Speculation](https://docs.boxfab.io/docs/guides/parallel-agent-speculation)
- **BoxFab Primitives:** `sbx.fork(count=4, branch_env_overrides=[...])`, instant copy-on-write disk cloning, demand-paged memory branching, `egress.preset = "packages"`

## Flow

1. **Warm once:** Boot a single `base` sandbox (`4 vCPU / 4 GiB`), create a sample Python repository under `/workspace/repo`, install `pytest` once with `uv`, and verify the baseline tests fail.
2. **Fork × 4 (`<100 ms`):** Split the warm microVM into 4 independent branches with per-branch `STRATEGY` and `CANDIDATE_ID` environment overrides. Every branch inherits the exact warm filesystem and page cache.
3. **Evaluate concurrently:** Apply a distinct candidate patch to each branch and run `pytest -q` plus a deterministic micro-benchmark in parallel.
4. **Harvest winner & destroy losers:** Pick the fastest passing branch, extract its `git diff`, immediately destroy all losing branches, and tear down the winning and base sandboxes cleanly.

## Run

```bash
export BOXFAB_API_KEY="fab_live_..."

# Python (AsyncBoxFabClient)
python3 01-parallel-agent-fork/python/main.py

# TypeScript (Bun 1.4+ or Node 22+)
bun run 01-parallel-agent-fork/typescript/index.ts
```

## Why This Pattern Wins on BoxFab

- **Zero repeated setup:** Dependency hydration and build warmup happen once; memory-snapshot branching eliminates 4× cold starts.
- **Hybrid consumed-vCPU billing:** Short speculative test sweeps pay only for actual CPU consumed (`$0.036/consumed vCPU-hr`) plus a low slot reservation (`$0.004/provisioned vCPU-hr`).
- **Scales up to 32 branches:** Increase `count` up to `32` via the SDK for best-of-N coding-agent sweeps.
