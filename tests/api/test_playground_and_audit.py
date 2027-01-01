"""Integration tests for Playground invoke auditing, preview, and overview."""

from __future__ import annotations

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


async def test_playground_invoke_allowed_and_denied_audit_plus_overview(tmp_path: Path) -> None:
    """Playground invoke logs admin_playground for both allowed and denied simulated calls."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        srv = await client.post(
            "/api/v1/servers",
            json={
                "slug": "echo-pg",
                "display_name": "Echo Playground",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "enabled": True,
            },
        )
        assert srv.status_code == 201, srv.text
        server_id = srv.json()["id"]

        mach = await client.post(
            "/api/v1/machines",
            json={"slug": "pg-host", "display_name": "PG Host"},
        )
        assert mach.status_code == 201, mach.text
        machine_id = mach.json()["id"]

        ag = await client.post(
            f"/api/v1/machines/{machine_id}/agents",
            json={"slug": "pg-agent", "display_name": "PG Agent"},
        )
        assert ag.status_code == 201, ag.text
        agent_id = ag.json()["id"]

        # Allow only "echo" on machine + agent; "add" remains denied
        for scope_type, scope_id in (("machine", machine_id), ("agent", agent_id)):
            r_put = await client.put(
                f"/api/v1/rules/{scope_type}/{scope_id}",
                json={
                    "rules": [
                        {
                            "server_id": server_id,
                            "capability_type": "tool",
                            "target_pattern": "echo",
                            "effect": "allow",
                        }
                    ]
                },
            )
            assert r_put.status_code == 200, r_put.text

        # Preview tools/resources/prompts as agent
        tools_res = await client.get(f"/api/v1/tools?preview_agent_id={agent_id}")
        assert tools_res.status_code == 200, tools_res.text
        tools_data = tools_res.json()
        by_orig = {t["original_name"]: t["preview"]["visible"] for t in tools_data["items"]}
        assert by_orig.get("echo") is True
        assert by_orig.get("add") is False

        res_list = await client.get(f"/api/v1/resources?preview_agent_id={agent_id}")
        assert res_list.status_code == 200
        prm_list = await client.get(f"/api/v1/prompts?preview_agent_id={agent_id}")
        assert prm_list.status_code == 200

        # 1. Allowed simulated invoke
        ok_inv = await client.post(
            "/api/v1/tools/invoke",
            json={
                "exposed_name": "echo-pg__echo",
                "arguments": {"text": "playground-ok"},
                "simulate_agent_id": agent_id,
            },
        )
        assert ok_inv.status_code == 200, ok_inv.text
        assert ok_inv.json()["is_error"] is False

        # 2. Denied simulated invoke -> 403 ACCESS_DENIED AND audited as admin_playground
        deny_inv = await client.post(
            "/api/v1/tools/invoke",
            json={
                "exposed_name": "echo-pg__add",
                "arguments": {"a": 1, "b": 2},
                "simulate_agent_id": agent_id,
            },
        )
        assert deny_inv.status_code == 403, deny_inv.text
        assert deny_inv.json()["error"]["code"] == "ACCESS_DENIED"

        # 3. Unknown tool -> 404 NOT_FOUND
        nf_inv = await client.post(
            "/api/v1/tools/invoke",
            json={"exposed_name": "echo-pg__no_such_tool", "arguments": {}},
        )
        assert nf_inv.status_code == 404
        assert nf_inv.json()["error"]["code"] == "NOT_FOUND"

        # 4. Audit log contains both ok and denied admin_playground entries
        audit_res = await client.get("/api/v1/audit?server_slug=echo-pg")
        assert audit_res.status_code == 200, audit_res.text
        items = audit_res.json()["items"]
        assert len(items) >= 2
        statuses = {it["tool_name"]: (it["actor_type"], it["status"]) for it in items}
        assert statuses.get("echo") == ("admin_playground", "ok")
        assert statuses.get("add") == ("admin_playground", "denied")

        # 5. Audit detail 404
        audit_404 = await client.get("/api/v1/audit/99999999")
        assert audit_404.status_code == 404
        assert audit_404.json()["error"]["code"] == "NOT_FOUND"

        # 6. Overview sanity reflects servers, machines, agents, and 24h calls
        ov_res = await client.get("/api/v1/overview")
        assert ov_res.status_code == 200, ov_res.text
        ov = ov_res.json()
        assert ov["kpis"]["upstreams_total"] == 1
        assert ov["kpis"]["machines_total"] == 1
        assert ov["kpis"]["agents_total"] == 1
        assert ov["kpis"]["calls_24h"] >= 2
        assert ov["kpis"]["denied_24h"] >= 1
        assert len(ov["sparkline_24h"]) == 24
        assert len(ov["recent_calls"]) >= 2


async def test_overview_active_sessions_matches_servers_page(tmp_path: Path) -> None:
    """Overview's session KPI is the sum of the per-server counts on the Servers page."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        for slug, enabled in (("echo-one", True), ("echo-two", True), ("echo-off", False)):
            created = await client.post(
                "/api/v1/servers",
                json={
                    "slug": slug,
                    "display_name": slug,
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": enabled,
                },
            )
            assert created.status_code == 201, created.text

        for slug in ("echo-one", "echo-two"):
            invoked = await client.post(
                "/api/v1/tools/invoke",
                json={"exposed_name": f"{slug}__echo", "arguments": {"text": "hi"}},
            )
            assert invoked.status_code == 200, invoked.text

        servers = (await client.get("/api/v1/servers")).json()["items"]
        per_server = {s["slug"]: s["runtime"]["active_sessions"] for s in servers}
        assert per_server["echo-one"] >= 1
        assert per_server["echo-two"] >= 1
        assert per_server["echo-off"] == 0

        overview = (await client.get("/api/v1/overview")).json()
        assert overview["kpis"]["active_sessions"] == sum(per_server.values())
