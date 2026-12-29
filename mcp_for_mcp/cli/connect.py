"""Stdio-to-Streamable-HTTP MCP bridge for `mcp-for-mcp connect`.

Reads newline-delimited JSON-RPC 2.0 messages from ``stdin``, forwards them to
the gateway's Streamable HTTP endpoint (``/mcp``) with ``Authorization: Bearer``
from ``--token`` or ``MFM_TOKEN`` (never ``--token-stdin``), and writes
gateway responses to ``stdout``.

Exit codes:
    0: Clean EOF on stdin or graceful shutdown.
    1: Fatal transport or unexpected runtime error.
    2: Invalid configuration or missing bearer token.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
from collections.abc import Mapping
from typing import Any, TextIO

import anyio
import httpx

DEFAULT_GATEWAY_URL = "http://127.0.0.1:8765/mcp"
DEFAULT_CONNECT_TIMEOUT_S = 60.0

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_CONFIG_ERROR = 2

_REDACTED = "***REDACTED***"


def resolve_token(
    cli_token: str | None,
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Resolve the client bearer token from ``--token`` or ``MFM_TOKEN``."""
    if cli_token is not None:
        stripped = cli_token.strip()
        if stripped:
            return stripped
    environ = os.environ if env is None else env
    env_token = environ.get("MFM_TOKEN", "").strip()
    return env_token or None


def redact_token(text: str, token: str | None) -> str:
    """Scrub ``token`` from any diagnostic text before writing to stdout/stderr."""
    if not token:
        return text
    return text.replace(token, _REDACTED)


def _write_json_line(stream: TextIO, payload: Mapping[str, Any]) -> None:
    stream.write(json.dumps(payload, separators=(",", ":")) + "\n")
    stream.flush()


def _write_stderr(stream: TextIO, message: str, *, token: str | None = None) -> None:
    safe = redact_token(message, token)
    stream.write(safe.rstrip("\n") + "\n")
    stream.flush()


async def _emit_sse_events(
    resp: httpx.Response,
    *,
    stdout: TextIO,
    stderr: TextIO,
    token: str,
) -> None:
    data_lines: list[str] = []

    def _flush_event() -> None:
        if not data_lines:
            return
        raw = "\n".join(data_lines).strip()
        data_lines.clear()
        if not raw:
            return
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            _write_stderr(
                stderr,
                f"mcp-for-mcp connect: non-JSON SSE event ignored: {raw[:200]}",
                token=token,
            )
            return
        if isinstance(parsed, Mapping):
            _write_json_line(stdout, parsed)
        elif isinstance(parsed, list):
            for item in parsed:
                if isinstance(item, Mapping):
                    _write_json_line(stdout, item)

    async for line in resp.aiter_lines():
        if line == "":
            _flush_event()
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip(" "))
        # Ignore event:/id:/retry:/comment lines per SSE spec.
    _flush_event()


