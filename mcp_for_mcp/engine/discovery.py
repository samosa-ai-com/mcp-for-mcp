"""Per-agent lazy tool discovery via FastMCP ``BM25SearchTransform``.

Applies FastMCP's ``BM25SearchTransform`` strictly **after** ``GatewayAuthMiddleware``
policy filtering so denied tools are never indexed, searchable, or callable in
``lazy_bm25`` mode, while ``direct`` mode agents receive the full policy-filtered
catalog unchanged.
"""

from __future__ import annotations

from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

import mcp.types as mt
from fastmcp.server.auth import AccessToken
from fastmcp.server.dependencies import get_access_token, get_http_headers, get_http_request
from fastmcp.server.middleware import CallNext, Middleware, MiddlewareContext
from fastmcp.server.transforms.search import BM25SearchTransform
from fastmcp.tools.base import Tool, ToolResult

from mcp_for_mcp.db.repositories import DiscoveryMode
from mcp_for_mcp.engine.auth_middleware import extract_client_token_from_headers

DEFAULT_BM25_MAX_RESULTS = 5
DEFAULT_SEARCH_TOOL_NAME = "search_tools"
DEFAULT_CALL_TOOL_NAME = "call_tool"


@dataclass(frozen=True, slots=True)
class AgentDiscoveryConfig:
    """Normalized per-agent discovery configuration."""

    agent_id: str
    discovery_mode: DiscoveryMode = DiscoveryMode.DIRECT
    pinned_tools: tuple[str, ...] = ()
    max_results: int = DEFAULT_BM25_MAX_RESULTS


class AgentBM25DiscoveryManager:
    """Maintains per-agent ``BM25SearchTransform`` instances keyed by config."""

    def __init__(
        self,
        *,
        default_max_results: int = DEFAULT_BM25_MAX_RESULTS,
        search_tool_name: str = DEFAULT_SEARCH_TOOL_NAME,
        call_tool_name: str = DEFAULT_CALL_TOOL_NAME,
    ) -> None:
        self._default_max_results = default_max_results
        self._search_tool_name = search_tool_name
        self._call_tool_name = call_tool_name
        self._transforms: dict[tuple[str, tuple[str, ...], int], BM25SearchTransform] = {}

    @property
    def search_tool_name(self) -> str:
        return self._search_tool_name

    @property
    def call_tool_name(self) -> str:
        return self._call_tool_name

    def get_transform(
        self,
        agent_id: str,
        *,
        pinned_tools: Sequence[str] = (),
        max_results: int | None = None,
    ) -> BM25SearchTransform:
        """Return (or create) the ``BM25SearchTransform`` for ``agent_id``."""
        effective_max = (
            max_results if max_results is not None else self._default_max_results
        )
        pinned_key = tuple(pinned_tools)
        cache_key = (agent_id, pinned_key, effective_max)
        transform = self._transforms.get(cache_key)
        if transform is None:
            # Drop stale configs for the same agent_id when pinned_tools/max_results change.
            for existing_key in [k for k in self._transforms if k[0] == agent_id]:
                self._transforms.pop(existing_key, None)
            transform = BM25SearchTransform(
                max_results=effective_max,
                always_visible=list(pinned_key),
                search_tool_name=self._search_tool_name,
                call_tool_name=self._call_tool_name,
            )
            self._transforms[cache_key] = transform
        return transform

    def invalidate_agent(self, agent_id: str) -> None:
        """Remove any cached transform for ``agent_id``."""
        for key in [k for k in self._transforms if k[0] == agent_id]:
            self._transforms.pop(key, None)

    def clear(self) -> None:
        """Clear all cached per-agent transforms."""
        self._transforms.clear()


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


def _is_lazy_bm25_principal(principal: Any | None) -> bool:
    if principal is None:
        return False
    mode = getattr(principal, "discovery_mode", DiscoveryMode.DIRECT)
    return str(mode) == DiscoveryMode.LAZY_BM25.value


