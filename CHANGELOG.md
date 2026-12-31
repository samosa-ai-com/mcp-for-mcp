# Changelog

All notable changes to **MCP for MCP** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The Snippets page is now "Connect an app": agent choice, app tabs with an edge fade on phones,
  the snippet with a primary Copy button and a quiet connection status, then Address and token.
- The Logs page is now Logs & Audit with Calls and Live output tabs kept in the address. Calls has
  one filter row with More filters behind a button, a flat table with a stacked phone list, a
  single Export menu, and no Refresh button.
- The Clients page shows machines and agents in single divided lists, moves the machine switch and
  allowed IP addresses into a Machine settings tab, and lists server permissions on one surface.
- The Tools page shows catalog groups and rows on one surface, displays input fields as a readable
  list with a Show JSON toggle, and keeps the chosen tab and filters in the address.
- The desktop app frame now uses one sidebar with grouped navigation, a gateway health link and no
  top bar, and its content has a maximum width; the mobile top bar keeps navigation, search and theme.
- Settings is split into linked sections (`/settings/secrets`, network, password, API tokens and
  backup) with flatter surfaces and an unsaved network draft that survives section changes.
- Import and the Setup Wizard are no longer in the main navigation: Import is on Servers, the wizard
  is linked from Settings, and both remain reachable in the command palette.
- The Servers page has a cleaner table with a shared row actions menu, a delete confirmation,
  a stacked phone layout and a header health summary, and its status labels and dot colours match
  the Overview.
- The web UI bundles the Inter and JetBrains Mono fonts, so it renders with the intended
  typography and works offline.
- Status, code and label colours now use theme tokens that pass WCAG AA contrast in both the
  light and dark themes; badges and other static labels no longer look like buttons.
- The theme button now offers System, Light and Dark, follows the operating system setting live,
  and lets browser-native controls match the chosen theme.
