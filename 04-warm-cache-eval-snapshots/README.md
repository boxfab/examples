# 04 — Warm-Cache Eval Harness with Standard Dockerfile & Reusable Snapshots

Build a custom environment directly from a standard [`Dockerfile`](./Dockerfile) with live SSE build logs, hydrate a DuckDB benchmark cache once, capture a **persistent reusable memory snapshot (`memory=True`)**, delete the source builder VM, and fan out **10 parallel air-gapped evaluation sandboxes** directly from that snapshot.

- **Docs Guide:** [Warm-Cache Eval Harness with Reusable Snapshots](https://docs.boxfab.io/docs/guides/warm-cache-eval-harness)
- **BoxFab Primitives:** `templates.build_from_dockerfile(...)` with compute defaults (`default_vcpu`, `default_mem_mib`, `max_vcpu`, `max_mem_mib`) and live SSE streaming, `sbx.create_snapshot(memory=True)`, 25G LAN worker replication, `egress.preset = "deny"`

## Flow

1. **Build standard Dockerfile with compute defaults:** Stream real-time native image build logs via `templates.build_from_dockerfile(...)` / `templates.buildFromDockerfile(...)` while configuring `default_vcpu=4`, `default_mem_mib=4096`, `max_vcpu=8`, and `max_mem_mib=16384` on the resulting template.
2. **Warm cache once:** Launch a builder sandbox from the new template (inheriting the template's compute defaults automatically), materialize a 200,000-row DuckDB evaluation dataset at `/workspace/eval_cache.duckdb`, and warm OS page cache.
3. **Capture reusable memory snapshot:** Call `builder.create_snapshot(name=..., memory=True)` to persist RAM + disk state across rack workers.
4. **Delete source builder VM:** Destroy the builder sandbox immediately — proving the snapshot lives independently of its source VM.
5. **Fan out 10 parallel evals:** Launch 10 isolated air-gapped sandboxes (`egress.preset = "deny"`) concurrently from `snap.snapshot_id`, grade all 10 evaluation slices in parallel, inspect worker distribution (`host_id`), and tear everything down cleanly.

## Run

```bash
export BOXFAB_API_KEY="fab_live_..."

# Python (AsyncBoxFabClient)
python3 04-warm-cache-eval-snapshots/python/main.py

# TypeScript (Bun 1.4+ or Node 22+)
bun run 04-warm-cache-eval-snapshots/typescript/index.ts
```

## Storage & Cost Notes

- Reusable snapshots are billed at **`$0.08 / GiB-mo`** prorated to the second with **`$0` idle compute cost**.
- Pass `KEEP_ARTIFACTS=1` to preserve the generated template and snapshot after the script completes for inspection or reuse.
