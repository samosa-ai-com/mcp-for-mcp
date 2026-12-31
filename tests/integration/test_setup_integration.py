"""End-to-end tests for `mcp-for-mcp setup` against a live gateway."""

from __future__ import annotations

import asyncio
import io
import json
import sys
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.doctor import run_doctor_checks
from mcp_for_mcp.cli.main import _build_parser
from mcp_for_mcp.cli.onboard_clients import ClientRoots
from mcp_for_mcp.cli.setup import run_setup
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.migrator import run_migrations
from tests.integration.conftest import (
    ECHO_STDIO_SCRIPT,
    STATEFUL_STDIO_SCRIPT,
    free_port,
    run_uvicorn_app,
)

SECRET = "sk-test-notreal-1234567890abcdef"
ECHO = {
    "command": sys.executable,
    "args": [str(ECHO_STDIO_SCRIPT)],
    "env": {"DEMO_API_KEY": SECRET},
}
STATEFUL = {"command": sys.executable, "args": [str(STATEFUL_STDIO_SCRIPT)]}
BROKEN = {"command": "definitely-not-a-command"}


class Machine:
    """A fake home directory with apps, and a gateway that may be running."""

    def __init__(self, tmp_path: Path, base_url: str, cfg: EnvConfig) -> None:
        self.base_url = base_url
        self.cfg = cfg
        self.port = urlsplit(base_url).port
        self.home = tmp_path / "home"
        self.roots = ClientRoots(
            home_dir=self.home, cwd=tmp_path, platform="linux", xdg_config_home=tmp_path / "xdg"
        )
        self.cursor = self.home / ".cursor" / "mcp.json"
        self.claude = self.home / ".claude.json"

    def write(self, path: Path, servers: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")

    def servers(self, path: Path) -> dict[str, Any]:
        return json.loads(path.read_text("utf-8"))["mcpServers"]

    async def setup(self, *argv: str, answers: list[str] | None = None) -> tuple[int, str]:
        out = io.StringIO()
        remaining = list(answers or [])
        rc = await asyncio.to_thread(
            run_setup,
            _build_parser().parse_args(
                ["setup", "--port", str(self.port), "--machine-slug", "laptop", *argv]
            ),
            env={"MFM_DATA_DIR": str(self.cfg.data_dir)},
            roots=self.roots,
            stdout=out,
            stderr=out,
            prompt=(lambda _q: remaining.pop(0)) if answers is not None else None,
        )
        return rc, out.getvalue()

    def api(self, path: str) -> Any:
        return httpx.get(f"{self.base_url}/api/v1{path}", timeout=10.0).json()


@contextmanager
def _machine(tmp_path: Path) -> Generator[Machine, None, None]:
    data_dir = tmp_path / "data"
    cfg = EnvConfig.from_env(
        {"MFM_DATA_DIR": str(data_dir), "MFM_VAULT_BACKEND": "encrypted_file"}
    )
    data_dir.mkdir(parents=True)
    asyncio.run(run_migrations(cfg.db_path))
    with run_uvicorn_app(create_gateway_app(config=cfg)) as base_url:
        yield Machine(tmp_path, base_url, cfg)


def test_setup_moves_servers_connects_apps_and_is_repeatable(tmp_path: Path) -> None:
    with _machine(tmp_path) as machine:
        machine.write(machine.claude, {"echo": ECHO, "broken": BROKEN})
        machine.write(machine.cursor, {"echo": ECHO, "stateful": STATEFUL})

        rc, output = asyncio.run(machine.setup("--yes"))
        assert rc == EXIT_OK, output
        assert "Moved into the gateway: " in output
        assert "broken did not pass its test and stays where it is" in output
        assert SECRET not in output and "mfm_" not in output

        # The secret went to the vault, not into the server definition.
        servers = {s["slug"]: s for s in machine.api("/servers")["items"]}
        assert set(servers) == {"echo", "stateful"}
        assert servers["echo"]["env_refs"] == {"DEMO_API_KEY": "${secret:echo_demo_api_key}"}
        assert machine.api("/settings")["setup_completed"] is True

        # Moved entries are gone, the failed one is still there, and a full backup exists.
        assert set(machine.servers(machine.claude)) == {"mcp-for-mcp", "broken"}
        assert set(machine.servers(machine.cursor)) == {"mcp-for-mcp"}
        backups = list(machine.home.glob(".claude.json.mfm.bak-*"))
        assert len(backups) == 1
        assert set(machine.servers(backups[0])) == {"echo", "broken"}

        # Running again changes nothing and issues no further tokens.
        before = (machine.claude.read_text("utf-8"), machine.cursor.read_text("utf-8"))
        rc, output = asyncio.run(machine.setup("--yes"))
        assert rc == EXIT_OK, output
        assert (machine.claude.read_text("utf-8"), machine.cursor.read_text("utf-8")) == before
        assert len(machine.api("/servers")["items"]) == 2
        for agent in machine.api("/agents")["items"]:
            assert len(machine.api(f"/agents/{agent['id']}/tokens")["items"]) == 1

        # Removed access is not handed back by a later run that adds another server.
        agents = {a["slug"]: a["id"] for a in machine.api("/agents")["items"]}
        resp = httpx.put(
            f"{machine.base_url}/api/v1/rules/agent/{agents['cursor']}",
            json={"server_id": servers["stateful"]["id"], "rules": []},
        )
        assert resp.status_code == 200, resp.text
        entries = machine.servers(machine.claude) | {"second": {**STATEFUL, "env": {"A": "1"}}}
        machine.write(machine.claude, entries)
        rc, output = asyncio.run(machine.setup("--yes"))
        assert rc == EXIT_OK, output
        rules = machine.api(f"/rules?scope_type=agent&scope_id={agents['cursor']}")["items"]
        slugs = {s["id"]: s["slug"] for s in machine.api("/servers")["items"]}
        assert {slugs[r["server_id"]] for r in rules} == {"echo", "second"}


def test_setup_asks_first_and_respects_each_answer(tmp_path: Path) -> None:
    with _machine(tmp_path) as machine:
        machine.write(machine.cursor, {"stateful": STATEFUL})
        original = machine.cursor.read_text("utf-8")

        rc, output = asyncio.run(machine.setup("--dry-run"))
        assert rc == EXIT_OK and "nothing was changed" in output
        rc, output = asyncio.run(machine.setup(answers=["n"]))
        assert rc == EXIT_OK and "Nothing was changed." in output
        assert machine.cursor.read_text("utf-8") == original
        assert machine.api("/servers")["total"] == 0

        rc, output = asyncio.run(machine.setup(answers=["", "n"]))
        assert rc == EXIT_OK, output
        assert set(machine.servers(machine.cursor)) == {"stateful", "mcp-for-mcp"}

        # A later run recognises the server and offers to remove the original again.
        rc, output = asyncio.run(machine.setup(answers=["y", "y"]))
        assert rc == EXIT_OK and "Already in the gateway: stateful" in output
        assert set(machine.servers(machine.cursor)) == {"mcp-for-mcp"}


def test_original_stays_when_the_app_cannot_use_the_server_in_the_gateway(tmp_path: Path) -> None:
    with _machine(tmp_path) as machine:
        machine.write(machine.cursor, {"stateful": STATEFUL})
        assert asyncio.run(machine.setup("--yes", "--keep-originals"))[0] == EXIT_OK
        agent = machine.api("/agents")["items"][0]
        server = machine.api("/servers")["items"][0]
        httpx.put(
            f"{machine.base_url}/api/v1/rules/agent/{agent['id']}",
            json={"server_id": server["id"], "rules": []},
        ).raise_for_status()

        rc, output = asyncio.run(machine.setup("--yes"))
        assert rc == EXIT_OK, output
        assert "Removed the original" not in output
        assert "stateful" in machine.servers(machine.cursor)


def test_setup_explains_password_and_missing_gateway_and_terminal(tmp_path: Path) -> None:
    with _machine(tmp_path) as machine:
        machine.write(machine.cursor, {"stateful": STATEFUL})
        original = machine.cursor.read_text("utf-8")
        httpx.post(
            f"{machine.base_url}/api/v1/auth/password", json={"new_password": "Str0ng!AdminPass"}
        ).raise_for_status()
        rc, output = asyncio.run(machine.setup("--yes"))
        assert rc == EXIT_ERROR
        assert "MFM_ADMIN_PAT" in output
        assert machine.cursor.read_text("utf-8") == original

        machine.port = free_port()
        rc, output = asyncio.run(machine.setup("--yes", "--no-service"))
        assert rc == EXIT_ERROR
        assert "The gateway is not running" in output

        assert asyncio.run(machine.setup())[0] == EXIT_CONFIG_ERROR


def test_doctor_accepts_a_port_held_by_the_running_gateway(tmp_path: Path) -> None:
    with _machine(tmp_path) as machine:
        report = run_doctor_checks(machine.cfg, host="127.0.0.1", port=machine.port)
        check = next(c for c in report.checks if c.name == "port_bind")
        assert check.status == "ok"
        assert "is running" in check.message
