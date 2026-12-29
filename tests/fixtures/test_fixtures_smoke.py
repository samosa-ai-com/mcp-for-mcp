"""Smoke tests proving all 5 deterministic MCP fixture servers boot, respond, and shut down."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import SSETransport, StdioTransport, StreamableHttpTransport
from fastmcp.exceptions import ToolError
from mcp import MCPError

from tests.fixtures.conftest_helpers import (
    is_pid_alive,
    server_script,
    spawn_http_server,
    spawn_sse_server,
    terminate_process,
)


def _extract_result_value(result: object) -> object:
    """Extract structured/text payload from a FastMCP CallToolResult."""
    data = getattr(result, "data", None)
    if data is not None:
        return data
    content = getattr(result, "content", None) or []
    if content:
        text = getattr(content[0], "text", None)
        if isinstance(text, str):
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                return text
    return None


async def test_echo_stdio_smoke() -> None:
    transport = StdioTransport(
        command=sys.executable,
        args=[str(server_script("echo_stdio.py"))],
        keep_alive=False,
    )
    async with Client(transport) as client:
        tools = {t.name for t in await client.list_tools()}
        assert {"add", "echo", "fail_tool"} <= tools

        add_res = await client.call_tool("add", {"a": 7, "b": 5})
        assert _extract_result_value(add_res) == 12

        echo_res = await client.call_tool("echo", {"text": "hello-mcp"})
        assert _extract_result_value(echo_res) == "hello-mcp"

        with pytest.raises(ToolError, match="intentional failure"):
            await client.call_tool("fail_tool", {})

        resources = {str(r.uri) for r in await client.list_resources()}
        assert "echo://info" in resources
        info_contents = await client.read_resource("echo://info")
        assert info_contents[0].text == "echo-stdio-fixture-v1"  # type: ignore[union-attr]

        item_contents = await client.read_resource("echo://items/42")
        assert item_contents[0].text == "item:42"  # type: ignore[union-attr]

        prompts = {p.name for p in await client.list_prompts()}
        assert "greet_prompt" in prompts
        prompt_res = await client.get_prompt("greet_prompt", {"name": "M1"})
        assert "Say hello to M1." in str(prompt_res.messages[0].content)


async def test_stateful_stdio_smoke() -> None:
    transport_a = StdioTransport(
        command=sys.executable,
        args=[str(server_script("stateful_stdio.py"))],
        keep_alive=False,
    )
    transport_b = StdioTransport(
        command=sys.executable,
        args=[str(server_script("stateful_stdio.py"))],
        keep_alive=False,
    )

    async with Client(transport_a) as client_a, Client(transport_b) as client_b:
        tools_a = {t.name for t in await client_a.list_tools()}
        assert {"counter", "get_pid", "get_instance_token", "reset"} <= tools_a

        pid_a = int(_extract_result_value(await client_a.call_tool("get_pid", {})))  # type: ignore[arg-type]
        pid_b = int(_extract_result_value(await client_b.call_tool("get_pid", {})))  # type: ignore[arg-type]
        assert pid_a != pid_b

        assert _extract_result_value(await client_a.call_tool("counter", {})) == 1
        assert _extract_result_value(await client_a.call_tool("counter", {"increment": 2})) == 3
        assert _extract_result_value(await client_b.call_tool("counter", {})) == 1
        assert _extract_result_value(await client_a.call_tool("reset", {})) == 0
        assert _extract_result_value(await client_a.call_tool("counter", {})) == 1

    await asyncio.sleep(0.05)
    assert not is_pid_alive(pid_a)
    assert not is_pid_alive(pid_b)


async def test_chaos_stdio_smoke() -> None:
    transport = StdioTransport(
        command=sys.executable,
        args=[str(server_script("chaos_stdio.py"))],
        keep_alive=False,
    )
    async with Client(transport) as client:
        tools = {t.name for t in await client.list_tools()}
        assert {"ping", "crash_on_call", "noisy_stdout", "hang", "emit_stderr"} <= tools

        assert _extract_result_value(await client.call_tool("ping", {})) == "pong"
        assert (
            _extract_result_value(
                await client.call_tool("emit_stderr", {"marker": "FAKE_MARKER_TEST_999"})
            )
            == "stderr-emitted"
        )
        assert _extract_result_value(await client.call_tool("hang", {"seconds": 0.05})) == "woke-up"

        with pytest.raises((TimeoutError, asyncio.TimeoutError, Exception)):
            await asyncio.wait_for(
                client.call_tool("hang", {"seconds": 5.0}),
                timeout=0.2,
            )

    # Verify crash_on_call exits with code 1 and leaves no orphan process
    crash_transport = StdioTransport(
        command=sys.executable,
        args=[str(server_script("chaos_stdio.py"))],
        keep_alive=False,
    )
    with pytest.raises((MCPError, OSError, RuntimeError)):
        async with Client(crash_transport) as crash_client:
            await crash_client.call_tool("crash_on_call", {"exit_code": 1})

    # Verify noisy_stdout emits non-JSON lines when invoked via raw process
    proc = subprocess.Popen(
        [sys.executable, str(server_script("chaos_stdio.py")), "--noisy-on-boot"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert proc.stdout is not None
        first_line = proc.stdout.readline().decode("utf-8", errors="replace").strip()
        assert first_line == "NOISY_BOOT_LINE_NOT_JSON"
    finally:
        terminate_process(proc)
    assert not is_pid_alive(proc.pid)


async def test_remote_http_smoke() -> None:
    async with spawn_http_server() as srv:
        pid = srv.pid
        assert is_pid_alive(pid)

        transport = StreamableHttpTransport(
            url=srv.url,
            headers={"X-Custom-Header": "dummy-injected-val"},
        )
        async with Client(transport) as client:
            tools = {t.name for t in await client.list_tools()}
            assert {"echo", "add", "echo_headers", "arm_session_drop"} <= tools

            assert _extract_result_value(await client.call_tool("add", {"a": 4, "b": 6})) == 10
            echo_res = await client.call_tool("echo", {"text": "http-ok"})
            assert _extract_result_value(echo_res) == "http-ok"

            headers_echo = _extract_result_value(await client.call_tool("echo_headers", {}))
            assert isinstance(headers_echo, dict)
            assert headers_echo.get("x-custom-header") == "dummy-injected-val"

            # Arm 404 session drop and confirm HTTP 404 occurs on next POST request
            armed = _extract_result_value(await client.call_tool("arm_session_drop", {}))
            assert isinstance(armed, str) and armed.startswith("armed:")
            mode, _, target_id = armed.partition(":")
            req_headers = {"content-type": "application/json"}
            if mode == "armed" and target_id != "stateless":
                req_headers["mcp-session-id"] = target_id

            async with httpx.AsyncClient() as raw_http:
                resp = await raw_http.post(
                    srv.url,
                    headers=req_headers,
                    json={"jsonrpc": "2.0", "id": 99, "method": "tools/list"},
                )
                assert resp.status_code == 404

        # New session without the dropped mcp-session-id succeeds immediately
        async with Client(StreamableHttpTransport(url=srv.url)) as fresh_client:
            rec_res = await fresh_client.call_tool("echo", {"text": "recovered"})
            assert _extract_result_value(rec_res) == "recovered"

    assert not is_pid_alive(pid)

    # Also verify MFM_DROP_AFTER_REQUESTS env-based 404 session-drop mode
    async with spawn_http_server(env={"MFM_DROP_AFTER_REQUESTS": "2"}) as env_srv:
        env_pid = env_srv.pid
        async with httpx.AsyncClient() as raw_http:
            r1 = await raw_http.post(
                env_srv.url,
                headers={"content-type": "application/json"},
                json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
            )
            assert r1.status_code != 404
            r2 = await raw_http.post(
                env_srv.url,
                headers={"content-type": "application/json"},
                json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
            )
            assert r2.status_code == 404
    assert not is_pid_alive(env_pid)


async def test_legacy_sse_smoke() -> None:
    async with spawn_sse_server() as srv:
        pid = srv.pid
        assert is_pid_alive(pid)

        transport = SSETransport(
            url=srv.url,
            headers={"X-SSE-Test": "sse-header-val"},
        )
        async with Client(transport) as client:
            tools = {t.name for t in await client.list_tools()}
            assert {"greet", "echo", "add", "echo_headers"} <= tools

            greet_res = await client.call_tool("greet", {"name": "MCP"})
            assert _extract_result_value(greet_res) == "Hello, MCP!"
            assert _extract_result_value(await client.call_tool("add", {"a": 10, "b": 20})) == 30

            headers_echo = _extract_result_value(await client.call_tool("echo_headers", {}))
            assert isinstance(headers_echo, dict)
            assert headers_echo.get("x-sse-test") == "sse-header-val"

    assert not is_pid_alive(pid)
