"""Unit and integration-style tests for `mcp_for_mcp.engine.registry` and `discovery`."""

from __future__ import annotations

import asyncio
import json
import socket
import sys
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
import uvicorn
from fastmcp import Client, FastMCP
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError
from fastmcp.server.providers.base import Provider
from fastmcp.server.providers.fastmcp_provider import FastMCPProvider
from fastmcp.tools.base import Tool

from mcp_for_mcp.auth.models import Principal
from mcp_for_mcp.auth.policy import PolicyEngine, build_policy_snapshot
from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.db import (
    AccessRule,
    Agent,
    CapabilityType,
    CatalogRepository,
    ClientToken,
    DiscoveryMode,
    Machine,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    ToolNameAliasRepository,
    UpstreamServer,
    UpstreamServerRepository,
    UpstreamTransport,
    get_connection,
    run_migrations,
    utc_now_iso,
)
from mcp_for_mcp.engine import (
    BroadcastEraReport,
    DiscoveryMiddleware,
    DrainableProvider,
    GatewayAuthMiddleware,
    GatewayNamespaceTransform,
    PolicyTokenVerifier,
    ToolNameAliasTable,
    UpstreamRegistry,
    UpstreamSpec,
)
from mcp_for_mcp.engine import registry as registry_mod
from mcp_for_mcp.supervisor.health import PoolHealthAdapter, UpstreamHealthState
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _run_uvicorn_app(app: object) -> Generator[str, None, None]:
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn test server")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


def _make_inmemory_upstream(
    name: str, *, include_long_tool: bool = False, fail_on_tools: bool = False
) -> FastMCP:
    srv = FastMCP(name)

    if fail_on_tools:
        # Provider that fails on list_tools; handled by custom Provider below.
        return srv

    @srv.tool
    def ping() -> str:
        """Ping the upstream server."""
        return f"pong:{name}"

    if include_long_tool:
        long_name = "very_long_tool_name_that_definitely_exceeds_sixty_four_characters_limit"

        @srv.tool(name=long_name)
        def long_tool(val: str = "ok") -> str:
            """A tool whose namespaced name exceeds 64 characters."""
            return f"long:{val}"

    return srv


class _PartialFailProvider(Provider):
    """Provider whose ``list_tools`` raises while ``list_prompts`` succeeds."""

    async def _list_tools(self) -> list[Any]:
        raise RuntimeError("simulated list_tools failure")


def _inmemory_provider_factory(
    servers: dict[str, FastMCP],
) -> Any:
    def _build(spec: UpstreamSpec, alias_table: ToolNameAliasTable) -> Provider:
        target = servers[spec.slug]
        return FastMCPProvider(target).wrap_transform(
            GatewayNamespaceTransform(spec.slug, alias_table=alias_table)
        )

    return _build


# ---------------------------------------------------------------------------
# 1. Boot with 2 fixture upstreams + runtime add/remove + list_changed
# ---------------------------------------------------------------------------


