"""02 — Zero-Secret Autonomous Coding Agent.

Launches a hardened non-root `agent-claude` or `agent-codex` sandbox with
`egress.preset = "ai_apis"` and host-side `SecretBinding` entries, proving that:
1. Guest processes run strictly non-root with `sudo` removed.
2. Guest environment variables hold only opaque `bf_sec_...` placeholders.
3. Unauthorized outbound hosts are blocked by the curated `ai_apis` firewall.
4. Outbound HTTPS API calls to allowlisted AI/GitHub hosts authenticate transparently.
"""

from __future__ import annotations

import os

from boxfab_sdk import BoxFabClient, ComputeSpec, EgressConfig, SecretBinding

SAMPLE_APP = """\
def calculate_discount(price_cents: int, pct: int) -> int:
    \"\"\"Return discounted price in integer cents.\"\"\"
    if price_cents < 0 or not (0 <= pct <= 100):
        raise ValueError("invalid discount inputs")
    # Deliberate off-by-one rounding bug for the autonomous agent to fix.
    return price_cents - (price_cents * pct) // 100 - 1
"""

SAMPLE_TEST = """\
import unittest
from pricing import calculate_discount


class PricingTests(unittest.TestCase):
    def test_zero_discount(self) -> None:
        self.assertEqual(calculate_discount(1000, 0), 1000)

    def test_ten_percent_discount(self) -> None:
        self.assertEqual(calculate_discount(1000, 10), 900)

    def test_full_discount(self) -> None:
        self.assertEqual(calculate_discount(500, 100), 0)


if __name__ == "__main__":
    unittest.main()
"""

REAL_SECRET_PREFIXES = ("sk-ant-", "sk-proj-", "ghp_", "github_pat_")


