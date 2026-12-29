"""01 — Parallel Coding-Agent Speculation (fork x 4).

Warms a repository and Python test environment once, forks 4 isolated microVM branches
in <100 ms with distinct per-branch environment overrides, races 4 candidate patches
concurrently, harvests the winning git diff, and destroys losing branches immediately.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass

from boxfab_sdk import AsyncBoxFabClient, AsyncSandbox, ComputeSpec, EgressConfig

BASELINE_SOLVER = """\
def top_k_scores(values: list[int], k: int) -> list[int]:
    \"\"\"Return the k largest integers in descending order.\"\"\"
    # Buggy baseline: returns ascending order and breaks for k <= 0.
    return sorted(values)[:k]
"""

TEST_SUITE = """\
import random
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
"""


@dataclass(frozen=True)
class Candidate:
    strategy: str
    code: str


CANDIDATES: list[Candidate] = [
    Candidate(
        strategy="naive-bubble",
        code="""\
def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    # Intentionally quadratic to simulate a slow candidate that fails latency checks.
    out: list[int] = []
    pool = list(values)
    for _ in range(min(k, len(pool))):
        best = max(pool)
        out.append(best)
        pool.remove(best)
    return out
""",
    ),
    Candidate(
        strategy="wrong-dedup",
        code="""\
def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    # Buggy candidate: deduplicates tied scores and fails test_basic_ordering.
    return sorted(set(values), reverse=True)[:k]
""",
    ),
    Candidate(
        strategy="heapq-nlargest",
        code="""\
import heapq


def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    return heapq.nlargest(k, values)
""",
    ),
    Candidate(
        strategy="full-timsort",
        code="""\
def top_k_scores(values: list[int], k: int) -> list[int]:
    if k <= 0 or not values:
        return []
    return sorted(values, reverse=True)[:k]
""",
    ),
]


@dataclass
class BranchEvaluation:
    strategy: str
    branch: AsyncSandbox
    env_strategy: str
    passed: bool
    exit_code: int
    duration_ms: int
    output: str


async def evaluate_branch(branch: AsyncSandbox, candidate: Candidate) -> BranchEvaluation:
    """Apply one candidate implementation inside a forked branch and run pytest."""
    env_check = await branch.exec("echo $STRATEGY")
    env_strategy = env_check.stdout.strip()

    await branch.files.write("/workspace/repo/solver.py", candidate.code)
    test_res = await branch.exec(
        "cd /workspace/repo && .venv/bin/pytest -q",
        timeout_seconds=120,
    )
    combined_output = (test_res.stdout + test_res.stderr).strip()
    return BranchEvaluation(
        strategy=candidate.strategy,
        branch=branch,
        env_strategy=env_strategy,
        passed=test_res.ok,
        exit_code=test_res.exit_code,
        duration_ms=test_res.duration_ms,
        output=combined_output,
    )


async def main() -> None:
    async with (
        AsyncBoxFabClient() as client,
        await client.sandboxes.create(
            "base",
            compute=ComputeSpec(vcpu_milli=4000, max_vcpus=8, mem_mib=4096, max_mem_mib=16384),
            egress=EgressConfig(preset="packages"),
            ttl_seconds=900,
        ) as base,
    ):
        print(f"[base] Booted {base.sandbox_id} on host {base.host_id}")

        # Step 1: Warm repository and install test dependencies ONCE.
        setup_res = await base.exec(
            "mkdir -p /workspace/repo && cd /workspace/repo && "
            "git init -q && git config user.email 'agent@boxfab.io' && "
            "git config user.name 'BoxFab Agent' && "
            "uv venv -q .venv && uv pip install -q --python .venv/bin/python pytest",
            timeout_seconds=180,
        )
        if not setup_res.ok:
            raise RuntimeError(f"Base warmup failed: {setup_res.stderr}")

        await base.files.write("/workspace/repo/solver.py", BASELINE_SOLVER)
        await base.files.write("/workspace/repo/test_solver.py", TEST_SUITE)
        await base.exec(
            "cd /workspace/repo && git add solver.py test_solver.py && "
            "git commit -q -m 'Initial failing baseline'"
        )

        baseline_check = await base.exec("cd /workspace/repo && .venv/bin/pytest -q")
        print(f"[base] Warmed repo; baseline pytest exit_code={baseline_check.exit_code}")

        # Step 2: Fork 4 isolated microVM branches in <100 ms with per-branch env overrides.
        t0 = time.perf_counter()
        forked = await base.fork(
            count=len(CANDIDATES),
            ttl_seconds=600,
            branch_env_overrides=[
                {"STRATEGY": c.strategy, "CANDIDATE_ID": str(idx)}
                for idx, c in enumerate(CANDIDATES)
            ],
        )
        fork_ms = (time.perf_counter() - t0) * 1000.0
        print(
            f"[fork] Created {len(forked.branches)} branches in {fork_ms:.1f} ms "
            f"(checkpoint={forked.base_checkpoint.checkpoint_id})"
        )

        winner: BranchEvaluation | None = None
        try:
            # Step 3: Race all 4 candidate patches concurrently.
            evaluations = await asyncio.gather(
                *[
                    evaluate_branch(branch, candidate)
                    for branch, candidate in zip(forked.branches, CANDIDATES, strict=True)
                ]
            )

            for ev in evaluations:
                status = "PASS" if ev.passed else f"FAIL ({ev.exit_code})"
                print(
                    f"  - branch={ev.branch.sandbox_id} strategy={ev.strategy} "
                    f"env=$STRATEGY={ev.env_strategy} status={status} "
                    f"duration={ev.duration_ms} ms"
                )

            passing = sorted(
                (ev for ev in evaluations if ev.passed),
                key=lambda ev: ev.duration_ms,
            )
            if not passing:
                raise RuntimeError("No candidate patch passed the test suite.")

            winner = passing[0]
            losers = [
                ev.branch
                for ev in evaluations
                if ev.branch.sandbox_id != winner.branch.sandbox_id
            ]

            # Step 4: Destroy all losing branches immediately, then harvest the winning diff.
            await asyncio.gather(*(loser.destroy() for loser in losers))
            print(f"[cleanup] Destroyed {len(losers)} losing branches immediately.")

            diff_res = await winner.branch.exec("git -C /workspace/repo diff")
            print(
                f"\n[winner] Selected '{winner.strategy}' "
                f"(sandbox={winner.branch.sandbox_id}, {winner.duration_ms} ms):\n"
            )
            print(diff_res.stdout.strip())
        finally:
            # Ensure the winning branch (or any remaining branch on error) is cleaned up.
            if winner is not None:
                await winner.branch.destroy()
            else:
                await asyncio.gather(
                    *(branch.destroy() for branch in forked.branches),
                    return_exceptions=True,
                )


if __name__ == "__main__":
    asyncio.run(main())
