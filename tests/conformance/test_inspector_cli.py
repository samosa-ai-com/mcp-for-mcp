"""Official MCP Inspector CLI conformance suite.

Runs the external ``@modelcontextprotocol/inspector --cli`` tool (via ``npx -y``)
against a live ``mcp-for-mcp`` gateway over both Streamable HTTP (``/mcp``) and
legacy SSE (``/sse``), verifying ``initialize``/connect, ``tools/list``,
``tools/call``, ``resources/list``, and ``prompts/list`` with zero JSON-RPC
schema violations.

Error-path JSON-RPC codes (unknown method, unknown tool, invalid params) are
verified directly via ``fastmcp.Client`` against the same live gateway.

Note: ``@modelcontextprotocol/inspector`` is invoked strictly as an
external CLI test tool; zero inspector or typescript-sdk source is copied.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
from collections.abc import Generator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError
from mcp.shared.exceptions import MCPError
from mcp.types import EmptyResult, Request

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

INSPECTOR_PKG = "@modelcontextprotocol/inspector"


@dataclass(frozen=True, slots=True)
class LiveGateway:
    gw_url: str
    raw_token: str
    client_config_path: Path


@pytest.fixture(scope="module")
def live_gateway(tmp_path_factory: pytest.TempPathFactory) -> Generator[LiveGateway, None, None]:
    """Boot a live gateway with seeded ``echo_stdio`` and ``remote_http`` upstreams."""
    tmp_path = tmp_path_factory.mktemp("inspector_conformance")
    cfg = make_test_config(tmp_path)

    with run_uvicorn_app(build_remote_http_app()) as remote_url:
        rules = (
            SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        )
        _, tokens = asyncio.run(
            seed_gateway_entities(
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
                        slug="inspector-agent",
                        display_name="Inspector Conformance Agent",
                        rules=rules,
                    )
                ],
            )
        )
        raw_token = tokens["inspector-agent"].raw_token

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
            yield LiveGateway(
                gw_url=gw_url,
                raw_token=raw_token,
                client_config_path=tmp_path / "inspector_client.json",
            )

    assert pool.stats().total_processes == 0
    assert wait_for_zero_fixture_children(os.getpid()) == []


def _run_inspector_cli(
    gw: LiveGateway,
    *,
    transport: str,
    endpoint_path: str,
    method: str,
    extra_args: list[str] | None = None,
) -> dict[str, Any]:
    """Invoke ``npx -y @modelcontextprotocol/inspector --cli`` and parse JSON stdout.

    The official Inspector CLI validates JSON-RPC responses against the MCP
    schema internally, exits 0 only on a valid protocol exchange, and with
    ``--format json --quiet`` emits a single JSON result object on stdout.
    """
    npx_exe = shutil.which("npx")
    if npx_exe is None:
        pytest.fail(
            "npx executable not found on PATH; official MCP Inspector CLI conformance "
            "requires Node.js/npx."
        )

    cmd = [
        npx_exe,
        "-y",
        INSPECTOR_PKG,
        "--cli",
        "--server-url",
        f"{gw.gw_url}{endpoint_path}",
        "--transport",
        transport,
        "--header",
        f"Authorization: Bearer {gw.raw_token}",
        "--stored-auth-only",
        "--client-config",
        str(gw.client_config_path),
        "--format",
        "json",
        "--quiet",
        "--method",
        method,
    ]
    if extra_args:
        cmd.extend(extra_args)

    env = os.environ.copy()
    env.pop("MFM_TOKEN", None)

    proc = subprocess.run(
        cmd,
        env=env,
        capture_output=True,
        text=True,
        timeout=180,  # the first npx run downloads the Inspector
        check=False,
    )
    assert proc.returncode == 0, (
        f"Inspector CLI failed (exit {proc.returncode}) for {transport} {method}:\n"
        f"stdout={proc.stdout}\nstderr={proc.stderr}"
    )
    assert gw.raw_token not in proc.stdout
    assert gw.raw_token not in proc.stderr

    try:
        parsed = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        pytest.fail(
            f"Inspector CLI did not emit valid JSON for {transport} {method}: {exc}\n"
            f"stdout={proc.stdout}\nstderr={proc.stderr}"
        )
    assert isinstance(parsed, dict), f"Expected JSON object, got {type(parsed).__name__}: {parsed}"
    assert "error" not in parsed, f"Unexpected JSON-RPC error in inspector output: {parsed}"
    result = parsed.get("result")
    assert isinstance(result, dict), f"Expected 'result' dict in inspector output, got: {parsed}"
    return result


@pytest.mark.parametrize(
    ("transport", "endpoint_path"),
    [
        ("http", "/mcp"),
        ("sse", "/sse"),
    ],
)
def test_inspector_cli_conformance(
    live_gateway: LiveGateway,
    transport: str,
    endpoint_path: str,
) -> None:
    """Verify connect/initialize, tools/list, tools/call, resources/list, and prompts/list."""
    # 1. tools/list (performs initialize + capability negotiation + tools/list)
    tools_payload = _run_inspector_cli(
        live_gateway,
        transport=transport,
        endpoint_path=endpoint_path,
        method="tools/list",
    )
    tools = tools_payload.get("tools")
    assert isinstance(tools, list), f"Unexpected tools/list result: {tools_payload}"
    tool_names = {t["name"] for t in tools}
    assert {"echo__echo", "echo__add", "remote__echo", "remote__add"} <= tool_names

    # 2. tools/call on allowed echo tool (stdio upstream)
    echo_payload = _run_inspector_cli(
        live_gateway,
        transport=transport,
        endpoint_path=endpoint_path,
        method="tools/call",
        extra_args=[
            "--tool-name",
            "echo__echo",
            "--tool-args-json",
            json.dumps({"text": f"inspector-{transport}"}),
        ],
    )
    assert echo_payload.get("isError") is not True
    assert f"inspector-{transport}" in json.dumps(echo_payload)

    # 3. tools/call on allowed remote_http tool
    remote_payload = _run_inspector_cli(
        live_gateway,
        transport=transport,
        endpoint_path=endpoint_path,
        method="tools/call",
        extra_args=[
            "--tool-name",
            "remote__echo",
            "--tool-args-json",
            json.dumps({"text": f"remote-{transport}"}),
        ],
    )
    assert remote_payload.get("isError") is not True
    assert f"remote-{transport}" in json.dumps(remote_payload)

    # 4. resources/list
    resources_payload = _run_inspector_cli(
        live_gateway,
        transport=transport,
        endpoint_path=endpoint_path,
        method="resources/list",
    )
    resources = resources_payload.get("resources")
    assert isinstance(resources, list)
    resource_uris = {r["uri"] for r in resources}
    assert "echo://echo/info" in resource_uris

    # 5. prompts/list
    prompts_payload = _run_inspector_cli(
        live_gateway,
        transport=transport,
        endpoint_path=endpoint_path,
        method="prompts/list",
    )
    prompts = prompts_payload.get("prompts")
    assert isinstance(prompts, list)
    prompt_names = {p["name"] for p in prompts}
    assert "echo__greet_prompt" in prompt_names


async def test_gateway_jsonrpc_error_codes_via_fastmcp_client(live_gateway: LiveGateway) -> None:
    """Assert clean JSON-RPC error codes / isError responses via direct fastmcp.Client."""
    async with Client(
        StreamableHttpTransport(f"{live_gateway.gw_url}/mcp", auth=live_gateway.raw_token)
    ) as client:
        # 1. Unknown tool: FastMCP / MCP SDK surfaces ToolError (or isError=True)
        with pytest.raises(ToolError) as tool_exc:
            await client.call_tool("echo__does_not_exist", {})
        assert "does_not_exist" in str(tool_exc.value).lower() or "unknown" in str(
            tool_exc.value
        ).lower()

        res_no_raise = await client.call_tool("echo__does_not_exist", {}, raise_on_error=False)
        assert res_no_raise.is_error is True

        # 2. Invalid tool arguments on tools/call (echo__add expects int a, int b)
        # FastMCP / MCP SDK wraps argument validation errors as
        # CallToolResult(isError=True) -> ToolError.
        with pytest.raises(ToolError) as param_exc:
            await client.call_tool("echo__add", {"a": "not-an-int"})
        assert param_exc.value is not None

        bad_arg_res = await client.call_tool("echo__add", {"a": "not-an-int"}, raise_on_error=False)
        assert bad_arg_res.is_error is True

        # 3. Malformed JSON-RPC params on tools/call (missing required 'name')
        # -> -32602 (Invalid params).
        with pytest.raises(MCPError) as invalid_params_exc:
            await client.session.send_request(
                Request(method="tools/call", params={"not_a_name": "x"}),
                EmptyResult,
            )
        assert invalid_params_exc.value.error.code == -32602

        # 4. Unknown JSON-RPC method -> -32601 (Method not found)
        with pytest.raises(MCPError) as method_exc:
            await client.session.send_request(
                Request(method="nonexistent/method", params=None),
                EmptyResult,
            )
        assert method_exc.value.error.code == -32601
