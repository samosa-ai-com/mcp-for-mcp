"""Live upstream session counts shared by the Overview and Servers endpoints."""

from __future__ import annotations

from mcp_for_mcp.db.repositories import UpstreamServer, UpstreamTransport
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.supervisor.pool import StdioProcessPool


def count_active_sessions(
    server: UpstreamServer,
    *,
    registry: UpstreamRegistry,
    pool: StdioProcessPool | None,
) -> int:
    """Return how many live sessions the gateway holds to one upstream server.

    Pooled stdio servers count their running processes (shared and per-session). Any other
    mounted server counts as one session, and a disabled server always counts as zero.
    """
    if not server.enabled:
        return 0
    if pool is not None and server.transport == UpstreamTransport.STDIO:
        return pool.stats().per_server_counts.get(server.slug, 0)
    return 1 if registry.get_spec(server.slug) is not None else 0
