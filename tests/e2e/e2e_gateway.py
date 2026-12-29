"""Self-contained E2E gateway launcher for Playwright (`tests/e2e/playwright.config.ts`).

Creates an isolated temporary ``MFM_DATA_DIR``, runs SQLite migrations on a fresh
database (preserving ``setup_completed=false`` so the Setup Wizard triggers),
seeds a default Machine (``macbook-pro``) and Cursor Agent (``cursor``), and
starts ``mcp-for-mcp serve`` on ``127.0.0.1:<MFM_E2E_PORT>``.

All temporary state is cleaned up automatically on exit.
"""

from __future__ import annotations

import asyncio
import atexit
import os
import shutil
import signal
import sys
import tempfile
from pathlib import Path

from mcp_for_mcp.cli.main import main as cli_main
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import AgentRepository, MachineRepository

REPO_ROOT = Path(__file__).resolve().parents[2]


async def _seed_fresh_db(data_dir: Path) -> None:
    cfg = EnvConfig(
        data_dir=data_dir,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
    )
    db_path = data_dir / "state.db"
    await run_migrations(db_path)
    db = await open_connection(db_path)
    try:
        machines = MachineRepository(db)
        agents = AgentRepository(db)
        machine = await machines.create(
            slug="macbook-pro",
            display_name="MacBook Pro",
            os_hint="macos",
            enabled=True,
        )
        await agents.create(
            machine_id=machine.id,
            slug="cursor",
            display_name="Cursor",
            client_type="cursor",
            enabled=True,
        )
        await db.commit()
    finally:
        await db.close()
    # Ensure EnvConfig directory exists with expected permissions
    _ = cfg


def main() -> int:
    port = os.environ.get("MFM_E2E_PORT", "18765")
    tmp_dir = Path(tempfile.mkdtemp(prefix="mfm_e2e_"))

    def _cleanup() -> None:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    atexit.register(_cleanup)

    def _handle_signal(signum: int, _frame: object) -> None:
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    os.environ["MFM_DATA_DIR"] = str(tmp_dir)
    os.environ["MFM_MASTER_KEY_FILE"] = str(tmp_dir / "master.key")
    os.environ["MFM_ENV_FILE"] = str(tmp_dir / ".env")
    os.environ["MFM_DISABLE_UPDATE_CHECK"] = "1"

    asyncio.run(_seed_fresh_db(tmp_dir))

    return cli_main(
        [
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--log-level",
            "WARNING",
        ]
    )


if __name__ == "__main__":
    sys.exit(main())
