"""Live hot-reload integration tests.

Verifies runtime upstream addition, removal, ``notifications/tools/list_changed``
delivery to a connected client, and monotonic ``UpstreamRegistry.generation``.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from typing import Any

import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.db.repositories import (
    CapabilityType,
    RuleEffect,
    UpstreamTransport,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app
from tests.integration.conftest import (
    ECHO_STDIO_SCRIPT,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    make_test_config,
    run_uvicorn_app,
    seed_gateway_entities,
    wait_for_zero_fixture_children,
)


async def test_live_hot_reload_add_remove_list_changed_and_generation(
    tmp_path: Path,
) -> None:
    """Adding/removing an upstream at runtime updates tools, generation, and notifies clients."""
    cfg = make_test_config(tmp_path)

    with run_uvicorn_app(build_remote_http_app()) as remote_url:
        # Seed both server definitions + wildcard ACLs in DB, but boot only `echo` initially.
        rules = (
            SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        )
        server_ids, tokens = await seed_gateway_entities(
            cfg,
            servers=[
                SeededServerSpec(
                    slug="echo",
                    display_name="Echo Stdio",
                    transport=UpstreamTransport.STDIO,
                    command=sys.executable,
                    args=(str(ECHO_STDIO_SCRIPT),),
                ),
                SeededServerSpec(
                    slug="remote",
                    display_name="Remote HTTP",
                    transport=UpstreamTransport.STREAMABLE_HTTP,
                    url=f"{remote_url}/mcp",
                ),
            ],
            machine_rules=rules,
            agents=[
                SeededAgentSpec(
                    slug="reload-agent",
                    display_name="Hot Reload Agent",
                    rules=rules,
                )
            ],
        )
        raw_token = tokens["reload-agent"].raw_token

        pool = StdioProcessPool()
        health_adapter = PoolHealthAdapter(pool)
        registry = UpstreamRegistry(pool_health_adapter=health_adapter)
        policy_engine = PolicyEngine()

        async def _on_startup(_app: Any) -> None:
            await registry.boot(
                [
                    UpstreamSpec(
                        slug="echo",
                        transport="stdio",
                        command=sys.executable,
                        args=(str(ECHO_STDIO_SCRIPT),),
                    )
                ],
                server_ids={"echo": server_ids["echo"]},
            )

        app = create_gateway_app(
            config=cfg,
            registry=registry,
            policy_engine=policy_engine,
            on_startup=_on_startup,
        )

        with run_uvicorn_app(app) as gw_url:
            async with (
                Client(StreamableHttpTransport(f"{gw_url}/mcp", auth=raw_token)) as client,
                client.listen(tools_list_changed=True) as sub,
            ):
                initial_tools = {t.name for t in await client.list_tools()}
                assert "echo__echo" in initial_tools
                assert "remote__echo" not in initial_tools

                gen_before_add = registry.generation
                assert gen_before_add >= 1

                # Runtime add `remote` upstream.
                remote_spec = UpstreamSpec(
                    slug="remote",
                    transport="streamable_http",
                    url=f"{remote_url}/mcp",
                )
                gen_after_add = await registry.add_upstream(
                    remote_spec,
                    server_id=server_ids["remote"],
                    sync_catalog=False,
                    broadcast=True,
                )
                assert gen_after_add > gen_before_add
                assert registry.generation == gen_after_add

                ev_add = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
                assert ev_add is not None

                tools_after_add = {t.name for t in await client.list_tools()}
                assert {"echo__echo", "remote__echo", "remote__add"} <= tools_after_add

                remote_res = await client.call_tool("remote__echo", {"text": "hot-added"})
                assert not remote_res.is_error
                assert "hot-added" in str(remote_res.content)

                # Runtime remove `remote` upstream.
                removed = await registry.remove_upstream(
                    "remote",
                    broadcast=True,
                    wait_for_drain=True,
                )
                assert removed is True
                gen_after_remove = registry.generation
                assert gen_after_remove > gen_after_add

                ev_remove = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
                assert ev_remove is not None

                tools_after_remove = {t.name for t in await client.list_tools()}
                assert "echo__echo" in tools_after_remove
                assert "remote__echo" not in tools_after_remove

                with pytest.raises(ToolError):
                    await client.call_tool("remote__echo", {"text": "should-fail"})

        assert pool.stats().total_processes == 0
        assert wait_for_zero_fixture_children(os.getpid()) == []
