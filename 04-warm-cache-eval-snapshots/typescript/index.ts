/**
 * 04 — Warm-Cache Eval Harness with Standard Dockerfile & Reusable Snapshots.
 *
 * Builds a custom template directly from a standard Dockerfile with default compute sizing
 * (`default_vcpu`, `default_mem_mib`, `max_vcpu`, `max_mem_mib`) and live SSE log streaming,
 * warms a DuckDB benchmark cache, captures a persistent reusable memory snapshot
 * (`memory: true`), deletes the source builder VM, and fans out 10 parallel air-gapped
 * evaluation sandboxes from that snapshot.
 */

import { readFile } from "node:fs/promises";
import { BoxFabClient } from "@boxfab/sdk";

const WARM_DATASET_SCRIPT = `import duckdb

con = duckdb.connect("/workspace/eval_cache.duckdb")
con.execute("""
    CREATE OR REPLACE TABLE telemetry_events AS
    SELECT
        i AS event_id,
        'slice-' || LPAD(CAST((i % 10) + 1 AS VARCHAR), 2, '0') AS slice_id,
        (i % 17) * 1.25 + 10.0 AS latency_ms,
        CASE WHEN i % 23 = 0 THEN 0 ELSE 1 END AS ok
    FROM range(200000) t(i);
""")
con.execute("CHECKPOINT;")
rows = con.execute("SELECT COUNT(*) FROM telemetry_events").fetchone()
print(f"Materialized warm DuckDB cache with {rows[0]} rows.")
con.close()
`;

const EVAL_GRADER_SCRIPT = `import json
import sys
import duckdb

slice_id = sys.argv[1]
con = duckdb.connect("/workspace/eval_cache.duckdb", read_only=True)
row = con.execute("""
    SELECT
        COUNT(*) AS total,
        ROUND(AVG(latency_ms), 2) AS avg_latency_ms,
        ROUND(100.0 * SUM(ok) / COUNT(*), 2) AS pass_rate_pct
    FROM telemetry_events
    WHERE slice_id = ?
""", [slice_id]).fetchone()
con.close()
assert row is not None and row[0] == 20000
print(json.dumps({
    "slice_id": slice_id,
    "rows": int(row[0]),
    "avg_latency_ms": float(row[1]),
    "pass_rate_pct": float(row[2]),
}))
`;

const EVAL_SLICES = Array.from({ length: 10 }, (_, idx) =>
  `slice-${String(idx + 1).padStart(2, "0")}`,
);

interface EvalOutcome {
  sliceId: string;
  sandboxId: string;
  hostId: string;
  passed: boolean;
  wallMs: number;
  payload: string;
}

async function runEvalEpisode(
  client: BoxFabClient,
  snapshotId: string,
  sliceId: string,
): Promise<EvalOutcome> {
  const t0 = performance.now();
  const sbx = await client.sandboxes.create({
    template: snapshotId,
    egress: { preset: "deny" },
    ttl_seconds: 300,
  });

  try {
    const res = await sbx.exec(`python3 /workspace/grade_task.py ${sliceId}`, {
      timeout_seconds: 60,
    });
    return {
      sliceId,
      sandboxId: sbx.sandboxId,
      hostId: sbx.hostId,
      passed: res.exit_code === 0,
      wallMs: performance.now() - t0,
      payload: (res.exit_code === 0 ? res.stdout : res.stderr).trim(),
    };
  } finally {
    await sbx.destroy();
  }
}