class DiscoveryMiddleware(Middleware):
    """Per-agent ``BM25SearchTransform`` middleware applied **after** policy filtering.

    Register this middleware **before** ``GatewayAuthMiddleware`` in ``FastMCP(middleware=[...])``:
    - On ``tools/list``, ``call_next`` runs ``GatewayAuthMiddleware`` first so ``tools``
      contains only policy-allowed tools. If the caller's principal uses
      ``discovery_mode == 'lazy_bm25'``, those allowed tools are collapsed via the agent's
      ``BM25SearchTransform`` into ``[*pinned_allowed, search_tools, call_tool]``.
      ``direct`` mode principals receive the policy-filtered list unchanged.
    - On ``tools/call``, when a ``lazy_bm25`` principal invokes ``search_tools`` or
      ``call_tool``, this middleware executes the synthetic tool under a re-entrant
      bypass ``ContextVar`` so ``BM25SearchTransform.get_tool_catalog(ctx)`` reads the
      ``GatewayAuthMiddleware``-filtered catalog without re-collapsing it. Denied tools
      are therefore absent from both ``search_tools`` results and ``call_tool`` dispatch.
    """

    def __init__(
        self,
        policy_engine: Any = None,
        *,
        manager: AgentBM25DiscoveryManager | None = None,
        max_results: int = DEFAULT_BM25_MAX_RESULTS,
    ) -> None:
        self._policy_engine = policy_engine
        self._manager = manager or AgentBM25DiscoveryManager(
            default_max_results=max_results
        )
        self._bypass: ContextVar[bool] = ContextVar(
            f"_mfm_discovery_bypass_{id(self)}", default=False
        )

    @property
    def manager(self) -> AgentBM25DiscoveryManager:
        return self._manager

    def _resolve_principal(self) -> Any | None:
        token: AccessToken | None = get_access_token()
        if token is not None:
            principal = token.claims.get("principal")
            if principal is not None:
                return principal

        if self._policy_engine is None:
            return None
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

    def _transform_for_principal(self, principal: Any) -> BM25SearchTransform:
        agent_id = str(getattr(principal, "agent_id", "default"))
        pinned = tuple(getattr(principal, "pinned_tools", ()) or ())
        return self._manager.get_transform(agent_id, pinned_tools=pinned)

    async def on_list_tools(
        self,
        context: MiddlewareContext[mt.ListToolsRequest],
        call_next: CallNext[mt.ListToolsRequest, Sequence[Tool]],
    ) -> Sequence[Tool]:
        # Policy filtering happens inside call_next (GatewayAuthMiddleware).
        allowed_tools = await call_next(context)
        if self._bypass.get():
            return allowed_tools

        principal = self._resolve_principal()
        if not _is_lazy_bm25_principal(principal):
            return allowed_tools

        transform = self._transform_for_principal(principal)
        return await transform.transform_tools(allowed_tools)

    async def on_call_tool(
        self,
        context: MiddlewareContext[mt.CallToolRequestParams],
        call_next: CallNext[mt.CallToolRequestParams, ToolResult],
    ) -> ToolResult:
        if self._bypass.get():
            return await call_next(context)

        tool_name = context.message.name
        if tool_name not in (
            self._manager.search_tool_name,
            self._manager.call_tool_name,
        ):
            return await call_next(context)

        principal = self._resolve_principal()
        if not _is_lazy_bm25_principal(principal):
            # Direct-mode agents cannot invoke synthetic lazy-discovery meta-tools.
            return await call_next(context)

        transform = self._transform_for_principal(principal)
        if tool_name == self._manager.search_tool_name:
            synthetic_tool = transform._make_search_tool()
        else:
            synthetic_tool = transform._make_call_tool()

        bypass_token = self._bypass.set(True)
        try:
            return await synthetic_tool._run(dict(context.message.arguments or {}))
        finally:
            self._bypass.reset(bypass_token)
