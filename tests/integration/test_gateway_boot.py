"""Integration tests for unified ASGI gateway boot, routes, health, and audit."""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from fastmcp import Client, FastMCP
from fastmcp.client.transports import SSETransport, StreamableHttpTransport
from fastmcp.exceptions import ToolError

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    ClientTokenRepository,
    MachineRepository,
    ReadinessStatus,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    UpstreamHealthState,
    UpstreamServerRepository,
    UpstreamTransport,
)
from mcp_for_mcp.engine.audit_middleware import (
    MAX_AUDIT_ARG_CHARS,
    AuditMiddleware,
    prune_audit_logs,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.http.health import GatewayHealthState, ReadyzResponse, UpstreamSummary
from mcp_for_mcp.http.security import LanPasswordRequiredError
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.vault.redactor import REDACTED, SecretRedactor
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _run_uvicorn_app(app: Any) -> Generator[str, None, None]:
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn gateway server")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10.0)


def _find_echo_stdio_pids_for_ppid(ppid: int) -> list[int]:
    """Return any live child PIDs of `ppid` running `echo_stdio.py` on Linux."""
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
            proc_ppid = int(fields[1])
            if proc_ppid != ppid:
                continue
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if "echo_stdio.py" in cmdline:
                found.append(int(entry.name))
        except OSError:
            continue
    return found


def _make_test_config(tmp_path: Path, *, host: str | None = None) -> EnvConfig:
    data_dir = tmp_path / "data"
    return EnvConfig(
        data_dir=data_dir,
        host=host,
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
    )


async def test_healthz_and_readyz_state_transitions(tmp_path: Path) -> None:
    cfg = _make_test_config(tmp_path)
    health_state = GatewayHealthState(initializing=True)
    snapshots: list[dict[str, Any]] = []
    health_state.snapshots_provider = lambda: snapshots

    override_response: ReadyzResponse | None = None

    def _provider() -> ReadyzResponse:
        if override_response is not None:
            return override_response
        raise AssertionError("override_response not set")

    app = create_gateway_app(config=cfg, health_state=health_state)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8765",
    ) as client:
        # While initializing, /healthz is still 200 and /readyz is 503 initializing.
        hz = await client.get("/healthz")
        assert hz.status_code == 200
        assert hz.json()["status"] == "ok"

        rz_init = await client.get("/readyz")
        assert rz_init.status_code == 503
        assert rz_init.json()["status"] == ReadinessStatus.INITIALIZING.value

        # Transition to ok (0 upstreams, or all enabled eager healthy + on_demand unknown).
        health_state.initializing = False
        snapshots[:] = [
            {"enabled": True, "startup_mode": "eager", "state": UpstreamHealthState.HEALTHY},
            {"enabled": True, "startup_mode": "on_demand", "state": UpstreamHealthState.UNKNOWN},
        ]
        rz_ok = await client.get("/readyz")
        assert rz_ok.status_code == 200
        assert rz_ok.json()["status"] == ReadinessStatus.OK.value
        assert rz_ok.json()["upstreams"]["healthy"] == 1

        # Single failing eager upstream -> degraded (HTTP 200, never 503 kill-loop).
        snapshots[:] = [
            {"enabled": True, "startup_mode": "eager", "state": UpstreamHealthState.HEALTHY},
            {"enabled": True, "startup_mode": "eager", "state": UpstreamHealthState.FAILED},
        ]
        rz_deg = await client.get("/readyz")
        assert rz_deg.status_code == 200
        body_deg = rz_deg.json()
        assert body_deg["status"] == ReadinessStatus.DEGRADED.value
        assert body_deg["upstreams"]["failed"] == 1

        # Vault error -> unavailable (503).
        health_state.vault_ok = False
        rz_unavail = await client.get("/readyz")
        assert rz_unavail.status_code == 503
        assert rz_unavail.json()["status"] == ReadinessStatus.UNAVAILABLE.value

    # Also verify injectable readiness_provider directly.
    override_response = ReadyzResponse(
        status=ReadinessStatus.DEGRADED,
        db="ok",
        vault="ok",
        upstreams=UpstreamSummary(total=2, enabled=2, healthy=1, degraded=0, failed=1),
    )
    app_injected = create_gateway_app(config=cfg, readiness_provider=_provider)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_injected),
        base_url="http://127.0.0.1:8765",
    ) as client:
        res = await client.get("/readyz")
        assert res.status_code == 200
        assert res.json()["status"] == "degraded"
        # Invalid Host header blocked by DnsRebindingMiddleware on /mcp; /healthz & /readyz exempt.
        bad_host = await client.post(
            "/mcp",
            headers={"Host": "evil.attacker.com"},
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        )
        assert bad_host.status_code == 403
        exempt_hz = await client.get("/healthz", headers={"Host": "evil.attacker.com"})
        assert exempt_hz.status_code == 200


def test_lan_bind_without_admin_password_rejected(tmp_path: Path) -> None:
    cfg = _make_test_config(tmp_path, host="0.0.0.0")
    with pytest.raises(LanPasswordRequiredError):
        create_gateway_app(config=cfg, admin_password_set=False)