async def run_stdio_bridge(
    *,
    url: str = DEFAULT_GATEWAY_URL,
    token: str,
    timeout_s: float = DEFAULT_CONNECT_TIMEOUT_S,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Bridge newline-delimited JSON-RPC on stdio to a gateway Streamable HTTP endpoint."""
    in_stream = sys.stdin if stdin is None else stdin
    out_stream = sys.stdout if stdout is None else stdout
    err_stream = sys.stderr if stderr is None else stderr

    session_id: str | None = None
    client_timeout = httpx.Timeout(timeout_s, connect=min(10.0, timeout_s))

    async with httpx.AsyncClient(timeout=client_timeout) as client:
        while True:
            try:
                raw_line = await anyio.to_thread.run_sync(in_stream.readline)
            except (EOFError, BrokenPipeError):
                break

            if raw_line == "":
                # Clean EOF on stdin.
                break

            stripped = raw_line.strip()
            if not stripped:
                continue

            try:
                payload = json.loads(stripped)
            except json.JSONDecodeError as exc:
                _write_json_line(
                    out_stream,
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {
                            "code": -32700,
                            "message": f"Parse error: {exc.msg}",
                        },
                    },
                )
                continue

            if not isinstance(payload, dict):
                _write_json_line(
                    out_stream,
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {
                            "code": -32600,
                            "message": "Invalid Request: expected JSON object",
                        },
                    },
                )
                continue

            has_id = "id" in payload and payload["id"] is not None
            msg_id = payload.get("id")

            headers: dict[str, str] = {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "Authorization": f"Bearer {token}",
            }
            if session_id is not None:
                headers["Mcp-Session-Id"] = session_id

            try:
                async with client.stream(
                    "POST",
                    url,
                    content=json.dumps(payload).encode("utf-8"),
                    headers=headers,
                ) as resp:
                    resp_sid = resp.headers.get("mcp-session-id")
                    if resp_sid:
                        session_id = resp_sid

                    if resp.status_code == 202:
                        # Notification accepted; no JSON-RPC response body.
                        continue

                    if 200 <= resp.status_code < 300:
                        content_type = resp.headers.get("content-type", "").lower()
                        if "text/event-stream" in content_type:
                            await _emit_sse_events(
                                resp,
                                stdout=out_stream,
                                stderr=err_stream,
                                token=token,
                            )
                        else:
                            body = await resp.aread()
                            text = body.decode("utf-8", errors="replace").strip()
                            if text:
                                try:
                                    parsed = json.loads(text)
                                except json.JSONDecodeError:
                                    _write_stderr(
                                        err_stream,
                                        "mcp-for-mcp connect: invalid JSON response from "
                                        f"gateway: {text[:200]}",
                                        token=token,
                                    )
                                else:
                                    if isinstance(parsed, Mapping):
                                        _write_json_line(out_stream, parsed)
                                    elif isinstance(parsed, list):
                                        for item in parsed:
                                            if isinstance(item, Mapping):
                                                _write_json_line(out_stream, item)
                        continue

                    err_body = (await resp.aread()).decode("utf-8", errors="replace").strip()
                    safe_detail = redact_token(err_body[:300], token)
                    err_msg = f"Gateway HTTP {resp.status_code}" + (
                        f": {safe_detail}" if safe_detail else ""
                    )
                    _write_stderr(err_stream, f"mcp-for-mcp connect: {err_msg}", token=token)
                    if has_id:
                        _write_json_line(
                            out_stream,
                            {
                                "jsonrpc": "2.0",
                                "id": msg_id,
                                "error": {
                                    "code": -32000,
                                    "message": err_msg,
                                },
                            },
                        )
            except httpx.HTTPError as exc:
                safe_err = redact_token(str(exc), token)
                _write_stderr(
                    err_stream,
                    f"mcp-for-mcp connect: transport error: {safe_err}",
                    token=token,
                )
                if has_id:
                    _write_json_line(
                        out_stream,
                        {
                            "jsonrpc": "2.0",
                            "id": msg_id,
                            "error": {
                                "code": -32000,
                                "message": f"Transport error: {safe_err}",
                            },
                        },
                    )

        # Best-effort session teardown on clean EOF.
        if session_id is not None:
            with contextlib.suppress(httpx.HTTPError):
                await client.delete(
                    url,
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Mcp-Session-Id": session_id,
                    },
                )

    return EXIT_OK


def run_connect(
    *,
    url: str = DEFAULT_GATEWAY_URL,
    token: str,
    timeout_s: float = DEFAULT_CONNECT_TIMEOUT_S,
) -> int:
    """Synchronous wrapper running ``run_stdio_bridge`` until EOF or signal."""
    try:
        return asyncio.run(
            run_stdio_bridge(
                url=url,
                token=token,
                timeout_s=timeout_s,
            )
        )
    except KeyboardInterrupt:
        return EXIT_OK
    except Exception as exc:
        _write_stderr(
            sys.stderr,
            f"mcp-for-mcp connect: fatal error: {exc}",
            token=token,
        )
        return EXIT_ERROR


__all__ = [
    "DEFAULT_CONNECT_TIMEOUT_S",
    "DEFAULT_GATEWAY_URL",
    "EXIT_CONFIG_ERROR",
    "EXIT_ERROR",
    "EXIT_OK",
    "redact_token",
    "resolve_token",
    "run_connect",
    "run_stdio_bridge",
]
