"""Thin transport & proxy-provider factory helpers wrapping FastMCP 4.2.10 transports.

Constructs `StdioTransport`, `StreamableHttpTransport`, `SSETransport`, and `ProxyProvider`
from `UpstreamSpec`. Process pooling, supervision, circuit breaking, and the
hot-reload registry live in `mcp_for_mcp.supervisor` and
`mcp_for_mcp.engine.registry`.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from contextlib import AbstractAsyncContextManager, suppress
from typing import Any, Literal

import anyio
from fastmcp.client import Client
from fastmcp.client.transports import SSETransport, StdioTransport, StreamableHttpTransport
from fastmcp.server.dependencies import get_context
from fastmcp.server.providers.base import Provider
from fastmcp.server.providers.proxy import ProxyClient, ProxyProvider
from pydantic import BaseModel, ConfigDict, Field, field_validator

from mcp_for_mcp.engine.namespace import (
    GatewayNamespaceTransform,
    ToolNameAliasTable,
    validate_server_slug,
)

UpstreamTransportKind = Literal["stdio", "streamable_http", "sse"]
SessionModeKind = Literal["shared_pool", "per_session"]
StartupModeKind = Literal["eager", "on_demand"]
RestartPolicyKind = Literal["always", "on_failure", "never"]


class UpstreamSpec(BaseModel):
    """Engine-level upstream configuration DTO decoupled from SQLite/FastMCP types."""

    model_config = ConfigDict(frozen=True)

    slug: str
    transport: UpstreamTransportKind
    command: str | None = None
    args: tuple[str, ...] = ()
    cwd: str | None = None
    env: dict[str, str] = Field(default_factory=dict)
    url: str | None = None
    headers: dict[str, str] = Field(default_factory=dict)
    accept_encoding_identity: bool = False
    session_mode: SessionModeKind = "shared_pool"
    request_timeout_s: int = Field(default=60, ge=1, le=3600)
    keep_alive: bool = True
    # ``None`` means "use the process pool's default cap".
    max_sessions: int | None = Field(default=None, ge=1)
    startup_mode: StartupModeKind = "eager"
    restart_policy: RestartPolicyKind = "on_failure"

    @field_validator("slug")
    @classmethod
    def _check_slug(cls, value: str) -> str:
        return validate_server_slug(value)

    @classmethod
    def from_server(
        cls,
        server: Any,
        *,
        resolved_env: Mapping[str, str] | None = None,
        resolved_headers: Mapping[str, str] | None = None,
    ) -> UpstreamSpec:
        """Build an `UpstreamSpec` from a DB `UpstreamServer` model (or duck-typed equivalent)."""
        raw_args = getattr(server, "args_json", "[]")
        parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else list(raw_args)
        if not isinstance(parsed_args, list) or not all(isinstance(a, str) for a in parsed_args):
            raise ValueError("Upstream args_json must decode to a list of strings")

        return cls(
            slug=str(server.slug),
            transport=str(server.transport),  # type: ignore[arg-type]
            command=getattr(server, "command", None),
            args=tuple(parsed_args),
            cwd=getattr(server, "cwd", None),
            env=dict(resolved_env or {}),
            url=getattr(server, "url", None),
            headers=dict(resolved_headers or {}),
            accept_encoding_identity=bool(getattr(server, "accept_encoding_identity", False)),
            session_mode=str(getattr(server, "session_mode", "shared_pool")),  # type: ignore[arg-type]
            request_timeout_s=int(getattr(server, "request_timeout_s", 60)),
            max_sessions=getattr(server, "max_sessions", None),
            startup_mode=str(getattr(server, "startup_mode", "eager")),  # type: ignore[arg-type]
            restart_policy=str(getattr(server, "restart_policy", "on_failure")),  # type: ignore[arg-type]
        )


def _build_upstream_headers(spec: UpstreamSpec) -> dict[str, str] | None:
    headers = dict(spec.headers)
    if spec.accept_encoding_identity:
        has_accept_encoding = any(k.lower() == "accept-encoding" for k in headers)
        if not has_accept_encoding:
            headers["Accept-Encoding"] = "identity"
    return headers or None


def _validate_http_url(url: str | None, transport_name: str) -> str:
    if not url or not url.strip():
        raise ValueError(f"{transport_name} transport requires a non-empty url")
    stripped = url.strip()
    if not (stripped.startswith("http://") or stripped.startswith("https://")):
        raise ValueError(f"{transport_name} url must start with http:// or https://: {url!r}")
    return stripped


def build_upstream_transport(
    spec: UpstreamSpec,
) -> StdioTransport | StreamableHttpTransport | SSETransport:
    """Construct a FastMCP client transport from an `UpstreamSpec`."""
    validate_server_slug(spec.slug)

    if spec.transport == "stdio":
        if not spec.command or not spec.command.strip():
            raise ValueError("stdio transport requires a non-empty command")
        return StdioTransport(
            command=spec.command,
            args=list(spec.args),
            env=dict(spec.env) if spec.env else None,
            cwd=spec.cwd,
            keep_alive=spec.keep_alive,
        )

    if spec.transport == "streamable_http":
        url = _validate_http_url(spec.url, "streamable_http")
        return StreamableHttpTransport(
            url=url,
            headers=_build_upstream_headers(spec),
        )

    if spec.transport == "sse":
        url = _validate_http_url(spec.url, "sse")
        return SSETransport(
            url=url,
            headers=_build_upstream_headers(spec),
            sse_read_timeout=float(spec.request_timeout_s),
        )

    raise ValueError(f"Unsupported transport: {spec.transport!r}")


async def _disconnect_client_and_transport(client: Client[Any], transport: Any) -> None:
    """Best-effort shielded disconnect of a proxy client and its underlying transport."""
    with anyio.CancelScope(shield=True):
        with suppress(Exception):
            await client._disconnect(force=True)
        if hasattr(transport, "disconnect"):
            with suppress(Exception):
                await transport.disconnect()


class _PerSessionClientFactory:
    """Per-connection client factory that isolates transports and supports registry teardown."""

    def __init__(self, spec: UpstreamSpec) -> None:
        self._spec = spec
        self._caches: dict[Any, tuple[ProxyClient[Any], Any]] = {}

    def __call__(self) -> Client[Any]:
        try:
            session = get_context().session
            connection = getattr(session, "_connection", None)
        except RuntimeError:
            connection = None

        if connection is None:
            # Outside a client session (e.g. startup catalog sync), use a one-shot client.
            one_shot_spec = (
                self._spec.model_copy(update={"keep_alive": False})
                if self._spec.transport == "stdio" and self._spec.keep_alive
                else self._spec
            )
            return ProxyClient(
                build_upstream_transport(one_shot_spec),
                forward_incoming_headers=False,
            )

        cached = self._caches.get(connection)
        if cached is not None:
            return cached[0]

        transport = build_upstream_transport(self._spec)
        client = ProxyClient(transport, forward_incoming_headers=False)
        self._caches[connection] = (client, transport)

        async def _on_connection_exit() -> None:
            entry = self._caches.pop(connection, None)
            if entry is not None:
                await _disconnect_client_and_transport(entry[0], entry[1])

        connection.exit_stack.push_async_callback(_on_connection_exit)
        return client

    async def close(self) -> None:
        """Teardown all active per-session clients and transports."""
        entries = list(self._caches.values())
        self._caches.clear()
        for client, transport in entries:
            await _disconnect_client_and_transport(client, transport)


def _make_per_session_client_factory(spec: UpstreamSpec) -> _PerSessionClientFactory:
    """Create a per-connection client factory that isolates transports across sessions."""
    return _PerSessionClientFactory(spec)


class _PooledClientHandle:
    """Async context manager holding a ``StdioProcessPool`` shared slot for one MCP call."""

    def __init__(self, cm: AbstractAsyncContextManager[ProxyClient[Any]]) -> None:
        self._cm = cm
        self._client: ProxyClient[Any] | None = None

    async def __aenter__(self) -> ProxyClient[Any]:
        client = await self._cm.__aenter__()
        try:
            await client.__aenter__()
        except BaseException:
            await self._cm.__aexit__(None, None, None)
            raise
        self._client = client
        return client

    async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        client = self._client
        self._client = None
        try:
            if client is not None:
                await client.__aexit__(exc_type, exc_val, exc_tb)
        finally:
            await self._cm.__aexit__(exc_type, exc_val, exc_tb)

    def __getattr__(self, name: str) -> Any:
        if self._client is None:
            raise AttributeError(name)
        return getattr(self._client, name)


class _PooledOneShotSessionHandle:
    """One-shot ``per_session`` pool handle used outside a client connection (e.g. catalog sync)."""

    def __init__(
        self,
        pool_backend: Any,
        session_closer: Any,
        slug: str,
        session_id: str,
    ) -> None:
        self._pool_backend = pool_backend
        self._session_closer = session_closer
        self._slug = slug
        self._session_id = session_id
        self._client: Client[Any] | None = None

    async def __aenter__(self) -> Client[Any]:
        client = await self._pool_backend.get_session_client(self._slug, self._session_id)
        try:
            await client.__aenter__()
        except BaseException:
            if self._session_closer is not None:
                with anyio.CancelScope(shield=True), suppress(Exception):
                    await self._session_closer.close_session(self._slug, self._session_id)
            raise
        self._client = client
        return client

    async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        client = self._client
        self._client = None
        try:
            if client is not None:
                await client.__aexit__(exc_type, exc_val, exc_tb)
        finally:
            if self._session_closer is not None:
                with anyio.CancelScope(shield=True), suppress(Exception):
                    await self._session_closer.close_session(self._slug, self._session_id)

    def __getattr__(self, name: str) -> Any:
        if self._client is None:
            raise AttributeError(name)
        return getattr(self._client, name)


class _PooledPerSessionClientFactory:
    """Pool-backed ``per_session`` client factory for stdio upstreams."""

    def __init__(
        self,
        spec: UpstreamSpec,
        pool_backend: Any,
        session_closer: Any,
    ) -> None:
        self._spec = spec
        self._pool_backend = pool_backend
        self._session_closer = session_closer
        self._session_ids: dict[Any, str] = {}

    async def __call__(self) -> Any:
        try:
            session = get_context().session
            connection = getattr(session, "_connection", None)
        except RuntimeError:
            connection = None

        if connection is None:
            return _PooledOneShotSessionHandle(
                self._pool_backend,
                self._session_closer,
                self._spec.slug,
                f"oneshot-{uuid.uuid4().hex}",
            )

        session_id = self._session_ids.get(connection)
        if session_id is None:
            session_id = f"conn-{uuid.uuid4().hex}"
            self._session_ids[connection] = session_id

            async def _on_connection_exit() -> None:
                sid = self._session_ids.pop(connection, None)
                if sid is not None and self._session_closer is not None:
                    with anyio.CancelScope(shield=True), suppress(Exception):
                        await self._session_closer.close_session(self._spec.slug, sid)

            connection.exit_stack.push_async_callback(_on_connection_exit)

        return await self._pool_backend.get_session_client(self._spec.slug, session_id)

    async def close(self) -> None:
        """Close all tracked pool sessions for this provider."""
        entries = list(self._session_ids.items())
        self._session_ids.clear()
        if self._session_closer is not None:
            with anyio.CancelScope(shield=True):
                for _, sid in entries:
                    with suppress(Exception):
                        await self._session_closer.close_session(self._spec.slug, sid)


def build_upstream_provider(
    spec: UpstreamSpec,
    *,
    alias_table: ToolNameAliasTable | None = None,
    wrap_namespace: bool = True,
    cache_ttl: float | None = None,
    pool_health_adapter: Any = None,
    process_pool: Any = None,
) -> Provider:
    """Construct a FastMCP `ProxyProvider` (optionally wrapped in `GatewayNamespaceTransform`).

    Sets `forward_incoming_headers=False` so inbound caller credentials (`Authorization`,
    `X-API-Key`, `Cookie`, etc.) are never forwarded to upstream servers.
    When ``pool_health_adapter`` or ``process_pool`` is supplied for a ``stdio``
    upstream, all calls route through the bounded pool rather than bypassing it.
    """
    pool_backend = pool_health_adapter if pool_health_adapter is not None else process_pool
    session_closer = getattr(pool_health_adapter, "pool", None) or process_pool

    if spec.transport == "stdio" and pool_backend is not None:
        if spec.session_mode == "per_session":
            provider: Provider = ProxyProvider(
                client_factory=_PooledPerSessionClientFactory(
                    spec, pool_backend, session_closer
                ),
                cache_ttl=cache_ttl,
            )
        else:
            async def _shared_pool_client_factory() -> Any:
                return _PooledClientHandle(pool_backend.acquire_shared(spec.slug))

            provider = ProxyProvider(
                client_factory=_shared_pool_client_factory,
                cache_ttl=cache_ttl,
            )
    elif spec.session_mode == "per_session":
        provider = ProxyProvider(
            client_factory=_make_per_session_client_factory(spec),
            cache_ttl=cache_ttl,
        )
    else:
        transport = build_upstream_transport(spec)
        proxy_client = ProxyClient(transport, forward_incoming_headers=False)
        provider = ProxyProvider(
            client_factory=proxy_client.new,
            cache_ttl=cache_ttl,
        )

    if wrap_namespace:
        return provider.wrap_transform(
            GatewayNamespaceTransform(spec.slug, alias_table=alias_table)
        )
    return provider
