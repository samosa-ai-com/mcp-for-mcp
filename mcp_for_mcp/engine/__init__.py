"""FastMCP adapter boundary (`mcp_for_mcp/engine/`).

Boundary contract:
- Only modules inside `mcp_for_mcp/engine/` may import `fastmcp.*` or `mcp.*`.
- All other packages (`config.py`, `db/`, `vault/`, `auth/`, `http/`, `supervisor/`,
  `api/`, `importers/`, `cli/`) must depend exclusively on `mcp_for_mcp/engine/`
  protocols and DTOs without leaking FastMCP/MCP types in public signatures.
- Use only public FastMCP 4.2.10 composition APIs (zero monkey-patching of internals).
"""

from __future__ import annotations

from mcp_for_mcp.engine.audit_middleware import (
    DEFAULT_AUDIT_MAX_ROWS,
    DEFAULT_AUDIT_RETENTION_DAYS,
    MAX_AUDIT_ARG_CHARS,
    AuditMiddleware,
    AuditRepoLike,
    prune_audit_logs,
    redact_and_truncate_args,
)
from mcp_for_mcp.engine.auth_middleware import (
    CALLER_AUTH_HEADERS,
    GatewayAuthMiddleware,
    PolicyTokenVerifier,
    extract_client_token_from_headers,
    strip_caller_auth_headers,
)
from mcp_for_mcp.engine.discovery import (
    DEFAULT_BM25_MAX_RESULTS,
    DEFAULT_CALL_TOOL_NAME,
    DEFAULT_SEARCH_TOOL_NAME,
    AgentBM25DiscoveryManager,
    AgentDiscoveryConfig,
    DiscoveryMiddleware,
)
from mcp_for_mcp.engine.namespace import (
    MAX_EXPOSED_TOOL_NAME_LENGTH,
    RESERVED_META_TOOL_NAMES,
    RESERVED_META_TOOL_PREFIX,
    SLUG_RE,
    GatewayNamespaceTransform,
    InvalidSlugError,
    NamespacedToolName,
    ReservedToolNameError,
    ToolNameAliasTable,
    format_namespaced_tool_name,
    is_reserved_meta_tool_name,
    parse_namespaced_name,
    parse_namespaced_uri,
    validate_exposed_tool_name,
    validate_server_slug,
)
from mcp_for_mcp.engine.registry import (
    DEFAULT_DRAIN_POLL_INTERVAL_S,
    DEFAULT_DRAIN_TIMEOUT_S,
    BroadcastEraReport,
    DrainableProvider,
    HotSwappableAggregateProvider,
    RegistryLifecycleMiddleware,
    ServerCatalogSyncResult,
    UpstreamRegistry,
)
from mcp_for_mcp.engine.transports import (
    SessionModeKind,
    UpstreamSpec,
    UpstreamTransportKind,
    build_upstream_provider,
    build_upstream_transport,
)

__all__ = [
    "AgentBM25DiscoveryManager",
    "AgentDiscoveryConfig",
    "AuditMiddleware",
    "AuditRepoLike",
    "BroadcastEraReport",
    "CALLER_AUTH_HEADERS",
    "DEFAULT_AUDIT_MAX_ROWS",
    "DEFAULT_AUDIT_RETENTION_DAYS",
    "DEFAULT_BM25_MAX_RESULTS",
    "DEFAULT_CALL_TOOL_NAME",
    "DEFAULT_DRAIN_POLL_INTERVAL_S",
    "DEFAULT_DRAIN_TIMEOUT_S",
    "DEFAULT_SEARCH_TOOL_NAME",
    "DiscoveryMiddleware",
    "DrainableProvider",
    "GatewayAuthMiddleware",
    "GatewayNamespaceTransform",
    "HotSwappableAggregateProvider",
    "InvalidSlugError",
    "MAX_AUDIT_ARG_CHARS",
    "MAX_EXPOSED_TOOL_NAME_LENGTH",
    "NamespacedToolName",
    "PolicyTokenVerifier",
    "RESERVED_META_TOOL_NAMES",
    "RESERVED_META_TOOL_PREFIX",
    "RegistryLifecycleMiddleware",
    "ReservedToolNameError",
    "SLUG_RE",
    "ServerCatalogSyncResult",
    "SessionModeKind",
    "ToolNameAliasTable",
    "UpstreamRegistry",
    "UpstreamSpec",
    "UpstreamTransportKind",
    "build_upstream_provider",
    "build_upstream_transport",
    "extract_client_token_from_headers",
    "format_namespaced_tool_name",
    "is_reserved_meta_tool_name",
    "parse_namespaced_name",
    "parse_namespaced_uri",
    "prune_audit_logs",
    "redact_and_truncate_args",
    "strip_caller_auth_headers",
    "validate_exposed_tool_name",
    "validate_server_slug",
]
