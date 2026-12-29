/**
 * 01 — Parallel Coding-Agent Speculation (fork x 4).
 *
 * Warms a repository and Python test environment once, forks 4 isolated microVM branches
 * in <100 ms with distinct per-branch environment overrides, races 4 candidate patches
 * concurrently, harvests the winning git diff, and destroys losing branches immediately.
 */

import { BoxFabClient, type Sandbox } from "@boxfab/sdk";

const BASELINE_SOLVER = `def top_k_scores(values: list[int], k: int) -> list[int]:
    """Return the k largest integers in descending order."""
    # Buggy baseline: returns ascending order and breaks for k <= 0.
    return sorted(values)[:k]
`;

const TEST_SUITE = `import random
import time

from solver import top_k_scores


def test_basic_ordering() -> None:
    assert top_k_scores([5, 1, 9, 3, 9, 2], 3) == [9, 9, 5]


def test_edge_cases() -> None:
    assert top_k_scores([], 3) == []
    assert top_k_scores([4, 2, 7], 0) == []
    assert top_k_scores([4, 2, 7], 10) == [7, 4, 2]
    assert top_k_scores([-10, -3, -20, -1], 2) == [-1, -3]


def test_large_input_budget() -> None:
    rng = random.Random(42)
    data = [rng.randint(-1_000_000, 1_000_000) for _ in range(150_000)]
    start = time.perf_counter()
    result = top_k_scores(data, 10)
    elapsed_ms = (time.perf_counter() - start) * 1000.0
    assert result == sorted(data, reverse=True)[:10]
    assert elapsed_ms < 250.0, f"too slow: {elapsed_ms:.1f} ms"
`;

interface Candidate {
  strategy: string;
  code: string;
}

const CANDIDATES: Candidate[] = [
  {
    strategy: "naive-bubble",
    code: `def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    out: list[int] = []
    pool = list(values)
    for _ in range(min(k, len(pool))):
        best = max(pool)
        out.append(best)
        pool.remove(best)
    return out
`,
  },
  {
    strategy: "wrong-dedup",
    code: `def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    return sorted(set(values), reverse=True)[:k]
`,
  },
  {
    strategy: "heapq-nlargest",
    code: `import heapq


def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    return heapq.nlargest(k, values)
`,
  },
  {
    strategy: "full-timsort",
    code: `def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    return sorted(values, reverse=True)[:k]
`,
  },
];

interface BranchEvaluation {
  strategy: string;
  branch: Sandbox;
  envStrategy: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  output: string;
}

async function evaluateBranch(branch: Sandbox, candidate: Candidate): Promise<BranchEvaluation> {
  const envCheck = await branch.exec("echo $STRATEGY");
  const envStrategy = envCheck.stdout.trim();

  await branch.files.write("/workspace/repo/solver.py", candidate.code);
  const testRes = await branch.exec("cd /workspace/repo && .venv/bin/pytest -q", {
    timeout_seconds: 120,
  });

  return {
    strategy: candidate.strategy,
    branch,
    envStrategy,
    passed: testRes.exit_code === 0,
    exitCode: testRes.exit_code,
    durationMs: testRes.duration_ms,
    output: `${testRes.stdout}${testRes.stderr}`.trim(),
  };
}

async function main(): Promise<void> {
  const client = new BoxFabClient();

  const base = await client.sandboxes.create({
    template: "base",
    compute: { vcpu_milli: 4000, max_vcpus: 8, mem_mib: 4096, max_mem_mib: 16384 },
    egress: { preset: "packages" },
    ttl_seconds: 900,
  });

  try {
    console.log(`[base] Booted ${base.sandboxId} on host ${base.hostId}`);

    // Step 1: Warm repository and install test dependencies ONCE.
    const setupRes = await base.exec(
      "mkdir -p /workspace/repo && cd /workspace/repo && " +
        "git init -q && git config user.email 'agent@boxfab.io' && " +
        "git config user.name 'BoxFab Agent' && " +
        "uv venv -q .venv && uv pip install -q --python .venv/bin/python pytest",
      { timeout_seconds: 180 },
    );
    if (setupRes.exit_code !== 0) {
      throw new Error(`Base warmup failed: ${setupRes.stderr}`);
    }

    await base.files.write("/workspace/repo/solver.py", BASELINE_SOLVER);
    await base.files.write("/workspace/repo/test_solver.py", TEST_SUITE);
    await base.exec(
      "cd /workspace/repo && git add solver.py test_solver.py && " +
        "git commit -q -m 'Initial failing baseline'",
    );

    const baselineCheck = await base.exec("cd /workspace/repo && .venv/bin/pytest -q");
    console.log(`[base] Warmed repo; baseline pytest exit_code=${baselineCheck.exit_code}`);

    // Step 2: Fork 4 isolated microVM branches in <100 ms with per-branch env overrides.
    const t0 = performance.now();
    const forked = await base.fork({
      count: CANDIDATES.length,
      ttl_seconds: 600,
      branch_env_overrides: CANDIDATES.map((c, idx) => ({
        STRATEGY: c.strategy,
        CANDIDATE_ID: String(idx),
      })),
    });
    const forkMs = performance.now() - t0;
    console.log(
      `[fork] Created ${forked.branches.length} branches in ${forkMs.toFixed(1)} ms ` +
        `(checkpoint=${forked.base_checkpoint.checkpoint_id})`,
    );

    let winner: BranchEvaluation | undefined;
    try {
      // Step 3: Race all 4 candidate patches concurrently.
      const evaluations = await Promise.all(
        forked.branches.map((branch, idx) => evaluateBranch(branch, CANDIDATES[idx]!)),
      );

      for (const ev of evaluations) {
        const status = ev.passed ? "PASS" : `FAIL (${ev.exitCode})`;
        console.log(
          `  - branch=${ev.branch.sandboxId} strategy=${ev.strategy} ` +
            `env=$STRATEGY=${ev.envStrategy} status=${status} duration=${ev.durationMs} ms`,
        );
      }

      const passing = evaluations
        .filter((ev) => ev.passed)
        .sort((a, b) => a.durationMs - b.durationMs);
      if (passing.length === 0) {
        throw new Error("No candidate patch passed the test suite.");
      }

      winner = passing[0]!;
      const losers = evaluations
        .filter((ev) => ev.branch.sandboxId !== winner!.branch.sandboxId)
        .map((ev) => ev.branch);

      // Step 4: Destroy all losing branches immediately, then harvest the winning diff.
      await Promise.all(losers.map((loser) => loser.destroy()));
      console.log(`[cleanup] Destroyed ${losers.length} losing branches immediately.`);

      const diffRes = await winner.branch.exec("git -C /workspace/repo diff");
      console.log(
        `\n[winner] Selected '${winner.strategy}' ` +
          `(sandbox=${winner.branch.sandboxId}, ${winner.durationMs} ms):\n`,
      );
      console.log(diffRes.stdout.trim());
    } finally {
      if (winner) {
        await winner.branch.destroy();
      } else {
        await Promise.allSettled(forked.branches.map((branch) => branch.destroy()));
      }
    }
  } finally {
    await base.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