def main() -> None:
    agent_choice = os.environ.get("BOXFAB_AGENT", "claude").strip().lower()
    include_github = os.environ.get("INCLUDE_GITHUB_SECRET", "0").strip() in ("1", "true", "yes")

    if agent_choice == "codex":
        template = "agent-codex"
        primary_secret = SecretBinding(
            env_var="OPENAI_API_KEY",
            secret_ref=os.environ.get("OPENAI_SECRET_REF", "OPENAI_API_KEY"),
            allowed_hosts=["api.openai.com"],
            header_name="Authorization",
        )
        api_probe_cmd = (
            'curl -sS -o /dev/null -w "%{http_code}" '
            '-H "Authorization: Bearer $OPENAI_API_KEY" '
            "https://api.openai.com/v1/models"
        )
        agent_cmd = (
            "cd /workspace/app && "
            'codex exec "Fix the bug in pricing.py so `python3 -m unittest` passes cleanly."'
        )
    else:
        template = "agent-claude"
        primary_secret = SecretBinding(
            env_var="ANTHROPIC_API_KEY",
            secret_ref=os.environ.get("ANTHROPIC_SECRET_REF", "ANTHROPIC_API_KEY"),
            allowed_hosts=["api.anthropic.com"],
            header_name="x-api-key",
        )
        api_probe_cmd = (
            'curl -sS -o /dev/null -w "%{http_code}" '
            '-H "x-api-key: $ANTHROPIC_API_KEY" '
            '-H "anthropic-version: 2023-06-01" '
            "https://api.anthropic.com/v1/models"
        )
        agent_cmd = (
            "cd /workspace/app && "
            'claude -p "Fix the bug in pricing.py so `python3 -m unittest` passes cleanly." '
            "--output-format json"
        )

    secrets = [primary_secret]
    allow_domains: list[str] = []
    if include_github:
        secrets.append(
            SecretBinding(
                env_var="GITHUB_TOKEN",
                secret_ref=os.environ.get("GITHUB_SECRET_REF", "GITHUB_TOKEN"),
                allowed_hosts=["api.github.com"],
                header_name="Authorization",
            )
        )
        allow_domains.append("api.github.com")

    with (
        BoxFabClient() as client,
        client.sandboxes.create(
            template,
            compute=ComputeSpec(vcpu_milli=4000, max_vcpus=16, mem_mib=4096, max_mem_mib=16384),
            egress=EgressConfig(preset="ai_apis", allow_domains=allow_domains),
            secrets=secrets,
            ttl_seconds=1800,
        ) as sbx,
    ):
        print(f"[sandbox] Launched {sbx.sandbox_id} from '{template}' (egress=ai_apis)")

        # 1. Verify non-root confinement and absence of sudo.
        confinement = sbx.exec(
            'echo "user=$(id -un) uid=$(id -u) sudo=$(command -v sudo || echo removed)"'
        )
        print(f"[security] Confinement: {confinement.stdout.strip()}")

        # 2. Prove guest RAM only holds opaque `bf_sec_...` placeholders.
        for binding in secrets:
            check = sbx.exec(
                f'python3 -c "import os; v = os.environ.get({binding.env_var!r}, \'\'); '
                'print(v[:18])"'
            )
            observed = check.stdout.strip()
            if any(observed.startswith(prefix) for prefix in REAL_SECRET_PREFIXES):
                raise AssertionError(f"Real credential leaked into guest for {binding.env_var}")
            if not observed.startswith("bf_sec_"):
                raise AssertionError(
                    f"Expected opaque bf_sec_ placeholder for {binding.env_var}, "
                    f"got {observed!r}"
                )
            print(
                f"[security] Guest env {binding.env_var} = {observed}... "
                "(opaque placeholder — real key stays on host)"
            )

        # 3. Prove unauthorized outbound hosts are blocked by `egress.preset = "ai_apis"`.
        blocked = sbx.exec(
            "curl -sS --max-time 5 https://example.com > /dev/null 2>&1 "
            "&& echo ALLOWED || echo BLOCKED"
        )
        print(f"[egress] Probe to unauthorized host example.com -> {blocked.stdout.strip()}")

        # 4. Prove transparent host-side credential injection on allowlisted HTTPS APIs.
        probe = sbx.exec(api_probe_cmd, timeout_seconds=30)
        print(
            f"[egress] Authenticated probe to {primary_secret.allowed_hosts[0]} "
            f"-> HTTP {probe.stdout.strip()}"
        )
        if include_github:
            gh_probe = sbx.exec(
                'curl -sS -o /dev/null -w "%{http_code}" '
                '-H "Authorization: Bearer $GITHUB_TOKEN" '
                '-H "User-Agent: boxfab-examples" '
                "https://api.github.com/user",
                timeout_seconds=30,
            )
            print(
                "[egress] Authenticated probe to api.github.com -> "
                f"HTTP {gh_probe.stdout.strip()}"
            )

        # 5. Seed a small git repository and run the autonomous coding agent headlessly.
        sbx.exec(
            "mkdir -p /workspace/app && cd /workspace/app && git init -q && "
            "git config user.email 'agent@boxfab.io' && git config user.name 'BoxFab Agent'"
        )
        sbx.files.write("/workspace/app/pricing.py", SAMPLE_APP)
        sbx.files.write("/workspace/app/test_pricing.py", SAMPLE_TEST)
        sbx.exec("cd /workspace/app && git add . && git commit -q -m 'Seed failing test'")

        print(f"[agent] Running headless {template} session...")
        run_res = sbx.exec(agent_cmd, timeout_seconds=300)
        print(f"[agent] Exit code: {run_res.exit_code} ({run_res.duration_ms} ms)")

        verify = sbx.exec("cd /workspace/app && python3 -m unittest -v")
        print(f"[verify] Unit tests exit_code={verify.exit_code}")

        diff = sbx.exec("git -C /workspace/app diff")
        if diff.stdout.strip():
            print("\n[diff] Patch produced by zero-secret coding agent:\n")
            print(diff.stdout.strip())


if __name__ == "__main__":
    main()
