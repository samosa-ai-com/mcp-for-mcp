"""Integration tests for Runtime Inspection APIs."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import math
import os
import socket
import sys
import threading
import time
import tomllib
from collections.abc import AsyncIterator, Generator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from starlette.routing import Mount

from mcp_for_mcp.api.routers.audit import router as audit_router
from mcp_for_mcp.api.routers.events import router as events_router
from mcp_for_mcp.api.routers.snippets import router as snippets_router
from mcp_for_mcp.api.routers.tester import router as _tester_router
from mcp_for_mcp.api.routers.tools import router as tools_router
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    AuditActorType,
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    CatalogRepository,
    ClientType,
    DiscoveryMode,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    UpstreamServerRepository,
)
from mcp_for_mcp.engine.event_bus import EventBus
from mcp_for_mcp.http.security import AuthRateLimiter
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


def _make_config(tmp_path: Path) -> EnvConfig:
    data_dir = tmp_path / "data"
    return EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )


def _make_vault(cfg: EnvConfig, redactor: SecretRedactor) -> VaultResolver:
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    return VaultResolver(store, EnvLoader(cfg.env_file), redactor=redactor)


def _mount_runtime_inspection_routers(app: Any) -> None:
    """Include runtime inspection routers before any `/` Mount or `/api/v1/{rest:path}` fallback."""
    for r in (_tester_router, tools_router, audit_router, events_router, snippets_router):
        app.include_router(r, prefix="/api/v1")

    # Keep catch-all routes (404 fallback and `/` Mount) at the tail so new routes match first.
    routes = list(app.router.routes)
    normal = []
    tail = []
    for route in routes:
        path = getattr(route, "path", "")
        if (isinstance(route, Mount) and path in ("", "/")) or "{rest:path}" in path:
            tail.append(route)
        else:
            normal.append(route)
    app.router.routes[:] = normal + tail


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


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _run_uvicorn(app: Any) -> Generator[str, None, None]:
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10.0)


@asynccontextmanager
async def _gateway_client(tmp_path: Path) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    cfg = _make_config(tmp_path)
    redactor = SecretRedactor()
    vault = _make_vault(cfg, redactor)
    rate_limiter = AuthRateLimiter(max_failures=5, window_seconds=60.0, block_seconds=60.0)
    app = create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        rate_limiter=rate_limiter,
    )
    app.state.event_bus = EventBus(redactor=redactor)
    _mount_runtime_inspection_routers(app)

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client


async def test_tester_pass_and_failure_zero_orphans_and_redaction(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        # 1. Unsaved draft pass against echo_stdio fixture
        before_pids = set(_find_echo_stdio_pids(os.getpid()))
        resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "echo-test",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "timeout_s": 15,
            },
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["ok"] is True, data
        assert data["transport_tested"] == "stdio"
        assert data["total_duration_ms"] >= 0
        assert [s["stage"] for s in data["stages"]] == [
            "resolve",
            "connect",
            "initialize",
            "discover",
        ]
        for st in data["stages"]:
            assert st["status"] == "passed"
            assert st["duration_ms"] >= 0
        assert data["discovered"] is not None
        tool_names = [t["original_name"] for t in data["discovered"]["tools"]]
        assert "echo" in tool_names

        await asyncio.sleep(0.1)
        after_pids = set(_find_echo_stdio_pids(os.getpid()))
        assert after_pids - before_pids == set()

        # 2. Bogus command failure -> resolve fails, remaining 3 skipped, no crash
        fail_resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "bogus-cmd",
                "transport": "stdio",
                "command": "nonexistent_binary_mfm_xyz_999",
                "args": [],
                "timeout_s": 5,
            },
        )
        assert fail_resp.status_code == 200, fail_resp.text
        fail_data = fail_resp.json()
        assert fail_data["ok"] is False
        assert fail_data["discovered"] is None
        assert fail_data["stages"][0]["stage"] == "resolve"
        assert fail_data["stages"][0]["status"] == "failed"
        for skipped in fail_data["stages"][1:]:
            assert skipped["status"] == "skipped"
            assert skipped["duration_ms"] == 0

        # 3. Failing script that prints a vault secret to stderr -> secret is redacted
        secret_val = "super_secret_token_value_98765"
        app.state.vault_resolver.store.set("test_api_secret", secret_val)
        app.state.redactor.register(secret_val)

        leaky_script = tmp_path / "leaky_fail.py"
        leaky_script.write_text(
            "import os, sys\n"
            "sys.stderr.write('leaked=' + os.environ.get('MY_KEY', '') + '\\n')\n"
            "sys.stderr.flush()\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        url_fail = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "leaky-fail",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(leaky_script)],
                "env_refs": {"MY_KEY": "${secret:test_api_secret}"},
                "timeout_s": 5,
            },
        )
        assert url_fail.status_code == 200
        assert secret_val not in url_fail.text
        assert url_fail.json()["ok"] is False

        # 4. Bogus URL failure -> connect/initialize fails cleanly
        bad_url_resp = await client.post(
            "/api/v1/servers/test",
            json={
                "slug": "bad-http",
                "transport": "sse",
                "url": "http://127.0.0.1:1/sse",
                "try_upgrade_streamable_http": True,
                "timeout_s": 3,
            },
        )
        assert bad_url_resp.status_code == 200
        bad_url_data = bad_url_resp.json()
        assert bad_url_data["ok"] is False
        assert bad_url_data["transport_tested"] == "streamable_http"
        assert bad_url_data["stages"][0]["status"] == "passed"


async def test_tools_preview_visibility_and_playground_invoke(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        conn = app.state.db_conn
        policy_engine = app.state.policy_engine

        # Register echo server via CRUD API so registry & DB are populated
        srv_resp = await client.post(
            "/api/v1/servers",
            json={
                "slug": "echo",
                "display_name": "Echo",
                "transport": "stdio",
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "enabled": True,
            },
        )
        assert srv_resp.status_code == 201, srv_resp.text
        srv_id = srv_resp.json()["id"]

        # Seed catalog tools directly for deterministic multi-tool preview test
        cat_repo = CatalogRepository(conn)
        await cat_repo.upsert_tools(
            srv_id,
            [
                {
                    "original_name": "echo",
                    "exposed_name": "echo__echo",
                    "is_aliased": False,
                    "description": "Echo input text",
                    "input_schema_json": json.dumps(
                        {"type": "object", "properties": {"text": {"type": "string"}}}
                    ),
                },
                {
                    "original_name": "add",
                    "exposed_name": "echo__add",
                    "is_aliased": False,
                    "description": "Add two numbers",
                    "input_schema_json": json.dumps(
                        {"type": "object", "properties": {"a": {"type": "integer"}}}
                    ),
                },
            ],
        )

        # Create 1 machine + 2 agents with different rules and discovery modes
        machine = await MachineRepository(conn).create(slug="devbox", display_name="DevBox")
        agent_a = await AgentRepository(conn).create(
            machine_id=machine.id,
            slug="cursor",
            display_name="Cursor",
            client_type=ClientType.CURSOR,
            discovery_mode=DiscoveryMode.DIRECT,
        )
        agent_b = await AgentRepository(conn).create(
            machine_id=machine.id,
            slug="claude",
            display_name="Claude",
            client_type=ClientType.CLAUDE_CODE,
            discovery_mode=DiscoveryMode.LAZY_BM25,
            pinned_tools_json=json.dumps(["echo__echo"]),
        )

        rule_repo = AccessRuleRepository(conn)
        # Machine allows echo + add
        await rule_repo.create(
            scope_type=RuleScopeType.MACHINE,
            scope_id=machine.id,
            server_id=srv_id,
            capability_type=CapabilityType.TOOL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )
        # Agent A allowed only echo
        await rule_repo.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=agent_a.id,
            server_id=srv_id,
            capability_type=CapabilityType.TOOL,
            target_pattern="echo",
            effect=RuleEffect.ALLOW,
        )
        # Agent B allowed both echo + add
        await rule_repo.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=agent_b.id,
            server_id=srv_id,
            capability_type=CapabilityType.TOOL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )

        await policy_engine.reload(
            server_repo=UpstreamServerRepository(conn),
            machine_repo=MachineRepository(conn),
            agent_repo=AgentRepository(conn),
            token_repo=app.state.db_conn
            and __import__(
                "mcp_for_mcp.db.repositories", fromlist=["ClientTokenRepository"]
            ).ClientTokenRepository(conn),
            rule_repo=rule_repo,
        )
        version_before = policy_engine.version

        # Preview Agent A (direct, 1 visible)
        prev_a = await client.get(f"/api/v1/tools?preview_agent_id={agent_a.id}")
        assert prev_a.status_code == 200, prev_a.text
        body_a = prev_a.json()
        assert body_a["preview_summary"]["visible_tools_count"] == 1
        assert body_a["preview_summary"]["total_tools_count"] >= 2
        echo_item = next(i for i in body_a["items"] if i["original_name"] == "echo")
        add_item = next(i for i in body_a["items"] if i["original_name"] == "add")
        assert echo_item["preview"]["visible"] is True
        assert add_item["preview"]["visible"] is False
        expected_echo_tokens = math.ceil(
            len(
                json.dumps(
                    {
                        "name": echo_item["exposed_name"],
                        "description": echo_item["description"] or "",
                        "inputSchema": echo_item["input_schema"],
                    },
                    separators=(",", ":"),
                    ensure_ascii=False,
                ).encode("utf-8")
            )
            / 4
        )
        assert echo_item["estimated_tokens"] == expected_echo_tokens
        assert body_a["preview_summary"]["estimated_schema_tokens"] == expected_echo_tokens

        # Preview Agent B (lazy_bm25, all visible, 1 pinned)
        prev_b = await client.get(f"/api/v1/tools?preview_agent_id={agent_b.id}&visibility=visible")
        assert prev_b.status_code == 200
        body_b = prev_b.json()
        assert body_b["preview_summary"]["visible_tools_count"] == body_b["total"]
        assert body_b["preview_summary"]["visible_tools_count"] >= 2
        assert body_b["preview_summary"]["estimated_schema_tokens"] == 220 + expected_echo_tokens
        assert policy_engine.version == version_before

        res_list = await client.get(f"/api/v1/resources?preview_agent_id={agent_a.id}")
        assert res_list.status_code == 200
        pr_list = await client.get(f"/api/v1/prompts?preview_agent_id={agent_a.id}")
        assert pr_list.status_code == 200

        # Playground invoke allowed tool (direct admin run, bearer token in arg redacted)
        inv_ok = await client.post(
            "/api/v1/tools/invoke",
            json={
                "exposed_name": "echo__echo",
                "arguments": {"text": "hello Bearer secret-val-123"},
            },
        )
        assert inv_ok.status_code == 200, inv_ok.text
        inv_data = inv_ok.json()
        assert inv_data["status"] == "ok", inv_data
        assert inv_data["is_error"] is False
        assert inv_data["audit_id"] > 0

        # Check audit row has actor_type=admin_playground and redacted api_key
        audit_detail = await client.get(f"/api/v1/audit/{inv_data['audit_id']}")
        assert audit_detail.status_code == 200
        audit_row = audit_detail.json()
        assert audit_row["actor_type"] == "admin_playground"
        assert "secret-val-123" not in (audit_row["redacted_args"] or "")
        assert "***REDACTED***" in (audit_row["redacted_args"] or "")

        # Playground invoke with denied simulated agent -> 403 ACCESS_DENIED + denied audit row
        inv_denied = await client.post(
            "/api/v1/tools/invoke",
            json={
                "exposed_name": "echo__add",
                "arguments": {"a": 1, "b": 2},
                "simulate_agent_id": agent_a.id,
            },
        )
        assert inv_denied.status_code == 403
        assert inv_denied.json()["error"]["code"] == "ACCESS_DENIED"

        denied_list = await client.get("/api/v1/audit?status=denied&actor_type=admin_playground")
        assert denied_list.status_code == 200
        assert denied_list.json()["total"] >= 1


async def test_audit_export_jsonl_csv_and_overview(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        conn = app.state.db_conn
        audit_repo = AuditLogRepository(conn)
        await audit_repo.append(
            mcp_method="tools/call",
            status=AuditStatus.OK,
            duration_ms=12,
            actor_type=AuditActorType.ADMIN_PLAYGROUND,
            server_slug="demo",
            tool_name="=cmd|'/C calc'!A0",
            redacted_args='{"q":"+1+1"}',
        )
        await audit_repo.append(
            mcp_method="tools/call",
            status=AuditStatus.ERROR,
            duration_ms=5,
            actor_type=AuditActorType.AGENT,
            server_slug="demo",
            tool_name="@SUM(A1:A2)",
            error_code="-ERR",
        )

        # JSONL export
        jsonl_resp = await client.get("/api/v1/audit/export?format=jsonl")
        assert jsonl_resp.status_code == 200
        lines = [ln for ln in jsonl_resp.text.splitlines() if ln.strip()]
        assert len(lines) == 2
        parsed_rows = [json.loads(ln) for ln in lines]
        assert {r["tool_name"] for r in parsed_rows} == {"=cmd|'/C calc'!A0", "@SUM(A1:A2)"}

        # CSV export + formula injection neutralization
        csv_resp = await client.get("/api/v1/audit/export?format=csv")
        assert csv_resp.status_code == 200
        reader = csv.DictReader(io.StringIO(csv_resp.text))
        csv_rows = list(reader)
        assert len(csv_rows) == 2
        tool_cells = {r["tool_name"] for r in csv_rows}
        assert "'=cmd|'/C calc'!A0" in tool_cells
        assert "'@SUM(A1:A2)" in tool_cells
        err_cells = {r["error_code"] for r in csv_rows if r["error_code"]}
        assert "'-ERR" in err_cells

        # Overview endpoint
        ov_resp = await client.get("/api/v1/overview")
        assert ov_resp.status_code == 200, ov_resp.text
        ov = ov_resp.json()
        assert len(ov["sparkline_24h"]) == 24
        assert ov["kpis"]["calls_24h"] >= 2
        assert "gateway host" in ov["host_locality_notice"]


async def test_sse_live_event_delivery_and_replay(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    redactor = SecretRedactor()
    vault = _make_vault(cfg, redactor)
    app = create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        rate_limiter=AuthRateLimiter(),
    )
    event_bus = EventBus(redactor=redactor)
    app.state.event_bus = event_bus
    _mount_runtime_inspection_routers(app)

    # Unknown topic returns 400 VALIDATION_ERROR
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as c:
            bad = await c.get("/api/v1/events/sse?topics=nonexistent.topic")
            assert bad.status_code == 400
            assert bad.json()["error"]["code"] == "VALIDATION_ERROR"

    # Live streaming over real uvicorn socket
    with _run_uvicorn(app) as base_url:
        async with (
            httpx.AsyncClient(base_url=base_url, timeout=10.0) as http_client,
            http_client.stream("GET", "/api/v1/events/sse?topics=policy.changed") as stream,
        ):
                assert stream.status_code == 200
                line_iter = stream.aiter_lines()

                # Read initial handshake frames (`retry: 3000` and `: connected`)
                handshake_lines: list[str] = []
                while len(handshake_lines) < 4:
                    handshake_lines.append(
                        await asyncio.wait_for(line_iter.__anext__(), timeout=3.0)
                    )
                joined_hs = "\n".join(handshake_lines)
                assert "retry: 3000" in joined_hs
                assert ": connected" in joined_hs

                # Trigger live policy.changed event on EventBus
                event_bus.publish(
                    "policy.changed",
                    {
                        "policy_version": 7,
                        "reason": "rules_updated",
                        "scope_type": "agent",
                        "scope_id": "ag-1",
                    },
                )

                # Read SSE event frame
                event_lines: list[str] = []
                while True:
                    ln = await asyncio.wait_for(line_iter.__anext__(), timeout=3.0)
                    if ln == "" and event_lines:
                        break
                    if ln:
                        event_lines.append(ln)

                event_map = dict(item.split(": ", 1) for item in event_lines if ": " in item)
                assert event_map["event"] == "policy.changed"
                assert int(event_map["id"]) >= 1
                payload = json.loads(event_map["data"])
                assert payload["policy_version"] == 7
                assert "ts" in payload


async def test_snippets_render_all_clients_and_never_leak_token(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (_app, client):
        # Create machine, agent, and real token via CRUD API
        m_resp = await client.post(
            "/api/v1/machines",
            json={"slug": "macbook", "display_name": "MacBook Pro"},
        )
        assert m_resp.status_code == 201
        machine_id = m_resp.json()["id"]

        a_resp = await client.post(
            f"/api/v1/machines/{machine_id}/agents",
            json={"slug": "cursor", "display_name": "Cursor", "client_type": "cursor"},
        )
        assert a_resp.status_code == 201
        agent_id = a_resp.json()["id"]

        t_resp = await client.post(
            f"/api/v1/agents/{agent_id}/tokens",
            json={"label": "primary"},
        )
        assert t_resp.status_code == 201
        real_token = t_resp.json()["token"]
        token_prefix = real_token[:12]
        assert real_token.startswith("mfm_")

        s_resp = await client.get(
            f"/api/v1/agents/{agent_id}/snippets?base_url=http://192.168.1.24:8765"
        )
        assert s_resp.status_code == 200, s_resp.text
        assert real_token not in s_resp.text

        data = s_resp.json()
        assert data["token_placeholder"] == "<YOUR_MFM_TOKEN>"
        assert data["active_token_prefix"] == token_prefix
        assert data["endpoint_url"] == "http://192.168.1.24:8765/mcp"
        assert data["explicit_endpoint_url"] == "http://192.168.1.24:8765/p/macbook/cursor/mcp"

        by_id = {item["id"]: item for item in data["snippets"]}
        expected_ids = {
            "cursor",
            "claude_code",
            "claude_desktop_remote",
            "claude_desktop_stdio",
            "claude_desktop_uvx_proxy",
            "windsurf",
            "vscode",
            "cline",
            "roo_code",
            "gemini_cli",
            "zed",
            "codex_env",
            "codex_headers",
            "opencode",
            "curl",
        }
        assert set(by_id.keys()) == expected_ids

        for sid, item in by_id.items():
            assert "<YOUR_MFM_TOKEN>" in item["content"], sid
            assert real_token not in item["content"], sid
            assert item["file_path_hint"], sid
            if item["language"] == "json":
                parsed_json = json.loads(item["content"])
                assert isinstance(parsed_json, dict)
            elif item["language"] == "toml":
                parsed_toml = tomllib.loads(item["content"])
                assert "mcp_servers" in parsed_toml

        stdio_cfg = json.loads(by_id["claude_desktop_stdio"]["content"])["mcpServers"][
            "mcp-for-mcp"
        ]
        assert stdio_cfg["command"] == "mcp-for-mcp"
        assert stdio_cfg["args"] == ["connect", "--url", "http://192.168.1.24:8765/mcp"]
        assert stdio_cfg["env"]["MFM_TOKEN"] == "<YOUR_MFM_TOKEN>"

        windsurf_cfg = json.loads(by_id["windsurf"]["content"])["mcpServers"]["mcp-for-mcp"]
        assert windsurf_cfg == {
            "serverUrl": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["windsurf"]["notes"]

        vscode_cfg = json.loads(by_id["vscode"]["content"])["servers"]["mcp-for-mcp"]
        assert vscode_cfg == {
            "type": "http",
            "url": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["vscode"]["notes"]

        cline_cfg = json.loads(by_id["cline"]["content"])["mcpServers"]["mcp-for-mcp"]
        assert cline_cfg == {
            "type": "streamableHttp",
            "url": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["cline"]["notes"]

        roo_cfg = json.loads(by_id["roo_code"]["content"])["mcpServers"]["mcp-for-mcp"]
        assert roo_cfg == {
            "type": "streamable-http",
            "url": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["roo_code"]["notes"]

        gemini_cfg = json.loads(by_id["gemini_cli"]["content"])["mcpServers"]["mcp-for-mcp"]
        assert gemini_cfg == {
            "httpUrl": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["gemini_cli"]["notes"]

        zed_cfg = json.loads(by_id["zed"]["content"])["context_servers"]["mcp-for-mcp"]
        assert zed_cfg == {
            "url": "http://192.168.1.24:8765/mcp",
            "headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["zed"]["notes"]

        codex_env_cfg = tomllib.loads(by_id["codex_env"]["content"])
        assert codex_env_cfg["mcp_servers"]["mcp_for_mcp"] == {
            "url": "http://192.168.1.24:8765/mcp",
            "bearer_token_env_var": "MFM_TOKEN",
        }
        assert by_id["codex_env"]["client"] == "codex"
        assert by_id["codex_env"]["variant"] == "env_var"
        assert by_id["codex_env"]["notes"]

        codex_hdr_cfg = tomllib.loads(by_id["codex_headers"]["content"])
        assert codex_hdr_cfg["mcp_servers"]["mcp_for_mcp"] == {
            "url": "http://192.168.1.24:8765/mcp",
            "http_headers": {"Authorization": "Bearer <YOUR_MFM_TOKEN>"},
        }
        assert by_id["codex_headers"]["client"] == "codex"
        assert by_id["codex_headers"]["variant"] == "inline_headers"
        assert by_id["codex_headers"]["notes"]

        # Explicit route_style updates all new snippets without leaking token
        exp_resp = await client.get(
            f"/api/v1/agents/{agent_id}/snippets"
            "?base_url=http://192.168.1.24:8765&route_style=explicit"
        )
        assert exp_resp.status_code == 200, exp_resp.text
        assert real_token not in exp_resp.text
        exp_url = "http://192.168.1.24:8765/p/macbook/cursor/mcp"
        exp_by_id = {item["id"]: item for item in exp_resp.json()["snippets"]}
        for sid in (
            "windsurf",
            "vscode",
            "cline",
            "roo_code",
            "gemini_cli",
            "zed",
            "codex_env",
            "codex_headers",
        ):
            assert exp_url in exp_by_id[sid]["content"], sid
            assert "<YOUR_MFM_TOKEN>" in exp_by_id[sid]["content"], sid


def test_snippets_route_declares_explicit_operation_id() -> None:
    snippet_routes = [
        route
        for route in snippets_router.routes
        if getattr(route, "path", None) == "/agents/{agent_id}/snippets"
    ]
    assert len(snippet_routes) == 1
    assert getattr(snippet_routes[0], "operation_id", None) == "get_agent_snippets"