async def test_registry_boot_two_fixtures_runtime_add_remove_and_list_changed() -> None:
    remote_app = build_remote_http_app()
    with _run_uvicorn_app(remote_app) as remote_url:
        pool = StdioProcessPool()
        health_adapter = PoolHealthAdapter(pool)
        registry = UpstreamRegistry(pool_health_adapter=health_adapter)
        aggregate_id = id(registry.aggregate)

        mcp = FastMCP("gateway-test", providers=[registry.aggregate])
        mcp.add_middleware(registry.build_middleware())
        registry.attach_mcp_server(mcp)

        events: list[BroadcastEraReport] = []
        registry.add_broadcast_listener(events.append)

        class _FakeHandshakeSession:
            def __init__(self) -> None:
                self.calls = 0

            async def send_tool_list_changed(self) -> None:
                self.calls += 1

        fake_session = _FakeHandshakeSession()
        registry.register_session(fake_session)

        echo_spec = UpstreamSpec(
            slug="echo",
            transport="stdio",
            command=sys.executable,
            args=[str(ECHO_STDIO_SCRIPT)],
            keep_alive=False,
        )
        remote_spec = UpstreamSpec(
            slug="remote",
            transport="streamable_http",
            url=f"{remote_url}/mcp",
        )

        try:
            results = await registry.boot([echo_spec, remote_spec])
            assert len(results) == 2
            assert all(r.ok for r in results)
            assert registry.list_upstreams() == ["echo", "remote"]
            assert health_adapter.get_tracker("echo").state == UpstreamHealthState.HEALTHY

            # Verify namespaced tools from both stdio echo + http remote fixtures
            gateway_app = mcp.http_app(transport="streamable-http", path="/mcp")
            with _run_uvicorn_app(gateway_app) as gw_url:
                async with (
                    Client(StreamableHttpTransport(f"{gw_url}/mcp")) as client,
                    client.listen(tools_list_changed=True) as sub,
                ):
                    tools = await client.list_tools()
                    names = {t.name for t in tools}
                    assert {"echo__add", "echo__echo", "remote__echo", "remote__add"} <= names

                    # Runtime add third upstream without recreating AggregateProvider
                    third_srv = _make_inmemory_upstream("third")
                    registry._provider_factory = (
                        lambda spec, at: FastMCPProvider(third_srv).wrap_transform(
                            GatewayNamespaceTransform(spec.slug, alias_table=at)
                        )
                    )
                    gen_before_add = registry.generation
                    await registry.add_upstream(
                        UpstreamSpec(
                            slug="third",
                            transport="streamable_http",
                            url="http://127.0.0.1:9/unused",
                        )
                    )
                    assert id(registry.aggregate) == aggregate_id
                    assert id(mcp.providers[1]) == aggregate_id
                    assert registry.generation > gen_before_add
                    assert "third" in registry.list_upstreams()

                    ev_add = await asyncio.wait_for(sub.__anext__(), timeout=3.0)
                    assert ev_add is not None
                    assert fake_session.calls >= 1
                    assert any(
                        e.reason == "upstream_added:third"
                        and e.subscriptions_listen_notified
                        and e.handshake_sessions_notified >= 1
                        for e in events
                    )

                    tools_after_add = {t.name for t in await client.list_tools()}
                    assert "third__ping" in tools_after_add

                    # Runtime remove upstream -> disappears and generation increments
                    gen_before_remove = registry.generation
                    removed = await registry.remove_upstream("third", wait_for_drain=True)
                    assert removed is True
                    assert registry.generation > gen_before_remove
                    assert "third" not in registry.list_upstreams()
                    assert id(registry.aggregate) == aggregate_id

                    ev_remove = await asyncio.wait_for(sub.__anext__(), timeout=3.0)
                    assert ev_remove is not None
                    tools_after_remove = {t.name for t in await client.list_tools()}
                    assert "third__ping" not in tools_after_remove
        finally:
            await registry.close()


# ---------------------------------------------------------------------------
# 2. Stale-generation race prevention
# ---------------------------------------------------------------------------


async def test_stale_generation_race_cannot_resurrect_removed_server() -> None:
    started = asyncio.Event()
    proceed = asyncio.Event()
    torn_down: list[str] = []

    async def slow_factory(spec: UpstreamSpec, alias_table: ToolNameAliasTable) -> Provider:
        started.set()
        await proceed.wait()
        srv = _make_inmemory_upstream(spec.slug)
        return FastMCPProvider(srv).wrap_transform(
            GatewayNamespaceTransform(spec.slug, alias_table=alias_table)
        )

    def record_teardown(slug: str, _provider: Provider) -> None:
        torn_down.append(slug)

    registry = UpstreamRegistry(
        provider_factory=slow_factory,
        teardown_fn=record_teardown,
    )
    spec = UpstreamSpec(
        slug="racy",
        transport="streamable_http",
        url="http://127.0.0.1:9999/mcp",
    )

    add_task = asyncio.create_task(
        registry.add_upstream(spec, sync_catalog=False, broadcast=False)
    )
    await asyncio.wait_for(started.wait(), timeout=2.0)

    # Remove while add is still mid-startup -> generation advances.
    await registry.remove_upstream("racy", broadcast=False)
    gen_after_remove = registry.generation

    # Now let the slow startup complete.
    proceed.set()
    await add_task

    assert "racy" not in registry.list_upstreams()
    assert registry.aggregate.get_upstream("racy") is None
    assert registry.slug_generation("racy") == gen_after_remove
    assert torn_down == ["racy"]
    await registry.close()


# ---------------------------------------------------------------------------
# 3. Graceful drain with deterministic fake clock & sleep
# ---------------------------------------------------------------------------


