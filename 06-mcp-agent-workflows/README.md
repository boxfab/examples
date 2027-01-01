# 06 — Hosted OAuth 2.1 MCP Agent Workflows (`https://mcp.boxfab.io/mcp`)

Connect **Claude Code**, **Cursor**, **OpenAI Codex**, **Antigravity**, **VS Code**, or **Windsurf** to BoxFab's hosted **Model Context Protocol (`MCP 2025-03-26`)** server at **`https://mcp.boxfab.io/mcp`** with automatic **OAuth 2.1 (RFC 9728)** browser sign-in — zero manual API key copy-pasting — and run copy-paste prompt playbooks across all 17 native BoxFab tools.

- **Docs Guides:** [MCP Quickstart](https://docs.boxfab.io/docs/quickstarts/mcp) · [MCP Architecture](https://docs.boxfab.io/docs/mcp) · [17-Tool Reference](https://docs.boxfab.io/docs/mcp/tools)
- **Hosted Endpoint:** `https://mcp.boxfab.io/mcp` (Streamable HTTP + OAuth 2.1 + Dual Bearer Auth)
- **Highlighted Tools:** `sandbox_fork`, `sandbox_scale`, `secret_list`, `template_build`, `usage_cost_summary`, `snapshot_create`

---

## 1. Client Setup Recipes (Hosted OAuth 2.1 — Zero Manual API Keys)

Ready-to-copy config files live in [`./configs/`](./configs/). On first tool use, your MCP client discovers `https://mcp.boxfab.io/.well-known/oauth-protected-resource` automatically and opens browser sign-in for your BoxFab workspace.

### Claude Code

Run [`configs/claude-code-setup.sh`](./configs/claude-code-setup.sh):

```bash
claude mcp add --transport http boxfab https://mcp.boxfab.io/mcp
```

Then run `/mcp` inside Claude Code and click **Authenticate**.

### Cursor

Copy [`configs/cursor.mcp.json`](./configs/cursor.mcp.json) to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "boxfab": {
      "url": "https://mcp.boxfab.io/mcp"
    }
  }
}
```

Open **Cursor Settings → Tools & MCP** and click **Connect**.

### OpenAI Codex

Append [`configs/codex.config.toml`](./configs/codex.config.toml) to `~/.codex/config.toml`:

```toml
[mcp_servers.boxfab]
url = "https://mcp.boxfab.io/mcp"
```

Start a new `codex` session and complete the browser OAuth 2.1 sign-in prompt.

### Antigravity

Copy [`configs/antigravity.mcp_config.json`](./configs/antigravity.mcp_config.json) to `~/.gemini/config/mcp_config.json` (or your workspace `mcp_config.json`):

```json
{
  "mcpServers": {
    "boxfab": {
      "serverUrl": "https://mcp.boxfab.io/mcp"
    }
  }
}
```

Reload MCP servers and complete browser sign-in when prompted.

### VS Code

Copy [`configs/vscode.mcp.json`](./configs/vscode.mcp.json) to `.vscode/mcp.json`:

```json
{
  "servers": {
    "boxfab": {
      "type": "http",
      "url": "https://mcp.boxfab.io/mcp"
    }
  }
}
```

Click **Start** in the CodeLens above `"boxfab"` to trigger VS Code's native OAuth 2.1 flow.

### Windsurf

Copy [`configs/windsurf.mcp_config.json`](./configs/windsurf.mcp_config.json) to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "boxfab": {
      "serverUrl": "https://mcp.boxfab.io/mcp"
    }
  }
}
```

Refresh the Windsurf MCP panel and complete OAuth 2.1 sign-in.

### Headless CI / Automation & Local MIT `stdio` Mode

- **Headless Bearer Auth (same hosted endpoint):** pass `Authorization: Bearer fab_live_...` (with optional `X-BoxFab-Rack-Id` or `X-BoxFab-Tenant-Id` headers).
- **Local MIT `stdio` bridge:** copy [`configs/local-stdio.mcp.json`](./configs/local-stdio.mcp.json) to run `npx -y @boxfab/mcp` (or `boxfab-mcp stdio`) locally with `BOXFAB_API_KEY`.

---

## 2. Copy-Paste Agent Prompt Playbooks

Once connected, paste any of these prompts directly into Claude Code, Cursor, Codex, Antigravity, VS Code, or Windsurf.

### Playbook A — Parallel Speculative Patching (`sandbox_fork`)

**Tools exercised:** `sandbox_create`, `sandbox_exec`, `sandbox_fork`, `sandbox_files_write`, `sandbox_files_read`, `sandbox_destroy`

