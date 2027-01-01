"""04 — Warm-Cache Eval Harness with Standard Dockerfile & Reusable Snapshots.

Builds a custom template directly from a standard Dockerfile with default compute sizing
(`default_vcpu`, `default_mem_mib`, `max_vcpu`, `max_mem_mib`) and live SSE log streaming,
warms a DuckDB benchmark cache, captures a persistent reusable memory snapshot
(`memory=True`), deletes the source builder VM, and fans out 10 parallel air-gapped
evaluation sandboxes from that snapshot.
"""

from __future__ import annotations

import asyncio
import os
import time
from dataclasses import dataclass
from pathlib import Path

from boxfab_sdk import AsyncBoxFabClient, EgressConfig

WARM_DATASET_SCRIPT = """\
import duckdb

con = duckdb.connect("/workspace/eval_cache.duckdb")
con.execute(
    '''
    CREATE OR REPLACE TABLE telemetry_events AS
    SELECT
        i AS event_id,
        'slice-' || LPAD(CAST((i % 10) + 1 AS VARCHAR), 2, '0') AS slice_id,
        (i % 17) * 1.25 + 10.0 AS latency_ms,
        CASE WHEN i % 23 = 0 THEN 0 ELSE 1 END AS ok
    FROM range(200000) t(i);
    '''
)
con.execute("CHECKPOINT;")
rows = con.execute("SELECT COUNT(*) FROM telemetry_events").fetchone()
print(f"Materialized warm DuckDB cache with {rows[0]} rows.")
con.close()
"""

EVAL_GRADER_SCRIPT = """\
import json
import sys
import duckdb

slice_id = sys.argv[1]
con = duckdb.connect("/workspace/eval_cache.duckdb", read_only=True)
row = con.execute(
    '''
    SELECT
        COUNT(*) AS total,
        ROUND(AVG(latency_ms), 2) AS avg_latency_ms,
        ROUND(100.0 * SUM(ok) / COUNT(*), 2) AS pass_rate_pct
    FROM telemetry_events
    WHERE slice_id = ?
    ''',
    [slice_id],
).fetchone()
con.close()
assert row is not None and row[0] == 20000
print(
    json.dumps(
        {
            "slice_id": slice_id,
            "rows": int(row[0]),
            "avg_latency_ms": float(row[1]),
            "pass_rate_pct": float(row[2]),
        }
    )
)
"""

EVAL_SLICES = [f"slice-{i:02d}" for i in range(1, 11)]


@dataclass(frozen=True)
class EvalOutcome:
    slice_id: str
    sandbox_id: str
    host_id: str
    passed: bool
    wall_ms: float
    payload: str


async def run_eval_episode(
    client: AsyncBoxFabClient,
    snapshot_id: str,
    slice_id: str,
) -> EvalOutcome:
    """Spawn one air-gapped eval sandbox from the warm memory snapshot and run its slice."""
    t0 = time.perf_counter()
    async with await client.sandboxes.create(
        snapshot_id,
        egress=EgressConfig(preset="deny"),
        ttl_seconds=300,
    ) as sbx:
        res = await sbx.exec(
            f"python3 /workspace/grade_task.py {slice_id}",
            timeout_seconds=60,
        )
        wall_ms = (time.perf_counter() - t0) * 1000.0
        return EvalOutcome(
            slice_id=slice_id,
            sandbox_id=sbx.sandbox_id,
            host_id=sbx.host_id,
            passed=res.ok,
            wall_ms=wall_ms,
            payload=(res.stdout if res.ok else res.stderr).strip(),
        )


