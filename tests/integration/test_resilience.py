"""Resilience, per-session isolation, circuit breaker, 404, and startup isolation."""

from __future__ import annotations

import asyncio
import os
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import SSETransport, StreamableHttpTransport
from mcp.shared.exceptions import MCPError

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.db.repositories import (
    CapabilityType,
    ReadinessStatus,
    RuleEffect,
    SessionMode,
    StartupMode,
    UpstreamHealthState,
    UpstreamTransport,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.http.health import GatewayHealthState
from mcp_for_mcp.supervisor.health import (
    DEFAULT_CRASH_THRESHOLD,
    BreakerState,
    HealthTracker,
    PoolHealthAdapter,
    UpstreamUnavailableError,
)
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.supervisor.reconnector import (
    BackoffPolicy,
    HttpSessionReconnector,
    UpstreamSupervisor,
)
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app
from tests.integration.conftest import (
    CHAOS_STDIO_SCRIPT,
    ECHO_STDIO_SCRIPT,
    STATEFUL_STDIO_SCRIPT,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    make_test_config,
    run_uvicorn_app,
    seed_gateway_entities,
    wait_for_zero_fixture_children,
)


async def test_per_session_isolation_across_two_concurrent_clients_zero_orphans(
    tmp_path: Path,
) -> None:
    """Two concurrent clients on a ``per_session`` stdio upstream get isolated processes & state."""
    cfg = make_test_config(tmp_path)
    rules = (SeededRuleSpec("stateful", CapabilityType.ALL, "*", RuleEffect.ALLOW),)
    _, tokens = await seed_gateway_entities(
        cfg,
        servers=[
            SeededServerSpec(
                slug="stateful",
                display_name="Stateful Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(STATEFUL_STDIO_SCRIPT),),
                session_mode=SessionMode.PER_SESSION,
            )
        ],
        machine_rules=rules,
        agents=[
            SeededAgentSpec(slug="client-a", display_name="Client A", rules=rules),
            SeededAgentSpec(slug="client-b", display_name="Client B", rules=rules),
        ],
    )

    pool = StdioProcessPool()
    health_adapter = PoolHealthAdapter(pool)
    registry = UpstreamRegistry(pool_health_adapter=health_adapter)
    policy_engine = PolicyEngine()

    async def _on_startup(_app: Any) -> None:
        await registry.boot(
            [
                UpstreamSpec(
                    slug="stateful",
                    transport="stdio",
                    command=sys.executable,
                    args=(str(STATEFUL_STDIO_SCRIPT),),
                    session_mode="per_session",
                )
            ]
        )

    app = create_gateway_app(
        config=cfg,
        registry=registry,
        policy_engine=policy_engine,
        on_startup=_on_startup,
    )

    with run_uvicorn_app(app) as gw_url:
        async with (
            Client(
                SSETransport(
                    f"{gw_url}/sse", auth=tokens["client-a"].raw_token
                )
            ) as client_a,
            Client(
                SSETransport(
                    f"{gw_url}/sse", auth=tokens["client-b"].raw_token
                )
            ) as client_b,
        ):
            pid_a = int((await client_a.call_tool("stateful__get_pid", {})).data)
            pid_b = int((await client_b.call_tool("stateful__get_pid", {})).data)
            assert pid_a != pid_b

            tok_a = str((await client_a.call_tool("stateful__get_instance_token", {})).data)
            tok_b = str((await client_b.call_tool("stateful__get_instance_token", {})).data)
            assert tok_a != tok_b

            # Increment client_a twice -> 1, 2; client_b once -> 1 (completely isolated).
            assert int((await client_a.call_tool("stateful__counter", {"increment": 1})).data) == 1
            assert int((await client_a.call_tool("stateful__counter", {"increment": 1})).data) == 2
            assert int((await client_b.call_tool("stateful__counter", {"increment": 1})).data) == 1

    assert pool.stats().total_processes == 0
    assert wait_for_zero_fixture_children(os.getpid()) == []


async def test_chaos_crash_on_call_backoff_restart_and_circuit_breaker() -> None:
    """Crash-on-call triggers backoff; repeated crashes open breaker; manual reset restores."""
    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    chaos_spec = UpstreamSpec(
        slug="chaos",
        transport="stdio",
        command=sys.executable,
        args=(str(CHAOS_STDIO_SCRIPT),),
        session_mode="shared_pool",
    )
    _, tracker = adapter.register_server(chaos_spec)
    supervisor = UpstreamSupervisor(
        backoff=BackoffPolicy(initial_s=0.05, multiplier=2.0, cap_s=0.2),
        call_timeout_s=10.0,
    )

    async def _boot_or_restart() -> None:
        async with pool.acquire_shared("chaos") as proxy_client, proxy_client:
            pong = await proxy_client.call_tool("ping", {})
            assert "pong" in str(pong)

    async def _ping() -> bool:
        async with pool.acquire_shared("chaos") as proxy_client, proxy_client:
            return await proxy_client.ping()

    supervisor.register(
        tracker,
        boot_fn=_boot_or_restart,
        ping_fn=_ping,
        restart_fn=_boot_or_restart,
    )

    try:
        states = await supervisor.boot_all()
        assert states["chaos"] == UpstreamHealthState.HEALTHY

        # 1. Single crash-on-call -> supervisor restarts with backoff and recovers.
        async with pool.acquire_shared("chaos") as proxy_client, proxy_client:
            with pytest.raises((MCPError, RuntimeError, OSError, BaseExceptionGroup)):
                await proxy_client.call_tool("crash_on_call", {"exit_code": 1})
        await pool.close_server("chaos")
        adapter.register_server(chaos_spec)

        tracker.record_crash("crash_on_call")
        assert tracker.state == UpstreamHealthState.RESTARTING

        final_state = await supervisor.restart_with_backoff("chaos")
        assert final_state == UpstreamHealthState.HEALTHY
        assert tracker.breaker.state == BreakerState.CLOSED

        # 2. Repeated crashes hit threshold (5 in 60s) -> breaker opens -> FAILED.
        for idx in range(DEFAULT_CRASH_THRESHOLD):
            with suppress(Exception):
                async with pool.acquire_shared("chaos") as proxy_client, proxy_client:
                    await proxy_client.call_tool("crash_on_call", {"exit_code": 1})
            await pool.close_server("chaos")
            adapter.register_server(chaos_spec)
            tracker.record_crash(f"repeated_crash_{idx}")

        assert tracker.state == UpstreamHealthState.FAILED
        assert tracker.breaker.state == BreakerState.OPEN
        with pytest.raises(UpstreamUnavailableError):
            async with adapter.acquire_shared("chaos"):
                pass

        # 3. Manual reset_and_restart transitions HALF_OPEN -> HEALTHY and restores calls.
        restored_state = await supervisor.reset_and_restart("chaos")
        assert restored_state == UpstreamHealthState.HEALTHY
        assert tracker.breaker.state == BreakerState.CLOSED

        async with pool.acquire_shared("chaos") as proxy_client, proxy_client:
            pong = await proxy_client.call_tool("ping", {})
            assert "pong" in str(pong)
    finally:
        await pool.close_all()
        assert wait_for_zero_fixture_children(os.getpid()) == []


async def test_streamable_http_404_session_drop_no_retry_and_next_call_recovery() -> None:
    """HTTP 404 during tools/call fails once without retry; next call reconnects and succeeds."""
    with run_uvicorn_app(build_remote_http_app()) as remote_url:
        spec = UpstreamSpec(
            slug="remote",
            transport="streamable_http",
            url=f"{remote_url}/mcp",
            accept_encoding_identity=True,
        )
        tracker = HealthTracker(
            server_slug="remote",
            enabled=True,
            startup_mode="eager",
        )
        reconnector = HttpSessionReconnector(spec, tracker)

        try:
            # First call establishes session (connect_count == 1).
            res1 = await reconnector.call_tool("echo", {"text": "before-drop"})
            assert "before-drop" in str(res1)
            assert reconnector.connect_count == 1
            assert reconnector.session_dead is False

            # Arm 404 session expiration on the remote_http fixture.
            arm_res = await reconnector.call_tool("arm_session_drop", {})
            assert "armed:" in str(arm_res)

            # Next mutating-style call hits 404 -> fails immediately WITHOUT retrying.
            with pytest.raises((MCPError, httpx.HTTPStatusError, RuntimeError, BaseExceptionGroup)):
                await reconnector.call_tool("echo", {"text": "dropped-call"})
            assert reconnector.connect_count == 1
            assert reconnector.session_dead is True

            # Subsequent call transparently opens a fresh session (connect_count == 2) & succeeds.
            res2 = await reconnector.call_tool("echo", {"text": "after-reconnect"})
            assert "after-reconnect" in str(res2)
            assert reconnector.connect_count == 2
            assert reconnector.session_dead is False
            assert tracker.state == UpstreamHealthState.HEALTHY
        finally:
            await reconnector.close()


async def test_startup_isolation_crash_on_boot_does_not_block_echo_upstream(
    tmp_path: Path,
) -> None:
    """A crash-on-boot upstream never blocks sibling healthy upstreams or gateway readiness."""
    cfg = make_test_config(tmp_path)
    rules = (
        SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        SeededRuleSpec("chaos", CapabilityType.ALL, "*", RuleEffect.ALLOW),
    )
    _, tokens = await seed_gateway_entities(
        cfg,
        servers=[
            SeededServerSpec(
                slug="chaos",
                display_name="Chaos Crash Boot",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(CHAOS_STDIO_SCRIPT), "--crash-on-boot"),
                startup_mode=StartupMode.EAGER,
            ),
            SeededServerSpec(
                slug="echo",
                display_name="Echo Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(ECHO_STDIO_SCRIPT),),
                startup_mode=StartupMode.EAGER,
            ),
        ],
        machine_rules=rules,
        agents=[
            SeededAgentSpec(
                slug="isolation-agent",
                display_name="Isolation Agent",
                rules=rules,
            )
        ],
    )

    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    registry = UpstreamRegistry(pool_health_adapter=adapter)
    policy_engine = PolicyEngine()
    supervisor = UpstreamSupervisor(call_timeout_s=5.0)
    health_state = GatewayHealthState(initializing=True)

    async def _on_startup(_app: Any) -> None:
        chaos_spec = UpstreamSpec(
            slug="chaos",
            transport="stdio",
            command=sys.executable,
            args=(str(CHAOS_STDIO_SCRIPT), "--crash-on-boot"),
        )
        echo_spec = UpstreamSpec(
            slug="echo",
            transport="stdio",
            command=sys.executable,
            args=(str(ECHO_STDIO_SCRIPT),),
        )

        # Boot both via UpstreamSupervisor for isolated health tracking + Registry for serving.
        _, chaos_tracker = adapter.register_server(chaos_spec)
        _, echo_tracker = adapter.register_server(echo_spec)

        async def _boot_chaos() -> None:
            async with pool.acquire_shared("chaos") as pc, pc:
                await pc.ping()

        async def _boot_echo() -> None:
            async with pool.acquire_shared("echo") as pc, pc:
                await pc.ping()

        supervisor.register(chaos_tracker, boot_fn=_boot_chaos)
        supervisor.register(echo_tracker, boot_fn=_boot_echo)
        boot_states = await supervisor.boot_all()
        assert boot_states["chaos"] != UpstreamHealthState.HEALTHY
        assert boot_states["echo"] == UpstreamHealthState.HEALTHY

        health_state.snapshots_provider = lambda: [
            {
                "enabled": True,
                "startup_mode": "eager",
                "state": boot_states["chaos"],
            },
            {
                "enabled": True,
                "startup_mode": "eager",
                "state": boot_states["echo"],
            },
        ]

        # Registry boot also isolates chaos catalog sync failure so echo still registers.
        await registry.boot([chaos_spec, echo_spec])
        health_state.initializing = False

    async def _on_shutdown(_app: Any) -> None:
        await pool.close_all()

    app = create_gateway_app(
        config=cfg,
        registry=registry,
        policy_engine=policy_engine,
        health_state=health_state,
        on_startup=_on_startup,
        on_shutdown=_on_shutdown,
    )

    with run_uvicorn_app(app) as gw_url:
        async with httpx.AsyncClient(base_url=gw_url) as http:
            rz = await http.get("/readyz")
            assert rz.status_code == 200
            assert rz.json()["status"] == ReadinessStatus.DEGRADED.value

        async with Client(
            StreamableHttpTransport(
                f"{gw_url}/mcp", auth=tokens["isolation-agent"].raw_token
            )
        ) as client:
            tools = {t.name for t in await client.list_tools()}
            assert "echo__echo" in tools
            res = await client.call_tool("echo__echo", {"text": "echo-still-works"})
            assert not res.is_error
            assert "echo-still-works" in str(res.content)

    assert pool.stats().total_processes == 0
    assert wait_for_zero_fixture_children(os.getpid()) == []


