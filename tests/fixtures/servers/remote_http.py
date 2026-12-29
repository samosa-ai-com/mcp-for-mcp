"""Streamable HTTP MCP fixture server with header-echo and 404 session-drop mode."""

from __future__ import annotations

import argparse
import os
from collections import defaultdict
from dataclasses import dataclass, field

import uvicorn
from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


@dataclass
class _DropState:
    drop_after_requests: int = 0
    armed_sessions: set[str] = field(default_factory=set)
    dropped_sessions: set[str] = field(default_factory=set)
    session_counts: dict[str, int] = field(default_factory=lambda: defaultdict(int))
    arm_next_stateless: bool = False
    stateless_count: int = 0


class SessionDropMiddleware:
    """ASGI middleware that simulates Streamable HTTP 404 session expiration."""

    def __init__(self, app: ASGIApp, state: _DropState) -> None:
        self.app = app
        self.state = state

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {
            k.decode("latin-1").lower(): v.decode("latin-1")
            for k, v in scope.get("headers", [])
        }
        session_id = headers.get("mcp-session-id")

        if session_id:
            if session_id in self.state.dropped_sessions or session_id in self.state.armed_sessions:
                self.state.armed_sessions.discard(session_id)
                self.state.dropped_sessions.add(session_id)
                resp = JSONResponse(
                    {"error": "Session not found", "session_id": session_id},
                    status_code=404,
                )
                await resp(scope, receive, send)
                return

            if self.state.drop_after_requests > 0:
                self.state.session_counts[session_id] += 1
                if self.state.session_counts[session_id] >= self.state.drop_after_requests:
                    self.state.dropped_sessions.add(session_id)
                    resp = JSONResponse(
                        {"error": "Session expired", "session_id": session_id},
                        status_code=404,
                    )
                    await resp(scope, receive, send)
                    return
        elif scope.get("method") == "POST":
            if self.state.arm_next_stateless:
                self.state.arm_next_stateless = False
                resp = JSONResponse({"error": "Session not found"}, status_code=404)
                await resp(scope, receive, send)
                return

            if self.state.drop_after_requests > 0:
                self.state.stateless_count += 1
                if self.state.stateless_count >= self.state.drop_after_requests:
                    self.state.stateless_count = 0
                    resp = JSONResponse({"error": "Session expired"}, status_code=404)
                    await resp(scope, receive, send)
                    return

        await self.app(scope, receive, send)


def build_app(drop_after_requests: int = 0) -> ASGIApp:
    """Build the Streamable HTTP FastMCP ASGI app wrapped with session-drop support."""
    mcp = FastMCP("remote-http-fixture")
    state = _DropState(drop_after_requests=drop_after_requests)

    @mcp.tool
    def echo(text: str) -> str:
        """Echo input text verbatim."""
        return text

    @mcp.tool
    def add(a: int, b: int) -> int:
        """Add two integers."""
        return a + b

    @mcp.tool
    def echo_headers() -> dict[str, str]:
        """Return all HTTP request headers received on this call (lowercased keys)."""
        return {k.lower(): v for k, v in get_http_headers(include_all=True).items()}

    @mcp.tool
    def arm_session_drop() -> str:
        """Mark the current session (or next POST request) to receive HTTP 404."""
        headers = {k.lower(): v for k, v in get_http_headers(include_all=True).items()}
        session_id = headers.get("mcp-session-id")
        if session_id:
            state.armed_sessions.add(session_id)
            return f"armed:{session_id}"
        state.arm_next_stateless = True
        return "armed:stateless"

    http_app = mcp.http_app(transport="streamable-http", path="/mcp")
    return SessionDropMiddleware(http_app, state=state)


def main() -> None:
    parser = argparse.ArgumentParser(description="Streamable HTTP MCP fixture server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument(
        "--drop-after-requests",
        type=int,
        default=int(os.environ.get("MFM_DROP_AFTER_REQUESTS", "0")),
        help="Return HTTP 404 on the Nth request (0 disables).",
    )
    args = parser.parse_args()

    app = build_app(drop_after_requests=args.drop_after_requests)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