async function main(): Promise<void> {
  const keepArtifacts = ["1", "true", "yes"].includes(
    (process.env.KEEP_ARTIFACTS ?? "0").trim().toLowerCase(),
  );
  const runSuffix = String(Math.floor(Date.now() / 1000)).slice(-6);
  const templateName = `eval-duckdb-${runSuffix}`;
  const snapshotAlias = `eval-cache-${runSuffix}`;
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");

  const client = new BoxFabClient();
  let createdTemplateId: string | null = null;
  let createdSnapshotId: string | null = null;

  try {
    // Step 1: Build custom template from standard Dockerfile with default compute sizing
    // and live SSE build logs.
    console.log(`[build] Building template '${templateName}' from Dockerfile...`);
    const build = await client.templates.buildFromDockerfile({
      name: templateName,
      dockerfile,
      ready_command: "python3 -c 'import duckdb, pytest'",
      default_vcpu: 4,
      default_mem_mib: 4096,
      max_vcpu: 8,
      max_mem_mib: 16384,
      onLog: (line) => console.log(`  [${line.stage}] ${line.line}`),
    });
    createdTemplateId = build.template_id;
    const templateRef = build.template_id ?? templateName;
    console.log(
      `[build] Ready template_id=${templateRef} in ${build.duration_ms} ms ` +
        `(status=${build.status}, defaults=4 vCPU / 4096 MiB, max=8 vCPU / 16384 MiB)`,
    );

    // Step 2: Launch builder sandbox (inheriting template compute defaults),
    // warm dataset cache, and capture memory snapshot.
    const builder = await client.sandboxes.create({
      template: templateRef,
      egress: { preset: "deny" },
      ttl_seconds: 600,
    });

    try {
      const rc = builder.data.requested_compute;
      console.log(
        `[builder] Launched ${builder.sandboxId} inheriting template defaults: ` +
          `vcpu=${(rc.vcpu_milli / 1000).toFixed(1)} (max ${rc.max_vcpus}), ` +
          `mem=${rc.mem_mib} MiB (max ${rc.max_mem_mib} MiB)`,
      );
      await builder.files.write("/workspace/warm_cache.py", WARM_DATASET_SCRIPT);
      await builder.files.write("/workspace/grade_task.py", EVAL_GRADER_SCRIPT);

      const warmRes = await builder.exec("python3 /workspace/warm_cache.py", {
        timeout_seconds: 60,
      });
      if (warmRes.exit_code !== 0) {
        throw new Error(`Cache warmup failed: ${warmRes.stderr}`);
      }
      console.log(`[builder] ${warmRes.stdout.trim()}`);

      // Warm OS page cache before snapshotting live RAM + disk.
      await builder.exec("python3 /workspace/grade_task.py slice-01");

      const snap = await builder.createSnapshot({ name: snapshotAlias, memory: true });
      createdSnapshotId = snap.snapshot_id;
      console.log(
        `[snapshot] Captured ${snap.snapshot_id} (alias=${snap.name ?? "none"}, ` +
          `memory=${snap.memory_captured}, ` +
          `mem=${Math.floor(snap.mem_bytes / (1024 * 1024))} MiB, ` +
          `disk=${Math.floor(snap.disk_bytes / (1024 * 1024))} MiB)`,
      );
    } finally {
      // Step 3: Destroy source builder VM BEFORE fan-out to prove persistence.
      await builder.destroy();
      console.log(`[builder] Destroyed source VM ${builder.sandboxId}; snapshot persists.`);
    }

    // Step 4: Fan out 10 parallel air-gapped evaluation sandboxes from the memory snapshot.
    console.log(`[eval] Fanning out ${EVAL_SLICES.length} parallel air-gapped sandboxes...`);
    const tFanout = performance.now();
    const outcomes = await Promise.all(
      EVAL_SLICES.map((sliceId) => runEvalEpisode(client, createdSnapshotId!, sliceId)),
    );
    const totalMs = performance.now() - tFanout;

    const hosts = [...new Set(outcomes.map((o) => o.hostId))].sort();
    const passedCount = outcomes.filter((o) => o.passed).length;
    for (const outcome of outcomes) {
      const status = outcome.passed ? "PASS" : "FAIL";
      console.log(
        `  - ${outcome.sliceId} [${status}] host=${outcome.hostId} ` +
          `wall=${outcome.wallMs.toFixed(0)} ms -> ${outcome.payload}`,
      );
    }

    console.log(
      `\n[summary] ${passedCount}/${outcomes.length} slices passed in ${totalMs.toFixed(0)} ms ` +
        `across ${hosts.length} worker(s): ${hosts.join(", ")}`,
    );
  } finally {
    if (!keepArtifacts) {
      if (createdSnapshotId) {
        await client.snapshots.delete(createdSnapshotId);
        console.log(`[cleanup] Deleted snapshot ${createdSnapshotId}`);
      }
      if (createdTemplateId) {
        await client.templates.delete(createdTemplateId);
        console.log(`[cleanup] Deleted template ${createdTemplateId}`);
      }
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
