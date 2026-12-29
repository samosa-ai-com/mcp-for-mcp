#!/bin/sh
set -eu

DATA_DIR="${MFM_DATA_DIR:-/data}"
BIND_PORT="${MFM_PORT:-8765}"

is_truthy() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$#" -eq 0 ]; then
  if is_truthy "${MFM_ALLOW_LOOPBACK_ONLY:-}"; then
    set -- mcp-for-mcp serve --host 127.0.0.1 --port "${BIND_PORT}"
  else
    set -- mcp-for-mcp serve --host "${MFM_HOST:-0.0.0.0}" --port "${BIND_PORT}"
  fi
fi

# Only run database migration and admin-password seeding when launching `serve`.
IS_SERVE=0
case "${1:-}" in
  mcp-for-mcp|mfm)
    if [ "${2:-}" = "serve" ]; then
      IS_SERVE=1
    fi
    ;;
esac

if [ "${IS_SERVE}" -eq 1 ]; then
  mkdir -p "${DATA_DIR}"

  # Detect whether the invocation binds a loopback-only host.
  BIND_HOST="${MFM_HOST:-0.0.0.0}"
  PREV_ARG=""
  for arg in "$@"; do
    if [ "${PREV_ARG}" = "--host" ]; then
      BIND_HOST="${arg}"
      break
    fi
    case "${arg}" in
      --host=*)
        BIND_HOST="${arg#--host=}"
        break
        ;;
    esac
    PREV_ARG="${arg}"
  done

  export MFM_EFFECTIVE_BIND_HOST="${BIND_HOST}"

  python3 - <<'PY'
import asyncio
import os
import sys

from mcp_for_mcp.auth.admin import hash_admin_password
from mcp_for_mcp.config import ensure_data_dir
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import AdminAuthRepository
from mcp_for_mcp.http.security import is_loopback_host


async def _prepare() -> int:
    ensure_data_dir()
    await run_migrations()

    conn = await open_connection()
    try:
        repo = AdminAuthRepository(conn)
        auth = await repo.get()
        if auth.password_hash is not None:
            return 0

        raw_password = os.environ.get("MFM_ADMIN_PASSWORD", "")
        if raw_password.strip():
            hashed = hash_admin_password(raw_password)
            await repo.set_password_hash(hashed)
            print("mcp-for-mcp: seeded initial admin password in state.db.", file=sys.stderr)
            return 0

        allow_loopback = os.environ.get("MFM_ALLOW_LOOPBACK_ONLY", "").strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }
        bind_host = os.environ.get("MFM_EFFECTIVE_BIND_HOST", "0.0.0.0")
        if allow_loopback and is_loopback_host(bind_host):
            return 0

        print(
            "ERROR: No admin password is configured in state.db and the container is "
            f"binding non-loopback host '{bind_host}'.\n"
            "Set MFM_ADMIN_PASSWORD on first boot to seed the admin password hash, e.g.:\n"
            "  MFM_ADMIN_PASSWORD='your-strong-password' docker compose up -d\n"
            "Or, for host-networked loopback-only deployments, set MFM_ALLOW_LOOPBACK_ONLY=1.",
            file=sys.stderr,
        )
        return 2
    finally:
        await conn.close()


sys.exit(asyncio.run(_prepare()))
PY

  unset MFM_ADMIN_PASSWORD
  unset MFM_EFFECTIVE_BIND_HOST
fi

exec "$@"
