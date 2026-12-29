"""CLI package for `mcp-for-mcp` / `mfm`."""

from mcp_for_mcp.cli.connect import (
    DEFAULT_GATEWAY_URL,
    EXIT_CONFIG_ERROR,
    EXIT_ERROR,
    EXIT_OK,
    resolve_token,
    run_stdio_bridge,
)
from mcp_for_mcp.cli.main import app, main

__all__ = [
    "DEFAULT_GATEWAY_URL",
    "EXIT_CONFIG_ERROR",
    "EXIT_ERROR",
    "EXIT_OK",
    "app",
    "main",
    "resolve_token",
    "run_stdio_bridge",
]
