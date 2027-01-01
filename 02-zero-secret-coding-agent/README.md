# 02 — Zero-Secret Autonomous Coding Agent

Launch a hardened non-root coding agent (`agent-claude` or `agent-codex`) behind BoxFab's curated `ai_apis` egress firewall and **Host-Side Secret Injection** (`SecretBinding`), proving that guest RAM only ever holds opaque `bf_sec_...` placeholders while outbound HTTPS calls to allowlisted APIs authenticate transparently.

- **Docs Guides:** [Zero-Secret Autonomous Coding Agent](https://docs.boxfab.io/docs/guides/zero-secret-coding-agent) · [Host-Side Secrets](https://docs.boxfab.io/docs/platform/secrets)
- **BoxFab Primitives:** Hardened non-root templates (`agent-claude`, `agent-codex`), `SecretBinding`, `egress.preset = "ai_apis"`, host-side `sbx.egress` inspection, `sbx.exec(..., user="user")`

## Prerequisites: Store Write-Only Workspace Secrets

Register your provider credentials once in [BoxFab Console](https://console.boxfab.io) (**Secrets → Add Secret**) or via the Control Plane API. Plaintext secret values are encrypted at rest with AES-256-GCM and never enter guest VM memory:

| Secret Name | Allowed Hosts | Header Name | Required For |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | `["api.anthropic.com"]` | `x-api-key` | `BOXFAB_AGENT=claude` (default) |
| `OPENAI_API_KEY` | `["api.openai.com"]` | `Authorization` | `BOXFAB_AGENT=codex` |
| `GITHUB_TOKEN` | `["api.github.com"]` | `Authorization` | Optional (`INCLUDE_GITHUB_SECRET=1`) |

```bash
# Example: create write-only ANTHROPIC_API_KEY via Control Plane API
curl -X POST "https://api.boxfab.io/v1/tenants/${TENANT_ID}/secrets" \
  -H "Authorization: Bearer ${SESSION_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "ANTHROPIC_API_KEY",
    "value": "sk-ant-...",
    "allowed_hosts": ["api.anthropic.com"],
    "header_name": "x-api-key"
  }'
```

## What This Example Verifies

1. **Host-side egress policy audit (`sbx.egress`):** Inspects the effective enforced `sbx.egress` policy (`preset` + `allow_domains`) returned on the sandbox handle before running any workload.
2. **Non-root execution (`exec(..., user="user")`):** Executes the confinement check, repository initialization, coding-agent run, and verification tests explicitly as unprivileged `user` with `sudo` completely removed.
3. **Zero-secret guest RAM proof:** Inspects `$ANTHROPIC_API_KEY` (or `$OPENAI_API_KEY`) and `$GITHUB_TOKEN` inside the guest and asserts they hold only opaque `bf_sec_...` placeholders — never real provider keys.
4. **Egress firewall proof:** Attempts an outbound request to `https://example.com` and confirms `egress.preset = "ai_apis"` blocks unauthorized domains.
5. **Transparent host-side injection:** Runs an authenticated HTTPS API call and a headless coding-agent task on a seeded repository in `/workspace/app`, where the host egress proxy injects the real credential strictly on the allowlisted API host.

## Run

```bash
export BOXFAB_API_KEY="fab_live_..."

# Default: agent-claude with ANTHROPIC_API_KEY
python3 02-zero-secret-coding-agent/python/main.py
bun run 02-zero-secret-coding-agent/typescript/index.ts

# Switch to agent-codex with OPENAI_API_KEY (+ optional GITHUB_TOKEN)
BOXFAB_AGENT=codex INCLUDE_GITHUB_SECRET=1 python3 02-zero-secret-coding-agent/python/main.py
BOXFAB_AGENT=codex INCLUDE_GITHUB_SECRET=1 bun run 02-zero-secret-coding-agent/typescript/index.ts
```
