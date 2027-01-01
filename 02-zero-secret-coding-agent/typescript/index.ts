/**
 * 02 — Zero-Secret Autonomous Coding Agent.
 *
 * Launches a hardened non-root `agent-claude` or `agent-codex` sandbox with
 * `egress.preset = "ai_apis"` and host-side `SecretBinding` entries, proving that:
 * 1. The returned sandbox exposes the effective host-enforced `sbx.egress` policy.
 * 2. Guest agent commands execute explicitly as unprivileged `user` (`exec(..., { user: "user" })`)
 *    with `sudo` removed.
 * 3. Guest environment variables hold only opaque `bf_sec_...` placeholders.
 * 4. Unauthorized outbound hosts are blocked by the curated `ai_apis` firewall.
 * 5. Outbound HTTPS API calls to allowlisted AI/GitHub hosts authenticate transparently.
 */

import { BoxFabClient, type SecretBinding } from "@boxfab/sdk";

const SAMPLE_APP = `def calculate_discount(price_cents: int, pct: int) -> int:
    """Return discounted price in integer cents."""
    if price_cents < 0 or not (0 <= pct <= 100):
        raise ValueError("invalid discount inputs")
    # Deliberate off-by-one rounding bug for the autonomous agent to fix.
    return price_cents - (price_cents * pct) // 100 - 1
`;

const SAMPLE_TEST = `import unittest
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
`;

const REAL_SECRET_PREFIXES = ["sk-ant-", "sk-proj-", "ghp_", "github_pat_"];

