/**
 * 05 — Air-Gapped Dual-Runtime Code Interpreter (Python 3.15 + Bun 1.5).
 *
 * Launches both `code-interpreter-python` and `code-interpreter-js` behind
 * `egress.preset = "deny"` (zero outbound internet access), asserts the effective
 * host-enforced `sbx.egress` policy before execution, and runs stateful Polars/DuckDB
 * analytics + Bun TypeScript transformations via the built-in
 * `sbx.codeInterpreter.runCode(...)` SDK helper with streaming stdout callbacks.
 */

import { BoxFabClient, type EgressConfig } from "@boxfab/sdk";

const SAMPLE_SALES_CSV = `region,quarter,revenue_usd,orders
us-west,Q1,142000,820
us-east,Q1,189000,1045
eu-central,Q1,114000,670
us-west,Q2,168500,940
us-east,Q2,211000,1180
eu-central,Q2,132500,765
`;

const PY_CELL_1 = `import json
import duckdb
import polars as pl

df = pl.read_csv("/workspace/sales.csv")
print(f"Loaded {df.height} rows with Polars {pl.__version__}")

regional = duckdb.sql("""
    SELECT
        region,
        SUM(revenue_usd) AS total_revenue,
        SUM(orders) AS total_orders,
        ROUND(SUM(revenue_usd) * 1.0 / SUM(orders), 2) AS avg_order_value
    FROM df
    GROUP BY region
    ORDER BY total_revenue DESC
""").pl()
summary_rows = regional.to_dicts()
print("Top region:", summary_rows[0]["region"])
`;

const PY_CELL_2 = `import urllib.request

# 1. Verify air-gap enforcement (egress.preset = "deny").
airgap_blocked = False
try:
    urllib.request.urlopen("https://example.com", timeout=3)
except Exception:
    airgap_blocked = True

print("Air-gap blocked outbound HTTPS:", airgap_blocked)

# 2. Reuse summary_rows persisted from Cell 1 and emit structured JSON.
json.dumps({"airgap_blocked": airgap_blocked, "regions": summary_rows})
`;

function verifyAirgapEgress(label: string, egress: EgressConfig | null): EgressConfig {
  if (!egress || egress.preset !== "deny") {
    throw new Error(
      `Expected host-enforced egress preset 'deny' for ${label} sandbox, ` +
        `got ${JSON.stringify(egress)}`,
    );
  }
  return egress;
}

