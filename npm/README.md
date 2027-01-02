# MCP for MCP

One self-hosted MCP gateway for all your AI agents. Set up your Model Context Protocol (MCP) servers
once, share them with Claude Code, Cursor, Codex, VS Code and your other agents, and choose which tools
each one can use.

```bash
npx mcp-for-mcp
```

This installs the gateway for your user, finds the MCP servers your agents already use, moves them into
the gateway and connects the agents. It asks before it changes your agents and keeps a backup. Run it on
Linux, macOS or Windows.

The gateway is a Python app. This package only installs it, with [uv](https://docs.astral.sh/uv/), and
then passes your commands on to it:

```bash
npx mcp-for-mcp status
npx mcp-for-mcp uninstall
```

Documentation and source: <https://github.com/samosa-ai-com/mcp-for-mcp>

Licence: Apache-2.0
