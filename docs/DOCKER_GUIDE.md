# Docker Guide — running MCP for MCP in a container

The image is a single container holding the gateway, the embedded React SPA, and the runtimes
needed to launch stdio MCP servers written in Python or Node.js. This guide covers both ways to
get it — building locally from source, and pulling the published image — plus first-boot admin
seeding, why the port is published on loopback, what lives in `/data`, opt-in host mounts,
backup/restore, and upgrades.

## Which path is available?

| Path | What it needs | Status |
|---|---|---|
| **A. Build locally** — `docker compose up -d --build` (§1) | this repository checkout + Docker | **available today** |
| **B. Published image** — `ghcr.io/samosa-ai-com/mcp-for-mcp` (§2) | a published release | available **after** a `v*.*.*` tag is pushed and `.github/workflows/release.yml` publishes the multi-arch image |

The `docker-compose.yml` in this repository is path A: it has a `build:` section and no `image:`.
The release workflow runs on tag pushes (`workflow_dispatch` runs are dry-run only) and pushes
`linux/amd64` + `linux/arm64` images to GHCR. **No image exists until that first tag is
published**, so `docker compose pull` has nothing to fetch before then — use path A. PyPI is not
involved in either path.

## What the image contains

`Dockerfile` is a three-stage build:

| Stage | Base | Purpose |
|---|---|---|
| `frontend` | `node:22-slim` | `npm ci && npm run build` → `mcp_for_mcp/ui_dist/` (must produce `index.html`) |
| `builder` | `python:3.12-slim` + `uv 0.13.5` | `uv build --wheel` with the SPA bundled in |
| `runtime` | `python:3.12-slim` | Wheel installed into system Python; bundles `uv`/`uvx` and Node.js 22 (`node`, `npm`, `npx`) so stdio MCP servers can run **inside** the container |

Runtime facts:

- **Non-root:** runs as UID/GID `10001` (`mfm`), `WORKDIR /data`.
- **Persistent volume:** `VOLUME ["/data"]`, `MFM_DATA_DIR=/data`, `MFM_IN_CONTAINER=1`.
- **Binds** `0.0.0.0:8765` *inside* the container (required for Docker port forwarding).
- **Healthcheck:** `GET http://127.0.0.1:8765/healthz` every 30 s (15 s start period).
- **Entrypoint** `docker/entrypoint.sh` runs migrations + first-boot admin seeding, then `exec`s
  the gateway (details in §3).

## 1. Quickstart A — build from source (available now)

From a checkout of this repository:

```bash
export MFM_ADMIN_PASSWORD='choose-a-strong-password'    # first boot only
docker compose up -d --build
docker compose ps                                       # wait for "healthy"
docker compose logs -f gateway
curl -fsS http://127.0.0.1:8765/healthz
```

Open <http://127.0.0.1:8765> and sign in with that password. To stop:

```bash
docker compose down            # keeps the mfm-data volume
docker compose down -v         # deletes state (state.db, vault key, backups) — irreversible
```

To rebuild after pulling new commits, repeat `docker compose up -d --build`.

## 2. Quickstart B — published GHCR image (release tags)

Only after a `v*.*.*` tag has been published by the release workflow:

```bash
docker pull ghcr.io/samosa-ai-com/mcp-for-mcp:1.0.0

docker run -d --name mcp-for-mcp --restart unless-stopped \
  -p 127.0.0.1:8765:8765 \
  -e MFM_ADMIN_PASSWORD='choose-a-strong-password' \
  -v mfm-data:/data \
  ghcr.io/samosa-ai-com/mcp-for-mcp:1.0.0

curl -fsS http://127.0.0.1:8765/healthz
```

Tags published per release are `1.0.0` (semver), `1.0` (major.minor), `sha-<commit>` and, for
default-branch builds, `latest`. The entrypoint, seeding rules (§3), `/data` layout (§5) and
healthcheck are identical to path A — it is the same image the compose file builds.

To use Compose with the published image instead of building, add the image to the `gateway`
service and remove its `build:` block — with both set, `docker compose up` can still fall back to
a local build, which is not what you want here:

```yaml
services:
  gateway:
    image: ghcr.io/samosa-ai-com/mcp-for-mcp:1.0.0
    # build:            # removed on purpose: this path always pulls the published image
    #   context: .
    ...
```

GHCR package visibility is a GitHub package setting, not a repository file. If the package is
private, run `docker login ghcr.io` with a token that has `read:packages` first.

## 3. `MFM_ADMIN_PASSWORD` — first-boot seeding

The admin password is not baked into the image and is not passed to the gateway process. On
startup, the entrypoint (only for `serve`):

