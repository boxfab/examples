#!/usr/bin/env bash
set -euo pipefail

# Register BoxFab Hosted OAuth 2.1 MCP server in Claude Code.
# After running this command, run `/mcp` inside Claude Code and click Authenticate.
claude mcp add --transport http boxfab https://mcp.boxfab.io/mcp
