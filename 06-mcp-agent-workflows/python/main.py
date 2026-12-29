"""06 — Hosted OAuth 2.1 MCP Streamable HTTP Verification Client (Python).

Verifies RFC 9728 Protected Resource Metadata on https://mcp.boxfab.io, performs an
MCP 2025-03-26 JSON-RPC 2.0 handshake using headless Bearer auth (`BOXFAB_API_KEY`),
confirms the core BoxFab tools (`sandbox_fork`, `sandbox_scale`, `secret_list`,
`template_build`, `usage_cost_summary`), and invokes `secret_list` + `usage_cost_summary`.
"""

from __future__ import annotations

import json
import os
from typing import Any
from urllib.request import Request, urlopen

MCP_URL = os.environ.get("BOXFAB_MCP_URL", "https://mcp.boxfab.io/mcp").rstrip("/")
OAUTH_METADATA_URL = os.environ.get(
    "BOXFAB_MCP_OAUTH_METADATA_URL",
    "https://mcp.boxfab.io/.well-known/oauth-protected-resource",
)
EXPECTED_TOOLS = (
    "sandbox_fork",
    "sandbox_scale",
    "secret_list",
    "template_build",
    "usage_cost_summary",
)


def _decode_mcp_response(content_type: str, body_text: str) -> dict[str, Any]:
    """Parse either direct application/json or text/event-stream MCP responses."""
    if "text/event-stream" in content_type.lower():
        data_lines: list[str] = []
        for raw_line in body_text.splitlines():
            if raw_line.startswith("data:"):
                data_lines.append(raw_line[5:].lstrip())
            elif raw_line == "" and data_lines:
                parsed: dict[str, Any] = json.loads("\n".join(data_lines))
                return parsed
        if data_lines:
            parsed_tail: dict[str, Any] = json.loads("\n".join(data_lines))
            return parsed_tail
        raise RuntimeError("Empty SSE response from MCP server.")
    parsed_json: dict[str, Any] = json.loads(body_text)
    return parsed_json


def mcp_rpc(
    *,
    api_key: str,
    request_id: int,
    method: str,
    params: dict[str, Any],
    session_id: str | None = None,
) -> tuple[dict[str, Any], str | None]:
    headers: dict[str, str] = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    if session_id:
        headers["Mcp-Session-Id"] = session_id

    payload = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        }
    ).encode("utf-8")

    req = Request(MCP_URL, data=payload, headers=headers, method="POST")
    with urlopen(req, timeout=30) as resp:
        resp_session = resp.headers.get("Mcp-Session-Id") or session_id
        content_type = resp.headers.get("Content-Type", "application/json")
        body = resp.read().decode("utf-8")

    decoded = _decode_mcp_response(content_type, body)
    if "error" in decoded:
        raise RuntimeError(f"MCP RPC {method} failed: {decoded['error']}")
    return decoded, resp_session


def main() -> None:
    # 1. Verify public RFC 9728 OAuth 2.1 Protected Resource Metadata discovery.
    meta_req = Request(OAUTH_METADATA_URL, headers={"Accept": "application/json"})
    with urlopen(meta_req, timeout=15) as r:
        oauth_meta: dict[str, Any] = json.loads(r.read().decode("utf-8"))
    print(
        f"[oauth] Discovered resource={oauth_meta.get('resource')} "
        f"auth_servers={oauth_meta.get('authorization_servers')}"
    )

    api_key = os.environ.get("BOXFAB_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("Set BOXFAB_API_KEY=fab_live_... to run authenticated MCP tool checks.")

    # 2. Initialize MCP 2025-03-26 session over Streamable HTTP.
    init_resp, session_id = mcp_rpc(
        api_key=api_key,
        request_id=1,
        method="initialize",
        params={
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "boxfab-examples-python", "version": "0.1.0"},
        },
    )
    server_info = init_resp.get("result", {}).get("serverInfo", {})
    print(
        f"[mcp] Connected to {server_info.get('name', 'boxfab-mcp')} "
        f"v{server_info.get('version', 'unknown')}"
    )

    # 3. Inspect advertised tool catalog and verify featured BoxFab tools.
    list_resp, session_id = mcp_rpc(
        api_key=api_key,
        request_id=2,
        method="tools/list",
        params={},
        session_id=session_id,
    )
    tools: list[dict[str, Any]] = list_resp.get("result", {}).get("tools", [])
    tool_names = {str(t["name"]) for t in tools if "name" in t}
    missing = [name for name in EXPECTED_TOOLS if name not in tool_names]
    if missing:
        raise RuntimeError(f"Expected MCP tools missing from catalog: {missing}")
    print(f"[mcp] Verified {len(tool_names)} tools (featured: {', '.join(EXPECTED_TOOLS)})")

    # 4. Call read-only control-plane MCP tools (`secret_list` & `usage_cost_summary`).
    for req_id, tool_name in ((3, "secret_list"), (4, "usage_cost_summary")):
        call_resp, session_id = mcp_rpc(
            api_key=api_key,
            request_id=req_id,
            method="tools/call",
            params={"name": tool_name, "arguments": {}},
            session_id=session_id,
        )
        content = call_resp.get("result", {}).get("content", [])
        text_parts = [str(item.get("text", "")) for item in content if isinstance(item, dict)]
        print(f"\n[tool:{tool_name}]\n{''.join(text_parts).strip()}")


if __name__ == "__main__":
    main()
