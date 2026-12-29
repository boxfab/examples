/**
 * 06 — Hosted OAuth 2.1 MCP Streamable HTTP Verification Client (TypeScript).
 *
 * Verifies RFC 9728 Protected Resource Metadata on https://mcp.boxfab.io, performs an
 * MCP 2025-03-26 JSON-RPC 2.0 handshake using headless Bearer auth (`BOXFAB_API_KEY`),
 * confirms the core BoxFab tools (`sandbox_fork`, `sandbox_scale`, `secret_list`,
 * `template_build`, `usage_cost_summary`), and invokes `secret_list` + `usage_cost_summary`.
 */

const MCP_URL = (process.env.BOXFAB_MCP_URL ?? "https://mcp.boxfab.io/mcp").replace(/\/+$/, "");
const OAUTH_METADATA_URL =
  process.env.BOXFAB_MCP_OAUTH_METADATA_URL ??
  "https://mcp.boxfab.io/.well-known/oauth-protected-resource";

const EXPECTED_TOOLS = [
  "sandbox_fork",
  "sandbox_scale",
  "secret_list",
  "template_build",
  "usage_cost_summary",
] as const;

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

function decodeMcpResponse(contentType: string, bodyText: string): JsonRpcResponse {
  if (contentType.toLowerCase().includes("text/event-stream")) {
    const dataLines: string[] = [];
    for (const rawLine of bodyText.split(/\r?\n/)) {
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      } else if (rawLine === "" && dataLines.length > 0) {
        return JSON.parse(dataLines.join("\n")) as JsonRpcResponse;
      }
    }
    if (dataLines.length > 0) {
      return JSON.parse(dataLines.join("\n")) as JsonRpcResponse;
    }
    throw new Error("Empty SSE response from MCP server.");
  }
  return JSON.parse(bodyText) as JsonRpcResponse;
}

async function mcpRpc(options: {
  apiKey: string;
  requestId: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}): Promise<{ payload: JsonRpcResponse; sessionId?: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options.sessionId) {
    headers["Mcp-Session-Id"] = options.sessionId;
  }

  const resp = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: options.requestId,
      method: options.method,
      params: options.params,
    }),
  });
  if (!resp.ok) {
    throw new Error(`MCP HTTP ${resp.status} for ${options.method}: ${await resp.text()}`);
  }

  const sessionId = resp.headers.get("mcp-session-id") ?? options.sessionId;
  const contentType = resp.headers.get("content-type") ?? "application/json";
  const payload = decodeMcpResponse(contentType, await resp.text());
  if (payload.error) {
    throw new Error(`MCP RPC ${options.method} failed: ${JSON.stringify(payload.error)}`);
  }
  return { payload, sessionId };
}

async function main(): Promise<void> {
  // 1. Verify public RFC 9728 OAuth 2.1 Protected Resource Metadata discovery.
  const metaResp = await fetch(OAUTH_METADATA_URL, {
    headers: { Accept: "application/json" },
  });
  if (!metaResp.ok) {
    throw new Error(`OAuth metadata discovery failed with HTTP ${metaResp.status}`);
  }
  const oauthMeta = (await metaResp.json()) as {
    resource?: string;
    authorization_servers?: string[];
  };
  console.log(
    `[oauth] Discovered resource=${oauthMeta.resource ?? "unknown"} ` +
      `auth_servers=${JSON.stringify(oauthMeta.authorization_servers ?? [])}`,
  );

  const apiKey = (process.env.BOXFAB_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("Set BOXFAB_API_KEY=fab_live_... to run authenticated MCP tool checks.");
  }

  // 2. Initialize MCP 2025-03-26 session over Streamable HTTP.
  const init = await mcpRpc({
    apiKey,
    requestId: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "boxfab-examples-typescript", version: "0.1.0" },
    },
  });
  let sessionId = init.sessionId;
  const serverInfo = (init.payload.result?.serverInfo ?? {}) as {
    name?: string;
    version?: string;
  };
  console.log(
    `[mcp] Connected to ${serverInfo.name ?? "boxfab-mcp"} v${serverInfo.version ?? "unknown"}`,
  );

  // 3. Inspect advertised tool catalog and verify featured BoxFab tools.
  const listed = await mcpRpc({
    apiKey,
    requestId: 2,
    method: "tools/list",
    params: {},
    sessionId,
  });
  sessionId = listed.sessionId;
  const tools = (listed.payload.result?.tools ?? []) as Array<{ name?: string }>;
  const toolNames = new Set(tools.map((t) => t.name).filter((n): n is string => Boolean(n)));
  const missing = EXPECTED_TOOLS.filter((name) => !toolNames.has(name));
  if (missing.length > 0) {
    throw new Error(`Expected MCP tools missing from catalog: ${missing.join(", ")}`);
  }
  console.log(`[mcp] Verified ${toolNames.size} tools (featured: ${EXPECTED_TOOLS.join(", ")})`);

  // 4. Call read-only control-plane MCP tools (`secret_list` & `usage_cost_summary`).
  for (const [idx, toolName] of (["secret_list", "usage_cost_summary"] as const).entries()) {
    const call = await mcpRpc({
      apiKey,
      requestId: idx + 3,
      method: "tools/call",
      params: { name: toolName, arguments: {} },
      sessionId,
    });
    sessionId = call.sessionId;
    const content = (call.payload.result?.content ?? []) as Array<{ text?: string }>;
    const text = content.map((item) => item.text ?? "").join("").trim();
    console.log(`\n[tool:${toolName}]\n${text}`);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
