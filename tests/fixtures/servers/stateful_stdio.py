"""Deterministic stateful stdio MCP fixture server for per-session isolation tests."""

from __future__ import annotations

import os
import uuid

from fastmcp import FastMCP

mcp = FastMCP("stateful-stdio-fixture")

_COUNTER: int = 0
_INSTANCE_TOKEN: str = uuid.uuid4().hex


@mcp.tool
def counter(increment: int = 1) -> int:
    """Increment the in-memory counter by ``increment`` and return the new value."""
    global _COUNTER
    _COUNTER += increment
    return _COUNTER


@mcp.tool
def get_pid() -> int:
    """Return the current OS process ID of this stdio server."""
    return os.getpid()


@mcp.tool
def get_instance_token() -> str:
    """Return a per-process random token generated at server startup."""
    return _INSTANCE_TOKEN


@mcp.tool
def reset() -> int:
    """Reset the in-memory counter to 0 and return 0."""
    global _COUNTER
    _COUNTER = 0
    return _COUNTER


if __name__ == "__main__":
    mcp.run(transport="stdio")