1. creates `/data` and runs database migrations;
2. looks at `admin_auth.password_hash` in `state.db`:
   - **already set** → does nothing (env var ignored, so later `docker compose up` with a stale
     variable cannot reset your password);
   - **empty and `MFM_ADMIN_PASSWORD` set** → stores only the Argon2id **hash**
     (`mcp-for-mcp: seeded initial admin password in state.db.` on stderr);
   - **empty and unset** → checks the bind host: loopback-only (`MFM_ALLOW_LOOPBACK_ONLY=1` with
     `--host 127.0.0.1`) is allowed to start unlocked for bootstrap; otherwise it **exits with
     code 2** and prints:

     ```text
     ERROR: No admin password is configured in state.db and the container is binding non-loopback host '0.0.0.0'.
     Set MFM_ADMIN_PASSWORD on first boot to seed the admin password hash, e.g.:
       MFM_ADMIN_PASSWORD='your-strong-password' docker compose up -d
     Or, for host-networked loopback-only deployments, set MFM_ALLOW_LOOPBACK_ONLY=1.
     ```

3. `unset`s `MFM_ADMIN_PASSWORD` before `exec`ing the gateway, so the plaintext never reaches
   the application process, its logs, or `docker inspect` of the running process environment.

Practices:

- Pass it inline for one boot: `MFM_ADMIN_PASSWORD='…' docker compose up -d`, then remove it
  from your shell. `docker compose` reads `.env` in the project directory — a committed or saved
  `.env` with this value is plaintext on disk (`.env*` is git-ignored in this repo).
- Change the password later in **Settings** (or `POST /api/v1/auth/password`); the env var is
  only a bootstrap seed.
- `docker inspect` shows the *container config* environment, which includes the variable you
  passed at `up` time — delete the variable and `docker compose up -d` again after first boot if
  that matters to you.

## 4. Why the port is published on loopback

```yaml
ports:
  - "127.0.0.1:8765:8765"     # host loopback only
```

- The container must bind `0.0.0.0` internally for Docker's port forwarding to work, but that
  does **not** mean the host exposes it. Publishing to `127.0.0.1` keeps the gateway reachable
  only from the Docker host.
- To use it from other machines, put a TLS proxy in front and keep this mapping:
  `client → https://proxy → 127.0.0.1:8765`. Recipes: [`LAN_HTTPS_GUIDE.md`](./LAN_HTTPS_GUIDE.md)
  — and set an admin password first, because the proxy makes every request look local.
- Changing it to `"8765:8765"` publishes the **plain-HTTP, admin-API-bearing** port to your LAN.
  Only do that when (a) an admin password is seeded, and (b) you accept unencrypted bearer
  tokens on the wire. Docker's port publishing also bypasses host firewalls in some setups —
  verify with `nmap`/`ss` from another machine.
- Add the hostname you use in front to **Settings → Gateway → Allowed Hosts**, or the Host guard
  answers `403 HOST_NOT_ALLOWED`.

## 5. What is in `/data`

The `mfm-data` named volume is the entire persistent state:

```text
/data/                      # inside the container (uid 10001)
├── state.db                # SQLite (WAL): servers, machines, agents, tokens, rules, audit, settings
├── state.db-wal, -shm      # SQLite WAL sidecar files
├── backups/                # state.db.pre-*.bak + .sha256 sidecars
├── secrets.enc             # AES-256-GCM vault (AES key = master.key)
├── master.key              # 0600 vault master key — back this up SEPARATELY
└── .env                    # optional ${env:VAR} references for upstream configs
```

Notes:

- **Vault backend:** there is no OS keychain in the container, so `MFM_VAULT_BACKEND=auto` falls
  through to the encrypted file. Set `MFM_VAULT_BACKEND=encrypted_file` explicitly if you want
  deterministic behaviour instead of detection.
- **Losing `master.key`** makes `secrets.enc` unrecoverable; **leaking it together with
  `secrets.enc`** exposes every stored credential. Store the copy on encrypted media, separate
  from the database backup.
- Everything is owned by UID `10001`. If you restore a volume from elsewhere, `chown -R
  10001:10001` it or the gateway cannot open the database.

## 6. Opt-in host mounts for filesystem / git MCP servers