async def main() -> None:
    keep_artifacts = os.environ.get("KEEP_ARTIFACTS", "0").strip() in ("1", "true", "yes")
    run_suffix = str(int(time.time()))[-6:]
    template_name = f"eval-duckdb-{run_suffix}"
    snapshot_alias = f"eval-cache-{run_suffix}"
    dockerfile_path = Path(__file__).resolve().parent.parent / "Dockerfile"

    created_template_id: str | None = None
    created_snapshot_id: str | None = None

    async with AsyncBoxFabClient() as client:
        try:
            # Step 1: Build custom template from standard Dockerfile with default compute sizing
            # and live SSE build logs.
            print(f"[build] Building template '{template_name}' from {dockerfile_path.name}...")
            build = await client.templates.build_from_dockerfile(
                template_name,
                dockerfile_path,
                ready_command="python3 -c 'import duckdb, pytest'",
                default_vcpu=4,
                default_mem_mib=4096,
                max_vcpu=8,
                max_mem_mib=16384,
                on_log=lambda line: print(f"  [{line.stage}] {line.line}"),
            )
            created_template_id = build.template_id
            template_ref = build.template_id or template_name
            print(
                f"[build] Ready template_id={template_ref} in {build.duration_ms} ms "
                f"(status={build.status}, defaults=4 vCPU / 4096 MiB, max=8 vCPU / 16384 MiB)"
            )

            # Step 2: Launch builder sandbox (inheriting template compute defaults),
            # warm dataset cache, and capture memory snapshot.
            builder = await client.sandboxes.create(
                template_ref,
                egress=EgressConfig(preset="deny"),
                ttl_seconds=600,
            )
            try:
                rc = builder.requested_compute
                vcpu_str = f"{rc.vcpu_milli / 1000:.1f}" if rc.vcpu_milli is not None else "?"
                print(
                    f"[builder] Launched {builder.sandbox_id} inheriting template defaults: "
                    f"vcpu={vcpu_str} (max {rc.max_vcpus}), "
                    f"mem={rc.mem_mib} MiB (max {rc.max_mem_mib} MiB)"
                )
                await builder.files.write("/workspace/warm_cache.py", WARM_DATASET_SCRIPT)
                await builder.files.write("/workspace/grade_task.py", EVAL_GRADER_SCRIPT)

                warm_res = await builder.exec(
                    "python3 /workspace/warm_cache.py",
                    timeout_seconds=60,
                )
                if not warm_res.ok:
                    raise RuntimeError(f"Cache warmup failed: {warm_res.stderr}")
                print(f"[builder] {warm_res.stdout.strip()}")

                # Warm OS page cache before snapshotting live RAM + disk.
                await builder.exec("python3 /workspace/grade_task.py slice-01")

                snap = await builder.create_snapshot(name=snapshot_alias, memory=True)
                created_snapshot_id = snap.snapshot_id
                print(
                    f"[snapshot] Captured {snap.snapshot_id} (alias={snap.name}, "
                    f"memory={snap.memory_captured}, "
                    f"mem={snap.mem_bytes // (1024 * 1024)} MiB, "
                    f"disk={snap.disk_bytes // (1024 * 1024)} MiB)"
                )
            finally:
                # Step 3: Destroy source builder VM BEFORE fan-out to prove persistence.
                await builder.destroy()
                print(f"[builder] Destroyed source VM {builder.sandbox_id}; snapshot persists.")

            # Step 4: Fan out 10 parallel air-gapped evaluation sandboxes from the memory snapshot.
            print(f"[eval] Fanning out {len(EVAL_SLICES)} parallel air-gapped sandboxes...")
            t_fanout = time.perf_counter()
            outcomes = await asyncio.gather(
                *[
                    run_eval_episode(client, created_snapshot_id, slice_id)
                    for slice_id in EVAL_SLICES
                ]
            )
            total_ms = (time.perf_counter() - t_fanout) * 1000.0

            hosts = sorted({o.host_id for o in outcomes})
            passed_count = sum(1 for o in outcomes if o.passed)
            for outcome in outcomes:
                status = "PASS" if outcome.passed else "FAIL"
                print(
                    f"  - {outcome.slice_id} [{status}] host={outcome.host_id} "
                    f"wall={outcome.wall_ms:.0f} ms -> {outcome.payload}"
                )

            print(
                f"\n[summary] {passed_count}/{len(outcomes)} slices passed in {total_ms:.0f} ms "
                f"across {len(hosts)} worker(s): {', '.join(hosts)}"
            )
        finally:
            if not keep_artifacts:
                if created_snapshot_id is not None:
                    await client.snapshots.delete(created_snapshot_id)
                    print(f"[cleanup] Deleted snapshot {created_snapshot_id}")
                if created_template_id is not None:
                    await client.templates.delete(created_template_id)
                    print(f"[cleanup] Deleted template {created_template_id}")


if __name__ == "__main__":
    asyncio.run(main())