@pytest.mark.parametrize("mode", ["legacy", "2026-07-28"])
async def test_each_app_keeps_its_own_server_state_with_and_without_sessions(
    tmp_path: Path, mode: str
) -> None:
    """Protocol 2026-07-28 has no sessions, but a server must still remember one app's calls."""
    cfg = make_test_config(tmp_path)
    rules = (SeededRuleSpec("stateful", CapabilityType.ALL, "*", RuleEffect.ALLOW),)
    _, tokens = await seed_gateway_entities(
        cfg,
        servers=[
            SeededServerSpec(
                slug="stateful",
                display_name="Stateful Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(STATEFUL_STDIO_SCRIPT),),
                session_mode=SessionMode.PER_SESSION,
            )
        ],
        machine_rules=rules,
        agents=[
            SeededAgentSpec(slug="client-a", display_name="Client A", rules=rules),
            SeededAgentSpec(slug="client-b", display_name="Client B", rules=rules),
        ],
    )
    pool = StdioProcessPool()
    registry = UpstreamRegistry(pool_health_adapter=PoolHealthAdapter(pool))

    async def _on_startup(_app: Any) -> None:
        await registry.boot(
            [
                UpstreamSpec(
                    slug="stateful",
                    transport="stdio",
                    command=sys.executable,
                    args=(str(STATEFUL_STDIO_SCRIPT),),
                    session_mode="per_session",
                )
            ]
        )

    app = create_gateway_app(
        config=cfg, registry=registry, policy_engine=PolicyEngine(), on_startup=_on_startup
    )

    def _client(gw_url: str, agent: str) -> Client[Any]:
        transport = StreamableHttpTransport(f"{gw_url}/mcp", auth=tokens[agent].raw_token)
        return Client(transport, mode=mode)  # type: ignore[arg-type]

    async def _count(client: Client[Any]) -> int:
        return int((await client.call_tool("stateful__counter", {})).data)

    with run_uvicorn_app(app) as gw_url:
        async with _client(gw_url, "client-a") as a, _client(gw_url, "client-b") as b:
            await a.list_tools()
            assert await _count(a) == 1
            assert await _count(b) == 1
            assert sorted(await asyncio.gather(*(_count(a) for _ in range(5)))) == [2, 3, 4, 5, 6]
            assert await _count(b) == 2
            assert pool.stats().per_server_counts["stateful"] == 2
