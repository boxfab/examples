# 05 — Air-Gapped Dual-Runtime Code Interpreter (Python 3.15 + Bun 1.5)

Execute untrusted LLM-generated **Python 3.15** (`polars` + `duckdb`) on `code-interpreter-python` and **TypeScript / Bun 1.5** on `code-interpreter-js` using the built-in typed **`sbx.code_interpreter.run_code(...)`** / **`sbx.codeInterpreter.runCode(...)`** SDK helpers — completely air-gapped behind **`egress.preset = "deny"`**.

- **Docs Guides:** [Air-Gapped Dual-Runtime Code Interpreter](https://docs.boxfab.io/docs/guides/air-gapped-code-interpreter) · [`code-interpreter-python`](https://docs.boxfab.io/docs/templates/code-interpreter-python) · [`code-interpreter-js`](https://docs.boxfab.io/docs/templates/code-interpreter-js)
- **BoxFab Primitives:** `sbx.code_interpreter.run_code(...)` / `sbx.codeInterpreter.runCode(...)`, isolated stateful contexts (`create_context` / `createContext`), streaming `on_stdout` / `onStdout` NDJSON callbacks, `egress.preset = "deny"`, host-side `sbx.egress` containment audit

## Flow

1. **Boot two air-gapped sandboxes in parallel:** Launch `code-interpreter-python` and `code-interpreter-js` concurrently with `egress.preset = "deny"` (zero outbound internet access) and assert `sbx.egress` reports `preset == "deny"` from the host side before executing any code.
2. **Verify readiness:** Call `code_interpreter.health()` / `codeInterpreter.health()` (port `:49999` is exposed and cached automatically by the SDK).
3. **Stateful Python 3.15 (`polars` + `duckdb`):** Upload `/workspace/sales.csv`, run Cell 1 to aggregate revenue by region with `polars` and SQL-rank with `duckdb`, then run Cell 2 in the same stateful context to prove variables persist across cells and outbound `https://example.com` is blocked.
4. **Stateful TypeScript / Bun 1.5:** Feed Python's structured JSON summary into a stateful TypeScript context on `code-interpreter-js`, hoist typed variables across cells, verify air-gap enforcement, and print the final typed KPI report.

## Run

```bash
export BOXFAB_API_KEY="fab_live_..."

# Python (AsyncBoxFabClient + sbx.code_interpreter.run_code)
python3 05-airgapped-code-interpreter/python/main.py

# TypeScript (BoxFabClient + sbx.codeInterpreter.runCode)
bun run 05-airgapped-code-interpreter/typescript/index.ts
```