async def test_graceful_drain_waits_for_inflight_call_and_respects_timeout() -> None:
    fake_now = 0.0
    sleep_calls: list[float] = []
    torn_down: list[str] = []

    def fake_clock() -> float:
        return fake_now

    async def fake_sleep(dt: float) -> None:
        nonlocal fake_now
        sleep_calls.append(dt)
        fake_now += dt
        await asyncio.sleep(0)

    servers = {"svc": _make_inmemory_upstream("svc")}
    registry = UpstreamRegistry(
        provider_factory=_inmemory_provider_factory(servers),
        teardown_fn=lambda slug, _p: torn_down.append(slug),
        drain_timeout_s=10.0,
        drain_poll_interval_s=1.0,
        clock=fake_clock,
        sleep=fake_sleep,
    )
    await registry.add_upstream(
        UpstreamSpec(slug="svc", transport="streamable_http", url="http://127.0.0.1:1/mcp"),
        sync_catalog=False,
        broadcast=False,
    )
    provider = registry.aggregate.get_upstream("svc")
    assert isinstance(provider, DrainableProvider)

    # Case A: in-flight call finishes after 2 ticks -> teardown waits until it finishes
    provider.begin_call()
    remove_task = asyncio.create_task(
        registry.remove_upstream("svc", broadcast=False, wait_for_drain=True)
    )
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert torn_down == []
    assert provider.in_flight == 1

    provider.end_call()
    await asyncio.wait_for(remove_task, timeout=2.0)
    assert torn_down == ["svc"]
    assert len(sleep_calls) >= 1

    # Case B: stuck in-flight call exceeds 10s drain_timeout_s -> teardown still runs
    torn_down.clear()
    sleep_calls.clear()
    fake_now = 100.0
    await registry.add_upstream(
        UpstreamSpec(slug="svc", transport="streamable_http", url="http://127.0.0.1:1/mcp"),
        sync_catalog=False,
        broadcast=False,
    )
    provider2 = registry.aggregate.get_upstream("svc")
    assert isinstance(provider2, DrainableProvider)
    provider2.begin_call()

    removed = await registry.remove_upstream("svc", broadcast=False, wait_for_drain=True)
    assert removed is True
    assert torn_down == ["svc"]
    assert fake_now >= 110.0
    assert sum(sleep_calls) >= 10.0
    await registry.close()


