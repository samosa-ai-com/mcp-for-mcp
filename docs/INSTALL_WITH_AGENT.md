# Install MCP for MCP with your coding agent

Copy **one** of the prompts below and paste it into your coding agent (Claude Code, Codex CLI,
OpenCode, Cursor, Windsurf, Gemini CLI, or any agent that can run shell commands). The agent
uses the deterministic `mcp-for-mcp onboard` command to install/connect MCP for MCP and merge
the MCP server entry into every supported coding-agent CLI it detects on that machine.

- **[Option A — install MCP for MCP on this machine](#option-a--install-on-this-machine)** (the
  gateway host): install the gateway, start it, and connect all local coding agents.
- **[Option B — connect this machine to an existing gateway](#option-b--connect-to-an-existing-gateway)**:
  for every laptop, VM or CI machine talking to a gateway running elsewhere.
- **[Option C — let the agent decide](#option-c--both-install-or-connect-automatically)**: probe
  first; connect if a gateway answers, otherwise install locally.

Replace the ALL-CAPS placeholders before pasting where a section uses them. The admin PAT is
created in the gateway UI under **Settings → API tokens** (or
`POST /api/v1/auth/pats`) — it can configure the gateway but **cannot read upstream secret
values**, which remain write-only. Detailed reference and troubleshooting live in
[`AGENT_SETUP.md`](./AGENT_SETUP.md).

---

## Option A — install on this machine

Use this on the always-on gateway host. No admin PAT is needed on a fresh loopback gateway
(admin password unset); if an admin password is already set, export `MFM_ADMIN_PAT="<ADMIN_PAT>"`
before running `onboard` (never pass credentials as CLI flags).

```text
Install MCP for MCP on this machine and configure it as an MCP server for every coding-agent CLI installed here.

1. Check whether the CLI is already installed: `mcp-for-mcp --version`.
   If not, install it from the GitHub repository https://github.com/samosa-ai-com/mcp-for-mcp:
   - If `uv` is installed (any OS): `uv tool install mcp-for-mcp`
   - Linux/macOS: `curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh`
   - Windows PowerShell: `powershell -ExecutionPolicy Bypass -c "irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 | iex"`
   - Source-build fallback (requires network access to clone and fetch dependencies unless the
     repository and build/install artifacts are already preinstalled locally): clone
     `https://github.com/samosa-ai-com/mcp-for-mcp.git`, run `bash scripts/build_dist.sh`,
     then `MFM_WHEEL=dist/mcp_for_mcp-1.0.0-py3-none-any.whl ./install/install.sh` (or
     `install/install.ps1 -WheelPath ...` on Windows).
2. Start the gateway and connect your apps using guided setup (starts the background service,
   moves local MCP servers and secrets into the vault, connects detected apps, and verifies):
     mcp-for-mcp setup --dry-run
     mcp-for-mcp setup --yes
   (On Windows, use `install.ps1 -Service` then `mcp-for-mcp setup --no-service --yes`, or start
   `mcp-for-mcp serve` manually and run `mcp-for-mcp onboard`.)
   Check status with `mcp-for-mcp status`; undo with `mcp-for-mcp uninstall`.
3. If the gateway already has an admin password set (or to enable LAN mode), STOP and ask me for a
   short-lived admin PAT from **Settings → API tokens** (never guess or invent one, and never run
   with literal `<ADMIN_PAT>`) and set it via env var (never CLI flags):
     export MFM_ADMIN_PAT='<ADMIN_PAT>'
   (PowerShell: `$env:MFM_ADMIN_PAT = '<ADMIN_PAT>'`)
   To set an admin password locally for LAN mode, ask me to run `mcp-for-mcp auth set-password`.
4. Verify: run `mcp-for-mcp status` and `mcp-for-mcp doctor` (checks local CLI, Python/`uv`, vault,
   SQLite DB, and port state on this gateway host), confirm `GET http://127.0.0.1:8765/healthz` and
   `/readyz` return HTTP 200 (`status: "ok"`), and confirm every target client is configured and
   verified. Report what was configured.

Security rules: never print, log, display or commit bearer tokens or admin PATs, and always pass
them via `MFM_ADMIN_PAT` / `MFM_TOKEN` environment variables rather than CLI flags.
Secret values are write-only: reference them as ${secret:NAME}, use PUT /api/v1/secrets/{name} only
when I explicitly provide a value, and never attempt to read secret values back.
Do not remove or overwrite unrelated MCP servers in client configs.
```

---

## Option B — connect to an existing gateway

Use this on a client machine. Replace `GATEWAY_URL` with your gateway address (for example
`http://192.168.1.20:8765` or your HTTPS proxy URL). Pass either `MFM_ADMIN_PAT` (provisioning)
or `MFM_TOKEN` (connect-only, no provisioning and no `--grant-all`) via environment variables —
never as CLI flags.

```text
Connect this machine to my existing MCP for MCP gateway. Do not start a new gateway.

1. Check whether the CLI is installed: `mcp-for-mcp --version`.
   If not, install it from https://github.com/samosa-ai-com/mcp-for-mcp:
   - If `uv` is installed (any OS): `uv tool install mcp-for-mcp`
   - Linux/macOS: `curl -fsSL https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.sh | sh`
   - Windows PowerShell: `powershell -ExecutionPolicy Bypass -c "irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest/download/install.ps1 | iex"`
   - Source-build fallback (requires network access to clone and fetch dependencies unless the
     repository and build/install artifacts are already preinstalled locally): clone the
     repository, run `bash scripts/build_dist.sh`, and install the wheel with
     `MFM_WHEEL=dist/mcp_for_mcp-1.0.0-py3-none-any.whl ./install/install.sh`.
2. Run ONE of these modes (never pass credentials as CLI flags):
   - Provisioning (admin PAT — creates/reuses machine, agents, client tokens, and wildcard rules
     where no rules exist yet):
       export MFM_ADMIN_PAT="<ADMIN_PAT>"
       mcp-for-mcp onboard --url GATEWAY_URL --grant-all
     (PowerShell: $env:MFM_ADMIN_PAT = "<ADMIN_PAT>")
   - Connect-only (pre-issued client token — skips provisioning; do NOT pass --grant-all):
       export MFM_TOKEN="<CLIENT_TOKEN>"
       mcp-for-mcp onboard --url GATEWAY_URL
     (PowerShell: $env:MFM_TOKEN = "<CLIENT_TOKEN>")
3. Verify: confirm the onboarding report shows every detected client as configured and verified
   and confirm `GET GATEWAY_URL/healthz` (and `/readyz`) is reachable from this machine. An empty
   `tools/list` (`0` tools) is still a successful verification when no servers are configured or
   granted yet (access is deny-by-default). Note: `mcp-for-mcp doctor` checks local
   CLI/env/vault/DB/port state only — it does NOT verify a remote gateway. Report what was
   configured.

Security rules: never print, log, display or commit bearer tokens or admin PATs, and always pass
them via `MFM_ADMIN_PAT` / `MFM_TOKEN` environment variables rather than CLI flags.
Secret values are write-only: reference them as ${secret:NAME} and never try to read them back.
Do not remove or overwrite unrelated MCP servers in client configs.
```

---

## Option C — both (install or connect automatically)

Replace `GATEWAY_URL` with the gateway address (or `http://127.0.0.1:8765` for a local gateway).

```text
Set up MCP for MCP on this machine.

1. Probe `GET GATEWAY_URL/healthz`.
2. If it returns 200: do NOT start a second gateway. Run ONE of these modes (never pass
   credentials as CLI flags):
   - Provisioning (admin PAT):
       export MFM_ADMIN_PAT="<ADMIN_PAT>"
       mcp-for-mcp onboard --url GATEWAY_URL --grant-all
   - Connect-only (pre-issued client token — do NOT pass --grant-all):
       export MFM_TOKEN="<CLIENT_TOKEN>"
       mcp-for-mcp onboard --url GATEWAY_URL
   (PowerShell: $env:MFM_ADMIN_PAT = "<ADMIN_PAT>" or $env:MFM_TOKEN = "<CLIENT_TOKEN>".)
3. If it does not answer: install MCP for MCP from
   https://github.com/samosa-ai-com/mcp-for-mcp (release installer, or source-build fallback
   which requires network access unless the checkout and artifacts are already preinstalled),
   start `mcp-for-mcp serve`, wait for http://127.0.0.1:8765/healthz = 200, then run:
     mcp-for-mcp onboard --url http://127.0.0.1:8765 --grant-all
   If an admin password is already set on that gateway, export MFM_ADMIN_PAT="<ADMIN_PAT>"
   first (do not pass credentials as CLI flags).
4. Verify: confirm the onboarding report shows every detected client as configured and verified
   and confirm `GET GATEWAY_URL/healthz` (and `/readyz`) returns healthy. An empty `tools/list`
   (`0` tools) is still a successful verification when no servers are configured or granted yet
   (access is deny-by-default). Run `mcp-for-mcp doctor` only to check a local gateway host — it
   verifies local CLI/env/vault/DB/port state only and does NOT verify a remote gateway. Report
   what was configured.

Security rules: never print, log, display or commit tokens or admin PATs, and always pass them
via `MFM_ADMIN_PAT` / `MFM_TOKEN` environment variables rather than CLI flags. Secret values are
write-only (${secret:NAME}); never attempt to read them back. Do not overwrite unrelated MCP
servers in client configs.
```

---

## Good to know

- **Admin PAT vs client token:** an admin PAT (`mfm_adm_…`) can configure servers, machines,
  agents, tokens and rules, and write secrets — it **cannot read stored secret values**. A
  client token (`mfm_…`) only authenticates the MCP data plane and is rejected on `/api/v1`.
- **Keep credentials out of CLI flags:** pass `MFM_ADMIN_PAT` or `MFM_TOKEN` via environment
  variables so secrets do not appear in process listings (`ps`).
- **`--grant-all`:** provisioning mode only (rejected when using connect-only `MFM_TOKEN`). Adds
  wildcard allow rules for existing upstream servers only where that machine/agent scope has no
  rules yet; it never overwrites existing rules. Without rules, deny-by-default hides every
  server (the agent sees 0 tools, which still verifies connectivity).
- **Config safety:** `onboard` merges one entry per detected client, backs up changed files to
  `<file>.mfm.bak-<UTC>`, writes atomically with `0600` on POSIX, preserves unrelated servers,
  and verifies every client with a live MCP `initialize` + `tools/list`.
- **In the UI:** the same prompts/actions are available from **Setup**, **Snippets**, **Servers**,
  **Tools**, **Clients**, and **Settings → API tokens**.
