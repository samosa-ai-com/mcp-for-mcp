<div align="center">

<img src="docs/images/mcp-for-mcp-logo.svg" width="84" height="84" alt="MCP for MCP logo" />

# MCP for MCP

### **One MCP gateway for all your AI agents.**

**Set up your MCP servers once. Share them with every agent. Choose which tools each one can use.**

[Website](https://samosa-ai.com/mcp-for-mcp) · [Documentation](#documentation) · [Releases](https://github.com/samosa-ai-com/mcp-for-mcp/releases) · [Feedback](https://github.com/samosa-ai-com/mcp-for-mcp/issues/new/choose)

[![PyPI](https://img.shields.io/pypi/v/mcp-for-mcp?style=flat-square&color=2563eb)](https://pypi.org/project/mcp-for-mcp/)
[![npm](https://img.shields.io/npm/v/mcp-for-mcp?style=flat-square&color=2563eb)](https://www.npmjs.com/package/mcp-for-mcp)
[![Python](https://img.shields.io/pypi/pyversions/mcp-for-mcp?style=flat-square&color=2563eb)](https://pypi.org/project/mcp-for-mcp/)
[![License](https://img.shields.io/badge/license-Apache--2.0-10b981?style=flat-square)](./LICENSE)

</div>

MCP for MCP is an open source, self-hosted MCP gateway and proxy. It puts all your Model Context
Protocol (MCP) servers behind one endpoint, so Claude Code, Cursor, Codex, VS Code and your other AI
agents can share them, on one computer or across your network.

```bash
npx mcp-for-mcp
```

One command installs it, moves your MCP servers in and connects your agents. No Node.js? There are
[other ways to install](#get-started).

![MCP for MCP web UI showing MCP server health, which AI agent can reach which server, and recent tool calls](docs/screenshots/dashboard-dark-desktop.png)

## Why use an MCP gateway

Every MCP client keeps its own list of servers. You set up the same GitHub, Postgres and filesystem
servers in Claude Code, again in Cursor and again on the next laptop, and copy the API keys into each
config file. Nothing tells you which agent called which tool.

MCP for MCP keeps all of that in one place. **You set up each server once,** whether it uses stdio,
Streamable HTTP or SSE. **Every agent connects to one URL,** and picks up changes to your servers
without a restart.

## Access control for every agent

Each agent has its own token and its own allowlist of tools, resources and prompts. An agent you add
starts with no access. A tool you have not allowed is hidden from `tools/list` and refused on
`tools/call`. You can also set limits for a whole machine.

- **Encrypted secrets vault.** API keys stay in your OS keychain or an AES-256-GCM file. The web UI
  never shows them again.
- **Audit log.** See every tool call, allowed or denied, with redacted arguments. Export it when you
  need to.
- **Private by default.** The gateway answers only on your own computer. LAN access needs an admin
  password first, and there are HTTPS recipes for Tailscale, Caddy and mkcert.

## Works with the agents you already have

Claude Code, Claude Desktop, Cursor, Codex CLI, OpenCode, VS Code (GitHub Copilot), Windsurf, Cline,
Roo Code, Gemini CLI and Zed. Any other MCP client can connect over Streamable HTTP or SSE, or through
the [stdio bridge](./docs/REFERENCE.md#connect-a-client).

## How it works

1. **Install it with one command.** The gateway runs on your own computer, or on one that is always on.
2. **Let setup move your servers in.** It finds the MCP servers your agents already use, moves them into
   the gateway and connects the agents.
3. **Manage it in the browser.** Set access for each agent, test servers, try tools and look back at
   every call.

## Get started

Pick one. They all install the same gateway and run the same setup, on Linux, macOS and Windows.

**npm**, with [Node.js](https://nodejs.org/) 18 or newer:

```bash
npx mcp-for-mcp
```

**pip**, with Python 3.12 or newer, in a virtual environment that you keep:

```bash
pip install mcp-for-mcp
mcp-for-mcp setup
```

**[uv](https://docs.astral.sh/uv/):**

```bash
uvx mcp-for-mcp setup
```

**Nothing installed yet?** On Linux and macOS:

```bash
curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 | iex"
```

Setup asks before it changes anything and keeps a backup. Every agent it connects can use all the
servers it moves, until you limit that under **Clients** in the web UI at <http://127.0.0.1:8765>. To
undo it, run `mcp-for-mcp uninstall`.

To let your coding agent do it, paste a prompt from
[docs/INSTALL_WITH_AGENT.md](./docs/INSTALL_WITH_AGENT.md). For Docker Compose, follow the
[Docker guide](./docs/DOCKER_GUIDE.md).

Filesystem and git MCP servers see the files of the computer that runs the gateway, not of the laptop
that connects to it. In Docker they see only the folders you mount.

## Documentation

- [Reference: setup, web UI, architecture, CLI and configuration](./docs/REFERENCE.md)
- [Connecting coding agents](./docs/AGENT_SETUP.md)
- [Docker guide](./docs/DOCKER_GUIDE.md)
- [LAN access and HTTPS](./docs/LAN_HTTPS_GUIDE.md)
- [Security: threat model, hardening and reporting a vulnerability](./SECURITY.md)
- [Changelog](./CHANGELOG.md) · [Admin API schema](./docs/openapi.json) · [Contributing](./CONTRIBUTING.md)

## Licence

Free and open source under the [Apache License 2.0](./LICENSE). See [Notice](./NOTICE) and
[third-party licences](./THIRD_PARTY_LICENSES.md).
