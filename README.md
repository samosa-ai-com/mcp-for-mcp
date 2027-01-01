# MCP for MCP

**One endpoint for every MCP server on your LAN.** Configure your MCP servers once in a
friendly web UI, then point Claude, Cursor, Codex, OpenCode — and every other MCP client, on
every machine — at a single URL, with per-machine × per-agent permissions enforced
deny-by-default on both `tools/list` and `tools/call`.

```text
before:  N clients × M servers × K machines  →  M×K config files that drift
after:   every client  →  http://gateway:8765/p/<machine>/<agent>/mcp  →  all servers
```

## Install

### Install & configure with your coding agent
Copy-paste the installation prompt from
**[docs/INSTALL_WITH_AGENT.md](https://github.com/samosa-ai-com/mcp-for-mcp/blob/main/docs/INSTALL_WITH_AGENT.md)**
(or click the minimal AI prompt button inside the web UI — no multi-option wall before copying)
into Claude Code, Codex, OpenCode, Cursor, Windsurf, Gemini CLI — any coding agent that can run
shell commands. It inspects your setup first, asks relevant questions before changing anything
(exposure/Tailscale/LAN/TLS, auth, server imports, permissions, and any custom/other MCP apps
beyond the 11 built-in CLIs), and then installs or connects MCP for MCP. Three ready-made prompt
modes are available: install on this machine, connect to an existing gateway, or both.

### With uv (Linux, macOS, Windows)

```bash
uv tool install mcp-for-mcp
mcp-for-mcp setup
```

Works with Python 3.12, 3.13 and 3.14. Without [uv](https://docs.astral.sh/uv/), use the one-line
installer below, which installs it for you. What `setup` does is described
[further down](#set-it-up). On Windows it cannot start the gateway, so first run
`mcp-for-mcp serve` and leave it open, or use the installer's `-Service` option.

### One-line install (Linux / macOS)

```bash
curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh
```

### One-line install (Windows PowerShell)

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 | iex"
```

### From source / local wheel

```bash
git clone https://github.com/samosa-ai-com/mcp-for-mcp.git
cd mcp-for-mcp
bash scripts/build_dist.sh
MFM_WHEEL=dist/mcp_for_mcp-1.0.0-py3-none-any.whl ./install/install.sh
```

### Docker Compose

```bash
export MFM_ADMIN_PASSWORD='choose-a-strong-password'   # seeding only, first boot
docker compose up -d
curl -fsS http://127.0.0.1:8765/healthz
```

The Compose file downloads the published image, or builds it from your checkout if the image is not
available. It publishes **`127.0.0.1:8765`** on purpose: the container binds `0.0.0.0`
internally while the host only exposes loopback. State lives in the `mfm-data` named volume
(`/data`). Full walkthrough — first-boot seeding, host mounts for filesystem/git MCP servers,
backup/restore, upgrades — in [`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md).

### Set it up

```bash
mcp-for-mcp setup
```

It shows what it found, asks before changing anything, and then:

1. runs the gateway in the background (systemd on Linux, launchd on macOS);
2. tests the MCP servers already configured in your apps and moves the working ones into the
   gateway, with their keys encrypted in the vault;
3. connects your apps and checks that the tools show up;
4. offers to remove the original entries, keeping a backup, so tools are not listed twice.

Every app connected this way can use all of the moved servers; limit that later under **Clients**.
Each app gets its own process of a moved local server, so two apps never share, say, one browser
page. Idle processes close after 15 minutes.
Servers that cannot be moved faithfully (app-specific variables, tool limits, OAuth logins,
project-only entries) stay where they are, and setup says why. Preview with `--dry-run`; running
it again is safe. On Windows, start the gateway first with `install.ps1 -Service`.

Check on it, or undo it, at any time:

```bash
mcp-for-mcp status            # gateway, servers, pending restarts, and connected apps
mcp-for-mcp auth set-password # set or rotate the local admin password (interactive or --password-stdin)
mcp-for-mcp uninstall         # put your apps' own servers back and remove the background service
```

For single-client onboarding against an existing wizard-created agent, pass `--agent-slug` (e.g.
`mcp-for-mcp onboard --url <url> --client cursor --machine-slug <m> --agent-slug <a>` with
`MFM_TOKEN` for connect-only explicit `/p/<m>/<a>/mcp` routing, or with `MFM_ADMIN_PAT` to target
that exact agent slug).

`uninstall` restores exactly the entries setup moved and leaves later edits to your app configs
alone. The gateway's data is kept unless you add `--purge`.

### Or start it by hand and use the web wizard

```bash
mcp-for-mcp serve            # binds 127.0.0.1:8765 by default
```

Open <http://127.0.0.1:8765> and finish the three-step wizard:

1. **Network and security** — keep loopback, or enable LAN mode (`0.0.0.0`) which *refuses to
   start without an admin password*. Put HTTPS in front of it before real LAN use:
   [`docs/LAN_HTTPS_GUIDE.md`](./docs/LAN_HTTPS_GUIDE.md).
2. **Servers** — add your servers (stdio command, Streamable HTTP URL, or legacy SSE
   URL). Each one is validated in stages: resolve → connect → initialize → discover.
3. **Client and connection** — create a machine, an agent, a token and permissions, copy the
   snippet with that token already filled in, then watch a live `tools/list` round-trip.

Then open **Snippets**, paste the block for your client, and replace `<YOUR_MFM_TOKEN>`:

```json
{
  "mcpServers": {
    "mcp-for-mcp": {
      "url": "http://192.168.1.20:8765/p/laptop/claude-code/mcp",
      "headers": { "Authorization": "Bearer <YOUR_MFM_TOKEN>" }
    }
  }
}
```

Prerequisites: Python **3.12+** and, for local stdio MCP servers, `uv`/`node` as appropriate.
The installers install a pinned `uv` if needed, try an explicit/local wheel first, then the
pinned **GitHub Release wheel**, then the same version on PyPI (`MFM_WHEEL`, `MFM_VERSION`,
`MFM_RELEASE_REPO`, `MFM_RELEASE_BASE_URL` override the resolution). The gateway host is
expected to be **always-on** — see [Filesystem locality](#filesystem-locality).

## Screenshots

<p align="center">
  <img src="docs/screenshots/dashboard-dark-desktop.png" alt="MCP for MCP Overview showing server health, servers that need attention, which agent can reach which server, and the calls of the last 24 hours" width="100%">
</p>

| Machines, agents &amp; permissions | Copy-paste client configs |
|---|---|
| ![Machines, agents and permissions matrix](docs/screenshots/clients-dark-desktop.png) | ![Client config snippets for Cursor, Claude Code, Claude Desktop, Codex, OpenCode, Windsurf, VS Code, Cline/Roo Code, Gemini CLI and Zed](docs/screenshots/snippets-dark-desktop.png) |

| Tools browser &amp; playground | Upstream servers &amp; connection test |
|---|---|
| ![Tools browser and playground](docs/screenshots/tools-dark-desktop.png) | ![Four-stage connection test for an upstream server](docs/screenshots/servers-dark-desktop.png) |

<p align="center">
  <img src="docs/screenshots/snippets-dark-mobile.png" alt="MCP for MCP snippets page on a phone" width="260">
</p>

## Connect any coding agent

Every client talks to the same endpoint:
`http://<gateway>:8765/p/<machine>/<agent>/mcp` (or the unscoped `/mcp`, where the token alone
decides the principal). Both carry the token as `Authorization: Bearer mfm_…`.
`mcp-for-mcp onboard` writes and verifies these entries automatically; the table shows where
each client keeps its config.

| Client | Config location |
|---|---|
| **Cursor** | `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project) |
| **Claude Code** | `~/.claude.json` or via `claude mcp add --transport http …` |
| **Claude Desktop** | `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`, Linux `~/.config/Claude/`) |
| **Codex CLI** | `~/.codex/config.toml` (`[mcp_servers.mcp_for_mcp]`) |
| **OpenCode** | `~/.config/opencode/opencode.json` (`mcp` object) |
| **VS Code / GitHub Copilot** | user `mcp.json` (`~/.config/Code/User/mcp.json`, macOS `~/Library/Application Support/Code/User/mcp.json`, Windows `%APPDATA%\Code\User\mcp.json`) |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` |
| **Cline** | `~/.cline/data/settings/cline_mcp_settings.json` |
| **Roo Code** | `~/.roo/mcp.json` or `.roo/mcp.json` |
| **Gemini CLI** | `~/.gemini/settings.json` (`mcpServers`) |
| **Zed** | `~/.config/zed/settings.json` (`context_servers`) |
| **Anything else** | `POST <endpoint>` with `Authorization: Bearer <token>` and `Accept: application/json, text/event-stream` |

`mcp-for-mcp onboard` (alias `mfm onboard`) detects installed clients, merges one entry without
touching other servers, backs up changed files, and verifies each client with a live MCP
`tools/list`. Full prompts and manual recipes: [`docs/INSTALL_WITH_AGENT.md`](./docs/INSTALL_WITH_AGENT.md)
and [`docs/AGENT_SETUP.md`](./docs/AGENT_SETUP.md).

Stdio-only clients use the bridge instead of a URL:

```bash
MFM_TOKEN=mfm_… mcp-for-mcp connect --url http://gateway:8765/p/laptop/claude-desktop/mcp
```

Pass the token through `MFM_TOKEN`, never `--token` — a flag is visible in `ps` to every local
user.

## Why

Every MCP client keeps its own server list. The same filesystem, git, database and SaaS MCP
servers get configured again on each laptop, VM and CI box — with different secrets, no audit
trail, and no way to answer "which agent can call `delete_file`?". MCP for MCP centralises
that: one always-on gateway host, one admin UI, one token per (machine, agent) pair, and a
snippet you paste into each client.

What you get that a plain `mcp.json` does not:

- **Per-machine × per-agent permissions.** Allowlists over tools, resources and prompts, with
  deny-overrides-allow semantics (`Machine ∩ Agent`). Denied tools are *hidden* from
  `tools/list`, not just rejected on call.
- **Hot reload.** Add, edit, disable or delete an upstream server without restarting the
  gateway or reconnecting clients (`notifications/tools/list_changed`).
- **Encrypted secret vault.** Upstream env vars and headers live in the OS keychain or an
  AES-256-GCM file; the UI is write-only and the logs are globally redacted.
- **Audit log.** Every allowed and denied call, with redacted arguments, exportable.
- **Upstream supervision.** Health states, exponential-backoff reconnect, breaker, stderr ring
  buffers, and a stdio process pool with strict teardown (zero orphan PIDs).
- **Three transports in, three out.** Client side: Streamable HTTP, legacy SSE, or stdio via
  `mcp-for-mcp connect`. Upstream side: stdio, Streamable HTTP, legacy SSE.

## The nine screens

The whole control plane is one embedded React SPA served from the same port as the MCP
endpoint (no separate frontend server, no CORS setup).

| Screen | Route | What it does |
|---|---|---|
| Setup Wizard | `/setup` | Three steps — **Network and security** (bind host, LAN/Tailscale/VPN candidate URLs, admin password) → **Servers** (add the first servers) → **Client and connection** (create the machine, agent and token, copy a snippet with that token already filled in, and verify the gateway answers `tools/list`). Linked from Settings after the first run |
| Overview | `/` | Server health in one sentence, servers that need attention, which agent can reach which server, and the calls of the last 24 hours |
| Servers | `/servers` | Add, edit and delete upstream servers per transport (stdio/HTTP/SSE), run the four-stage connection test, turn them on or off, restart them, read their stderr log, and see their live status |
| Import | `/import` | Opened from Servers. Import existing client configs (Claude Desktop, Cursor, Codex, OpenCode, VS Code…) and scan for local MCP servers; secret values are detected and routed to the vault |
| Tools | `/tools` | All tools, resources and prompts in one list, with input fields and token estimates, a form to try a tool as admin, and **Preview as agent** to see what one agent gets |
| Clients | `/clients` | Add, edit and delete machines and their agents, set permissions per server (tools/resources/prompts), machine limits, allowed IP addresses, and client-token create/rotate/revoke |
| Snippets | `/snippets` | Ready-to-paste configs for Cursor, Claude Code CLI, Claude Desktop (remote HTTP / stdio bridge / zero-install `uvx mcp-proxy`), Codex CLI (URL and header variants), OpenCode, Windsurf, VS Code / GitHub Copilot, Cline / Roo Code, Gemini CLI and Zed, plus a `curl` verification command |
| Logs & Audit | `/logs` | **Calls**: the filterable audit log with redacted arguments and an export. **Live output**: the live event stream (server health, stderr, tool-call outcomes) |
| Settings | `/settings` | Five sections: **Secrets**, **Network** (bind host/port, LAN mode, allowed hosts/origins), **Admin password**, **API tokens** (admin PATs) and **Backup** (config export/import without secret values, SQLite backup download) |

## Architecture

Single Python process: FastAPI (control plane + SPA) with an embedded FastMCP app (data
plane), one SQLite database, one supervisor, one vault.

```mermaid
flowchart LR
    subgraph clients["MCP clients on the LAN"]
        C1["Cursor"]
        C2["Claude Desktop / Code"]
        C3["Codex / OpenCode / CI agent"]
        C4["mcp-for-mcp connect<br/>(stdio bridge)"]
    end

    subgraph gw["Gateway host — one process, port 8765"]
        direction TB
        DP["Data plane (FastMCP)<br/>/mcp · /p/&lt;machine&gt;/&lt;agent&gt;/mcp · /sse"]
        CP["Control plane (REST + SSE)<br/>/api/v1/* · embedded React SPA"]
        AUTH["Policy engine<br/>per-machine × per-agent<br/>deny-by-default · audit"]
        REG["Aggregate registry<br/>namespaced tools: server__tool"]
        SUP["Supervisor &amp; stdio pool<br/>health · backoff · breaker · teardown"]
        DB[("state.db (SQLite WAL)<br/>servers · clients · rules · audit")]
        VAULT[("Vault<br/>keychain or secrets.enc<br/>+ master.key")]
    end

    subgraph upstreams["Upstream MCP servers"]
        U1["stdio (filesystem, git, db)"]
        U2["Streamable HTTP"]
        U3["legacy SSE"]
    end

    C1 --> DP
    C2 --> DP
    C3 --> DP
    C4 --> DP
    DP --> AUTH --> REG --> SUP
    CP --> DB
    AUTH --> DB
    SUP --> DB
    REG --> U1
    REG --> U2
    REG --> U3
    SUP --> VAULT
    CP --> VAULT
```

Key paths and ports:

| Path | Purpose |
|---|---|
| `/mcp` | Streamable HTTP data plane (unscoped; token decides the principal) |
| `/p/{machine_slug}/{agent_slug}/mcp` | Same data plane, principal bound explicitly by URL — the form used in snippets |
| `/sse`, `/messages` | Legacy SSE transport for older clients |
| `/api/v1/*` | Admin REST control plane (session cookie or admin PAT; client tokens are rejected `403`; `/api/v1/auth/status` intentionally returns public auth-state metadata without admin auth) |
| `/api/v1/events/sse` | Live event stream (health, stderr, audit outcomes) consumed by the UI |
| `/healthz`, `/readyz` | Unauthenticated liveness/readiness probes |
| `/` | Embedded React SPA |

## Security model

- **Deny by default, twice.** A client token identifies a *(machine, agent)* pair. Access
  requires an allow rule on **both** sides (`Machine ∩ Agent`); denies always win, wildcards
  never widen a deny. The filter is applied to `tools/list`, `resources/list`, `prompts/list`
  *and* to `tools/call` / `resources/read` / `prompts/get`, so hiding is not the only defence.
- **Opaque hashed tokens.** `mfm_<8>_<43>` bearer tokens, stored only as SHA-256 hex with
  constant-time comparison, plus revocation and expiry, with enable flags on machines/agents
  and an optional per-machine CIDR pin. Rotation supports an overlap window so agents can roll
  without downtime. Admin passwords use Argon2id; admin session cookies and admin PATs are
  stored hashed.
- **Loopback-first binding.** `serve` binds `127.0.0.1:8765`. LAN mode (`--lan`, `0.0.0.0`)
  **refuses to start** unless an admin password is already stored; non-loopback admin API
  access then requires a session or PAT.
- **Vault, not plaintext.** Secrets live in the OS keychain or AES-256-GCM `secrets.enc` with a
  `0600` `master.key`; there is no plaintext fallback. Upstream config references them as
  `${secret:NAME}` / `${env:VAR}`. Every log line, error and audit row passes a global
  redactor; the secrets API is write-only and the UI never renders a value.
- **Transport hygiene.** Host/Origin validation (DNS-rebinding guard), no query-string tokens,
  `HttpOnly` + `SameSite=Strict` admin cookies, per-IP failure rate limiting (5 failures, then
  `429`), and `/healthz` + `/readyz` as the only `DnsRebindingMiddleware` (Host/Origin) exemptions.
- **Plane separation.** Client `mfm_*` tokens are rejected with `403` on `/api/v1/*`; admin
  credentials are rejected on the data plane. Admin PATs used by AI agents can configure
  servers, clients, tokens and rules, and write secrets, but **cannot read stored secret
  values**.

Threat model, reporting process and the hardening checklist live in
[`SECURITY.md`](./SECURITY.md).

### Filesystem locality

> **The gateway host is the machine whose files your filesystem MCP servers see.**
> A `filesystem` or `git` MCP server configured on the gateway operates on **the gateway
> host's** filesystem — not on the laptop, VM or CI box that connects to it. Remote and
> HTTP-based MCP servers are unaffected: they behave the same from any client.
>
> This is a deliberate design decision: the gateway host is expected to be always-on with the
> storage and compute the heavy MCP servers need. Two consequences you must plan for:
>
> 1. **Docker:** local filesystem/git MCP servers see *the container*, so host directories must
>    be mounted explicitly — nothing is mounted by default
>    ([`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md)).
> 2. **Secret concentration:** the gateway host holds every upstream credential. Harden it as a
>    credential store: full-disk encryption, disk-level access control, and the vault backend of
>    your choice ([`SECURITY.md`](./SECURITY.md)).

## CLI reference

Both `mcp-for-mcp` and the short alias `mfm` are installed. Exit codes: `0` ok, `1`
runtime/check failure, `2` usage or configuration error.

| Command | Purpose | Key options |
|---|---|---|
| `mcp-for-mcp setup` | Start here: run the gateway in the background, move servers from your apps into it, connect the apps, verify | `--yes`, `--dry-run`, `--keep-originals`, `--client <id>`, `--port`, `--no-service`, `--refresh-service` (rewrite and restart the service, e.g. after Node moved), `--service-only` |
| `mcp-for-mcp status` | Show whether the gateway, its service, its servers and connected apps work (exit `1` when something needs attention) | `--json`, `--port` |
| `mcp-for-mcp uninstall` | Undo setup: put the original servers back into your apps, disconnect them, remove the background service | `--yes`, `--dry-run`, `--purge` (also delete the gateway's data, permanently), `--port` |
| `mcp-for-mcp serve` | Run the gateway (HTTP + MCP + SPA) | `--host`, `--port`, `--lan`, `--log-level {DEBUG,INFO,WARNING,ERROR}` |
| `mcp-for-mcp connect` | Bridge local stdio JSON-RPC → gateway Streamable HTTP (Bearer auth) | `--url` (default `http://127.0.0.1:8765/mcp`), `--token` or `MFM_TOKEN`, `--timeout` |
| `mcp-for-mcp onboard` | Detect + configure every installed coding-agent CLI: provision machine/agents/tokens/rules via the Admin API, merge configs with backups + `0600`, verify via MCP | `--url`, `--token`/`MFM_TOKEN`, `--admin-pat`/`MFM_ADMIN_PAT`, `--machine-slug`, `--client <id>` (repeatable), `--grant-all`, `--server-name`, `--dry-run`, `--list-clients`, `--json` |
| `mcp-for-mcp doctor` | Environment/vault/DB/port diagnostics | `--host`, `--port`, `--json` |
| `mcp-for-mcp upgrade` | Back up `state.db` (+SHA-256), test migrations on a copy, `uv tool install`, migrate live DB | `--version`, `--wheel`, `--restart-service`, `--dry-run` |
| `mcp-for-mcp rollback` | Verify checksum, restore the latest verified `.bak`, reinstall previous version | `--backup`, `--wheel`, `--skip-reinstall`, `--restart-service`, `--dry-run` |
| `mcp-for-mcp export` | Secret-free declarative config out (YAML/JSON, `${secret:NAME}` refs only) | `--out` (required), `--format {yaml,json}` |
| `mcp-for-mcp import` | Validate + atomically import declarative config | `--in` (required), `--format`, `--mode {merge,replace}`, `--collision {replace,skip,rename}`, `--dry-run` |
| `mcp-for-mcp --version` | Print version | — |

`upgrade --rollback` is a shortcut for `rollback`. `upgrade` always writes a fresh
`state.db.pre-<version>-<ts>.bak` plus a `.sha256` sidecar and verifies that checksum before it
installs the new version or migrates the live database; `rollback` verifies the sidecar of the
backup it is about to restore and refuses to proceed when it does not match. `doctor` checks
Python ≥ 3.12, `uv`, optional `node`/`npx`, vault health, SQLite integrity + migration currency,
and whether the configured port is free or held by the running gateway.

**Vault and the background service.** On Linux, `setup` stores secrets in the encrypted file
(`MFM_VAULT_BACKEND=encrypted_file`) so the gateway can start before you log in, when the desktop
keychain is still locked. If your secrets are already in the keychain it keeps using that, and the
gateway starts at login instead.

`onboard` runs in **provision** mode when an admin PAT is supplied (or when no credential is
supplied at all, which only works against a loopback gateway whose admin password is unset)
and in **connect** mode when only a client token is supplied; `--grant-all` is provisioning-only
(rejected in connect-only mode). An empty `tools/list` (`0` tools) is still a valid verification
when no servers are configured or granted yet (deny-by-default).
It covers the 11 clients listed under [Connect any coding agent](#connect-any-coding-agent),
configures only detected clients unless `--client` names them explicitly, writes one merged
entry per client (backup `<file>.mfm.bak-<UTC>`, atomic replace, `0600` on POSIX), and prints each
result with the token **prefix** — never the token. `--dry-run` makes no network calls and no
writes. Full recipes: [`docs/AGENT_SETUP.md`](./docs/AGENT_SETUP.md).

### Configuration (`MFM_*`)

| Variable | Default | Meaning |
|---|---|---|
| `MFM_DATA_DIR` | OS data dir | Persistent state location (highest precedence) |
| `MFM_HOST` / `MFM_PORT` | `127.0.0.1` / `8765` | Bind address (`--host`/`--port` override) |
| `MFM_LOG_LEVEL` | `INFO` | Structured (JSON) log level |
| `MFM_VAULT_BACKEND` | `auto` | `auto` \| `keychain` \| `encrypted_file` |
| `MFM_MASTER_KEY_FILE` | `<data>/master.key` | AES-256-GCM master key path (`0600`) |
| `MFM_ENV_FILE` | `<data>/.env` | Scoped `${env:VAR}` resolution file |
| `MFM_TOKEN` | — | Client bearer token for `connect` and `onboard` connect-only mode |
| `MFM_GATEWAY_URL` | `http://127.0.0.1:8765` | Gateway base URL for `onboard` (`--url` overrides) |
| `MFM_ADMIN_PAT` | — | Admin PAT for `onboard` provisioning mode (`--admin-pat` overrides) |
| `MFM_DISABLE_UPDATE_CHECK` | unset | Disable the CLI update check |
| `MFM_IN_CONTAINER` | auto | Container mode (`/data` default data dir) |
| `MFM_ADMIN_PASSWORD` | unset | Docker **first boot only**: seeds the admin password hash, then unset by the entrypoint and never logged |
| `MFM_ALLOW_LOOPBACK_ONLY` | unset | Docker: permit first boot without a password when bound to loopback |
| `MFM_VERSION` | `1.0.0` | `install.sh` version pin for the release wheel/PyPI fallback (`install.ps1 -Version` on Windows) |
| `MFM_RELEASE_REPO` | `samosa-ai-com/mcp-for-mcp` | Installers: `owner/repo` for the release-wheel fallback |
| `MFM_RELEASE_BASE_URL` | GitHub releases download base | Installers: release download base-URL override |

Data directory contents (POSIX permissions `0700` dir / `0600` files):

```text
<data dir>/                 # ~/.local/share/mcp-for-mcp, ~/Library/Application Support/mcp-for-mcp,
                            # %LOCALAPPDATA%\mcp-for-mcp, or /data in the container
├── state.db                # SQLite (WAL): servers, clients, rules, tokens, audit, settings
├── backups/                # state.db.pre-*.bak; `upgrade`/`rollback` add matching .sha256 sidecars
├── moved-entries.json      # which app entries `setup` moved and where their backups are (no keys)
├── secrets.enc             # AES-256-GCM vault (only when MFM_VAULT_BACKEND != keychain)
├── master.key              # vault master key, 0600 (never committed, never exported)
└── .env                    # scoped env refs for ${env:VAR}
```

## Development

```bash
uv sync --dev                      # Python 3.12+ runtime + dev group
uv run ruff check .                # lint
uv run pyright                     # typecheck
uv run pytest -q                   # full suite (unit + security + api + integration + smoke)
uv run pytest -q tests/unit        # narrower slice
uv run python -m mcp_for_mcp.api.export_openapi --check   # OpenAPI snapshot drift check

cd web
npm ci                             # once
npm run typecheck                  # tsc -b --noEmit
npm run lint                       # eslint
npm test                           # vitest
npm run build                      # vite build → mcp_for_mcp/ui_dist/
npm run gen:api                    # regenerate src/lib/api-types.d.ts from docs/openapi.json
npm run test:e2e                   # Playwright (needs `npx playwright install chromium`)

bash scripts/build_dist.sh         # SPA + sdist + wheel, with content/forbidden-path verification
node web/scripts/license-check.mjs # npm dependency licence allowlist (stdlib only)
uv run --with pip-licenses pip-licenses --format=markdown --order=license   # Python inventory
```

CI, cross-OS and licence workflows run on pushes/PRs and manual dispatch; the release workflow
validates the tag, OpenAPI snapshot, lint, types and tests before building or publishing
anything. Licence enforcement is
[`.github/workflows/license-check.yml`](./.github/workflows/license-check.yml); CI and cross-OS
coverage are [`ci.yml`](./.github/workflows/ci.yml) and
[`cross-os.yml`](./.github/workflows/cross-os.yml).

## Product documentation

| Document | Contents |
|---|---|
| [`docs/INSTALL_WITH_AGENT.md`](./docs/INSTALL_WITH_AGENT.md) | Copy-paste installation prompts for coding agents (install local, connect existing, both) |
| [`docs/AGENT_SETUP.md`](./docs/AGENT_SETUP.md) | Detailed agent onboarding recipes, admin PATs, client merge rules, troubleshooting |
| [`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md) | Compose quickstart, seeding, volumes, backup, upgrades |
| [`docs/LAN_HTTPS_GUIDE.md`](./docs/LAN_HTTPS_GUIDE.md) | Tailscale Serve / mkcert / Caddy recipes for LAN TLS |
| [`SECURITY.md`](./SECURITY.md) | Threat model, reporting, hardening checklist |
| [`CHANGELOG.md`](./CHANGELOG.md) | Release history |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | Dev setup, required checks, PR process |
| [`docs/RELEASING.md`](./docs/RELEASING.md) | For maintainers: publishing to PyPI, GHCR and GitHub Releases |
| [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) | Contributor Covenant 2.1 |
| [`docs/openapi.json`](./docs/openapi.json) | Generated admin API OpenAPI schema |
| [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md) / [`NOTICE`](./NOTICE) | Third-party attribution |
| [`LICENSE`](./LICENSE) | Apache-2.0 |

## Contributing

Issues and pull requests are welcome — read [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the dev
setup and the checks your change must pass, and [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
for the community standard. Security reports go through GitHub private advisories, never a
public issue: see [`SECURITY.md`](./SECURITY.md).

## Licence

Apache License 2.0 — see [`LICENSE`](./LICENSE), [`NOTICE`](./NOTICE) and
[`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md). Third-party components are consumed as
dependencies; no source from `inspector` or `typescript-sdk` is included. Contributions are
accepted under the same licence; no DCO or CLA signature is required.

## Project status

**`v1.0.0` · Apache-2.0.** Core build complete and verified locally on Linux plus a fresh
Debian 13 VM end-to-end run with real MCP servers, OpenCode, Codex, Claude Code, the MCP
Inspector CLI and Docker Compose; automated suites cover unit, security, API, integration,
conformance, soak, browser E2E and packaging/licence checks. The backend suites and installer
checks also pass on macOS and Windows. The macOS background service has only been tested with
simulated commands so far.
