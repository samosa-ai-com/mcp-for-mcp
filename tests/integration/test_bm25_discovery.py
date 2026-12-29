"""Post-policy ``lazy_bm25`` discovery integration tests.

Verifies that a ``lazy_bm25`` agent sees ``search_tools``/``call_tool``, can
search and invoke allowed tools, cannot search or call denied tools, and that
a ``direct`` agent on the same gateway receives the full policy-filtered catalog.
"""

from __future__ import annotations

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
    DiscoveryMode,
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


async def test_lazy_bm25_post_policy_discovery_and_direct_agent_unaffected(
    tmp_path: Path,
) -> None:
    """``lazy_bm25`` indexes only policy-allowed tools; ``direct`` mode stays unaffected."""
    cfg = make_test_config(tmp_path)

    with run_uvicorn_app(build_remote_http_app()) as remote_url:
        machine_rules = (
            SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        )
        lazy_rules = (
            SeededRuleSpec("echo", CapabilityType.TOOL, "echo", RuleEffect.ALLOW),
            SeededRuleSpec("echo", CapabilityType.TOOL, "add", RuleEffect.DENY),
            SeededRuleSpec("remote", CapabilityType.TOOL, "add", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.TOOL, "echo", RuleEffect.DENY),
        )
        direct_rules = (
            SeededRuleSpec("echo", CapabilityType.TOOL, "echo", RuleEffect.ALLOW),
            SeededRuleSpec("echo", CapabilityType.TOOL, "add", RuleEffect.ALLOW),
        )
        _, tokens = await seed_gateway_entities(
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
            machine_rules=machine_rules,
            agents=[
                SeededAgentSpec(
                    slug="lazy-agent",
                    display_name="Lazy BM25 Agent",
                    discovery_mode=DiscoveryMode.LAZY_BM25,
                    rules=lazy_rules,
                ),
                SeededAgentSpec(
                    slug="direct-agent",
                    display_name="Direct Agent",
                    discovery_mode=DiscoveryMode.DIRECT,
                    rules=direct_rules,
                ),
            ],
        )

        pool = StdioProcessPool()
        adapter = PoolHealthAdapter(pool)
        registry = UpstreamRegistry(pool_health_adapter=adapter)
        policy_engine = PolicyEngine()

        async def _on_startup(_app: Any) -> None:
            await registry.boot(
                [
                    UpstreamSpec(
                        slug="echo",
                        transport="stdio",
                        command=sys.executable,
                        args=(str(ECHO_STDIO_SCRIPT),),
                    ),
                    UpstreamSpec(
                        slug="remote",
                        transport="streamable_http",
                        url=f"{remote_url}/mcp",
                    ),
                ]
            )

        app = create_gateway_app(
            config=cfg,
            registry=registry,
            policy_engine=policy_engine,
            on_startup=_on_startup,
        )

        with run_uvicorn_app(app) as gw_url:
            # 1. lazy_bm25 agent sees search_tools + call_tool only.
            async with Client(
                StreamableHttpTransport(
                    f"{gw_url}/mcp", auth=tokens["lazy-agent"].raw_token
                )
            ) as lazy_client:
                lazy_tools = {t.name for t in await lazy_client.list_tools()}
                assert lazy_tools == {"search_tools", "call_tool"}

                # Search for "echo": finds echo__echo (allowed), NOT remote__echo (denied).
                search_echo = await lazy_client.call_tool("search_tools", {"query": "echo"})
                search_echo_text = str(search_echo.content)
                assert "echo__echo" in search_echo_text
                assert "remote__echo" not in search_echo_text
                assert "echo__add" not in search_echo_text

                # Search for "add": finds remote__add (allowed), NOT echo__add (denied).
                search_add = await lazy_client.call_tool("search_tools", {"query": "add"})
                search_add_text = str(search_add.content)
                assert "remote__add" in search_add_text
                assert "echo__add" not in search_add_text

                # Invoke allowed tool via call_tool meta-tool -> succeeds.
                ok_res = await lazy_client.call_tool(
                    "call_tool",
                    {"name": "echo__echo", "arguments": {"text": "bm25-allowed"}},
                )
                assert not ok_res.is_error
                assert "bm25-allowed" in str(ok_res.content)

                # Invoke denied tool via call_tool meta-tool -> rejected.
                with pytest.raises(ToolError):
                    await lazy_client.call_tool(
                        "call_tool",
                        {"name": "echo__add", "arguments": {"a": 1, "b": 2}},
                    )

                # Direct call to denied tool -> also rejected.
                with pytest.raises(ToolError):
                    await lazy_client.call_tool("echo__add", {"a": 1, "b": 2})

            # 2. direct agent on the same gateway receives full policy-filtered catalog.
            async with Client(
                StreamableHttpTransport(
                    f"{gw_url}/mcp", auth=tokens["direct-agent"].raw_token
                )
            ) as direct_client:
                direct_tools = {t.name for t in await direct_client.list_tools()}
                assert direct_tools == {"echo__add", "echo__echo"}
                assert "search_tools" not in direct_tools
                assert "call_tool" not in direct_tools

                sum_res = await direct_client.call_tool("echo__add", {"a": 4, "b": 5})
                assert not sum_res.is_error
                assert "9" in str(sum_res.content)

                with pytest.raises(ToolError):
                    await direct_client.call_tool("search_tools", {"query": "echo"})

        assert pool.stats().total_processes == 0
        assert wait_for_zero_fixture_children(os.getpid()) == []
