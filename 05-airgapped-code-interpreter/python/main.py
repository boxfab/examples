"""05 — Air-Gapped Dual-Runtime Code Interpreter (Python 3.15 + Bun 1.5).

Launches both `code-interpreter-python` and `code-interpreter-js` behind
`egress.preset = "deny"` (zero outbound internet access), asserts the effective
host-enforced `sbx.egress` policy before execution, and runs stateful Polars/DuckDB
analytics + Bun TypeScript transformations via the built-in
`sbx.code_interpreter.run_code(...)` SDK helper with streaming stdout callbacks.
"""

from __future__ import annotations

import asyncio
import json

from boxfab_sdk import AsyncBoxFabClient, ComputeSpec, EgressConfig

SAMPLE_SALES_CSV = """\
region,quarter,revenue_usd,orders
us-west,Q1,142000,820
us-east,Q1,189000,1045
eu-central,Q1,114000,670
us-west,Q2,168500,940
us-east,Q2,211000,1180
eu-central,Q2,132500,765
"""

PY_CELL_1 = """\
import json
import duckdb
import polars as pl

df = pl.read_csv("/workspace/sales.csv")
print(f"Loaded {df.height} rows with Polars {pl.__version__}")

regional = duckdb.sql(
    '''
    SELECT
        region,
        SUM(revenue_usd) AS total_revenue,
        SUM(orders) AS total_orders,
        ROUND(SUM(revenue_usd) * 1.0 / SUM(orders), 2) AS avg_order_value
    FROM df
    GROUP BY region
    ORDER BY total_revenue DESC
    '''
).pl()
summary_rows = regional.to_dicts()
print("Top region:", summary_rows[0]["region"])
"""

PY_CELL_2 = """\
import urllib.request

# 1. Verify air-gap enforcement (`egress.preset = "deny"`).
airgap_blocked = False
try:
    urllib.request.urlopen("https://example.com", timeout=3)
except Exception:
    airgap_blocked = True

print("Air-gap blocked outbound HTTPS:", airgap_blocked)

# 2. Reuse `summary_rows` persisted from Cell 1 and emit structured JSON.
json.dumps({"airgap_blocked": airgap_blocked, "regions": summary_rows})
"""


def verify_airgap_egress(label: str, egress: EgressConfig | None) -> EgressConfig:
    """Assert host-side egress metadata confirms air-gapped `preset == 'deny'`."""
    if egress is None or egress.preset != "deny":
        raise AssertionError(
            f"Expected host-enforced egress preset 'deny' for {label} sandbox, got {egress!r}"
        )
    return egress


async def main() -> None:
    async with AsyncBoxFabClient() as client:
        # Boot both air-gapped sandboxes concurrently with zero internet egress.
        py_sbx, js_sbx = await asyncio.gather(
            client.sandboxes.create(
                "code-interpreter-python",
                compute=ComputeSpec(vcpu_milli=2000, max_vcpus=8, mem_mib=2048, max_mem_mib=8192),
                egress=EgressConfig(preset="deny"),
                ttl_seconds=900,
            ),
            client.sandboxes.create(
                "code-interpreter-js",
                compute=ComputeSpec(vcpu_milli=2000, max_vcpus=8, mem_mib=1024, max_mem_mib=8192),
                egress=EgressConfig(preset="deny"),
                ttl_seconds=900,
            ),
        )

        try:
            # Host-side containment audit: confirm the rack enforces `egress.preset == "deny"`.
            py_egress = verify_airgap_egress("python", py_sbx.egress)
            js_egress = verify_airgap_egress("js", js_sbx.egress)
            print(
                f"[egress] Host-enforced air-gap verified: "
                f"python={py_egress.preset} (allow_domains={py_egress.allow_domains}), "
                f"js={js_egress.preset} (allow_domains={js_egress.allow_domains})"
            )

            py_health, js_health = await asyncio.gather(
                py_sbx.code_interpreter.health(),
                js_sbx.code_interpreter.health(),
            )
            print(
                f"[health] python={py_health.status} langs={py_health.languages} | "
                f"js={js_health.status} langs={js_health.languages}"
            )

            # Upload local dataset directly into the air-gapped Python sandbox.
            await py_sbx.files.write("/workspace/sales.csv", SAMPLE_SALES_CSV)

            # 1. Stateful Python 3.15 execution (Polars + DuckDB) with streaming stdout.
            py_ctx = await py_sbx.code_interpreter.create_context(
                language="python",
                cwd="/workspace",
            )
            try:
                cell1 = await py_sbx.code_interpreter.run_code(
                    PY_CELL_1,
                    language="python",
                    context_id=py_ctx.id,
                    timeout_seconds=30,
                    on_stdout=lambda chunk: print(f"[python:stdout] {chunk.rstrip()}"),
                )
                if not cell1.ok:
                    raise RuntimeError(f"Python cell 1 failed: {cell1.error}")

                cell2 = await py_sbx.code_interpreter.run_code(
                    PY_CELL_2,
                    language="python",
                    context_id=py_ctx.id,
                    timeout_seconds=30,
                    on_stdout=lambda chunk: print(f"[python:stdout] {chunk.rstrip()}"),
                )
                if not cell2.ok or cell2.text is None:
                    raise RuntimeError(f"Python cell 2 failed: {cell2.error}")

                py_summary_json = json.loads(cell2.text)
            finally:
                await py_sbx.code_interpreter.destroy_context(py_ctx.id)

            # 2. Stateful TypeScript / Bun 1.5 transformation on `code-interpreter-js`.
            js_ctx = await js_sbx.code_interpreter.create_context(
                language="typescript",
                cwd="/workspace",
            )
            try:
                ts_cell_1 = f"""\
interface RegionRow {{
  region: string;
  total_revenue: number;
  total_orders: number;
  avg_order_value: number;
}}

const payload: {{ airgap_blocked: boolean; regions: RegionRow[] }} = {json.dumps(py_summary_json)};
const grandTotal = payload.regions.reduce((sum, r) => sum + r.total_revenue, 0);
const enriched = payload.regions.map((r) => ({{
  ...r,
  revenue_share_pct: Number(((r.total_revenue / grandTotal) * 100).toFixed(1)),
}}));
console.log(`Computed revenue shares across ${{enriched.length}} regions (total=$${{grandTotal}})`);
"""
                ts_cell_2 = """\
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
"""
                js_res_1 = await js_sbx.code_interpreter.run_code(
                    ts_cell_1,
                    language="typescript",
                    context_id=js_ctx.id,
                    timeout_seconds=30,
                    on_stdout=lambda chunk: print(f"[bun:stdout]    {chunk.rstrip()}"),
                )
                if not js_res_1.ok:
                    raise RuntimeError(f"TypeScript cell 1 failed: {js_res_1.error}")

                js_res_2 = await js_sbx.code_interpreter.run_code(
                    ts_cell_2,
                    language="typescript",
                    context_id=js_ctx.id,
                    timeout_seconds=30,
                    on_stdout=lambda chunk: print(f"[bun:stdout]    {chunk.rstrip()}"),
                )
                if not js_res_2.ok or js_res_2.text is None:
                    raise RuntimeError(f"TypeScript cell 2 failed: {js_res_2.error}")

                print("\n[report] Final dual-runtime air-gapped output:")
                print(json.dumps(json.loads(js_res_2.text), indent=2))
            finally:
                await js_sbx.code_interpreter.destroy_context(js_ctx.id)
        finally:
            await asyncio.gather(py_sbx.destroy(), js_sbx.destroy())


if __name__ == "__main__":
    asyncio.run(main())
