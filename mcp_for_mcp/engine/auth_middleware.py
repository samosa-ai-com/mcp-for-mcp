"""FastMCP token verifier and authorization middleware backed by `PolicyEngine`.

Responsibilities:
- `PolicyTokenVerifier(TokenVerifier)` authenticates bearer tokens via
  `PolicyEngine.authenticate_token` and attaches the resolved `Principal` to `AccessToken.claims`.
- `GatewayAuthMiddleware(AuthMiddleware)` double-enforces `PolicyEngine.is_allowed` across
  `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`,
  `prompts/list`, and `prompts/get` (never granting on its own).
- Provides caller credential-header stripping helpers (`Authorization`, `Proxy-Authorization`,
  `X-API-Key`, `API-Key`, `X-MFM-Token`, `Cookie`) so caller gateway tokens are never leaked
  to upstream servers.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from fastmcp.prompts.base import Prompt
from fastmcp.resources.base import Resource
from fastmcp.resources.template import ResourceTemplate
from fastmcp.server.auth import AccessToken, AuthContext, TokenVerifier
from fastmcp.server.dependencies import get_access_token, get_http_headers, get_http_request
from fastmcp.server.middleware.authorization import AuthMiddleware
from fastmcp.tools.base import Tool

from mcp_for_mcp.engine.namespace import (
    ToolNameAliasTable,
    parse_namespaced_name,
    parse_namespaced_uri,
)

CALLER_AUTH_HEADERS: frozenset[str] = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "x-api-key",
        "api-key",
        "x-mfm-token",
        "cookie",
    }
)


def strip_caller_auth_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of `headers` with all caller credential headers removed."""
    return {
        key: value
        for key, value in headers.items()
        if key.lower() not in CALLER_AUTH_HEADERS
    }


def extract_client_token_from_headers(headers: Mapping[str, str]) -> str | None:
    """Extract a bearer or `X-API-Key` token from HTTP headers, if present."""
    lowered = {k.lower(): v for k, v in headers.items()}
    auth_header = lowered.get("authorization")
    if auth_header:
        parts = auth_header.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
            return parts[1].strip()
    api_key = lowered.get("x-api-key")
    if api_key and api_key.strip():
        return api_key.strip()
    return None


def _current_client_ip() -> str | None:
    try:
        request = get_http_request()
    except RuntimeError:
        return None
    client = getattr(request, "client", None)
    if client is None:
        return None
    host = getattr(client, "host", None)
    return str(host) if host else None


class PolicyTokenVerifier(TokenVerifier):
    """FastMCP `TokenVerifier` delegating verification to `PolicyEngine.authenticate_token`."""

    def __init__(
        self,
        policy_engine: Any,
        *,
        expected_machine_slug: str | None = None,
        expected_agent_slug: str | None = None,
    ) -> None:
        super().__init__()
        self._policy_engine = policy_engine
        self._expected_machine_slug = expected_machine_slug
        self._expected_agent_slug = expected_agent_slug

    async def verify_token(self, token: str) -> AccessToken | None:
        """Verify `token` via `PolicyEngine.authenticate_token`; return `None` on failure."""
        result = self._policy_engine.authenticate_token(
            token,
            client_ip=_current_client_ip(),
            expected_machine_slug=self._expected_machine_slug,
            expected_agent_slug=self._expected_agent_slug,
        )
        if not getattr(result, "authenticated", False):
            return None
        principal = getattr(result, "principal", None)
        if principal is None:
            return None

        machine_slug = getattr(principal, "machine_slug", "unknown")
        agent_slug = getattr(principal, "agent_slug", "unknown")
        return AccessToken(
            token=token,
            client_id=f"{machine_slug}/{agent_slug}",
            scopes=[],
            claims={"principal": principal},
        )


class GatewayAuthMiddleware(AuthMiddleware):
    """FastMCP `AuthMiddleware` enforcing `PolicyEngine.is_allowed` on all MCP capabilities."""

    def __init__(
        self,
        policy_engine: Any,
        *,
        alias_table: ToolNameAliasTable | None = None,
        server_id_resolver: Callable[[str], str | None] | None = None,
    ) -> None:
        self._policy_engine = policy_engine
        self._alias_table = alias_table
        self._server_id_resolver = server_id_resolver
        super().__init__(auth=self._check_component_access)

    def _resolve_principal(self, token: AccessToken | None) -> Any | None:
        if token is not None:
            principal = token.claims.get("principal")
            if principal is not None:
                return principal

        # Fallback for HTTP requests carrying X-API-Key (or Bearer) without BearerAuthBackend.
        headers = get_http_headers(include_all=True)
        if not headers:
            return None
        raw_token = extract_client_token_from_headers(headers)
        if not raw_token:
            return None
        result = self._policy_engine.authenticate_token(
            raw_token,
            client_ip=_current_client_ip(),
        )
        if not getattr(result, "authenticated", False):
            return None
        return getattr(result, "principal", None)

    def _resolve_server_id(self, server_slug: str) -> str | None:
        if self._server_id_resolver is not None:
            return self._server_id_resolver(server_slug)
        snapshot = getattr(self._policy_engine, "snapshot", None)
        if snapshot is not None:
            servers_by_slug = getattr(snapshot, "servers_by_slug", None)
            if servers_by_slug is not None:
                server = servers_by_slug.get(server_slug)
                if server is None:
                    return None
                return getattr(server, "id", server_slug)
        return server_slug

    def _check_component_access(self, ctx: AuthContext) -> bool:
        """Strictly consume `PolicyEngine.is_allowed`; never grant on missing context."""
        token = ctx.token if ctx.token is not None else get_access_token()
        principal = self._resolve_principal(token)
        if principal is None:
            return False

        component = ctx.component
        uri_template: str | None = None

        if isinstance(component, Tool):
            parsed = parse_namespaced_name(component.name, alias_table=self._alias_table)
            if parsed is None:
                return False
            server_slug, target_name = parsed
            capability_type = "tool"
        elif isinstance(component, Prompt):
            parsed = parse_namespaced_name(component.name)
            if parsed is None:
                return False
            server_slug, target_name = parsed
            capability_type = "prompt"
        elif isinstance(component, ResourceTemplate):
            parsed = parse_namespaced_uri(component.uri_template)
            if parsed is None:
                return False
            server_slug, target_name = parsed
            capability_type = "resource"
            uri_template = target_name
        elif isinstance(component, Resource):
            parsed = parse_namespaced_uri(str(component.uri))
            if parsed is None:
                return False
            server_slug, target_name = parsed
            capability_type = "resource"
        else:
            return False

        server_id = self._resolve_server_id(server_slug)
        if server_id is None:
            return False

        decision = self._policy_engine.is_allowed(
            principal,
            server_id,
            capability_type,
            target_name,
            uri_template=uri_template,
        )
        return bool(getattr(decision, "allowed", False))
