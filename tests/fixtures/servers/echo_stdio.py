"""Deterministic stdio MCP fixture server with tools, resources, and prompts."""

from __future__ import annotations

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError

mcp = FastMCP("echo-stdio-fixture")


@mcp.tool
def add(a: int, b: int) -> int:
    """Add two integers."""
    return a + b


@mcp.tool
def echo(text: str) -> str:
    """Echo input text verbatim."""
    return text


@mcp.tool
def fail_tool(message: str = "intentional failure") -> str:
    """Always fail with a deterministic ToolError."""
    raise ToolError(message)


@mcp.resource("echo://info")
def get_info() -> str:
    """Return static fixture metadata."""
    return "echo-stdio-fixture-v1"


@mcp.resource("echo://items/{item_id}")
def get_item(item_id: str) -> str:
    """Return a deterministic item representation."""
    return f"item:{item_id}"


@mcp.prompt
def greet_prompt(name: str = "world") -> str:
    """Return a deterministic greeting prompt."""
    return f"Say hello to {name}."


if __name__ == "__main__":
    mcp.run(transport="stdio")
