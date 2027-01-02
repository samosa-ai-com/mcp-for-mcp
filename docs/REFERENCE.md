# Reference

How MCP for MCP works in detail: setup, clients, web UI, architecture, security, CLI and
configuration. To install it, start with the [README](../README.md).

- [Setup](#setup)
- [Start by hand](#start-by-hand)
- [Connect a client](#connect-a-client)
- [Web UI](#web-ui)
- [Architecture](#architecture)
- [Security model](#security-model)
- [Filesystem locality](#filesystem-locality)
- [CLI](#cli)
- [Configuration](#configuration)

## Setup

```bash
mcp-for-mcp setup
```

It shows what it found, asks before changing anything, and then:

1. runs the gateway in the background (systemd on Linux, launchd on macOS, a hidden process on
   Windows);
2. tests the MCP servers already configured in your apps and moves the working ones into the
   gateway, with their keys encrypted in the vault;
3. connects your apps and checks that the tools show up;
4. offers to remove the original entries, keeping a backup, so tools are not listed twice.

Every app connected this way can use all of the moved servers; limit that later under **Clients**.
Each app gets its own process of a moved local server, so two apps never share, say, one browser
page. Idle processes close after 15 minutes.
Servers that cannot be moved faithfully (app-specific variables, tool limits, OAuth logins,
project-only entries) stay where they are, and setup says why. Preview with `--dry-run`; running
it again is safe.

On Windows, the gateway stops when you sign out. To start it whenever you sign in, run the command that
setup shows at the end.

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

## Start by hand

```bash
mcp-for-mcp serve            # binds 127.0.0.1:8765 by default
```

Open <http://127.0.0.1:8765> and finish the three-step wizard:

1. **Network and security** — keep loopback, or enable LAN mode (`0.0.0.0`) which *refuses to
   start without an admin password*. Put HTTPS in front of it before real LAN use:
   [`LAN_HTTPS_GUIDE.md`](./LAN_HTTPS_GUIDE.md).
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

## Connect a client

Every client talks to the same endpoint: `http://<gateway>:8765/p/<machine>/<agent>/mcp` (or the
unscoped `/mcp`, where the token alone decides the principal). Both carry the token as
`Authorization: Bearer mfm_…`. `setup` and `onboard` write these entries for you. The config file of
each client is listed in
[`AGENT_SETUP.md`](./AGENT_SETUP.md#supported-clients-config-targets-and-merge-behaviour).

A client that is not listed there can send `POST <endpoint>` with `Authorization: Bearer <token>` and
`Accept: application/json, text/event-stream`.

Stdio-only clients use the bridge instead of a URL:

```bash
MFM_TOKEN=mfm_… mcp-for-mcp connect --url http://gateway:8765/p/laptop/claude-desktop/mcp
```

Pass the token through `MFM_TOKEN`, never `--token` — a flag is visible in `ps` to every local
user.

## Web UI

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
[`SECURITY.md`](../SECURITY.md).

## Filesystem locality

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
>    ([`DOCKER_GUIDE.md`](./DOCKER_GUIDE.md)).
> 2. **Secret concentration:** the gateway host holds every upstream credential. Harden it as a
>    credential store: full-disk encryption, disk-level access control, and the vault backend of
>    your choice ([`SECURITY.md`](../SECURITY.md)).

## CLI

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
It covers the 11 clients listed under [Supported clients](./AGENT_SETUP.md#supported-clients-config-targets-and-merge-behaviour),
configures only detected clients unless `--client` names them explicitly, writes one merged
entry per client (backup `<file>.mfm.bak-<UTC>`, atomic replace, `0600` on POSIX), and prints each
result with the token **prefix** — never the token. `--dry-run` makes no network calls and no
writes. Full recipes: [`AGENT_SETUP.md`](./AGENT_SETUP.md).

## Configuration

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
| `MFM_VERSION` | `1.1.0` | `install.sh` version pin for the release wheel/PyPI fallback (`install.ps1 -Version` on Windows) |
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
