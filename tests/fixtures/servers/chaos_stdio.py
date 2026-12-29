"""Chaos stdio MCP fixture server for crash, noisy stdout, hang, and stderr tests."""

from __future__ import annotations

import argparse
import asyncio
import os
import sys

from fastmcp import FastMCP

mcp = FastMCP("chaos-stdio-fixture")


@mcp.tool
def ping() -> str:
    """Return pong to verify baseline responsiveness."""
    return "pong"


@mcp.tool
def crash_on_call(exit_code: int = 1) -> str:
    """Immediately terminate the server process with ``exit_code``."""
    sys.stderr.write(f"chaos-stdio: crashing with exit_code={exit_code}\n")
    sys.stderr.flush()
    sys.stdout.flush()
    os._exit(exit_code)


@mcp.tool
def noisy_stdout(lines: int = 3) -> str:
    """Write non-JSON noise lines to stdout and flush."""
    for idx in range(lines):
        sys.stdout.write(f"NOISY_NON_JSON_STDOUT_LINE_{idx}\n")
    sys.stdout.flush()
    return f"emitted-{lines}-noisy-lines"


@mcp.tool
async def hang(seconds: float = 5.0) -> str:
    """Sleep asynchronously for ``seconds`` to trigger client/gateway timeouts."""
    await asyncio.sleep(seconds)
    return "woke-up"


@mcp.tool
def emit_stderr(marker: str = "FAKE_TEST_SECRET_MARKER_12345") -> str:
    """Write a marker string to stderr for ring-buffer and redaction tests."""
    sys.stderr.write(f"chaos-stderr: {marker}\n")
    sys.stderr.flush()
    return "stderr-emitted"


def main() -> None:
    parser = argparse.ArgumentParser(description="Chaos stdio MCP fixture server")
    parser.add_argument(
        "--crash-on-boot",
        action="store_true",
        default=os.environ.get("MFM_CHAOS_CRASH_BOOT") == "1",
        help="Exit immediately with code 1 before starting MCP stdio loop.",
    )
    parser.add_argument(
        "--noisy-on-boot",
        action="store_true",
        default=os.environ.get("MFM_CHAOS_NOISY_BOOT") == "1",
        help="Emit non-JSON stdout line before starting MCP stdio loop.",
    )
    args = parser.parse_args()

    if args.noisy_on_boot:
        sys.stdout.write("NOISY_BOOT_LINE_NOT_JSON\n")
        sys.stdout.flush()

    if args.crash_on_boot:
        sys.stderr.write("chaos-stdio: crashing on boot\n")
        sys.stderr.flush()
        os._exit(1)

    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
