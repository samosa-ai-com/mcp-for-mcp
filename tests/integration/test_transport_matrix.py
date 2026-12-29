"""Full 3x3 Transport Integration Matrix.

Verifies all 3 upstream transports (``stdio``, ``streamable_http``, ``sse``)
across all 3 downstream paths (``/mcp`` Streamable HTTP, ``/sse`` legacy SSE,
and ``mcp-for-mcp connect`` stdio bridge) for ``initialize``, ``tools/list``,
``tools/call``, ``resources/list`` + ``resources/read``, and
``prompts/list`` + ``prompts/get``.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from fastmcp import Client
from fastmcp.client.transports import SSETransport, StreamableHttpTransport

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
from tests.fixtures.servers.legacy_sse import mcp as legacy_sse_mcp
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app
from tests.integration.conftest import (
    CLI_EXE,
    ECHO_STDIO_SCRIPT,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    make_test_config,
    run_uvicorn_app,
    seed_gateway_entities,
    wait_for_zero_fixture_children,
)

EXPECTED_TOOLS: frozenset[str] = frozenset(
    {
        "echo__echo",
        "echo__add",
        "remote__echo",
        "remote__add",
        "legacy__greet",
        "legacy__echo",
    }
)


async def _verify_via_fastmcp_client(client: Client[Any]) -> None:
    """Exercise initialize, tools, resources, and prompts over a connected FastMCP Client."""
    tools = await client.list_tools()
    tool_names = {t.name for t in tools}
    assert tool_names >= EXPECTED_TOOLS

    assert client.server_info is not None

    # 1. tools/call across all 3 upstreams
    echo_res = await client.call_tool("echo__echo", {"text": "via-stdio-upstream"})
    assert not echo_res.is_error
    assert "via-stdio-upstream" in str(echo_res.content)

    remote_res = await client.call_tool("remote__add", {"a": 19, "b": 23})
    assert not remote_res.is_error
    assert "42" in str(remote_res.content)

    legacy_res = await client.call_tool("legacy__greet", {"name": "Matrix"})
    assert not legacy_res.is_error
    assert "Hello, Matrix!" in str(legacy_res.content)

    # 2. resources/list + resources/read (echo fixture static resource)
    resources = await client.list_resources()
    resource_uris = {str(r.uri) for r in resources}
    assert "echo://echo/info" in resource_uris

    read_res = await client.read_resource("echo://echo/info")
    assert "echo-stdio-fixture-v1" in str(read_res)

    # 3. prompts/list + prompts/get (echo fixture prompt)
    prompts = await client.list_prompts()
    prompt_names = {p.name for p in prompts}
    assert "echo__greet_prompt" in prompt_names

    prompt_res = await client.get_prompt("echo__greet_prompt", {"name": "Matrix"})
    assert "Say hello to Matrix." in str(prompt_res.messages)


def _verify_via_connect_stdio_bridge(gw_url: str, raw_token: str) -> None:
    """Exercise all 3 upstreams + resources + prompts through ``mcp-for-mcp connect``."""
    rpc_lines = [
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "matrix-stdio-bridge", "version": "0.1.0"},
                },
            }
        ),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "echo__echo", "arguments": {"text": "via-stdio-upstream"}},
            }
        ),
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "remote__add", "arguments": {"a": 19, "b": 23}},
            }
        ),
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {"name": "legacy__greet", "arguments": {"name": "Matrix"}},
            }
        ),
        json.dumps({"jsonrpc": "2.0", "id": 6, "method": "resources/list", "params": {}}),
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "resources/read",
                "params": {"uri": "echo://echo/info"},
            }
        ),
        json.dumps({"jsonrpc": "2.0", "id": 8, "method": "prompts/list", "params": {}}),
        json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "prompts/get",
                "params": {"name": "echo__greet_prompt", "arguments": {"name": "Matrix"}},
            }
        ),
    ]
    env = os.environ.copy()
    env.pop("MFM_TOKEN", None)

    res = subprocess.run(
        [str(CLI_EXE), "connect", "--url", f"{gw_url}/mcp", "--token", raw_token],
        env=env,
        input="\n".join(rpc_lines) + "\n",
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    assert res.returncode == 0, f"connect stderr={res.stderr}"
    assert raw_token not in res.stdout
    assert raw_token not in res.stderr

    responses: dict[int, dict[str, Any]] = {}
    for line in res.stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        msg = json.loads(stripped)
        if "id" in msg:
            responses[int(msg["id"])] = msg

    assert set(responses.keys()) == set(range(1, 10))
    assert "serverInfo" in responses[1]["result"]

    tool_names = {t["name"] for t in responses[2]["result"]["tools"]}
    assert tool_names >= EXPECTED_TOOLS

    assert "via-stdio-upstream" in json.dumps(responses[3]["result"])
    assert "42" in json.dumps(responses[4]["result"])
    assert "Hello, Matrix!" in json.dumps(responses[5]["result"])

    resource_uris = {r["uri"] for r in responses[6]["result"]["resources"]}
    assert "echo://echo/info" in resource_uris
    assert "echo-stdio-fixture-v1" in json.dumps(responses[7]["result"])

    prompt_names = {p["name"] for p in responses[8]["result"]["prompts"]}
    assert "echo__greet_prompt" in prompt_names
    assert "Say hello to Matrix." in json.dumps(responses[9]["result"])


@pytest.mark.parametrize("downstream", ["streamable_http", "sse", "connect_stdio"])
async def test_3x3_transport_matrix(tmp_path: Path, downstream: str) -> None:
    """Verify all 3 upstream transports work end-to-end over each downstream path."""
    cfg = make_test_config(tmp_path)

    with (
        run_uvicorn_app(build_remote_http_app()) as remote_url,
        run_uvicorn_app(legacy_sse_mcp.http_app(transport="sse")) as legacy_url,
    ):
        rules = (
            SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("legacy", CapabilityType.ALL, "*", RuleEffect.ALLOW),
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
                SeededServerSpec(
                    slug="legacy",
                    display_name="Legacy SSE",
                    transport=UpstreamTransport.SSE,
                    url=f"{legacy_url}/sse",
                ),
            ],
            machine_rules=rules,
            agents=[
                SeededAgentSpec(
                    slug="matrix-agent",
                    display_name="Matrix Agent",
                    rules=rules,
                )
            ],
        )
        raw_token = tokens["matrix-agent"].raw_token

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
                    args=(str(ECHO_STDIO_SCRIPT),),
                ),
                UpstreamSpec(
                    slug="remote",
                    transport="streamable_http",
                    url=f"{remote_url}/mcp",
                ),
                UpstreamSpec(
                    slug="legacy",
                    transport="sse",
                    url=f"{legacy_url}/sse",
                ),
            ]
            await registry.boot(specs)

        app = create_gateway_app(
            config=cfg,
            registry=registry,
            policy_engine=policy_engine,
            on_startup=_on_startup,
        )

        with run_uvicorn_app(app) as gw_url:
            if downstream == "streamable_http":
                async with Client(
                    StreamableHttpTransport(f"{gw_url}/mcp", auth=raw_token)
                ) as client:
                    await _verify_via_fastmcp_client(client)
            elif downstream == "sse":
                async with Client(SSETransport(f"{gw_url}/sse", auth=raw_token)) as client:
                    await _verify_via_fastmcp_client(client)
            elif downstream == "connect_stdio":
                _verify_via_connect_stdio_bridge(gw_url, raw_token)
            else:  # pragma: no cover
                raise AssertionError(f"Unknown downstream mode: {downstream}")

        assert pool.stats().total_processes == 0
        assert wait_for_zero_fixture_children(os.getpid()) == []