async function main(): Promise<void> {
  const client = new BoxFabClient();

  // Boot both air-gapped sandboxes concurrently with zero internet egress.
  const [pySbx, jsSbx] = await Promise.all([
    client.sandboxes.create({
      template: "code-interpreter-python",
      compute: { vcpu_milli: 2000, max_vcpus: 8, mem_mib: 2048, max_mem_mib: 8192 },
      egress: { preset: "deny" },
      ttl_seconds: 900,
    }),
    client.sandboxes.create({
      template: "code-interpreter-js",
      compute: { vcpu_milli: 2000, max_vcpus: 8, mem_mib: 1024, max_mem_mib: 8192 },
      egress: { preset: "deny" },
      ttl_seconds: 900,
    }),
  ]);

  try {
    // Host-side containment audit: confirm the rack enforces `egress.preset === "deny"`.
    const pyEgress = verifyAirgapEgress("python", pySbx.egress);
    const jsEgress = verifyAirgapEgress("js", jsSbx.egress);
    console.log(
      `[egress] Host-enforced air-gap verified: ` +
        `python=${pyEgress.preset} (allow_domains=${JSON.stringify(pyEgress.allow_domains ?? [])}), ` +
        `js=${jsEgress.preset} (allow_domains=${JSON.stringify(jsEgress.allow_domains ?? [])})`,
    );

    const [pyHealth, jsHealth] = await Promise.all([
      pySbx.codeInterpreter.health(),
      jsSbx.codeInterpreter.health(),
    ]);
    console.log(
      `[health] python=${pyHealth.status} langs=${pyHealth.languages.join(",")} | ` +
        `js=${jsHealth.status} langs=${jsHealth.languages.join(",")}`,
    );

    // Upload local dataset directly into the air-gapped Python sandbox.
    await pySbx.files.write("/workspace/sales.csv", SAMPLE_SALES_CSV);

    // 1. Stateful Python 3.15 execution (Polars + DuckDB) with streaming stdout.
    const pyCtx = await pySbx.codeInterpreter.createContext({
      language: "python",
      cwd: "/workspace",
    });

    let pySummary: unknown;
    try {
      const cell1 = await pySbx.codeInterpreter.runCode(PY_CELL_1, {
        language: "python",
        contextId: pyCtx.id,
        timeoutSeconds: 30,
        onStdout: (chunk) => console.log(`[python:stdout] ${chunk.trimEnd()}`),
      });
      if (cell1.error) {
        throw new Error(`Python cell 1 failed: ${cell1.error.name}: ${cell1.error.value}`);
      }

      const cell2 = await pySbx.codeInterpreter.runCode(PY_CELL_2, {
        language: "python",
        contextId: pyCtx.id,
        timeoutSeconds: 30,
        onStdout: (chunk) => console.log(`[python:stdout] ${chunk.trimEnd()}`),
      });
      if (cell2.error || !cell2.text) {
        throw new Error(`Python cell 2 failed: ${cell2.error?.value ?? "empty output"}`);
      }

      pySummary = JSON.parse(cell2.text) as unknown;
    } finally {
      await pySbx.codeInterpreter.destroyContext(pyCtx.id);
    }

    // 2. Stateful TypeScript / Bun 1.5 transformation on `code-interpreter-js`.
    const jsCtx = await jsSbx.codeInterpreter.createContext({
      language: "typescript",
      cwd: "/workspace",
    });

    try {
      const tsCell1 = `
interface RegionRow {
  region: string;
  total_revenue: number;
  total_orders: number;
  avg_order_value: number;
}

const payload: { airgap_blocked: boolean; regions: RegionRow[] } = ${JSON.stringify(pySummary)};
const grandTotal = payload.regions.reduce((sum, r) => sum + r.total_revenue, 0);
const enriched = payload.regions.map((r) => ({
  ...r,
  revenue_share_pct: Number(((r.total_revenue / grandTotal) * 100).toFixed(1)),
}));
console.log(\`Computed revenue shares across \${enriched.length} regions (total=$\${grandTotal})\`);
`;

      const tsCell2 = `
let jsAirgapBlocked = false;
try {
  await fetch("https://example.com", { signal: AbortSignal.timeout(3000) });
} catch {
  jsAirgapBlocked = true;
}
console.log("Air-gap blocked outbound fetch:", jsAirgapBlocked);
JSON.stringify({
  python_airgap_blocked: payload.airgap_blocked,
  js_airgap_blocked: jsAirgapBlocked,
  grand_total_usd: grandTotal,
  regions: enriched,
})
`;

      const jsRes1 = await jsSbx.codeInterpreter.runCode(tsCell1, {
        language: "typescript",
        contextId: jsCtx.id,
        timeoutSeconds: 30,
        onStdout: (chunk) => console.log(`[bun:stdout]    ${chunk.trimEnd()}`),
      });
      if (jsRes1.error) {
        throw new Error(`TypeScript cell 1 failed: ${jsRes1.error.name}: ${jsRes1.error.value}`);
      }

      const jsRes2 = await jsSbx.codeInterpreter.runCode(tsCell2, {
        language: "typescript",
        contextId: jsCtx.id,
        timeoutSeconds: 30,
        onStdout: (chunk) => console.log(`[bun:stdout]    ${chunk.trimEnd()}`),
      });
      if (jsRes2.error || !jsRes2.text) {
        throw new Error(`TypeScript cell 2 failed: ${jsRes2.error?.value ?? "empty output"}`);
      }

      console.log("\n[report] Final dual-runtime air-gapped output:");
      console.log(JSON.stringify(JSON.parse(jsRes2.text) as unknown, null, 2));
    } finally {
      await jsSbx.codeInterpreter.destroyContext(jsCtx.id);
    }
  } finally {
    await Promise.all([pySbx.destroy(), jsSbx.destroy()]);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