- The web UI uses one shared set of tabs, option switches, inputs and checkboxes, four text sizes
  with 13px as the smallest, and plainer labels ("Who can reach what" for the topology, "Machine
  limits" for the machine ceiling, "Search on demand" for lazy BM25).
- The Overview starts with one sentence on server health, draws which agent can reach which
  server, and shows ok, denied and failed calls separately in the 24-hour chart. The note about
  local files moved to the server form, where it applies.
- A server that is turned off can be turned on from the Overview page.
- Successful tool calls stay quiet in the logs and dashboard feed, while denied, timeout and
  error calls keep their status dot and colour.

### Fixed

- Navigation stays in view: the desktop sidebar and top bar are sticky, the sidebar scrolls on
  short screens, and focused or linked elements are no longer hidden behind the top bar.
- Imported servers show up right away on the Servers page and the Overview; a list opened shortly
  before the import could stay out of date.
- Settings names the secret storage that is really in use (encrypted file or system keychain).
- A machine or agent you just added is selected right away on the Clients page.
- Error texts and destructive actions are readable in the dark theme.
- Browser-native date icons, scrollbars, checkboxes and select lists follow the active theme.
- The Overview's active session count now matches the Servers page; it used to miss the sessions
  that agents share.
- Picking a tool, resource or prompt always shows its details: they stay beside the list on wide
  screens, and narrow screens scroll to them with a button back to your place in the list.

## [1.0.0] - 2026-12-31

First production release (`v1.0.0`) of **MCP for MCP** — a single-endpoint LAN MCP proxy/gateway
with per-machine and per-agent deny-by-default permissions, encrypted credential storage,
hot-reloading upstream supervision, and an embedded React 19 admin UI.

### Added

- **`mcp-for-mcp setup` takes you from installed to working in one step.** It runs the gateway in
  the background, tests the MCP servers already configured in your apps and moves the working ones
  into the gateway, connects the apps, checks that tools show up, and offers to remove the original
  entries (with a backup). It asks first, supports `--dry-run`, and is safe to run again.
- **`mcp-for-mcp status`** shows whether the gateway, its servers and your connected apps are
  working, with `--json` for scripts.
- **`mcp-for-mcp uninstall`** undoes setup: it puts the original servers back into your apps,
  disconnects them, and removes the background service. The gateway's data is kept unless you add
  `--purge`.
- **MCP for MCP is on PyPI**, so `uv tool install mcp-for-mcp` works on Linux, macOS and Windows with
  Python 3.12, 3.13 or 3.14.
- **Failed import tests say what went wrong.** A server that does not answer in time is reported as
  such, instead of only "test failed".
- **The gateway stops within seconds while apps are connected.** Running requests get 5 seconds to
  finish, so a restart or an upgrade no longer waits for an open stream or a slow tool call.
- **A slow server no longer holds up the others.** The gateway starts right away and servers join as
  they become ready. An app that lists tools waits at most 5 seconds for a server, then gets the
  tools that server had before and is told when a new one is ready. `status` shows which servers are
  still starting, and no longer reports every app as failing after a quiet period.
- **`docker compose up -d` uses the published image** and only builds from source when that image is
  not available. `--build` always builds.
- **Architecture & FastMCP Embedding**:
  - `fastmcp==4.2.10` and `mcp==2.3.0` embedded behind one ASGI gateway serving `/mcp` (Streamable HTTP) and `/sse` (legacy SSE), with `server__tool` namespacing, dynamically mounted proxy providers, per-call bearer-token authentication, and `stdio` / `streamable_http` / `sse` upstream aggregation.
- **Core Data Model, Vault, Auth & Policy Engine**:
  - SQLite persistence (`mcp_for_mcp/db/`, `PRAGMA journal_mode = WAL`) with the 14-table migration `0001_initial.sql`: `app_settings`, `admin_auth`, `admin_sessions`, `upstream_servers`, `discovered_tools`, `discovered_resources`, `discovered_prompts`, `tool_name_aliases`, `machines`, `agents`, `client_tokens`, `access_rules`, `secret_metadata`, `audit_logs`.
  - Secret vault (`mcp_for_mcp/vault/`): OS keychain backend, or encrypted-file fallback (`secrets.enc` + `0600` `master.key`) using **AES-256-GCM** (`cryptography` `AESGCM`, 12-byte nonce, AAD-bound envelope). Upstream config references `${secret:NAME}` / `${env:VAR}`, resolved through the vault at call time; secrets are write-only over the API and pass a global `SecretRedactor` before reaching logs, errors or audit rows.
  - Client bearer tokens `mfm_<8>_<43>`: stored only as SHA-256 hex, compared in constant time, revealed once at creation, and revocable and expiring; machines and agents carry enable flags and an optional per-machine CIDR pin. Admin passwords use Argon2id; admin sessions and PATs are stored hashed.
  - Deny-by-default `Machine ∩ Agent` policy engine (`mcp_for_mcp/auth/policy.py`) enforced on `tools/list`, `resources/list`, `prompts/list` **and** on `tools/call`, `resources/read`, `prompts/get`.
  - OS-native data directory resolution (`MFM_DATA_DIR`, XDG / macOS Application Support / Windows AppData) with `0700`/`0600` permission enforcement, plus `/healthz` and `/readyz`.
- **Upstream Engine, Supervision, Pooling & Discovery**:
  - Upstream supervisor (`mcp_for_mcp/supervisor/`) with a 7-state `UpstreamHealthState` (`disabled`, `unknown`, `starting`, `healthy`, `degraded`, `restarting`, `failed`), exponential-backoff reconnect, and a sliding-window circuit breaker (5 crashes in 60 s; `closed`/`open`/`half_open`).
  - Bounded `StdioProcessPool` with `shared_pool` and `per_session` session modes, per-server process caps, process-group teardown and orphan-PID leak prevention.
  - Hot reload of upstream servers and policy rules without dropping active listeners; `direct` and `lazy_bm25` discovery modes; structured `audit_logs` recording.
- **Admin REST API & Config Importers**:
  - FastAPI control plane (`/api/v1/*`): loopback-unlocked bootstrap by default, LAN mode requiring an Argon2id admin password, `HttpOnly` + `SameSite=Strict` session cookies, Host/Origin (DNS-rebinding) validation, and per-IP auth-failure rate limiting.
  - Four-stage upstream test — `resolve` → `connect` → `initialize` → `discover` — with bounded, redacted per-stage diagnostics and a discovered-catalogue preview (tools, resources, prompts).
  - Config importers (`mcp_for_mcp/importers/`) for MCP-servers JSON (Claude Desktop, Cursor, VS Code, Windsurf), OpenCode JSON and Codex TOML, with secret detection routed into the vault, plus a read-only local scan of those clients' config paths.
  - Client config snippet generation (`/api/v1/agents/{id}/snippets`) and the `mcp-for-mcp connect` stdio bridge.
  - Checked-in OpenAPI snapshot (`docs/openapi.json`) with a drift check (`python -m mcp_for_mcp.api.export_openapi --check`).
- **Embedded React 19 UI**:
  - React 19 + Vite + Tailwind CSS 4 + TanStack Query/Table SPA bundled into `mcp_for_mcp/ui_dist/` and served from the same `:8765` port, across 9 routes: Setup Wizard (`/setup`), Overview (`/`), Servers, Import, Tools, Clients, Snippets, Logs & Audit, Settings.
  - Vitest + Testing Library suite (59 tests across 13 files at release) and a Playwright end-to-end test (`tests/e2e/test_full_flow.spec.ts`) covering fresh setup → import → four-stage test → allowlist → live MCP client call → redacted audit log.
- **Installers, Docker & CLI Lifecycle**:
  - POSIX installer (`install/install.sh`): pinned `uv` with fail-closed SHA-256 verification, per-user install (never `sudo`), and `systemd --user` (Linux) / `launchd` LaunchAgent (macOS) service templates.
  - Windows installer (`install/install.ps1`): per-user, no elevation; `-Service` registers a **per-user Scheduled Task at logon**; `-ForceFirewallRule` is explicit opt-in, so **no** firewall rule is added by default.
  - Multi-stage non-root `Dockerfile` (UID/GID `10001`, Python 3.12 + `uv`/`uvx` + Node.js 22) and `docker-compose.yml` with loopback-only port publishing and first-boot `MFM_ADMIN_PASSWORD` seeding.
  - CLI (`mcp-for-mcp`, alias `mfm`): `serve`, `connect`, `doctor`, `upgrade`, `rollback`, `export`, `import`, and a TTL-cached update check.
  - Reproducible build & content verification script (`scripts/build_dist.sh`, `--smoke`).
- **Conformance, Soak, Documentation & Release Pipeline**:
  - Official `@modelcontextprotocol/inspector --cli` conformance suite (`tests/conformance/test_inspector_cli.py`) over `/mcp` and `/sse`.
  - Soak suite (`tests/soak/test_load_and_leaks.py`): 500 concurrent tool calls (25 workers × 20 calls), 20 `per_session` connect/disconnect cycles, forced-crash breaker recovery, and `/proc` RSS/PID leak checks.
  - User documentation (`README.md`, `SECURITY.md`, `docs/LAN_HTTPS_GUIDE.md`, `docs/DOCKER_GUIDE.md`), licence files (`LICENSE`, `NOTICE`, `THIRD_PARTY_LICENSES.md`) and the licence CI check (`.github/workflows/license-check.yml`).
  - Tag-triggered (plus manual dry-run) release workflow (`.github/workflows/release.yml`): wheel/sdist + `SHA256SUMS`, multi-arch GHCR images (`linux/amd64`, `linux/arm64`), and GitHub Release attachments. Releases are also published to PyPI through a trusted publisher, so no token is stored ([`docs/RELEASING.md`](docs/RELEASING.md)).
- Public-repository community files: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull-request templates, and Dependabot configuration.
- **Agent-driven onboarding — `mcp-for-mcp onboard` (alias `mfm onboard`)**:
  - Detects all 11 supported coding-agent clients (Cursor, Claude Code, Claude Desktop, Codex CLI, OpenCode, VS Code, Windsurf, Cline, Roo Code, Gemini CLI, Zed) from config files/directories or `PATH`, and resolves each one's target config path per OS (`~`, `%APPDATA%`, `%USERPROFILE%`, `XDG_CONFIG_HOME`, `CODEX_HOME`).
  - Provisioning mode (admin PAT, or an anonymous loopback gateway with no admin password) creates/reuses the machine, one agent per client, a per-agent client token, and — with `--grant-all` — wildcard allow rules only for `(scope, server)` pairs that have no rules yet. Connect-only mode (`--token`/`MFM_TOKEN`) configures an existing gateway without admin rights.
  - Merges exactly one entry per client (preserving all other servers/keys), backs up any changed file to `<name>.mfm.bak-<UTC>`, writes atomically with `0600` on POSIX, tolerates JSONC (Zed) and surgical Codex TOML edits, and refuses to overwrite configs it cannot parse.
  - Verifies every configured client with a real MCP `initialize` + `tools/list`; reports token prefixes only, scrubs tokens from human and `--json` output, and supports `--dry-run`, `--list-clients`, `--client`, `--machine-slug` and `--server-name`.
- **Copyable AI-agent prompts and admin PAT management in the UI**:
  - `AgentPromptButton` / `AgentPromptModal` generate ready-to-paste prompts for installing a local gateway, connecting to an existing one (or both), adding servers, editing machine/agent rules, and inspecting/testing tools — from **Setup**, **Snippets**, **Servers**, **Tools**, **Clients** and **Settings → Admin API Tokens (PATs)**.
  - The modal can mint an admin PAT with a 24 h / 7 day / 30 day TTL, keeps it in memory only (never in browser storage), shows its prefix and clears it when closed; prompts carry safety constraints and never include stored secret values (raw-looking draft secrets are rewritten to `${secret:NAME}`).
  - Settings gained an **Admin API Tokens (PATs)** card: label + optional TTL create, one-time plaintext copy, label/prefix/status/last-used/expiry table, immediate revoke, and a "show revoked" filter.
- **New product brand mark and favicon**: a geometric gateway mark (client socket → central hub → three upstream nodes) replaces the generic Activity icon in the app shell, login gate and setup wizard; new `/favicon.svg` and theme colour ship with the SPA.

### Changed

- **`install.sh --service` now uses the same service setup as `mcp-for-mcp setup`**; the separate
  templates in `install/systemd` and `install/launchd` are gone.
- **New servers default to `max_sessions: 3` in the API and UI (was 8)**, matching the database
  and YAML import, and the UI field now stops at the API's limit of 64.
- **Upgrade note:** servers created earlier through the UI or API usually have 8 stored, so each
  may now run up to 8 processes instead of 3, within the global limit (32 by default). Lower
  **Max Sessions** on a server to keep the previous limit.
- Bumped package and Web UI version from `0.1.0` to `1.0.0` across `pyproject.toml`, `mcp_for_mcp/__init__.py`, `web/package.json`, lockfiles, and version-asserting test expectations.
- **Installer source resolution** — `install/install.sh` and `install/install.ps1` now try the pinned GitHub Release wheel (`v<MFM_VERSION>/mcp_for_mcp-<version>-py3-none-any.whl`) **before** the PyPI pin, in the order explicit wheel → local `dist/*.whl` → GitHub Release wheel → PyPI. Download, empty-file and wheel-magic checks fail closed with a warning and fall through to PyPI; `MFM_VERSION`/`-Version`, `MFM_RELEASE_REPO` and `MFM_RELEASE_BASE_URL` control the fallback, and installer smoke tests cover the path.
- **UI accessibility and ease-of-use for agent onboarding** — prompt/PAT fields are explicitly labelled with `role="alert"` errors; bootstrap modes are keyboard-selectable tabs (`aria-selected`); prompt and one-time PAT dialogs share the focus hook (initial focus, Tab containment, Escape close, focus restore); copy actions give a toast and use the `execCommand` fallback on plain-HTTP LAN pages; PAT revoke buttons carry per-row labels; the prompt preview is read-only and selects on focus.
- **Documentation** — README gained an AI-agent installation section linking [`docs/INSTALL_WITH_AGENT.md`](docs/INSTALL_WITH_AGENT.md) (copy-paste prompts), `onboard` CLI/env-var reference and the installer release-wheel order; [`docs/AGENT_SETUP.md`](docs/AGENT_SETUP.md) covers prompts, manual recipes, client merge behaviour, PAT/secrets boundaries and troubleshooting.

### Fixed

- **Apps no longer share one process of a server that remembers things**, such as a browser. Local
  servers moved by `setup` or the Import page now run in **Per-session** mode with a limit of 16
  processes. Before, one app could end up acting on a page another app had opened.
- **Per-session servers keep their state for clients on MCP 2026-07-28.** That version has no
  sessions, so every call started a new process. Those clients now keep one process per app.
- **OpenCode 2 configs are supported.** Servers under `mcp.servers` are found and moved, and the
  gateway entry is written there when the config uses that layout.
- **The background service now finds `npx` and `uvx`.** It started with a minimal `PATH`, so
  servers using Node from nvm failed. The `PATH` of the terminal that installs it is now saved.
- **On Linux the service keeps running after logout and starts at boot** where the system allows
  it; otherwise setup prints the command that enables it.
- **`doctor` no longer fails because the gateway is running.** A port held by the gateway itself
  now counts as healthy.
- **Rewriting a Codex config no longer drops a comment that belongs to the next section.**
- **`onboard` connects Claude Desktop through the stdio bridge** (`mcp-for-mcp connect`) instead of
  writing a remote URL, since its config file is meant for local commands.
- **Tool lists no longer come back empty when a client sends several list requests at once.** A
  `shared_pool` stdio upstream whose processes were all busy rejected the next request with a
  process-cap error, which the gateway turned into an empty `tools/list`; Claude Code then showed
  "no tools". Requests now wait for a free process, up to the server's request timeout, before
  the cap error is raised.
- **`max_sessions`, `restart_policy` and `startup_mode` now apply to stdio servers.** They were
  stored and shown but ignored: every stdio server ran with at most 3 processes, `on_failure` and
  `eager`. They now take effect at startup, when a server is added or edited, and on import;
  lowering **Max Sessions** also closes surplus idle `shared_pool` processes.
- **A stdio session that ends normally is no longer counted as a crash.** With
  `restart_policy: never` it would have marked the whole server as failed.
- Completed security, licence and acceptance hardening passes, including installer fail-closed `.sha256` verification, secret redaction in audit/diagnostic outputs, LAN password enforcement, and clean subprocess/container teardown.
- Post-validation hardening from independent review:
  - **OpenAPI snapshot version sync** — `docs/openapi.json` regenerated for `1.0.0`, so `export_openapi --check` and the API snapshot test agree again.
  - **Restart secret resolution** — `mcp-for-mcp serve` resolves `${secret:…}` / `${env:…}` through the vault when loading saved upstream servers at boot, not only when a server is added through the API, so secret-bearing upstreams keep working after a restart.
  - **Persisted settings on restart** — TLS certificate paths and bind settings stored in `app_settings` are applied on the next `serve` run when no CLI flag or `MFM_*` override is set.
  - **Installer version parity** — `install/install.sh` and `install/install.ps1` default to `1.0.0`, matching `pyproject.toml`.
  - **Readiness accuracy** — `/readyz` and the SSE health stream read the supervisor's live upstream snapshots (public `snapshots()` API) instead of an empty internal map, HTTP/SSE upstreams get uniform health tracking, per-upstream ping intervals are honored (0 disables), a background idle-eviction task runs, SSE health events no longer fan out N×, and the dashboard Overview, Servers screen and command palette derive upstream health from the same source.
  - **CIDR rejection status** — a token used from outside its allowed CIDR on `/p/<machine>/<agent>/mcp` returns `403` instead of `401`, and no longer consumes auth-failure rate-limit budget.
  - **Password-change throttling** — admin password changes go through the same per-IP rate limiting as login.
  - **Stable OpenAPI operation ids** — explicit snake_case `operation_id`s on all `/api/v1` operations so generated clients get stable method names.
  - **Snippet coverage** — the Snippets page offers ready-to-paste configs for Cursor, Claude Code CLI, Claude Desktop (remote HTTP, `mcp-for-mcp connect` bridge, zero-install `uvx mcp-proxy`), Codex CLI (two complete variants: `bearer_token_env_var` and inline `http_headers`), OpenCode, Windsurf, VS Code / GitHub Copilot, Cline, Roo Code, Gemini CLI, Zed, plus a `curl` verification block. Each notes how to merge one entry into an existing config, and Setup Wizard Step 3 substitutes the one-time token in memory for copy without persisting it.
  - **Wizard and input correctness** — fixed an invalid `${VAULT:…}` template placeholder in the setup wizard to the API-accepted `${secret:…}` form; stdio command arguments now parse quoted values containing spaces and Windows backslash paths consistently; modal dialogs share an accessible focus hook (initial focus, Tab containment, Escape dismissal, focus restoration).
  - **Installer and readiness consistency** — systemd/launchd/Scheduled Task services launch bare `serve` so saved bind/TLS settings take effect, the generated launchd plist is valid XML, `/readyz` totals include disabled upstreams consistently across restarts, `web/src/lib/api-types.d.ts` is regenerated to the explicit operation IDs with a CI drift check, and the release workflow tests validate.
  - **UI polish and mobile** — layout, contrast and empty-state fixes across the 9 screens, responsive overflow fixes at 390 px and desktop, a clipboard fallback (`execCommand`) for plain-HTTP LAN pages where `navigator.clipboard` is unavailable, and a re-captured sanitized 30-screenshot verification gallery.
  - **Release and supply-chain hygiene** — CI and licence workflows run on pushes to `main`, pull requests and manual dispatch; cross-OS runs on pull requests and manual dispatch (all with least-privilege permissions); the release workflow validates tag/version, OpenAPI drift, lint, types and tests before building or publishing; added `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue/PR templates, Dependabot, package metadata URLs/classifiers, version-parity checks across package and installers, and local-state `.gitignore` rules.
  - **Web dev-dependency audit** — upgraded `vitest` to 5.x and `jsdom` to 29.x; `npm audit` (full and `--omit=dev`) reports 0 vulnerabilities.
  - **UI accessibility & usability audit** — WCAG AA contrast fixes across light/dark views, skip-to-content links, mobile nav drawer dialog/focus/Escape semantics, keyboard-operable audit rows, correct heading hierarchy and single `<main>` landmarks, reduced-motion support, ≥40 px mobile touch targets, PAT revoke confirmation, keyboard-navigable prompt modals, clearer scroll hints, and the refreshed sanitized 30-screenshot gallery.

### Known Limitations

- **macOS background service**: The backend suites and installer checks pass on macOS and Windows, but installing and removing the launchd service has only been tested with simulated commands.
- **Upstream interactive OAuth 2.1**: Deferred to `v1.5`; `v1.0.0` supports static bearer tokens, custom headers, and vault/env-ref credentials for upstream HTTP/SSE servers.
- **Bounded `StdioProcessPool` cap under extreme concurrency**: The per-server cap (default `3`) fast-fails (`ProcessCapExceededError`) rather than queueing when many concurrent workers saturate one `per_session` stdio upstream; raise the per-server cap for bursty workloads.
- **Always-on host filesystem locality**: Local `stdio` filesystem/git MCP servers operate on the gateway host's filesystem (or explicitly mounted Docker volumes), not on remote client machines.
- **Roadmap**: Optional PyApp single-binary distribution is tracked as a post-`v1.0.0` follow-up.

[1.0.0]: https://github.com/samosa-ai-com/mcp-for-mcp/releases/tag/v1.0.0