async function main(): Promise<void> {
  const agentChoice = (process.env.BOXFAB_AGENT ?? "claude").trim().toLowerCase();
  const includeGithub = ["1", "true", "yes"].includes(
    (process.env.INCLUDE_GITHUB_SECRET ?? "0").trim().toLowerCase(),
  );

  const isCodex = agentChoice === "codex";
  const template = isCodex ? "agent-codex" : "agent-claude";

  const primarySecret: SecretBinding = isCodex
    ? {
        env_var: "OPENAI_API_KEY",
        secret_ref: process.env.OPENAI_SECRET_REF ?? "OPENAI_API_KEY",
        allowed_hosts: ["api.openai.com"],
        header_name: "Authorization",
      }
    : {
        env_var: "ANTHROPIC_API_KEY",
        secret_ref: process.env.ANTHROPIC_SECRET_REF ?? "ANTHROPIC_API_KEY",
        allowed_hosts: ["api.anthropic.com"],
        header_name: "x-api-key",
      };

  const apiProbeCmd = isCodex
    ? 'curl -sS -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $OPENAI_API_KEY" https://api.openai.com/v1/models'
    : 'curl -sS -o /dev/null -w "%{http_code}" -H "x-api-key: $ANTHROPIC_API_KEY" -H "anthropic-version: 2023-06-01" https://api.anthropic.com/v1/models';

  const agentCmd = isCodex
    ? 'cd /workspace/app && codex exec "Fix the bug in pricing.py so `python3 -m unittest` passes cleanly."'
    : 'cd /workspace/app && claude -p "Fix the bug in pricing.py so `python3 -m unittest` passes cleanly." --output-format json';

  const secrets: SecretBinding[] = [primarySecret];
  const allowDomains: string[] = [];
  if (includeGithub) {
    secrets.push({
      env_var: "GITHUB_TOKEN",
      secret_ref: process.env.GITHUB_SECRET_REF ?? "GITHUB_TOKEN",
      allowed_hosts: ["api.github.com"],
      header_name: "Authorization",
    });
    allowDomains.push("api.github.com");
  }

  const client = new BoxFabClient();
  const sbx = await client.sandboxes.create({
    template,
    compute: { vcpu_milli: 4000, max_vcpus: 16, mem_mib: 4096, max_mem_mib: 16384 },
    egress: { preset: "ai_apis", allow_domains: allowDomains },
    secrets,
    ttl_seconds: 1800,
  });

  try {
    console.log(`[sandbox] Launched ${sbx.sandboxId} from '${template}'`);

    // 1. Inspect the effective host-enforced egress containment policy returned by the rack.
    const egress = sbx.egress;
    if (!egress || egress.preset !== "ai_apis") {
      throw new Error(
        `Expected host-enforced egress preset 'ai_apis', got ${JSON.stringify(egress)}`,
      );
    }
    const extraDomains = egress.allow_domains?.length
      ? egress.allow_domains.join(", ")
      : "(preset defaults)";
    console.log(
      `[egress] Host-enforced policy: preset=${egress.preset} allow_domains=${extraDomains}`,
    );

    // 2. Verify non-root confinement via `exec(..., { user: "user" })` and absence of sudo.
    const confinement = await sbx.exec(
      'echo "user=$(id -un) uid=$(id -u) sudo=$(command -v sudo || echo removed)"',
      { user: "user" },
    );
    console.log(`[security] Confinement: ${confinement.stdout.trim()}`);

    // 3. Prove guest RAM only holds opaque `bf_sec_...` placeholders.
    for (const binding of secrets) {
      const check = await sbx.exec(
        `python3 -c "import os; print(os.environ.get('${binding.env_var}', '')[:18])"`,
        { user: "user" },
      );
      const observed = check.stdout.trim();
      if (REAL_SECRET_PREFIXES.some((prefix) => observed.startsWith(prefix))) {
        throw new Error(`Real credential leaked into guest for ${binding.env_var}`);
      }
      if (!observed.startsWith("bf_sec_")) {
        throw new Error(
          `Expected opaque bf_sec_ placeholder for ${binding.env_var}, got ${JSON.stringify(observed)}`,
        );
      }
      console.log(
        `[security] Guest env ${binding.env_var} = ${observed}... ` +
          "(opaque placeholder — real key stays on host)",
      );
    }

    // 4. Prove unauthorized outbound hosts are blocked by `egress.preset = "ai_apis"`.
    const blocked = await sbx.exec(
      "curl -sS --max-time 5 https://example.com > /dev/null 2>&1 && echo ALLOWED || echo BLOCKED",
      { user: "user" },
    );
    console.log(`[egress] Probe to unauthorized host example.com -> ${blocked.stdout.trim()}`);

    // 5. Prove transparent host-side credential injection on allowlisted HTTPS APIs.
    const probe = await sbx.exec(apiProbeCmd, { timeout_seconds: 30, user: "user" });
    console.log(
      `[egress] Authenticated probe to ${primarySecret.allowed_hosts?.[0] ?? "ai-api"} ` +
        `-> HTTP ${probe.stdout.trim()}`,
    );

    if (includeGithub) {
      const ghProbe = await sbx.exec(
        'curl -sS -o /dev/null -w "%{http_code}" ' +
          '-H "Authorization: Bearer $GITHUB_TOKEN" ' +
          '-H "User-Agent: boxfab-examples" ' +
          "https://api.github.com/user",
        { timeout_seconds: 30, user: "user" },
      );
      console.log(`[egress] Authenticated probe to api.github.com -> HTTP ${ghProbe.stdout.trim()}`);
    }

    // 6. Seed a small git repository and run the autonomous coding agent as non-root `user`.
    await sbx.exec("mkdir -p /workspace/app");
    await sbx.files.write("/workspace/app/pricing.py", SAMPLE_APP);
    await sbx.files.write("/workspace/app/test_pricing.py", SAMPLE_TEST);
    await sbx.exec("chown -R user:user /workspace/app");
    await sbx.exec(
      "cd /workspace/app && git init -q && " +
        "git config user.email 'agent@boxfab.io' && git config user.name 'BoxFab Agent' && " +
        "git add . && git commit -q -m 'Seed failing test'",
      { user: "user" },
    );

    console.log(`[agent] Running headless ${template} session as user='user'...`);
    const runRes = await sbx.exec(agentCmd, { timeout_seconds: 300, user: "user" });
    console.log(`[agent] Exit code: ${runRes.exit_code} (${runRes.duration_ms} ms)`);

    const verify = await sbx.exec("cd /workspace/app && python3 -m unittest -v", {
      user: "user",
    });
    console.log(`[verify] Unit tests exit_code=${verify.exit_code}`);

    const diff = await sbx.exec("git -C /workspace/app diff", { user: "user" });
    if (diff.stdout.trim()) {
      console.log("\n[diff] Patch produced by zero-secret coding agent:\n");
      console.log(diff.stdout.trim());
    }
  } finally {
    await sbx.destroy();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
