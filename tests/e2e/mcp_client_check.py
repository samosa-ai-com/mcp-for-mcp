"""Real Python ``fastmcp.Client`` verifier invoked by Playwright E2E tests."""

from __future__ import annotations

import asyncio
import json
import sys

from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError


async def _run(mcp_url: str, token: str, expected_tool: str, secret_arg: str) -> dict[str, object]:
    transport = StreamableHttpTransport(
        url=mcp_url,
        headers={"Authorization": f"Bearer {token}"},
    )
    async with Client(transport) as client:
        tools = await client.list_tools()
        tool_names = [t.name for t in tools]
        if tool_names != [expected_tool]:
            raise AssertionError(
                f"Expected only [{expected_tool!r}], got {tool_names!r}"
            )

        payload_text = f"e2e-ping {secret_arg}"
        result = await client.call_tool(expected_tool, {"text": payload_text})
        text_parts = [getattr(c, "text", "") for c in result.content]
        joined = "".join(text_parts)
        if payload_text not in joined:
            raise AssertionError(f"Unexpected echo output: {joined!r}")

        # Also verify a denied sibling tool is rejected
        denied_rejected = False
        denied_tool = expected_tool.rsplit("__", 1)[0] + "__add"
        try:
            await client.call_tool(denied_tool, {"a": 1, "b": 2})
        except (ToolError, Exception):
            denied_rejected = True

        if not denied_rejected:
            raise AssertionError(f"Expected denied tool {denied_tool!r} to be rejected")

    return {
        "tools": tool_names,
        "echo_ok": True,
        "denied_rejected": denied_rejected,
    }


def main() -> int:
    if len(sys.argv) != 5:
        print(
            "Usage: mcp_client_check.py <mcp_url> <token> <expected_tool> <secret_arg>",
            file=sys.stderr,
        )
        return 2

    mcp_url, token, expected_tool, secret_arg = sys.argv[1:5]
    summary = asyncio.run(_run(mcp_url, token, expected_tool, secret_arg))
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