**Nothing from the host is mounted by default.** A stdio MCP server that runs inside the
container sees *the container's* filesystem — this is the container form of the
filesystem-locality rule (see the callout in the [`README`](../README.md#filesystem-locality)).

Mount only the directories a specific server needs, read-only where possible:

```yaml
# docker-compose.yml (excerpt)
services:
  gateway:
    volumes:
      - mfm-data:/data
      # read-only project tree for a filesystem/git MCP server
      - /home/you/projects:/workspace/projects:ro
      # writable scratch area, if a server must write
      - /home/you/notes:/workspace/notes:rw
```

Then reference the **container path** in the server's configuration (Servers screen):
`filesystem` with args `["/workspace/projects"]`, or a git server whose `cwd` is
`/workspace/projects/repo`. The host path never appears in the gateway config.

Cautions:

- Mounting `/` or `$HOME` gives every agent with that server's tools the run of your host. Mount
  the smallest subtree that works, and prefer `:ro`.
- Bind-mounted host files are often owned by a different UID than `10001`; a `:ro` mount avoids
  most permission problems. If a server needs write access, align the ownership
  (`chown -R 10001:10001 /home/you/notes`) or use a named volume instead.
- Changes to `docker-compose.yml` volumes require `docker compose up -d` (recreate).

## 7. Backup and restore

Three levels, cheapest first:

**(a) Consistent SQLite download (recommended for config + audit):**

```bash
# with an admin session cookie or PAT
curl -fsS -H "Authorization: Bearer $MFM_ADMIN_PAT" \
  -o state-$(date +%F).db http://127.0.0.1:8765/api/v1/backup/sqlite
```

`GET /api/v1/backup/sqlite` streams an online-consistent copy (SQLite backup API) — safe while
the gateway is running.

**(b) Secret-free declarative config (portable, reviewable):**

```bash
docker compose exec gateway mcp-for-mcp export --out /data/backups/config.yaml
curl -fsS -H "Authorization: Bearer $MFM_ADMIN_PAT" \
  'http://127.0.0.1:8765/api/v1/backup/export?format=yaml' -o config.yaml
```

Exports contain `${secret:NAME}` references, never secret values or hashes. Restore with
`mcp-for-mcp import --in config.yaml --dry-run` first, then without `--dry-run`
(`POST /api/v1/backup/import` does the same atomically). Secrets themselves must be re-entered
in the vault — by design.

**(c) Whole-volume snapshot (full fidelity, includes the vault):**

```bash
docker compose stop gateway
docker run --rm -v mfm-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/mfm-data-$(date +%F).tar.gz -C /data .
docker compose start gateway
```

Restore into a fresh volume:

```bash
docker compose down
docker volume create mfm-data
docker run --rm -v mfm-data:/data -v "$PWD":/backup alpine \
  sh -c 'tar xzf /backup/mfm-data-YYYY-MM-DD.tar.gz -C /data && chown -R 10001:10001 /data'
docker compose up -d
```

Keep `master.key` from that tarball with the same care as the database. Database migrations run
automatically at container start, so restoring an older volume into a newer image migrates it
forward — take a copy first.

## 8. Upgrade flow

The image carries its own wheel, so upgrades are image rebuilds (path A) or image pulls (path B),
not `mcp-for-mcp upgrade` (that command manages `uv tool` installs on a host):

```bash
# 1. Back up first (volume snapshot or /api/v1/backup/sqlite) — cheap insurance.
docker compose stop gateway
docker run --rm -v mfm-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/pre-upgrade-$(date +%F).tar.gz -C /data .

# 2. Move to the new version.
docker compose build --pull && docker compose up -d     # path A: rebuild from new source
# or, path B: set image: to the new tag in docker-compose.yml, then
docker compose pull && docker compose up -d

# 3. Verify.
docker compose ps                        # healthy
curl -fsS http://127.0.0.1:8765/healthz
docker compose logs --tail=50 gateway    # watch migrations run
```

Migrations are applied on start, and the migrator writes a pre-migration
`state.db.pre-v<version>-<timestamp>.bak` into `/data/backups/` (`mcp-for-mcp upgrade` additionally
writes a `.sha256` sidecar; the migrator's own backup does not). To roll back:

```bash
docker compose down
# restore the pre-upgrade volume tarball (see §7c), then:
git checkout <previous-commit>           # path A
# or pin the previous image tag          # path B
docker compose up -d
```

Inside the container, `mcp-for-mcp doctor` is useful for a quick sanity check
(`docker compose exec gateway mcp-for-mcp doctor`): it verifies the database, vault health and
port bind from the container's point of view.

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Container exits immediately with `ERROR: No admin password is configured…` | Seed `MFM_ADMIN_PASSWORD` on first boot, or set `MFM_ALLOW_LOOPBACK_ONLY=1` for a loopback-only deployment (§3) |
| `docker compose ps` shows `unhealthy` | `docker compose logs gateway`; healthcheck probes `/healthz` inside the container. A slow migration on a huge database can exceed the 15 s start period — raise `start_period` |
| `403 HOST_NOT_ALLOWED` from a browser | The hostname you use is not in **Settings → Gateway → Allowed Hosts** (or the `Host` header is missing/malformed/duplicate); if the proxy rewrites `Host` to `127.0.0.1`, browser requests can instead hit `403 ORIGIN_NOT_ALLOWED` (§4, LAN guide §0.3) |
| Permission denied on `/data` after restoring a volume | `docker run --rm -v mfm-data:/data alpine chown -R 10001:10001 /data` |
| A filesystem server reports an empty directory | It sees the container: add the host mount and point the server at the container path (§6) |
| Python/Node stdio server cannot start | Both runtimes are bundled (`uv`, `node`, `npx`) — check the command resolves inside the container: `docker compose exec gateway sh -c 'command -v uvx node npx'` |
| Stale tokens after restoring a backup | Tokens are stored hashed; after a restore, existing client tokens work again only if they are in that database. Otherwise rotate in **Clients** |
| `docker compose pull` says there is nothing to pull | No release image exists yet — the workflow publishes GHCR images only on `v*.*.*` tags (§1–§2) |

## Related

- [`LAN_HTTPS_GUIDE.md`](./LAN_HTTPS_GUIDE.md) — TLS in front of the published port.
- [`SECURITY.md`](../SECURITY.md) — threat model, token handling, hardening checklist.
- [`AGENT_SETUP.md`](./AGENT_SETUP.md) — connect coding agents and containers to the gateway.
