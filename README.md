# BoxFab Examples

Runnable **Python** (`boxfab-sdk`), **TypeScript** (`@boxfab/sdk`), and **Hosted OAuth 2.1 MCP** showcase examples for [BoxFab](https://boxfab.io) — bare-metal microVM sandboxes built for autonomous AI agents, untrusted code execution, and high-throughput engineering workloads.

Every scenario below is self-contained, verified in CI against the official SDKs, and paired with its matching architecture guide on [docs.boxfab.io](https://docs.boxfab.io/docs/guides).

## Showcase Scenarios

| # | Scenario | What It Demonstrates | Docs Guide |
|---|---|---|---|
| 01 | [`01-parallel-agent-fork/`](./01-parallel-agent-fork/) | Warm a repository once, **`fork(count=4)` in `<100 ms`** with distinct per-branch env overrides, race candidate patches concurrently, harvest the winner, and destroy losers | [Parallel Coding-Agent Speculation](https://docs.boxfab.io/docs/guides/parallel-agent-speculation) |
| 02 | [`02-zero-secret-coding-agent/`](./02-zero-secret-coding-agent/) | Launch hardened non-root `agent-claude` or `agent-codex` with `egress.preset = "ai_apis"`, inspect host-enforced `sbx.egress`, run non-root `exec(..., user="user")`, and bind host-side `SecretBinding` — proving guest RAM only sees opaque `bf_sec_...` placeholders while outbound HTTPS API calls succeed transparently | [Zero-Secret Autonomous Coding Agent](https://docs.boxfab.io/docs/guides/zero-secret-coding-agent) |
| 03 | [`03-burst-scale-build/`](./03-burst-scale-build/) | Boot `java-25` (or `base`) lean at `2 vCPU / 2 GiB`, **live-scale to `16 vCPU / 32 GiB`** with zero VM restart for parallel compilation, scale back to `2 vCPU`, and inspect telemetry + hybrid billing savings | [Burst-Scale Builds](https://docs.boxfab.io/docs/guides/burst-scale-builds) |
| 04 | [`04-warm-cache-eval-snapshots/`](./04-warm-cache-eval-snapshots/) | Build a standard `Dockerfile` via `templates.build_from_dockerfile` with compute defaults (`default_vcpu`, `default_mem_mib`) and live SSE logs, warm a DuckDB dataset cache, capture a persistent memory snapshot (`memory=True`), delete the builder VM, and fan out 10 air-gapped eval sandboxes | [Warm-Cache Eval Harness](https://docs.boxfab.io/docs/guides/warm-cache-eval-harness) |
| 05 | [`05-airgapped-code-interpreter/`](./05-airgapped-code-interpreter/) | Execute untrusted Python 3.15 (`polars` + `duckdb`) on `code-interpreter-python` and TypeScript/Bun 1.5 on `code-interpreter-js` using built-in `sbx.code_interpreter.run_code` / `sbx.codeInterpreter.runCode` behind `egress.preset = "deny"`, audited via both host-side `sbx.egress` inspection and in-guest probes | [Air-Gapped Dual-Runtime Code Interpreter](https://docs.boxfab.io/docs/guides/air-gapped-code-interpreter) |
| 06 | [`06-mcp-agent-workflows/`](./06-mcp-agent-workflows/) | Copy-paste **Hosted OAuth 2.1 MCP** (`https://mcp.boxfab.io/mcp`) configs for Claude Code, Cursor, Codex, Antigravity, VS Code, and Windsurf, prompt playbooks (`sandbox_fork`, `sandbox_scale`, `secret_list`, `template_build`, `usage_cost_summary`), plus Streamable HTTP smoke scripts | [MCP Quickstart & 17-Tool Reference](https://docs.boxfab.io/docs/quickstarts/mcp) |

## Prerequisites

1. **BoxFab API Key:** Create a workspace API key (`fab_live_...`) in [BoxFab Console](https://console.boxfab.io) and export it:

   ```bash
   export BOXFAB_API_KEY="fab_live_..."
   ```

   Both SDKs auto-discover your leased rack once via `https://api.boxfab.io` and send all sandbox, template, snapshot, and code-execution calls directly to your rack data plane. Optionally set `BOXFAB_RACK_ID` (multi-rack workspaces) or `BOXFAB_RACK_URL` (direct data-plane override); see [`.env.example`](./.env.example).

2. **Python (`>=3.12`)** for `*/python/main.py`:

   ```bash
   # Install from PyPI (or directly from https://github.com/boxfab/sdk during pre-release)
   uv pip install boxfab-sdk
   # Pre-release install from GitHub:
   # uv pip install "boxfab-sdk @ git+https://github.com/boxfab/sdk.git#subdirectory=python"
   ```

3. **Bun (`>=1.4`) or Node (`>=22`)** for `*/typescript/index.ts`:

   ```bash
   # Install from npm (or build locally from https://github.com/boxfab/sdk during pre-release)
   bun add @boxfab/sdk
   # or
   npm install @boxfab/sdk
   ```

## Running Any Scenario

Every scenario directory (`01-*` through `06-*`) contains a standalone `README.md`, `python/main.py`, and `typescript/index.ts`:

```bash
# Python example (e.g., Scenario 01)
python3 01-parallel-agent-fork/python/main.py

# TypeScript example with Bun (e.g., Scenario 01)
bun run 01-parallel-agent-fork/typescript/index.ts

# TypeScript example with Node 22+
npx tsx 01-parallel-agent-fork/typescript/index.ts
```

For Hosted OAuth 2.1 MCP workflows (zero manual API keys in interactive IDEs and coding agents), start with [`06-mcp-agent-workflows/README.md`](./06-mcp-agent-workflows/README.md).

## Links & Documentation

- [BoxFab Documentation](https://docs.boxfab.io) — quickstarts, platform concepts, templates, and API reference
- [BoxFab Console](https://console.boxfab.io) — sandboxes, API keys, write-only secrets, live usage, and billing
- [BoxFab SDK (`boxfab-sdk` & `@boxfab/sdk`)](https://github.com/boxfab/sdk) — official Python and TypeScript SDKs
- [BoxFab MCP Server](https://github.com/boxfab/mcp) — hosted OAuth 2.1 (`https://mcp.boxfab.io/mcp`) and MIT local `stdio` server
- [Official Templates](https://docs.boxfab.io/docs/templates) — Debian 13 microVM templates (`base`, `code-interpreter-*`, `java-25`, `agent-*`)

## License

Released under the [MIT License](./LICENSE).