> Create a `base` BoxFab sandbox with `egress_preset: "packages"`, `vcpu: 4`, `mem_mib: 4096`. Initialize a Python project under `/workspace/demo` with `pytest` installed via `uv` and a failing unit test for a top-K ranking function. Then call `sandbox_fork` with `count: 4` to branch 4 parallel microVMs in `<100 ms`. Implement a different algorithm in each branch (`heapq.nlargest`, `sorted`, quickselect, and a streaming bounded heap), run `pytest -q` and a 100k-element timing benchmark across all 4 branches, report the fastest passing branch, read its final code, and destroy all sandboxes when done.

### Playbook B — Zero-Secret Autonomous Repo Audit (`secret_list`)

**Tools exercised:** `secret_list`, `sandbox_create` (with `secret_bindings` + `egress_preset: "ai_apis"`), `sandbox_exec` (with `user: "user"`), `sandbox_destroy`

> Call `secret_list` first to inspect which write-only workspace secrets are configured (confirming no plaintext values are returned). Then launch a hardened `agent-claude` sandbox with `egress_preset: "ai_apis"` and bind the available AI API secret via `secret_bindings`. Verify the effective host-enforced `egress` policy returned on the sandbox, then invoke `sandbox_exec` with `user: "user"` to verify `id`, confirm `sudo` is absent, verify the guest environment variable holds only an opaque `bf_sec_...` placeholder, verify `https://example.com` is blocked by the firewall, run a quick authenticated API check against the allowlisted endpoint, and destroy the sandbox.

### Playbook C — Live Burst-Scale Compilation (`sandbox_scale`)

**Tools exercised:** `sandbox_create`, `sandbox_scale`, `sandbox_exec`, `sandbox_destroy`

> Start a `java-25` sandbox lean with `vcpu: 2`, `max_vcpus: 16`, `mem_mib: 2048`, `max_mem_mib: 32768`, and `egress_preset: "packages"`. Record `nproc`, `free -m`, and `/proc/uptime`, then scaffold a 20-file Java 25 project in `/workspace/app`. Call `sandbox_scale` to burst live to `vcpu: 16` and `mem_mib: 16384` without restarting, verify `/proc/uptime` kept increasing while `nproc` jumped to 16, compile and run the parallel benchmark with `javac` + `java-aot`, scale back down to `vcpu: 2` and `mem_mib: 2048`, verify the compiled artifacts are still intact, and destroy the sandbox.

### Playbook D — Custom Dockerfile Build & Reusable Snapshot Eval (`template_build` + `snapshot_create`)

**Tools exercised:** `template_build` (with `default_vcpu` / `default_mem_mib`), `sandbox_create`, `sandbox_exec`, `snapshot_create`, `snapshot_list`, `sandbox_destroy`, `snapshot_delete`

> Call `template_build` to build a private template named `mcp-duckdb-eval` from a standard Dockerfile based on `python:3.12-slim` with `pip install --no-cache-dir duckdb pytest`, `default_vcpu: 4`, `default_mem_mib: 4096`, `max_vcpu: 8`, `max_mem_mib: 16384`, and `ready_command: "python3 -c 'import duckdb, pytest'"`. Boot a sandbox from `mcp-duckdb-eval` (inheriting those template compute defaults), materialize a 100k-row DuckDB file at `/workspace/bench.duckdb`, capture a reusable memory snapshot via `snapshot_create` (`memory: true`, `name: "mcp-duckdb-warm"`), destroy the builder sandbox, spawn 2 air-gapped sandboxes (`egress_preset: "deny"`) directly from `"mcp-duckdb-warm"` to run parallel SQL checks, then clean up both sandboxes and delete the snapshot.

### Playbook E — Monthly Cost & Sandbox Hygiene Audit (`usage_cost_summary`)

**Tools exercised:** `usage_cost_summary`, `sandbox_list`, `sandbox_pause`, `snapshot_list`

> Call `usage_cost_summary` for the current month and summarize my allocated vs. consumed vCPU-hours, plugged RAM GiB-hours, snapshot storage, credit/billing status, and estimated USD spend. Then call `sandbox_list` and `snapshot_list` to show any running sandboxes or stored snapshots; if any running sandbox looks idle, explain how pausing it with `sandbox_pause` drops compute billing to `$0/hr` while preserving live RAM state.

---

## 3. Runnable Headless MCP Verification Scripts

To verify connectivity to `https://mcp.boxfab.io/mcp` programmatically using headless Bearer Auth (`Authorization: Bearer $BOXFAB_API_KEY`), run either smoke client below. Both scripts check RFC 9728 OAuth discovery, initialize MCP `2025-03-26`, verify the 17-tool catalog (including `sandbox_fork`, `sandbox_scale`, `secret_list`, `template_build`, and `usage_cost_summary`), and invoke `secret_list` + `usage_cost_summary`:

```bash
export BOXFAB_API_KEY="fab_live_..."

# Python (stdlib only — zero extra dependencies)
python3 06-mcp-agent-workflows/python/main.py

# TypeScript (Bun 1.4+ or Node 22+ — built-in fetch)
bun run 06-mcp-agent-workflows/typescript/index.ts
```
