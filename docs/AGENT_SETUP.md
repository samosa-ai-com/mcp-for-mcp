# Agent setup — install & configure MCP for MCP with a coding agent

This guide is for the copy-paste path: you hand a prompt to a coding agent (Claude Code,
Codex CLI, Cursor, OpenCode, Gemini CLI, …) and it installs or connects the gateway, provisions
the machine/agents/tokens when it has admin access, writes every targeted client config, and
verifies the MCP endpoint.

Everything the agent is told to do is also a command you can run yourself. The deterministic
entry point is:

```bash
mcp-for-mcp onboard        # alias: mfm onboard
```

`onboard` is preferred over an agent hand-editing `mcp.json` / `config.toml` files: it merges
one entry into each existing config, keeps a backup, writes `0600` on POSIX, and verifies the
result via MCP `initialize` + `tools/list`.

- [TL;DR — paste one prompt](#tldr--paste-one-prompt)
- [What the agent actually runs](#what-the-agent-actually-runs)
- [Mode A — install the gateway locally](#mode-a--install-the-gateway-locally)
- [Mode B — connect to an existing gateway](#mode-b--connect-to-an-existing-gateway)
- [Mode C — connect if reachable, otherwise install](#mode-c--connect-if-reachable-otherwise-install)
- [Manual recipes](#manual-recipes)
- [CLI reference: `onboard`](#cli-reference-onboard)
- [Supported clients, config targets and merge behaviour](#supported-clients-config-targets-and-merge-behaviour)
- [What an AI agent may and may not do](#what-an-ai-agent-may-and-may-not-do)
- [In-app prompts and admin PAT management](#in-app-prompts-and-admin-pat-management)
- [Troubleshooting](#troubleshooting)

## TL;DR — paste one prompt

Replace `<ADMIN_PAT>`, `<CLIENT_TOKEN>` and the URL before pasting. The same prompts are
generated for you in the UI (Settings → **API tokens** → **Agent setup prompt**,
**Setup**, **Snippets**, **Servers**, **Tools**, **Clients**).

**Install the gateway on this machine and configure every detected coding agent:**

```text
Install MCP for MCP on this machine and connect all my coding agents.

1. Install `mcp-for-mcp` (alias `mfm`) if it is not already on PATH:
   - Any OS with `uv`: `uv tool install mcp-for-mcp`
   - macOS / Linux: `curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh`
   - Windows PowerShell: `powershell -ExecutionPolicy Bypass -c "irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 | iex"`
2. Run guided setup (starts the background service, moves local MCP servers and secrets into the
   gateway, connects detected apps, and verifies):
     mcp-for-mcp setup --dry-run
     mcp-for-mcp setup --yes
   (On Windows, install the service with `install.ps1 -Service` then run
   `mcp-for-mcp setup --no-service --yes`, or run `mcp-for-mcp serve` + `mcp-for-mcp onboard`.)
   If an admin password is already set, STOP and ask the user for a short-lived admin PAT from
   Settings → API tokens and set `MFM_ADMIN_PAT` (POSIX: `export MFM_ADMIN_PAT='<PAT>'`,
   PowerShell: `$env:MFM_ADMIN_PAT = '<PAT>'`). Never run with literal `<ADMIN_PAT>`.
3. Verify: run `mcp-for-mcp status` and `mcp-for-mcp doctor` (local host only), confirm
   `GET http://127.0.0.1:8765/healthz` and `/readyz` return HTTP 200 (`status: "ok"`), and confirm
   every target client reports CONFIGURED and verified.

Never print, log or commit tokens or passwords (pass credentials via `MFM_ADMIN_PAT` / `MFM_TOKEN`
env vars, never CLI flags). Secret values stay write-only; reference them as ${secret:NAME}.
```

To set or rotate an admin password locally (for LAN mode or reverse proxies), run
`mcp-for-mcp auth set-password` (interactive or `--password-stdin`; never passed via argv).

**Connect this machine to an existing gateway (do not start a second gateway):**

```text
Connect this machine to my existing MCP for MCP gateway. Do not start a new gateway.

1. Install the `mcp-for-mcp` CLI if it is not already on PATH.
2. Run ONE mode using environment variables (never pass credentials as CLI flags):
   - Provisioning (admin PAT):
     export MFM_ADMIN_PAT="<ADMIN_PAT>"
     mcp-for-mcp onboard --url http://gateway:8765 --grant-all
   - Connect-only (client token — skips provisioning; do NOT pass `--grant-all`):
     export MFM_TOKEN="<CLIENT_TOKEN>"
     mcp-for-mcp onboard --url http://gateway:8765
3. Verify: confirm the onboarding report shows every detected client as CONFIGURED and verified,
   and confirm `GET http://gateway:8765/healthz` (and `/readyz`) is reachable. An empty
   `tools/list` (`0` tools) is valid when no servers are granted yet (deny-by-default).
   `mcp-for-mcp doctor` checks local CLI/env/vault/DB/port state only — it does NOT verify a
   remote gateway.

Never print, log or commit tokens. Do not remove or overwrite unrelated MCP servers.
```

**Both — connect if a gateway is reachable, otherwise install locally:**

```text
Set up MCP for MCP on this machine.

1. Probe GET http://gateway:8765/healthz.
2. If it answers: do NOT start a second gateway; run ONE mode using env vars (never CLI flags):
   - Provisioning (admin PAT):
     export MFM_ADMIN_PAT="<ADMIN_PAT>"
     mcp-for-mcp onboard --url http://gateway:8765 --grant-all
   - Connect-only (client token — do NOT pass `--grant-all`):
     export MFM_TOKEN="<CLIENT_TOKEN>"
     mcp-for-mcp onboard --url http://gateway:8765
3. If it does not answer: install the CLI/gateway, start `mcp-for-mcp serve`, wait for
   `http://127.0.0.1:8765/healthz` = 200, then run
   mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all
   (export MFM_ADMIN_PAT="<ADMIN_PAT>" first if an admin password is already set).
4. Verify: confirm the onboarding report shows every detected client as CONFIGURED and verified
   and confirm `GET http://gateway:8765/healthz` (or local `/readyz`) returns healthy (`0` tools
   is valid under deny-by-default). Run `mcp-for-mcp doctor` only to check a local gateway host
   (it does NOT verify a remote gateway).

Never print, log or commit tokens. Secret values stay write-only; use ${secret:NAME}.
```

## What the agent actually runs

The prompts above collapse to these commands. Run them in order if you are doing it by hand.

| Step | Command | Notes |
|---|---|---|
| Install | `MFM_WHEEL=/path/to/mcp_for_mcp-1.1.0-py3-none-any.whl ./install/install.sh` | Linux/macOS; `install.ps1 -WheelPath …` on Windows |
| Set up | `mcp-for-mcp setup --yes` | starts the background service, moves servers from local apps into the gateway, connects the apps; preview with `--dry-run` |
| Check | `mcp-for-mcp status` | gateway, servers and connected apps; `--json` for scripts |
| Undo | `mcp-for-mcp uninstall --yes` | restores the apps' own servers and removes the service; data is kept unless `--purge` |
| Start | `mcp-for-mcp serve` | foreground; binds `127.0.0.1:8765` |
| Admin PAT | UI → Settings → **API tokens** → Create | shown once; `mfm_adm_…` |
| Onboard | `export MFM_ADMIN_PAT="<ADMIN_PAT>"` then `mcp-for-mcp onboard --url … --grant-all` | detects, provisions, merges, verifies (use `MFM_TOKEN` without `--grant-all` for connect-only) |
| Verify | Onboarding report + `GET <url>/healthz` (`/readyz`); `mcp-for-mcp doctor` for local host only | `0` tools is valid when no servers are granted yet |

`onboard` selects its mode from the credentials you give it:

| Inputs | Mode | What happens |
|---|---|---|
| `--admin-pat` / `MFM_ADMIN_PAT` (with or without `--token`) | **provision** | creates/reuses machine + one agent per target client, issues a client token per agent, optionally grants wildcard rules, writes `/p/<machine>/<agent>/mcp` configs |
| `--token` / `MFM_TOKEN` and **no** admin PAT | **connect** | no provisioning; writes the unscoped `/mcp` endpoint (or explicit `/p/<machine>/<agent>/mcp` when both `--machine-slug` and `--agent-slug` are supplied for a single `--client`) |
| `--agent-slug <slug>` (with single `--client`) | **provision / connect** | targets the exact wizard-created agent slug instead of the client default; exits `2` if multiple clients are targeted or if `--machine-slug` is omitted in connect mode |
| neither | **provision** (anonymous) | works only against a loopback gateway whose admin password is unset (`loopback_unlocked`); otherwise the admin API answers `401`/`403` |

Also available: `mcp-for-mcp auth set-password` (interactive or `--password-stdin`, optional
`--current-password-stdin`, `--force`, `--keep-sessions`) to set or rotate the local admin
password without argv leaks. PowerShell env syntax: `$env:MFM_ADMIN_PAT = '<PAT>'` and
`$env:MFM_TOKEN = '<TOKEN>'`.

Supply one credential type, not both: when both are present the admin PAT wins and `--token`
is ignored. `--grant-all` is provisioning-only; using it in connect mode exits `2` with a usage
error.

## Mode A — install the gateway locally

Use this on the always-on gateway host. The prompt tells the agent to install, start, onboard
and verify:

```text
Install MCP for MCP on this machine and connect all my coding agents.

1. Install `mcp-for-mcp` (alias `mfm`) if it is not already on PATH: use the GitHub Release
   wheel or `install/install.sh` (Linux/macOS) / `install/install.ps1` (Windows).
2. Start the gateway with `mcp-for-mcp serve` and wait until `GET http://127.0.0.1:8765/healthz`
   returns 200.
3. Run: mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all
4. Verify: run `mcp-for-mcp doctor` (local CLI/env/vault/DB/port checks on this host), confirm
   `GET http://127.0.0.1:8765/healthz` and `/readyz` return healthy, and confirm every detected
   client reports CONFIGURED and verified (`0` tools is valid when no servers are configured or
   granted yet under deny-by-default).

Never print, log or commit tokens (use `MFM_ADMIN_PAT` / `MFM_TOKEN` env vars, never CLI flags).
Secret values stay write-only; reference them as ${secret:NAME} and never try to read them back.
```

Equivalent manual commands:

```bash
# 1. install (see Manual recipes → Install for the other sources)
MFM_WHEEL=/path/to/mcp_for_mcp-1.1.0-py3-none-any.whl ./install/install.sh

# 2. start (or install a user service with --service)
mcp-for-mcp serve

# 3. provision + configure every detected client
mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all

# 4. verify local gateway host state
mcp-for-mcp doctor
```

`--grant-all` is what makes the freshly created agents actually see tools: access is
deny-by-default, so without rules the machine and agent ceilings hide every server. It only
fills gaps — see [grant-all semantics](#grant-all-semantics).

If the gateway already has an admin password, export `MFM_ADMIN_PAT` before step 3:

```bash
export MFM_ADMIN_PAT="<ADMIN_PAT>"
mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all
```

## Mode B — connect to an existing gateway

Use this on every other laptop, VM or CI box. Do **not** start a second gateway: each machine
gets a machine record, one agent per client, and its own client token from the existing
gateway's admin API.

```text
Connect this machine to my existing MCP for MCP gateway. Do not start a new gateway.

1. Install the `mcp-for-mcp` CLI if it is not already on PATH.
2. Run ONE mode using environment variables (never pass credentials as CLI flags):
   - Provisioning (admin PAT):
     export MFM_ADMIN_PAT="<ADMIN_PAT>"
     mcp-for-mcp onboard --url http://gateway:8765 --grant-all
   - Connect-only (client token — skips provisioning; do NOT pass `--grant-all`):
     export MFM_TOKEN="<CLIENT_TOKEN>"
     mcp-for-mcp onboard --url http://gateway:8765
3. Verify: confirm the onboarding report shows every detected client as CONFIGURED and verified,
   and confirm `GET http://gateway:8765/healthz` (and `/readyz`) is reachable. An empty
   `tools/list` (`0` tools) is valid when no servers are granted yet (deny-by-default).
   `mcp-for-mcp doctor` checks local CLI/env/vault/DB/port state only — it does NOT verify a
   remote gateway.

Never print, log or commit tokens. Do not remove or overwrite unrelated MCP servers.
```

Manual equivalent:

```bash
export MFM_GATEWAY_URL=http://gateway:8765       # or pass --url
export MFM_ADMIN_PAT="<ADMIN_PAT>"               # keep it out of shell history/flags
mcp-for-mcp onboard --grant-all
```

Connect-only variant (no admin rights; you already have a client token issued for this
machine/agent — do **not** pass `--grant-all`):

```bash
export MFM_TOKEN="<CLIENT_TOKEN>"
mcp-for-mcp onboard --url http://gateway:8765
```

Connect-only mode writes the unscoped `/mcp` endpoint — the token decides the principal. If
you need a specific `/p/<machine>/<agent>/mcp` URL, paste that machine/agent's snippet from
**Snippets** instead, or ask for a token-bound provisioning run.

## Mode C — connect if reachable, otherwise install

This is the mode the UI generates by default (**Both**). It makes the agent probe health first
so it never starts a duplicate gateway next to a running one:

```text
Set up MCP for MCP on this machine.

1. Probe GET http://gateway:8765/healthz.
2. If it answers: do NOT start a second gateway; run ONE mode using env vars (never CLI flags):
   - Provisioning (admin PAT):
     export MFM_ADMIN_PAT="<ADMIN_PAT>"
     mcp-for-mcp onboard --url http://gateway:8765 --grant-all
   - Connect-only (client token — do NOT pass `--grant-all`):
     export MFM_TOKEN="<CLIENT_TOKEN>"
     mcp-for-mcp onboard --url http://gateway:8765
3. If it does not answer: install the CLI/gateway, start `mcp-for-mcp serve`, wait for
   `http://127.0.0.1:8765/healthz` = 200, then run
   mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all
   (export MFM_ADMIN_PAT="<ADMIN_PAT>" first if an admin password is already set).
4. Verify: confirm the onboarding report shows every detected client as CONFIGURED and verified
   and confirm `GET http://gateway:8765/healthz` (or local `/readyz`) returns healthy (`0` tools
   is valid under deny-by-default). Run `mcp-for-mcp doctor` only to check a local gateway host
   (it does NOT verify a remote gateway).

Never print, log or commit tokens. Secret values stay write-only; use ${secret:NAME}.
```

## Manual recipes

### 1. Install

With Node.js 18 or newer, one command installs the gateway and runs `mcp-for-mcp setup`, on every system:

```bash
npx mcp-for-mcp
```

The gateway is installed with `uv`, not with npm. Later, `npx mcp-for-mcp <command>` and
`mcp-for-mcp <command>` do the same.

To only install, and if `uv` is already there:

```bash
uv tool install mcp-for-mcp
```

With Python 3.12 or newer, `pip` works too. Use a virtual environment that you keep, because the
background service runs from it. Later, upgrade with `pip install --upgrade mcp-for-mcp` and restart the
gateway (on Linux and macOS: `mcp-for-mcp setup --refresh-service`). Do not use `mcp-for-mcp upgrade`,
which installs a second copy with `uv`.

```bash
pip install mcp-for-mcp
```

Otherwise use the installers, which also install `uv`. When you run them in a terminal, they also run
`mcp-for-mcp setup`, which asks before it changes anything. Use `--no-setup` (`-NoSetup` on Windows) to
only install.

Without installing first, `uvx mcp-for-mcp setup` does both steps: after you agree, setup installs
`mcp-for-mcp` with `uv tool install`, because the gateway cannot keep running from the `uvx` cache.

Pick the source you have. The installers resolve in this order and stop at the first hit:

1. `MFM_WHEEL` (Linux/macOS) or `-WheelPath` (Windows) — explicit local wheel.
2. `./dist/*.whl` (or `../dist/*.whl` next to the script) — local build.
3. **GitHub Release wheel** for the pinned version — `v<MFM_VERSION>/mcp_for_mcp-<MFM_VERSION>-py3-none-any.whl`
   from `https://github.com/samosa-ai-com/mcp-for-mcp/releases/download` (`MFM_RELEASE_REPO` /
   `MFM_RELEASE_BASE_URL` override the repo/base URL).
4. **PyPI pin** `mcp-for-mcp==<MFM_VERSION>` — only if the release download fails.

`MFM_VERSION` / `-Version` defaults to `1.1.0`. A failed or invalid release download logs a
warning and falls through to PyPI; it never installs a partial file.

**From the GitHub Release (wheel or installers):**

```bash
# Linux/macOS, wheel downloaded from the release page
MFM_WHEEL=$HOME/Downloads/mcp_for_mcp-1.1.0-py3-none-any.whl ./install/install.sh

# or the installer attached to the release, after the release is public
curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh
```

```powershell
# Windows: download, then run (piping into iex cannot pass parameters)
Invoke-WebRequest `
  -Uri https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 `
  -OutFile .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
# optional: pin a local wheel with -WheelPath C:\path\to\mcp_for_mcp-1.1.0-py3-none-any.whl
```

**Source-build fallback (no PyPI needed; requires network access to clone and fetch dependencies unless already preinstalled locally):**

```bash
git clone https://github.com/samosa-ai-com/mcp-for-mcp.git
cd mcp-for-mcp
bash scripts/build_dist.sh
MFM_WHEEL=dist/mcp_for_mcp-1.1.0-py3-none-any.whl ./install/install.sh
```

Or run straight from the checkout without installing a tool:

```bash
uv sync --dev
uv run mcp-for-mcp serve
```

**Docker (gateway host):**

```bash
MFM_ADMIN_PASSWORD='choose-a-strong-password' docker compose up -d --build
```

The container publishes loopback only; see [`DOCKER_GUIDE.md`](./DOCKER_GUIDE.md). `onboard`
still runs on the client machines — the gateway is reachable at the host's URL.

### 2. Start the gateway

```bash
mcp-for-mcp serve                 # 127.0.0.1:8765 by default
./install/install.sh --service    # or systemd --user / launchd LaunchAgent
```

Wait for `GET http://127.0.0.1:8765/healthz` to return `200` before onboarding. LAN exposure is
a separate, deliberate step (`serve --lan` requires an admin password; put TLS in front — see
[`LAN_HTTPS_GUIDE.md`](./LAN_HTTPS_GUIDE.md)).

### 3. Create an admin PAT

An admin PAT is a bearer credential for `/api/v1/*`. It can configure servers, machines,
agents, tokens and rules, and write secrets — it can never read secret values back.

**UI (recommended):** open the gateway → **Settings** → **API tokens** → enter a
label and optional TTL (1–87600 hours; leave empty for no expiry) → **Create PAT** → copy the
plaintext once. The table lists label, prefix, status, last used and expiry; **Revoke** takes
effect immediately. The same card has an **Agent setup prompt** button that can mint a PAT and
embed it in the generated prompt.

**API** (on a loopback gateway with no admin password, the admin API is
`loopback_unlocked`, so no Authorization header is needed):

```bash
curl -fsS -X POST http://127.0.0.1:8765/api/v1/auth/pats \
  -H 'Content-Type: application/json' \
  -d '{"label":"agent-onboarding","ttl_hours":24}'
```

The `201` response contains `"token": "mfm_adm_…"` exactly once (`warning` reminds you it is
stored hashed). Once an admin password is set, send `Authorization: Bearer <existing admin PAT>`
or use the UI session cookie. The endpoints are `GET/POST /api/v1/auth/pats` and
`DELETE /api/v1/auth/pats/{id}`; the generated OpenAPI schema is in
[`openapi.json`](./openapi.json).

Then keep it out of argv and shell history:

```bash
export MFM_ADMIN_PAT=mfm_adm_…
```

### 4. Run onboarding

```bash
# every detected client, provisioning mode (uses MFM_ADMIN_PAT from environment)
mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all

# connect-only mode with a pre-issued client token (no provisioning, no --grant-all)
export MFM_TOKEN="<CLIENT_TOKEN>"
mcp-for-mcp onboard --url http://gateway:8765

# only two clients (repeatable; also accepts `--client cursor codex`)
mcp-for-mcp onboard --client cursor --client codex --grant-all

# preview first — no network calls, no writes, masked config previews
mcp-for-mcp onboard --url http://127.0.0.1:8765 --dry-run

# which clients are present, and where their configs live
mcp-for-mcp onboard --list-clients

# machine-readable summary (never contains raw tokens)
mcp-for-mcp onboard --json --grant-all
```

`--url` accepts a base URL or a URL ending in `/mcp` (the suffix is stripped). A gateway URL
with query parameters or a fragment is rejected with exit `2`.

Without `--client`, only **detected** clients are touched. An explicit `--client <id>` targets
that client even when detection found nothing, using its default config path — useful in CI or
when a CLI is installed but its config directory does not exist yet.

Target IDs: `cursor`, `claude-code`, `claude-desktop`, `codex`, `opencode`, `vscode`,
`windsurf`, `cline`, `roo-code`, `gemini-cli`, `zed`.

Each provisioning run issues a **new** client token per configured client (label
`onboard-<client-id>`) and writes it into that client's config. Tokens from earlier runs stay
valid until revoked — review **Clients** and revoke what you no longer use.

### 5. Verify

```bash
mcp-for-mcp doctor                                  # local host only: env, vault, DB, port
mcp-for-mcp onboard --list-clients                  # detection + paths
mcp-for-mcp onboard --url … --dry-run               # exact planned merge, token masked
curl -fsS http://gateway:8765/healthz               # remote/local gateway liveness
curl -fsS http://gateway:8765/readyz                # remote/local gateway readiness
```

`mcp-for-mcp doctor` checks **local** CLI, Python/`uv`, vault, SQLite DB, and port state only —
it does **not** verify a remote gateway. For remote or connect-existing onboarding, rely on the
onboarding report and `GET <url>/healthz` (or `/readyz`).

The onboarding report itself is the main check: every client line shows `[CONFIGURED]`,
the config path, any backup path, the issued token **prefix** (never the token), and
`[verified: N tool(s)]` after a real MCP `initialize` + `tools/list`. `0 tool(s)` is still a
valid verification — it means no upstream servers are enabled yet or deny-by-default rules hide
everything; see [Troubleshooting](#0-tools-after-onboarding).

Manual MCP check with a client token:

```bash
export MFM_TOKEN=mfm_…
mcp-for-mcp connect --url http://gateway:8765/p/laptop/cursor/mcp
```

Then send a JSON-RPC `initialize` / `tools/list` pair on stdin, or use the gateway's **Tools**
page (Preview-as-Agent) with the same agent selected. Both exercise the same policy path as the
real client.

Exit codes: `0` success (including `--dry-run` and `--list-clients`), `1` provisioning, auth,
config-merge/write or verification failure, `2` usage/configuration error (invalid `--url`,
unknown `--client`, invalid `--machine-slug`/`--server-name`, or `--grant-all` in connect mode).

## CLI reference: `onboard`

`mcp-for-mcp onboard` and `mfm onboard` are equivalent.

| Flag | Default | Meaning |
|---|---|---|
| `--url URL` | `MFM_GATEWAY_URL`, else `http://127.0.0.1:8765` | Gateway base URL; a trailing `/mcp` is stripped; must be `http://` or `https://` |
| `--token TOKEN` | `MFM_TOKEN` | Client bearer token for connect-only mode (no provisioning) |
| `--admin-pat PAT` | `MFM_ADMIN_PAT` | Admin PAT for provisioning mode |
| `--machine-slug SLUG` | sanitized local hostname | Machine record slug; `^[a-z0-9][a-z0-9-]{0,31}$` |
| `--client ID` | all detected clients | Target client(s); repeatable, or `--client cursor codex`; targets even if undetected |
| `--grant-all` | off | Provisioning mode only: add wildcard allow rules where a scope has no rules yet for a server |
| `--server-name NAME` | `mcp-for-mcp` | Entry name written into each client config (`^[a-z0-9][a-z0-9_-]{0,31}$`); Codex TOML uses `mcp_for_mcp` |
| `--dry-run` | off | Print planned endpoint + masked merged config per client; no network calls, no writes |
| `--list-clients` | off | List supported clients with detected/not-detected, config path and format; exit `0` |
| `--json` | off | Machine-readable report; tokens are scrubbed |
| `-h`, `--help` | — | Standard argparse help |

Environment variables used by `onboard`:

| Variable | Used for |
|---|---|
| `MFM_GATEWAY_URL` | Default `--url` |
| `MFM_ADMIN_PAT` | Default `--admin-pat` |
| `MFM_TOKEN` | Default `--token` (connect-only mode) |
| `HOME`, `USERPROFILE`, `APPDATA`, `XDG_CONFIG_HOME`, `CODEX_HOME` | Client config path resolution (see next section) |

Installers read `MFM_VERSION` (`install.sh`; `-Version` on `install.ps1`) and
`MFM_RELEASE_REPO` / `MFM_RELEASE_BASE_URL` when resolving the GitHub Release wheel — they do not
affect `onboard`.

Prefer the environment variables over the flags for tokens: command-line arguments are visible
to other local users in `ps`.

## Supported clients, config targets and merge behaviour

`onboard` supports the 11 built-in clients below — the same set the Snippets page generates entries
for. This list is **not exhaustive**: custom apps, forks, or newer MCP-capable agents (for example,
clients using Streamable HTTP/SSE like OpenCode or stdio-only clients) can still connect via the
[custom/other agent fallback](#custom-or-other-agents-not-in-the-11-built-in-clis) below.

| ID | Client | Config file it writes | Detection |
|---|---|---|---|
| `cursor` | Cursor | `~/.cursor/mcp.json` | file/dir or `cursor` on `PATH` |
| `claude-code` | Claude Code | `~/.claude.json` | file, `~/.claude/`, or `claude` on `PATH` |
| `claude-desktop` | Claude Desktop | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`; Linux `${XDG_CONFIG_HOME:-~/.config}/Claude/claude_desktop_config.json`; Windows `%APPDATA%\Claude\claude_desktop_config.json` | file/dir |
| `codex` | Codex CLI | `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) | file/dir or `codex` on `PATH` |
| `opencode` | OpenCode | Linux/macOS `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json`; Windows `%APPDATA%\opencode\opencode.json` | file/dir or `opencode` on `PATH` |
| `vscode` | VS Code | Windows `%APPDATA%\Code\User\mcp.json`; macOS `~/Library/Application Support/Code/User/mcp.json`; Linux `${XDG_CONFIG_HOME:-~/.config}/Code/User/mcp.json` | file/dir or `code`/`code-insiders` on `PATH` |
| `windsurf` | Windsurf | `~/.codeium/windsurf/mcp_config.json` | file/dir or `windsurf` on `PATH` |
| `cline` | Cline | `~/.cline/data/settings/cline_mcp_settings.json`, else the VS Code extension global storage `…/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | files/dirs or `cline` on `PATH` |
| `roo-code` | Roo Code | project `.roo/mcp.json`, else `…/User/globalStorage/rooveterinaryinc.roo-cline/settings/cline_mcp_settings.json`, else `~/.roo/mcp.json` | files/dirs or `roo` on `PATH` |
| `gemini-cli` | Gemini CLI | `~/.gemini/settings.json` | file/dir or `gemini` on `PATH` |
| `zed` | Zed | `${XDG_CONFIG_HOME:-~/.config}/zed/settings.json` (Windows `%APPDATA%\Zed\settings.json`) | file/dir or `zed` on `PATH` |

Merge rules:

- **One entry, added in place.** JSON configs keep every other key and every other MCP server;
  only `<server-name>` under that client's container key is created or replaced
  (`mcpServers` for most, `servers` for VS Code, `mcp` for OpenCode, `context_servers` for Zed).
- **Atomic write, `0600`, backup first.** An existing file is copied to
  `<name>.mfm.bak-<UTC timestamp>` (e.g. `mcp.json.mfm.bak-20261229T101500Z`) before the new
  content is written through a temporary file + `os.replace`. Unchanged files are not rewritten
  and get no backup.
- **Idempotent.** Re-running with the same endpoint/token leaves the file byte-identical;
  re-running after a token rotation updates only that entry.
- **JSONC (Zed).** Comments are preserved when nothing needs changing; a required update rewrites
  the merged file as plain JSON.
- **TOML (Codex).** Only `[mcp_servers.mcp_for_mcp]` and
  `[mcp_servers.mcp_for_mcp.http_headers]` are replaced; the rest of the file is preserved
  verbatim. Inline/dotted-key conflicts are refused rather than guessed at.
- **Refusal over corruption.** Invalid JSON/JSONC/TOML or a non-object container key fails that
  client with an actionable error (exit `1`); other clients are still processed. Existing
  backups are never deleted.

### Custom or other agents (not in the 11 built-in CLIs)

When setting up an MCP-capable app outside the 11 built-in `onboard` IDs:

1. Gather app name, config file path, format (JSON/JSONC/TOML/YAML/other), transport
   (`Streamable HTTP`, legacy `SSE`, or `stdio`-only), auth/header convention, and desired
   machine/agent slug.
2. Provision via the Admin API:
   - `GET /api/v1/machines` or `POST /api/v1/machines`
   - `POST /api/v1/machines/{machine_id}/agents` with `"client_type": "custom"`
   - `POST /api/v1/agents/{agent_id}/tokens` (one-time token — never print, log, or commit)
   - `PUT /api/v1/rules/machine/{machine_id}` and `PUT /api/v1/rules/agent/{agent_id}` (passing
     `expected_policy_version` from `GET /api/v1/rules/matrix`)
   - `GET /api/v1/agents/{agent_id}/snippets?base_url=<url>` (always returns `<YOUR_MFM_TOKEN>`
     placeholder)
3. Configure by transport:
   - **Streamable HTTP / SSE:** back up the config first and merge only the new entry (or present
     the exact snippet with `<YOUR_MFM_TOKEN>` if the schema is unclear — never guess or overwrite).
   - **Stdio-only:** launch `mcp-for-mcp connect --url <gateway>/p/<machine>/<agent>/mcp` with
     `MFM_TOKEN` in the environment (never `--token` in argv).
4. Do not pass `--agent-slug` to `mcp-for-mcp onboard` for an unmapped `client_type: "custom"`
   agent, and verify via live MCP `initialize` + `tools/list` before reporting success.

## What an AI agent may and may not do

The generated prompts encode the same rules the CLI enforces, plus safety text.

**An agent holding an admin PAT may:**

- create, update, enable/disable and test upstream MCP servers;
- create machines and agents, issue and revoke client tokens;
- read and replace access rules (pass `expected_policy_version` from the matrix read to guard
  against concurrent edits);
- write secrets (`PUT /api/v1/secrets/{name}`, `POST /api/v1/secrets/bulk-env`) when you give it
  the value;
- run `mcp-for-mcp onboard` to configure client machines, including this one.

**It may not:**

- read any secret value. `GET /api/v1/secrets` returns names, masked indicators, referencing
  servers and vault health — never values. There is no read-back API, UI field or prompt that
  contains a stored value.
- see an existing client token, only its prefix and metadata; the plaintext is returned once at
  creation and then only stored hashed.
- use a client token on the admin API: `mfm_*` client tokens get `403`
  `CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API`.
- widen its own access: the machine ceiling always intersects the agent scope, and denies win.

Prompt and docs rules you should keep when writing your own:

- Never print, log, echo or commit plaintext admin PATs or `mfm_…` tokens. Keep them in
  environment variables, not argv.
- Reference credentials as `${secret:NAME}` (vault) or `${env:VAR}` (scoped `.env`) in
  `env_refs` / `headers_refs`; never inline a value into a config that will be committed.
- Only write a secret when the human explicitly supplies the value.
- Do not delete unrelated servers, reset the database, disable auth, or overwrite existing
  client configs. `onboard` merges; hand-edits are a last resort.
- Report exactly what changed and include verification output with tokens redacted.

### `grant-all` semantics

`--grant-all` is a bootstrap convenience, not a policy bypass:

- For **each server** in the gateway, and for the **machine** scope plus **each agent provisioned
  by this run**, it first lists rules for `(scope, server)`.
- If any rule already exists for that pair, it **skips** — your rules are preserved.
- If none exists, it writes one wildcard allow rule (`capability_type: "*"`,
  `target_pattern: "*"`, `effect: "allow"`) via `PUT /api/v1/rules/{machine|agent}/{scope_id}`.
- It never edits or deletes existing rules, never touches other machines/agents, and does
  nothing in connect-only mode.

On a shared or production gateway, prefer adding scoped rules in **Clients** and skip
`--grant-all`, or run it and then tighten the wildcards. The report prints added vs skipped
counts and the JSON report lists every rule action.

## In-app prompts and admin PAT management

Every generated prompt is built in the browser from the gateway URL and an **optional** admin
PAT; stored secret values are never available to it.

| Screen | Button label(s) | Prompt it builds |
|---|---|---|
| **Setup** wizard header | **Ask AI to run setup** | minimal bootstrap prompt seeded with Step 1-3 wizard defaults, candidate URLs (LAN/Tailscale/VPN), and servers |
| **Setup Step 1** | **Copy network & install prompt** | minimal network/install prompt seeded with Step 1 exposure, port, allowed hosts, TLS, and password status |
| **Setup Step 2** | **Ask AI to add this server**, **Ask AI to import servers** | template/custom add-server prompt (including `headers_refs` / `oauth_config`) and import prompt (`mcp-for-mcp setup` + importer API) |
| **Setup Step 3** | **Copy prompt for AI** | minimal targeted `alreadyProvisioned` connect-only prompt using exact machine/agent slugs, mapped `--client`, selected servers, CIDRs, and optional in-memory client token |
| **Snippets** | **Setup prompt**, **Connect this agent with AI** | minimal bootstrap prompt; targeted connect-only prompt with optional client token |
| **Servers** | **Ask AI to add a server**, **Copy prompt for AI** (empty state and form drawer) | add/update upstream server via `POST/PATCH /api/v1/servers` (including `oauth_config`) + sync/test |
| **Tools** | **Copy prompt for AI** (tool detail) | inspect visibility, grant/deny via rules, test-invoke (POSIX / PowerShell / Both) |
| **Clients** | **Connect a client with AI**, **Copy prompt for AI** (machine limits, agent permissions) | targeted connect/provision prompt; concrete permissions prompt with loaded servers, rules, `policy_version`, and CIDRs |
| **Settings → API tokens** | **Agent setup prompt** | minimal bootstrap prompt with mode tabs, detected candidate URL chips (LAN/Tailscale/VPN/etc.), in-modal PAT creator, and compact secondary shell selector |

Modal behaviour:

- **Minimal UI (no options wall):** setup prompt modals show only the essentials — setup mode
  (`Install`, `Connect`, or `Both`), Gateway URL with detected candidate chips (including LAN,
  Tailscale, VPN, or custom URLs), optional memory-only Admin PAT (plus Client token where
  relevant), and the live prompt preview + **Copy prompt**. Current wizard settings flow in as
  starting context rather than forcing pre-selections in the modal.
- **Adaptive AI interview (`Step 0`):** generated bootstrap and client-connect prompts instruct
  the coding agent to inspect read-only first (`--version`, `/healthz`, `/readyz`,
  `onboard --list-clients`, network interfaces), treat header values as starting context to
  confirm, ask concisely only for what cannot be inferred (install vs connect, LAN/Tailscale/bind/
  TLS/service, admin password/PAT, server imports & `--keep-originals`, built-in clients vs
  **custom/other agents**, `--grant-all` vs least privilege, slugs/CIDRs), wait for confirmation
  before changing anything, and report changes + backup paths + undo/revoke commands.
- Both **Admin PAT** and optional **Client token** fields are **memory only** — never
  `localStorage`/`sessionStorage`, cleared when the dialog closes. They keep literal
  `<ADMIN_PAT>` / `<CLIENT_TOKEN>` placeholders with explicit stop-and-ask safety rules.
- **Compact shell / platform selector:** `macOS / Linux (sh)`, `Windows (PowerShell)`, or `Both`
  (auto-detected default) lives in the preview toolbar, using strict single-quote escaping on both
  POSIX and PowerShell.
- **Create admin PAT** posts to `/api/v1/auth/pats` with the label and TTL you pick (24 h / 7 days /
  30 days). The token is shown once, its prefix is displayed, and it is immediately usable in the
  prompt preview.
- The prompt preview is read-only; **Copy prompt** writes it to the clipboard with a toast (there
  is an `execCommand` fallback for plain-HTTP LAN pages).
- Any secret-looking value in a server draft is replaced by a `${secret:NAME}` reference before it
  can appear in a prompt.

Admin PAT security notes:

- Treat a PAT like a password: it grants admin API access to this gateway. Do not commit it, paste
  it into public chats/issues, or leave it in shell history/CI logs.
- Every PAT is stored hashed, expires if you set a TTL, records last use, and can be revoked
  immediately in **Settings → API tokens** (or `DELETE /api/v1/auth/pats/{id}`).
- Use one PAT per agent/task with a short TTL, and revoke it when the task is done. If a PAT may
  have leaked, revoke it first, then review **Logs & Audit** for MCP calls made by the affected
  agent (admin configuration changes are not recorded in that audit table in v1).
- The admin PAT is **not** a client token: it cannot call the MCP data plane. Client tokens are
  separate (`Clients`), and are what `onboard` writes into client configs.

## Troubleshooting

### `401`/`403` from the admin API during onboarding

The onboard error text names the fix. Common causes:

- A **client** token (`mfm_…`) was passed as `--admin-pat`. Client tokens are rejected on
  `/api/v1/*` (`CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API`). Create an admin PAT.
- The gateway has an **admin password** set, so loopback is no longer unlocked. Pass
  `--admin-pat` / `MFM_ADMIN_PAT`; anonymous provisioning only works on a loopback gateway with no admin password set.
- The gateway is bound to a **non-loopback** address or you are calling it remotely — the admin
  API always requires a session or PAT there.
- The PAT is expired or revoked: create a new one in Settings.
- Wrong base URL/port (for example `:8765` vs a reverse proxy): `onboard` only talks to the URL
  you give it; `/healthz` should answer there first.

### `--grant-all` rejected

`--grant-all` requires provisioning mode. Drop `--token`/`MFM_TOKEN` (or add an admin PAT), or
remove the flag for connect-only onboarding. Exit code is `2`.

### `0 tools` after onboarding

Onboarding verified the MCP handshake, but there is nothing visible. Either the gateway has no
enabled upstream servers, or deny-by-default hid everything: run `onboard --grant-all`
(provisioning mode) or add rules in **Clients** at both the machine and agent scope. Check the
machine ceiling first: an agent can never exceed its parent machine.

### No clients detected

- Confirm the CLI is installed for the **same user** you are running `onboard` as. Elevated
  shells (`sudo`, Administrator) resolve a different `HOME`/`%USERPROFILE%`/`%APPDATA%`.
- `--list-clients` prints the exact path it would use.
- Force a target with `--client <id>` if the app is installed but has no config directory yet.
- With no detected clients and no `--client`, onboarding exits `0` without contacting the gateway
  or creating a machine — nothing was configured, so treat that as a no-op rather than success.

### Windows paths

Config locations are user-scoped and derived from `%USERPROFILE%` and `%APPDATA%`; run in the
normal user's PowerShell, not an elevated one, and quote paths that contain spaces. Codex uses
`%USERPROFILE%\.codex\config.toml` unless `CODEX_HOME` is set. POSIX `0600` hardening does not
apply on Windows — the files inherit your profile's ACLs, so keep the profile directory
protected.

### Config parse or merge failure

`onboard` refuses to overwrite a config it cannot parse or whose structure conflicts (for
example a non-object `mcpServers`, broken JSONC, or inline keys under the Codex TOML section).
It exits `1` for that client, leaves the file untouched, and continues with the others. Fix the
syntax, or restore the newest `<name>.mfm.bak-*` backup and re-run.

### Verification failed after the config was written

Config writes are not rolled back when the follow-up MCP check fails (backups remain). Check
`/healthz` and `/readyz`, the machine/agent enable flags, the token (revoked? rotated?), and the
endpoint URL in the config. Re-run onboarding to re-provision; revoke the superseded tokens in
**Clients**.

### Token leakage

If a token was printed, committed or pasted publicly: revoke the client token in **Clients** or
the admin PAT in **Settings → API tokens** immediately. Rotating is cheap;
`onboard` will issue and write a replacement on the next run. Audit entries record usage
(redacted, without token values).

## Related docs

- [`INSTALL_WITH_AGENT.md`](./INSTALL_WITH_AGENT.md) — short copy-paste installation prompts.
- [`../README.md`](../README.md) — features and install.
- [`REFERENCE.md`](./REFERENCE.md) — setup, architecture, CLI and configuration reference.
- [`openapi.json`](./openapi.json) — generated OpenAPI schema for the admin API.
- [`DOCKER_GUIDE.md`](./DOCKER_GUIDE.md) — container install and host mounts.
- [`LAN_HTTPS_GUIDE.md`](./LAN_HTTPS_GUIDE.md) — TLS in front of LAN mode before remote onboarding.
- [`../SECURITY.md`](../SECURITY.md) — threat model and hardening checklist.