async def test_live_gateway_boot_routes_acl_audit_and_clean_shutdown(
    tmp_path: Path,
) -> None:
    cfg = _make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    redactor = SecretRedactor()
    vault_secret = "vault-super-secret-token-xyz-9876"
    redactor.register(vault_secret)

    # Seed DB with 2 servers (echo_stdio + remote_http), 1 machine, 1 agent, 1 token, and ACLs.
    with _run_uvicorn_app(build_remote_http_app()) as remote_url:
        seed_conn = await open_connection(cfg.db_path)
        try:
            server_repo = UpstreamServerRepository(seed_conn)
            machine_repo = MachineRepository(seed_conn)
            agent_repo = AgentRepository(seed_conn)
            token_repo = ClientTokenRepository(seed_conn)
            rule_repo = AccessRuleRepository(seed_conn)

            echo_srv = await server_repo.create(
                slug="echo",
                display_name="Echo Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            )
            remote_srv = await server_repo.create(
                slug="remote",
                display_name="Remote HTTP",
                transport=UpstreamTransport.STREAMABLE_HTTP,
                url=f"{remote_url}/mcp",
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            )
            machine = await machine_repo.create(
                slug="macbook-pro",
                display_name="MacBook Pro",
            )
            agent = await agent_repo.create(
                machine_id=machine.id,
                slug="claude-code",
                display_name="Claude Code",
            )
            raw_token, token_prefix, token_hash = generate_client_token()
            await token_repo.create(
                agent_id=agent.id,
                token_prefix=token_prefix,
                token_hash=token_hash,
                label="integration-test",
            )

            # Machine & Agent allow echo__echo and remote__ping; echo__add is denied.
            for scope_type, scope_id in (
                (RuleScopeType.MACHINE, machine.id),
                (RuleScopeType.AGENT, agent.id),
            ):
                await rule_repo.create(
                    scope_type=scope_type,
                    scope_id=scope_id,
                    server_id=echo_srv.id,
                    capability_type=CapabilityType.TOOL,
                    target_pattern="echo",
                    effect=RuleEffect.ALLOW,
                )
                await rule_repo.create(
                    scope_type=scope_type,
                    scope_id=scope_id,
                    server_id=echo_srv.id,
                    capability_type=CapabilityType.TOOL,
                    target_pattern="add",
                    effect=RuleEffect.DENY,
                )
                await rule_repo.create(
                    scope_type=scope_type,
                    scope_id=scope_id,
                    server_id=remote_srv.id,
                    capability_type=CapabilityType.TOOL,
                    target_pattern="echo",
                    effect=RuleEffect.ALLOW,
                )
        finally:
            await seed_conn.close()

        pool = StdioProcessPool()
        health_adapter = PoolHealthAdapter(pool)
        registry = UpstreamRegistry(pool_health_adapter=health_adapter)
        policy_engine = PolicyEngine()

        async def _on_startup(_app: Any) -> None:
            specs = [
                UpstreamSpec(
                    slug="echo",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(ECHO_STDIO_SCRIPT)],
                    session_mode="shared_pool",
                ),
                UpstreamSpec(
                    slug="remote",
                    transport="streamable_http",
                    url=f"{remote_url}/mcp",
                    session_mode="shared_pool",
                ),
            ]
            await registry.boot(specs)

        app = create_gateway_app(
            config=cfg,
            registry=registry,
            policy_engine=policy_engine,
            redactor=redactor,
            on_startup=_on_startup,
        )

        with _run_uvicorn_app(app) as gw_url:
            async with httpx.AsyncClient(base_url=gw_url) as http:
                hz = await http.get("/healthz")
                assert hz.status_code == 200
                rz = await http.get("/readyz")
                assert rz.status_code == 200
                assert rz.json()["status"] == "ok"

                # Missing / invalid token on /mcp and /p/{m}/{a}/mcp -> 401.
                unauth_mcp = await http.post(
                    "/mcp",
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                assert unauth_mcp.status_code == 401

                unauth_p = await http.post(
                    "/p/macbook-pro/claude-code/mcp",
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                assert unauth_p.status_code == 401

                invalid_hdr = "Bearer mfm_invalid_000000000000000000000000000000000"
                bad_p = await http.post(
                    "/p/macbook-pro/claude-code/mcp",
                    headers={"Authorization": invalid_hdr},
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                assert bad_p.status_code == 401

                # Principal slug mismatch on /p/{m}/{a}/mcp -> 403.
                mismatch_p = await http.post(
                    "/p/other-machine/claude-code/mcp",
                    headers={"Authorization": f"Bearer {raw_token}"},
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                assert mismatch_p.status_code == 403

            # 1) Streamable HTTP (/mcp): initialize, tools/list, allowed call, denied call.
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=raw_token)
            ) as mcp_client:
                tools = await mcp_client.list_tools()
                tool_names = sorted(t.name for t in tools)
                assert tool_names == ["echo__echo", "remote__echo"]

                # Allowed call with secret-looking arg + oversized arg for redaction/truncation.
                res = await mcp_client.call_tool(
                    "echo__echo",
                    {
                        "text": (
                            f"hello-{vault_secret}-and-{raw_token} "
                            + ("A" * (MAX_AUDIT_ARG_CHARS + 500))
                        ),
                    },
                )
                assert not res.is_error

                # Denied call rejected (also carries secret-looking key for redaction).
                with pytest.raises(ToolError):
                    await mcp_client.call_tool(
                        "echo__add",
                        {"a": 1, "b": 2, "api_key": "sk-inline-secret-key"},
                    )

            # 2) Per-principal route (/p/macbook-pro/claude-code/mcp) works on 200-path.
            async with Client(
                StreamableHttpTransport(
                    f"{gw_url}/p/macbook-pro/claude-code/mcp",
                    auth=raw_token,
                )
            ) as p_client:
                p_tools = await p_client.list_tools()
                assert sorted(t.name for t in p_tools) == ["echo__echo", "remote__echo"]
                p_res = await p_client.call_tool("remote__echo", {"text": "via-principal"})
                assert not p_res.is_error

            # 3) Legacy SSE endpoint (/sse + /messages/) connects, initializes, and calls tool.
            async with Client(
                SSETransport(f"{gw_url}/sse", auth=raw_token)
            ) as sse_client:
                sse_tools = await sse_client.list_tools()
                assert sorted(t.name for t in sse_tools) == ["echo__echo", "remote__echo"]
                sse_res = await sse_client.call_tool("echo__echo", {"text": "via-sse"})
                assert not sse_res.is_error

        # After gateway server exits, verify zero orphan echo_stdio.py processes remain.
        assert pool.stats().total_processes == 0
        assert _find_echo_stdio_pids_for_ppid(os.getpid()) == []

    # Verify audit_logs persisted both allowed and denied calls with redaction & no bearer token.
    verify_conn = await open_connection(cfg.db_path)
    try:
        audit_repo = AuditLogRepository(verify_conn)
        rows = await audit_repo.list_recent(limit=50)
        assert len(rows) >= 4

        statuses = {r.status for r in rows}
        assert AuditStatus.OK in statuses
        assert AuditStatus.DENIED in statuses

        denied_rows = [r for r in rows if r.status == AuditStatus.DENIED]
        assert any(
            r.server_slug == "echo" and r.tool_name == "add" and r.error_code == "ACCESS_DENIED"
            for r in denied_rows
        )

        echo_ok_rows = [
            r for r in rows
            if r.status == AuditStatus.OK and r.server_slug == "echo" and r.tool_name == "echo"
        ]
        assert echo_ok_rows
        for row in rows:
            assert row.token_prefix == token_prefix
            dumped = row.model_dump_json()
            assert raw_token not in dumped
            assert vault_secret not in dumped
            assert "sk-inline-secret-key" not in dumped

        oversized_row = next(
            (r for r in echo_ok_rows if r.redacted_args and "truncated" in r.redacted_args),
            None,
        )
        assert oversized_row is not None
        assert oversized_row.redacted_args is not None
        assert len(oversized_row.redacted_args) <= MAX_AUDIT_ARG_CHARS
        assert REDACTED in oversized_row.redacted_args
    finally:
        await verify_conn.close()


async def test_audit_write_failure_does_not_break_mcp_call() -> None:
    class _BrokenAuditRepo:
        async def append(self, **kwargs: Any) -> Any:
            raise RuntimeError("sqlite disk full")

        async def prune(self, *, cutoff_ts: str, max_rows: int) -> int:
            return 0

    mcp = FastMCP(
        "audit-resilience",
        middleware=[AuditMiddleware(_BrokenAuditRepo())],
    )

    @mcp.tool
    def echo(msg: str) -> str:
        return f"ok:{msg}"

    async with Client(mcp) as client:
        res = await client.call_tool("echo", {"msg": "still-works"})
        assert not res.is_error
        assert "ok:still-works" in str(res.content)


async def test_prune_audit_logs_retention_policy(tmp_path: Path) -> None:
    cfg = _make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    try:
        repo = AuditLogRepository(conn)
        now = datetime(2026, 12, 16, 12, 0, 0, tzinfo=UTC)
        old_ts = (
            (now - timedelta(days=31))
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
        recent_base = now - timedelta(minutes=10)

        # Insert 1 expired row (>30d) and 4 recent rows.
        await repo.append(
            mcp_method="tools/call",
            status=AuditStatus.OK,
            duration_ms=5,
            tool_name="old_tool",
            ts=old_ts,
        )
        for idx in range(4):
            ts = (
                (recent_base + timedelta(seconds=idx))
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )
            await repo.append(
                mcp_method="tools/call",
                status=AuditStatus.OK,
                duration_ms=5,
                tool_name=f"recent_{idx}",
                ts=ts,
            )

        deleted = await prune_audit_logs(repo, retention_days=30, max_rows=2, now=now)
        assert deleted == 3  # 1 expired + 2 excess over max_rows=2
        remaining = await repo.list_recent(limit=10)
        assert [r.tool_name for r in remaining] == ["recent_3", "recent_2"]
    finally:
        await conn.close()
