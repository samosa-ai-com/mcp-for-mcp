"""Controlled stdio MCP fixture exposing safe environment-boundary probes only.

Never returns environment variable values; exposes only key names, presence
booleans, and constant-time SHA-256 digest comparisons.
"""

from __future__ import annotations

import hashlib
import hmac
import os

from fastmcp import FastMCP

mcp = FastMCP("env-probe-stdio-fixture")


@mcp.tool
def env_has(name: str) -> bool:
    """Return True if ``name`` is present in the child process environment."""
    return name in os.environ


@mcp.tool
def env_keys() -> list[str]:
    """Return sorted environment variable names (keys only, never values)."""
    return sorted(os.environ.keys())


@mcp.tool
def env_value_matches_sha256(name: str, expected_sha256_hex: str) -> bool:
    """Return True if ``env[name]`` exists and its SHA-256 matches ``expected_sha256_hex``."""
    value = os.environ.get(name)
    if value is None:
        return False
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()
    return hmac.compare_digest(digest, expected_sha256_hex.lower())


if __name__ == "__main__":
    mcp.run(transport="stdio")
