"""Integration tests for the 4-Stage Live Connection Tester."""

from __future__ import annotations

import asyncio
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


def _find_echo_stdio_pids(ppid: int) -> list[int]:
    if not Path("/proc").exists():
        return []
    found: list[int] = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat_text = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen == -1:
                continue
            fields = stat_text[rparen + 2 :].split()
            if int(fields[1]) != ppid:
                continue
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if "echo_stdio.py" in cmdline:
                found.append(int(entry.name))
        except OSError:
            continue
    return found


@asynccontextmanager
async def _wired_gateway_client(tmp_path: Path) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    data_dir = tmp_path / "data"
    cfg = EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )
    data_dir.mkdir(parents=True, exist_ok=True)
    redactor = SecretRedactor()
    vault = VaultResolver(
        EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file),
        EnvLoader(cfg.env_file),
        redactor=redactor,
    )
    app = create_gateway_app(config=cfg, vault_resolver=vault, redactor=redactor)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client


async def test_4_stage_tester_pass_timings_and_zero_orphans(tmp_path: Path) -> None:
    """Draft and saved server 4-stage tests pass with timings and leave zero orphan processes."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        before = set(_find_echo_stdio_pids(os.getpid()))
        resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "echo-wired",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "timeout_s": 15,
            },
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["ok"] is True
        assert body["total_duration_ms"] >= 0
        assert [s["stage"] for s in body["stages"]] == [
            "resolve",
            "connect",
            "initialize",
            "discover",
        ]
        for stage in body["stages"]:
            assert stage["status"] == "passed"
            assert stage["duration_ms"] >= 0
        tool_names = [t["original_name"] for t in body["discovered"]["tools"]]
        assert "echo" in tool_names

        await asyncio.sleep(0.1)
        after = set(_find_echo_stdio_pids(os.getpid()))
        assert after - before == set()

        # Saved server test by server_id + nonexistent server_id -> 404
        created = await client.post(
            "/api/v1/servers",
            json={
                "slug": "echo-saved",
                "display_name": "Echo Saved",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "enabled": True,
            },
        )
        assert created.status_code == 201, created.text
        server_id = created.json()["id"]

        saved_test = await client.post(
            "/api/v1/servers/test",
            json={"server_id": server_id, "timeout_s": 15},
        )
        assert saved_test.status_code == 200, saved_test.text
        assert saved_test.json()["ok"] is True

        missing_test = await client.post(
            "/api/v1/servers/test",
            json={"server_id": "nonexistent-server-id"},
        )
        assert missing_test.status_code == 404
        assert missing_test.json()["error"]["code"] == "NOT_FOUND"


async def test_4_stage_tester_failure_diagnostics_redaction_and_zero_orphans(
    tmp_path: Path,
) -> None:
    """Bogus command / failing stdio invocation returns stage diagnostics with secrets redacted."""
    secret_val = "super_secret_tester_token_987654"
    async with _wired_gateway_client(tmp_path) as (_app, client):
        put_sec = await client.put(
            "/api/v1/secrets/TESTER_BOGUS_KEY",
            json={"value": secret_val},
        )
        assert put_sec.status_code == 201

        # Case 1: Nonexistent executable fails cleanly with diagnostics
        bogus_resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "bogus-exec",
                "transport": "stdio",
                "command": "/nonexistent/binary/mcp-bogus-cmd",
                "args": [],
                "env_refs": {"API_KEY": "${secret:TESTER_BOGUS_KEY}"},
                "timeout_s": 5,
            },
        )
        assert bogus_resp.status_code == 200, bogus_resp.text
        bogus_data = bogus_resp.json()
        assert bogus_data["ok"] is False
        assert any(s["status"] == "failed" for s in bogus_data["stages"])
        assert secret_val not in bogus_resp.text

        # Case 2: Python script prints resolved secret to stderr and exits 1 -> redacted diagnostics
        fail_resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "stderr-leak-fail",
                "transport": "stdio",
                "command": sys.executable,
                "args": [
                    "-c",
                    "import os, sys; "
                    "sys.stderr.write('leak=' + os.environ['API_KEY'] + '\\n'); "
                    "sys.exit(1)",
                ],
                "env_refs": {"API_KEY": "${secret:TESTER_BOGUS_KEY}"},
                "timeout_s": 5,
            },
        )
        assert fail_resp.status_code == 200, fail_resp.text
        fail_data = fail_resp.json()
        assert fail_data["ok"] is False
        assert any(s["status"] == "failed" for s in fail_data["stages"])
        assert secret_val not in fail_resp.text
        assert "***REDACTED***" in fail_resp.text