class _SlowProvider(Provider):
    """Upstream that answers list requests only once ``ready`` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.ready = asyncio.Event()

    async def _list_tools(self) -> Any:
        await self.ready.wait()
        return [Tool.from_function(lambda: "late", name="slow__late")]


async def test_slow_upstream_does_not_hold_up_the_others(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(registry_mod, "LIST_WAIT_S", 0.1)
    slow, fast = _SlowProvider(), FastMCPProvider(_make_inmemory_upstream("fast"))
    providers: dict[str, Provider] = {"slow": slow, "fast": fast}
    registry = UpstreamRegistry(provider_factory=lambda spec, _aliases: providers[spec.slug])
    reports: list[BroadcastEraReport] = []
    registry.add_broadcast_listener(reports.append)
    await registry.boot(
        [
            UpstreamSpec(slug=slug, transport="streamable_http", url="http://127.0.0.1:1/mcp")
            for slug in providers
        ],
        sync_catalog=False,
    )

    async def tool_names() -> set[str]:
        tools = await asyncio.wait_for(registry.aggregate.list_tools(), timeout=2.0)
        return {tool.name for tool in tools}

    fast_names = {tool.name for tool in await fast.list_tools()}
    assert fast_names
    assert await tool_names() == fast_names
    assert reports == []

    # Once the slow one has answered, apps are told once and see its tools.
    slow.ready.set()
    async with asyncio.timeout(2.0):
        while not reports:
            await asyncio.sleep(0.01)
    assert await tool_names() == fast_names | {"slow__late"}
    assert [report.reason for report in reports] == ["upstream_ready:slow"]

    # When it is slow again, apps keep seeing the tools it had, without another notice.
    slow.ready.clear()
    assert await tool_names() == fast_names | {"slow__late"}
    assert len(reports) == 1

    # The request that is still waiting must not hold up a shutdown.
    await asyncio.wait_for(registry.close(), timeout=2.0)


async def test_catalog_sync_gives_up_on_a_server_that_never_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry_mod, "LOAD_TIMEOUT_S", 0.1)
    registry = UpstreamRegistry(provider_factory=lambda _spec, _aliases: _SlowProvider())
    spec = UpstreamSpec(slug="slow", transport="streamable_http", url="http://127.0.0.1:1/mcp")
    await registry.add_upstream(spec, sync_catalog=False)
    result = await asyncio.wait_for(registry.sync_server_catalog("slow"), timeout=2.0)
    assert not result.ok
    assert result.errors[0].startswith("tools: no answer within")
    await registry.close()


# ---------------------------------------------------------------------------
# 4. SQLite catalog persistence + >64-char alias + partial failure isolation
# ---------------------------------------------------------------------------


async def test_catalog_persistence_with_long_alias_and_partial_failure(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "state.db"
    await run_migrations(db_path)

    async with get_connection(db_path) as conn:
        server_repo = UpstreamServerRepository(conn)
        catalog_repo = CatalogRepository(conn)
        alias_repo = ToolNameAliasRepository(conn)

        echo_db = await server_repo.create(
            slug="echo",
            display_name="Echo",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
        )
        long_db = await server_repo.create(
            slug="long-srv",
            display_name="Long",
            transport=UpstreamTransport.STREAMABLE_HTTP,
            url="http://127.0.0.1:9999/mcp",
        )
        broken_db = await server_repo.create(
            slug="broken",
            display_name="Broken",
            transport=UpstreamTransport.STREAMABLE_HTTP,
            url="http://127.0.0.1:9998/mcp",
        )

        long_srv = _make_inmemory_upstream("long-srv", include_long_tool=True)

        def factory(spec: UpstreamSpec, alias_table: ToolNameAliasTable) -> Provider:
            if spec.slug == "echo":
                from mcp_for_mcp.engine import build_upstream_provider

                return build_upstream_provider(spec, alias_table=alias_table)
            if spec.slug == "long-srv":
                return FastMCPProvider(long_srv).wrap_transform(
                    GatewayNamespaceTransform(spec.slug, alias_table=alias_table)
                )
            return _PartialFailProvider()

        registry = UpstreamRegistry(
            provider_factory=factory,
            catalog_repo=catalog_repo,
            alias_repo=alias_repo,
        )

        try:
            await registry.add_upstream(
                UpstreamSpec(
                    slug="echo",
                    transport="stdio",
                    command=sys.executable,
                    args=(str(ECHO_STDIO_SCRIPT),),
                    keep_alive=False,
                ),
                server_id=echo_db.id,
                sync_catalog=False,
                broadcast=False,
            )
            await registry.add_upstream(
                UpstreamSpec(
                    slug="long-srv",
                    transport="streamable_http",
                    url="http://127.0.0.1:9999/mcp",
                ),
                server_id=long_db.id,
                sync_catalog=False,
                broadcast=False,
            )
            await registry.add_upstream(
                UpstreamSpec(
                    slug="broken",
                    transport="streamable_http",
                    url="http://127.0.0.1:9998/mcp",
                ),
                server_id=broken_db.id,
                sync_catalog=False,
                broadcast=False,
            )

            sync_results = await registry.sync_all_catalogs()
            by_slug = {r.slug: r for r in sync_results}

            assert by_slug["echo"].ok
            assert by_slug["echo"].tools_count == 3
            assert by_slug["echo"].resources_count == 2
            assert by_slug["echo"].prompts_count == 1

            assert by_slug["long-srv"].ok
            assert by_slug["long-srv"].aliased_tools_count == 1

            # Partial failure on broken does not fail echo or long-srv
            assert not by_slug["broken"].ok
            assert any("tools:" in err for err in by_slug["broken"].errors)

            # Verify SQLite catalog + alias rows
            echo_tools = await catalog_repo.list_tools(server_id=echo_db.id)
            assert {t.exposed_name for t in echo_tools} == {
                "echo__add",
                "echo__echo",
                "echo__fail_tool",
            }
            echo_resources = await catalog_repo.list_resources(server_id=echo_db.id)
            assert {r.exposed_uri for r in echo_resources} == {
                "echo://echo/info",
                "echo://echo/items/{item_id}",
            }
            echo_prompts = await catalog_repo.list_prompts(server_id=echo_db.id)
            assert [p.exposed_name for p in echo_prompts] == ["echo__greet_prompt"]

            aliases = await alias_repo.list_for_server(long_db.id)
            assert len(aliases) == 1
            alias = aliases[0]
            assert len(alias.exposed_name) <= 64
            assert alias.original_name == (
                "very_long_tool_name_that_definitely_exceeds_sixty_four_characters_limit"
            )
            assert alias.full_namespaced_name == f"long-srv__{alias.original_name}"
        finally:
            await registry.close()


# ---------------------------------------------------------------------------
# 5. Per-agent lazy_bm25 discovery strictly AFTER GatewayAuthMiddleware
# ---------------------------------------------------------------------------


async def test_lazy_bm25_discovery_post_policy_and_direct_mode_unaffected() -> None:
    now = utc_now_iso()
    srv_echo = UpstreamServer(
        id="srv-echo",
        slug="echo",
        display_name="Echo",
        transport=UpstreamTransport.STDIO,
        command=sys.executable,
        args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
        session_mode=SessionMode.SHARED_POOL,
        created_at=now,
        updated_at=now,
    )
    machine = Machine(
        id="m1",
        slug="workstation",
        display_name="Workstation",
        enabled=True,
        created_at=now,
        updated_at=now,
    )
    lazy_agent = Agent(
        id="a-lazy",
        machine_id="m1",
        slug="lazy-agent",
        display_name="Lazy Agent",
        discovery_mode=DiscoveryMode.LAZY_BM25,
        enabled=True,
        created_at=now,
        updated_at=now,
    )
    direct_agent = Agent(
        id="a-direct",
        machine_id="m1",
        slug="direct-agent",
        display_name="Direct Agent",
        discovery_mode=DiscoveryMode.DIRECT,
        enabled=True,
        created_at=now,
        updated_at=now,
    )

    lazy_raw, lazy_prefix, lazy_hash = generate_client_token()
    direct_raw, direct_prefix, direct_hash = generate_client_token()

    tokens = [
        ClientToken(
            id="t-lazy",
            machine_id="m1",
            agent_id="a-lazy",
            token_prefix=lazy_prefix,
            token_hash=lazy_hash,
            created_at=now,
        ),
        ClientToken(
            id="t-direct",
            machine_id="m1",
            agent_id="a-direct",
            token_prefix=direct_prefix,
            token_hash=direct_hash,
            created_at=now,
        ),
    ]

    # Machine allows all tools on echo; lazy_agent allows only add & echo (fail_tool denied).
    rules = [
        AccessRule(
            id="r-m1",
            scope_type=RuleScopeType.MACHINE,
            scope_id="m1",
            server_id="srv-echo",
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
            created_at=now,
        ),
        AccessRule(
            id="r-lazy-add",
            scope_type=RuleScopeType.AGENT,
            scope_id="a-lazy",
            server_id="srv-echo",
            capability_type=CapabilityType.TOOL,
            target_pattern="add",
            effect=RuleEffect.ALLOW,
            created_at=now,
        ),
        AccessRule(
            id="r-lazy-echo",
            scope_type=RuleScopeType.AGENT,
            scope_id="a-lazy",
            server_id="srv-echo",
            capability_type=CapabilityType.TOOL,
            target_pattern="echo",
            effect=RuleEffect.ALLOW,
            created_at=now,
        ),
        AccessRule(
            id="r-lazy-deny",
            scope_type=RuleScopeType.AGENT,
            scope_id="a-lazy",
            server_id="srv-echo",
            capability_type=CapabilityType.TOOL,
            target_pattern="fail_tool",
            effect=RuleEffect.DENY,
            created_at=now,
        ),
        AccessRule(
            id="r-direct-all",
            scope_type=RuleScopeType.AGENT,
            scope_id="a-direct",
            server_id="srv-echo",
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
            created_at=now,
        ),
    ]

    snapshot = build_policy_snapshot(
        version=1,
        servers=[srv_echo],
        machines=[machine],
        agents=[lazy_agent, direct_agent],
        tokens=tokens,
        rules=rules,
    )
    policy_engine = PolicyEngine(snapshot)

    registry = UpstreamRegistry()
    mcp = FastMCP(
        "gateway-discovery-test",
        providers=[registry.aggregate],
        auth=PolicyTokenVerifier(policy_engine),
        middleware=[
            registry.build_middleware(),
            DiscoveryMiddleware(policy_engine),
            GatewayAuthMiddleware(policy_engine, alias_table=registry.alias_table),
        ],
    )
    registry.attach_mcp_server(mcp)

    try:
        await registry.add_upstream(
            UpstreamSpec(
                slug="echo",
                transport="stdio",
                command=sys.executable,
                args=(str(ECHO_STDIO_SCRIPT),),
                keep_alive=False,
            ),
            server_id="srv-echo",
            sync_catalog=False,
            broadcast=False,
        )

        gateway_app = mcp.http_app(transport="streamable-http", path="/mcp")
        with _run_uvicorn_app(gateway_app) as gw_url:
            # 1. Lazy BM25 agent
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=lazy_raw)
            ) as lazy_client:
                listed = await lazy_client.list_tools()
                assert {t.name for t in listed} == {"search_tools", "call_tool"}

                # Search for allowed tool 'add' -> found
                search_ok = await lazy_client.call_tool(
                    "search_tools", {"query": "add integers"}
                )
                search_ok_text = str(search_ok.content)
                assert "echo__add" in search_ok_text
                assert "echo__fail_tool" not in search_ok_text

                # Search specifically for denied tool 'fail_tool' -> absent!
                search_denied = await lazy_client.call_tool(
                    "search_tools", {"query": "fail_tool intentional failure"}
                )
                assert "echo__fail_tool" not in str(search_denied.content)

                # Call allowed tool via call_tool proxy -> succeeds
                call_ok = await lazy_client.call_tool(
                    "call_tool", {"name": "echo__add", "arguments": {"a": 4, "b": 5}}
                )
                assert "9" in str(call_ok.content)

                # Call denied tool via call_tool proxy -> denied/not found
                with pytest.raises(ToolError):
                    await lazy_client.call_tool(
                        "call_tool",
                        {"name": "echo__fail_tool", "arguments": {"message": "nope"}},
                    )

                # Direct call to denied tool -> denied by GatewayAuthMiddleware
                with pytest.raises(ToolError):
                    await lazy_client.call_tool(
                        "echo__fail_tool", {"message": "bypass"}
                    )

            # 2. Direct mode agent is unaffected
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=direct_raw)
            ) as direct_client:
                direct_listed = {t.name for t in await direct_client.list_tools()}
                assert direct_listed == {"echo__add", "echo__echo", "echo__fail_tool"}
                assert "search_tools" not in direct_listed
                assert "call_tool" not in direct_listed

                with pytest.raises(ToolError):
                    await direct_client.call_tool("search_tools", {"query": "add"})

        # 3. Policy reload triggers broadcast hook
        policy_events: list[BroadcastEraReport] = []
        registry.add_broadcast_listener(policy_events.append)
        report = await registry.notify_policy_changed()
        assert report.reason == "policy_changed"
        assert report.subscriptions_listen_notified is True
        assert any(e.reason == "policy_changed" for e in policy_events)
    finally:
        await registry.close()


# Sanity check on Principal import
assert Principal is not None


# ---------------------------------------------------------------------------
# 6. Pool wiring and lifecycle hardening regressions
# ---------------------------------------------------------------------------


async def test_registry_pool_wiring_routes_stdio_calls_and_closes_on_remove() -> None:
    from mcp_for_mcp.supervisor.health import PoolHealthAdapter
    from mcp_for_mcp.supervisor.pool import StdioProcessPool

    pool = StdioProcessPool()
    health_adapter = PoolHealthAdapter(pool)
    registry = UpstreamRegistry(pool_health_adapter=health_adapter)

    spec = UpstreamSpec(
        slug="echo",
        transport="stdio",
        command=sys.executable,
        args=(str(ECHO_STDIO_SCRIPT),),
        session_mode="shared_pool",
    )
    try:
        await registry.boot([spec])
        # Pool must now hold 1 active shared slot for 'echo' (not bypassed).
        stats = pool.stats()
        assert stats.per_server_counts.get("echo") == 1
        assert stats.total_processes == 1

        # Calling a tool through FastMCP + registry routes through the pool slot/process.
        mcp = FastMCP("pool-test", providers=[registry.aggregate])
        async with Client(mcp) as client:
            res = await client.call_tool("echo__add", {"a": 2, "b": 3})
            assert "5" in str(res.content)
        assert pool.stats().per_server_counts.get("echo") == 1

        # Removing the upstream closes the pool server and leaves 0 processes.
        removed = await registry.remove_upstream("echo", broadcast=False, wait_for_drain=True)
        assert removed is True
        assert pool.stats().per_server_counts.get("echo", 0) == 0
        assert pool.stats().total_processes == 0
    finally:
        await registry.close()
        await health_adapter.close_all()


async def test_registry_process_pool_close_server_called_on_remove() -> None:
    from mcp_for_mcp.supervisor.pool import StdioProcessPool

    pool = StdioProcessPool()
    registry = UpstreamRegistry(process_pool=pool)
    spec = UpstreamSpec(
        slug="echo",
        transport="stdio",
        command=sys.executable,
        args=(str(ECHO_STDIO_SCRIPT),),
        session_mode="shared_pool",
    )
    try:
        await registry.boot([spec])
        assert pool.stats().per_server_counts.get("echo") == 1
        removed = await registry.remove_upstream("echo", broadcast=False, wait_for_drain=True)
        assert removed is True
        assert pool.stats().per_server_counts.get("echo", 0) == 0
    finally:
        await registry.close()
        await pool.close_all()


async def test_per_session_teardown_suppresses_error_and_registry_closes_sessions() -> None:
    from contextlib import AsyncExitStack

    from fastmcp.server.providers.proxy import ProxyProvider

    from mcp_for_mcp.engine.registry import _default_teardown_provider, _unwrap_provider
    from mcp_for_mcp.engine.transports import (
        _disconnect_client_and_transport,
        _PerSessionClientFactory,
        build_upstream_provider,
    )

    # 1. _disconnect_client_and_transport runs transport.disconnect even if _disconnect raises
    events: list[str] = []

    class _BoomClient:
        async def _disconnect(self, *, force: bool = False) -> None:
            events.append(f"client:{force}")
            raise RuntimeError("boom")

    class _FakeTransport:
        async def disconnect(self) -> None:
            events.append("transport:disconnected")

    await _disconnect_client_and_transport(_BoomClient(), _FakeTransport())  # type: ignore[arg-type]
    assert events == ["client:True", "transport:disconnected"]

    # 2. _default_teardown_provider invokes _PerSessionClientFactory.close() on remove_upstream
    spec = UpstreamSpec(
        slug="echo",
        transport="stdio",
        command=sys.executable,
        args=(str(ECHO_STDIO_SCRIPT),),
        session_mode="per_session",
    )
    provider = build_upstream_provider(spec)

    base = _unwrap_provider(provider)
    assert isinstance(base, ProxyProvider)
    factory = base.client_factory
    assert isinstance(factory, _PerSessionClientFactory)

    # Simulate an active tracked connection entry
    fake_transport = _FakeTransport()
    async with AsyncExitStack():
        factory._caches[object()] = (_BoomClient(), fake_transport)  # type: ignore[assignment]
        await _default_teardown_provider("echo", provider)

    assert factory._caches == {}
    assert events.count("transport:disconnected") == 2


async def test_sync_server_catalog_aborts_when_generation_changes_before_persist() -> None:
    from fastmcp.tools.base import Tool

    persisted: list[str] = []

    class _SlowProvider(Provider):
        def __init__(self, registry_ref: list[UpstreamRegistry]) -> None:
            super().__init__()
            self._registry_ref = registry_ref

        async def _list_tools(self) -> list[Tool]:
            # Simulate concurrent remove_upstream advancing generation while list_tools awaits
            await self._registry_ref[0].remove_upstream("slow-srv", broadcast=False)
            return [Tool.from_function(lambda: "ok", name="slow-srv__ping")]

    class _SpyCatalogRepo:
        async def replace_tools_for_server(self, server_id: str, tools: Any) -> None:
            persisted.append(f"tools:{server_id}:{len(tools)}")

        async def replace_resources_for_server(self, server_id: str, resources: Any) -> None:
            persisted.append(f"resources:{server_id}")

        async def replace_prompts_for_server(self, server_id: str, prompts: Any) -> None:
            persisted.append(f"prompts:{server_id}")

    class _SpyAliasRepo:
        async def delete_for_server(self, server_id: str) -> int:
            persisted.append(f"del_alias:{server_id}")
            return 0

        async def upsert(self, **kwargs: Any) -> None:
            persisted.append(f"upsert_alias:{kwargs}")

    reg_box: list[UpstreamRegistry] = []
    registry = UpstreamRegistry(
        provider_factory=lambda _spec, _tbl: _SlowProvider(reg_box),
        catalog_repo=_SpyCatalogRepo(),
        alias_repo=_SpyAliasRepo(),
    )
    reg_box.append(registry)

    try:
        spec = UpstreamSpec(
            slug="slow-srv",
            transport="streamable_http",
            url="http://127.0.0.1:9999/mcp",
        )
        gen = await registry.add_upstream(spec, sync_catalog=False, broadcast=False)
        res = await registry.sync_server_catalog("slow-srv", expected_generation=gen)
        assert res.stale is True
        assert persisted == []
    finally:
        await registry.close()


@pytest.mark.parametrize("cap", [1, 5])
@pytest.mark.parametrize("backend", ["health_adapter", "process_pool"])
async def test_registry_boot_applies_stored_max_sessions(backend: str, cap: int) -> None:
    from mcp_for_mcp.supervisor.pool import ProcessCapExceededError

    now = utc_now_iso()
    server = UpstreamServer(
        id="srv-1",
        slug="echo",
        display_name="Echo",
        transport=UpstreamTransport.STDIO,
        command=sys.executable,
        args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
        session_mode=SessionMode.PER_SESSION,
        max_sessions=cap,
        created_at=now,
        updated_at=now,
    )
    pool = StdioProcessPool()
    registry = (
        UpstreamRegistry(pool_health_adapter=PoolHealthAdapter(pool))
        if backend == "health_adapter"
        else UpstreamRegistry(process_pool=pool)
    )
    try:
        await registry.boot([UpstreamSpec.from_server(server)], sync_catalog=False)
        for i in range(cap):
            await pool.get_session_client("echo", f"s{i}")
        with pytest.raises(ProcessCapExceededError):
            await pool.get_session_client("echo", "one-too-many")
    finally:
        await registry.close()
        await pool.close_all()


async def test_drainable_provider_deduplicates_inflight_loads_and_warns_on_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry_mod, "LIST_WAIT_S", 0.05)

    class _CountingSlowProvider(Provider):
        def __init__(self) -> None:
            super().__init__()
            self.calls = 0
            self.gate = asyncio.Event()
            self.fail = False

        async def _list_tools(self) -> Any:
            self.calls += 1
            await self.gate.wait()
            if self.fail:
                raise RuntimeError("boom-secret-detail")
            return [Tool.from_function(lambda: "ok", name="srv__ok")]

    warnings: list[tuple[str, dict[str, Any]]] = []

    class _FakeLogger:
        def warning(self, event: str, **kwargs: Any) -> None:
            warnings.append((event, kwargs))

        def debug(self, *_args: Any, **_kwargs: Any) -> None:
            pass

    monkeypatch.setattr(registry_mod, "logger", _FakeLogger())

    inner = _CountingSlowProvider()
    provider = DrainableProvider(inner, slug="srv")

    # Repeated polling while slow reuses one in-flight load task.
    assert await provider.list_tools() == []
    assert await provider.list_tools() == []
    assert await provider.list_tools() == []
    assert inner.calls == 1

    # When the late load fails, it warns without leaking exception details and retries next call.
    inner.fail = True
    inner.gate.set()
    await asyncio.sleep(0.05)
    assert warnings == [
        (
            "upstream.load_failed",
            {"server_slug": "srv", "capability": "tools", "error": "RuntimeError"},
        )
    ]

    inner.fail = False
    inner.gate.clear()
    assert await provider.list_tools() == []
    assert inner.calls == 2
    inner.gate.set()
    await asyncio.sleep(0.05)
    assert {t.name for t in await provider.list_tools()} == {"srv__ok"}


async def test_cancel_late_loads_awaits_cancellation_before_returning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry_mod, "LIST_WAIT_S", 0.05)
    cleanup_finished = False
    started = asyncio.Event()

    class _CleanupSlowProvider(Provider):
        async def _list_tools(self) -> Any:
            nonlocal cleanup_finished
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await asyncio.sleep(0.05)
                cleanup_finished = True
                raise
            return []

    registry = UpstreamRegistry(provider_factory=lambda _spec, _aliases: _CleanupSlowProvider())
    await registry.add_upstream(
        UpstreamSpec(slug="slow", transport="streamable_http", url="http://127.0.0.1:1/mcp"),
        sync_catalog=False,
        broadcast=False,
    )
    assert await registry.aggregate.list_tools() == []
    await asyncio.wait_for(started.wait(), timeout=1.0)
    assert not cleanup_finished

    await registry.cancel_late_loads()
    assert cleanup_finished is True
    await registry.close()
