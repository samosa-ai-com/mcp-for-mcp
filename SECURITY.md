# Security Policy — MCP for MCP

MCP for MCP is a LAN-facing credential broker: it holds upstream MCP credentials and decides
which machine/agent may call which tool. Treat every deployment as security-sensitive.

> **Release status.** The current release line is `1.0.x` (`v1.0.0` is the first public
> release, Apache-2.0). Security reports are handled through GitHub private advisories; there
> is no `security@` mailbox and no bug bounty. This document describes the security posture as
> implemented in this repository, including what is **not** implemented — read
> [Not implemented](#not-implemented-do-not-rely-on-it) before you rely on a control.

## Reporting a vulnerability

**Use GitHub private vulnerability reporting:** open
[`Security → Advisories → Report a vulnerability`](https://github.com/samosa-ai-com/mcp-for-mcp/security/advisories/new)
on `samosa-ai-com/mcp-for-mcp`. The report stays visible only to the maintainer, which gives
us a private channel for triage, a fix and coordinated disclosure.

Please **do not** open a public issue for a security problem, and do not test against a gateway
that is not yours.

If the *Report a vulnerability* button is not available to you (private reporting disabled, or
your account cannot use it), open a public issue that says only that you have a security report
and asks for a private channel — no details, no reproduction, no exploit in the issue itself.

Include what you can of:

- affected version (`mcp-for-mcp --version`) and how it was installed (script / wheel / Docker);
- deployment mode (loopback, LAN mode, or behind a TLS proxy);
- a minimal reproduction (curl command, config, or steps);
- the impact you believe it has;
- whether you want credit in the advisory.

**What to expect.** This is a maintainer-run project, so responses are **best-effort with no
SLA**: acknowledgement typically within a few working days, then a triage decision (severity,
affected versions, whether a fix ships in a patch release). Confirmed issues are fixed on
`main` and released as a `1.0.x` patch, with an advisory published once a fixed version is
available. If you have not heard back within two weeks, feel free to ping the advisory thread.

We will credit reporters in the advisory unless asked not to.

## Supported versions

| Version | Supported | Notes |
|---|---|---|
| `1.0.x` | Yes | Current release line; security fixes ship as `1.0.x` patch releases. |
| `< 1.0` | No | Pre-release development milestones, never distributed. |

Only the latest `1.0.x` patch is supported — there are no long-term-support branches. Two
commands manage a host install, and they do different things with the checksum:

- **`mcp-for-mcp upgrade`** writes a fresh online backup `state.db.pre-<version>-<ts>.bak` with a
  `.sha256` sidecar, verifies the checksum it just wrote, tests the migrations on a copy of that
  backup, then runs `uv tool install` and migrates the live database. If the install step fails
  the database is untouched; if the live migration fails it stops and tells you to run rollback.
- **`mcp-for-mcp rollback`** verifies the `.sha256` sidecar of the selected backup (the latest
  `state.db.pre-*.bak` by default) **before** restoring it, and refuses to proceed when the
  checksum does not match.

A container deployment is upgraded by rebuilding or pulling a new image instead — see
[`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md) §8.

## Threat model

### Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Upstream MCP credentials (env vars, HTTP headers) | Vault: OS keychain or `secrets.enc` (AES-256-GCM) + `master.key` | They grant access to your filesystem, git remotes, databases and SaaS APIs |
| Client bearer tokens (`mfm_*`) | `state.db` as SHA-256 hex only | Each one is a machine × agent identity |
| Admin password hash / admin PAT / session cookies | `state.db` (Argon2id hash), cookies `HttpOnly` | Full control-plane access |
| `state.db` | Data directory, `0600` | All configuration, rules and the audit log |
| Audit log | `state.db` | Who called what, and who was denied |

### Trust boundaries

```text
[ MCP client on a laptop ]  --bearer token-->  [ gateway: policy engine ]  --vault secret-->  [ upstream MCP server ]
                                                    |
                                            [ admin UI / REST: cookie or PAT ]
```

1. **Client → data plane** (`/mcp`, `/p/<machine>/<agent>/mcp`, `/sse`): authenticated by an
   opaque client token, authorized per (machine, agent).
2. **Browser/CLI admin → control plane** (`/api/v1/*`): a session cookie or admin PAT; client
   tokens are rejected here unconditionally (`403 CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API`).
3. **Gateway → upstream**: the gateway spawns stdio processes or dials HTTP/SSE upstreams
   itself, injecting vault-resolved secrets.
4. **Anyone on the LAN → `/healthz`, `/readyz` (and `/api/v1/auth/status`)**: `/healthz` and
   `/readyz` are unauthenticated and exempt from Host/Origin checks, returning liveness/readiness
   only. `/api/v1/auth/status` returns unauthenticated auth-state metadata for the login screen,
   but still goes through Host/Origin checks and rejects client `mfm_*` tokens (`403`).

### Threats, mitigations and residual risk

| # | Threat | Mitigation (as implemented) | Residual risk you must accept |
|---|---|---|---|
| 1 | **LAN exposure** — someone on the network reaches the admin API or data plane | Loopback-first bind (`127.0.0.1`); LAN mode refuses to start without an admin password (`mcp_for_mcp/http/security.py::validate_bind_config`); non-loopback callers without credentials get `403 LAN_PASSWORD_REQUIRED`; per-IP failure rate limiting (`429` after 5 failures) | Traffic is **plain HTTP** unless you enable native TLS in persisted `app_settings` (`tls_enabled`, `tls_cert_path`, `tls_key_path`, validated and applied on the next `serve` restart) or terminate TLS in front of the gateway. A reverse proxy (see [`docs/LAN_HTTPS_GUIDE.md`](./docs/LAN_HTTPS_GUIDE.md)) is still recommended. On an untrusted LAN, bearer tokens and cookies are observable without TLS |
| 2 | **Gateway host secret concentration** — the always-on host holds every upstream credential | Secrets never stored in plaintext config: keychain or AES-256-GCM `secrets.enc` + `0600` `master.key`; global redactor over logs/audit/errors; write-only secrets API | Root/disk access on the gateway host is game over. Full-disk encryption and OS-level access control are **your** responsibility |
| 3 | **Token handling** — leaked token from a config file, shell history, `ps`, or logs | Tokens are opaque (`mfm_<8>_<43>`), stored as SHA-256 hex, compared in constant time, revocable and expiring, with an optional CIDR pin on the machine; snippets pass `MFM_TOKEN` via env, never `--token`; no query-string tokens; token values are never rendered after creation (one-time modal) and never echoed by the snippets API | A token copied into a client config file is a bearer credential with the *agent's* permissions. Scope permissions tightly and rotate (`POST /api/v1/tokens/{id}/rotate`, optional overlap) |
| 4 | **DNS rebinding / CSRF** — a malicious web page drives the loopback admin UI | `DnsRebindingMiddleware` validates `Host` and `Origin` on every route except `/healthz`/`/readyz`; cookies are `HttpOnly` + `SameSite=Strict`; `/api/v1/*` mutations require the session cookie | Preserve `Host` through proxies and add the public hostname to Allowed Hosts; rewriting `Host` to `127.0.0.1` bypasses hostname validation (loopback is allowed by default) and can cause `403 ORIGIN_NOT_ALLOWED` on browser requests |
| 5 | **Malicious or compromised upstream MCP server** | Upstreams are added explicitly by an admin; stdio children get a sanitized environment; stderr is captured in a ring buffer; health/breaker stops runaway retries; tool names are namespaced (`server__tool`) so one server cannot impersonate another | A stdio upstream runs **as your user on the gateway host** — the same trust you give any local binary. Only add servers you would run yourself |
| 6 | **Filesystem locality confusion** — a user assumes a filesystem MCP "sees my laptop" | Documented in the README callout, the UI notice, and [`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md): filesystem/git MCPs act on the **gateway host** (or the container, which mounts nothing by default) | Your process, not the software: verify which host a path resolves on before granting write tools |
| 7 | **Accidental plaintext in Docker** | Container seeds `MFM_ADMIN_PASSWORD` on first boot, then unset before `exec`; nothing secret is written to the image; the named volume is the only persistence | A saved `.env` file with `MFM_ADMIN_PASSWORD` is plaintext on disk — prefer `MFM_ADMIN_PASSWORD='…' docker compose up -d` once, then remove it |
| 8 | **Credential leakage through export/import** | `export` writes `${secret:NAME}` references only — never secret values or hashes; `import` validates and applies atomically with `--dry-run` available | Reviewed exported files still describe your topology; treat them as internal documents |
| 9 | **Denial of service** — many concurrency-heavy clients, crashing upstreams | Rate limiter, health states with exponential backoff, circuit breaker, in-flight call draining, bounded stdio pool, strict teardown of children | Single-process server: resource exhaustion on the gateway host affects all clients. Give it adequate limits |
| 10 | **Windows ACL assumptions** | POSIX paths are `0700`/`0600`; on Windows, ACLs are inherited from `%LOCALAPPDATA%` (per-user profile), and `master.key`/`state.db` protection depends on that inherited ACL | Multi-user Windows hosts with relaxed profile ACLs are not a supported hardening target — restrict the data directory ACL yourself if other local accounts exist |

### Not implemented (do not rely on it)

- **OAuth 2.1 / OIDC on the data plane** — deferred to `v1.5`; v1 uses opaque bearer tokens
  only.
- **mTLS** — out of scope; use a reverse proxy with client certs if you need it.
- **Per-argument tool policy** (e.g. allow `read_file` only under `/srv/x`) — not implemented;
  permissions are per tool/resource/prompt, not per argument value.
- **Multi-tenant isolation** — one admin authority per gateway.
- **Tamper-evident audit** — the audit log is in SQLite next to the data it describes; it is not
  cryptographically chained or shipped off-box.

## Hardening checklist

Before you expose the gateway beyond loopback:

- [ ] **Set a strong admin password** before enabling LAN mode (`serve` refuses otherwise).
- [ ] **Enable TLS** — a reverse proxy in front of `:8765` (Tailscale Serve, `mkcert` + Caddy, or
      your own proxy; see [`docs/LAN_HTTPS_GUIDE.md`](./docs/LAN_HTTPS_GUIDE.md)) is recommended;
      native TLS is also supported via persisted `app_settings` (`tls_enabled`, `tls_cert_path`,
      `tls_key_path`), applied on the next `serve` restart — verify with `curl`.
- [ ] **Keep `/healthz` and `/readyz` as the only Host/Origin-exempt routes** (along with
      intentionally public `/api/v1/auth/status` metadata for the login screen) — do not add proxy
      paths that bypass the Host/Origin guard; preserve the `Host` header through the proxy.
- [ ] **Choose the vault backend** deliberately: `MFM_VAULT_BACKEND=keychain` where an OS
      keychain exists, `encrypted_file` otherwise; back up `master.key` **separately** from
      `state.db` (losing it makes `secrets.enc` unrecoverable; leaking it with the file exposes
      every secret).
- [ ] **One token per machine × agent**, minimal permissions, `deny` rules for the dangerous
      tools, a CIDR pin on the machine where it makes sense, and a rotation habit
      (`POST /api/v1/tokens/{id}/rotate` with an overlap window).
- [ ] **Disable unused upstream servers** (a disabled server disappears from every client's
      `tools/list` immediately).
- [ ] **Review the audit log** for `ACCESS_DENIED` spikes and unexpected `actor_type`s.
- [ ] **Protect the data directory** (`0700` dir, `0600` files); never commit `.env`,
      `master.key`, `secrets.enc` or `state.db` (build and packaging checks enforce this).
- [ ] **Docker:** keep the published port bound to `127.0.0.1`, add host mounts only for the
      specific directories a filesystem/git MCP needs, and run the container as the bundled
      non-root UID `10001`.
- [ ] **Backups:** let `upgrade`/`rollback` manage verified `.bak` + `.sha256` pairs in
      `backups/`; test a restore once on a scratch deployment.
- [ ] **Keep the host patched** — the gateway host is your credential store; treat it like one.

## Related documents

- [`docs/LAN_HTTPS_GUIDE.md`](./docs/LAN_HTTPS_GUIDE.md) — TLS and reverse-proxy recipes for LAN mode.
- [`docs/DOCKER_GUIDE.md`](./docs/DOCKER_GUIDE.md) — container deployment, volumes and host mounts.
- [`docs/AGENT_SETUP.md`](./docs/AGENT_SETUP.md) — AI-agent onboarding, admin PAT boundaries and
  write-only secret handling.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — development setup and the checks a change must pass
  (including the secret-handling rules).
- [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md) — dependency inventory (supply-chain
  review input).
