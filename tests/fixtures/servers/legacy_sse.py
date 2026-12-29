"""Legacy SSE MCP fixture server for backward-compatibility tests."""

from __future__ import annotations

import argparse

import uvicorn
from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_headers

mcp = FastMCP("legacy-sse-fixture")


@mcp.tool
def greet(name: str) -> str:
    """Greet someone by name."""
    return f"Hello, {name}!"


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


def main() -> None:
    parser = argparse.ArgumentParser(description="Legacy SSE MCP fixture server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()

    app = mcp.http_app(transport="sse")
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
