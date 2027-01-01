"""Hot-swappable upstream registry, graceful drain, catalog sync, and list_changed broadcast.

Responsibilities:
- ``HotSwappableAggregateProvider`` subclasses FastMCP's ``AggregateProvider`` with
  ``provider_error_strategy="warn"`` so upstreams can be added, removed, and replaced
  at runtime without recreating the ``AggregateProvider`` object identity held by
  ``FastMCP`` and active clients.
- ``UpstreamRegistry`` guards every async startup, swap, and catalog sync with a
  monotonic ``generation`` counter (and per-slug generation map) so stale async
  completions from older generations never resurrect a removed or replaced server.
- Graceful drain: removed/replaced providers wait up to ``drain_timeout_s`` (default
  10.0s, with injectable clock/sleep for deterministic tests) for in-flight calls to
  complete before tearing down underlying proxy clients/transports.
- Dual-era ``tools/list_changed`` broadcast for FastMCP 4.2.10:
  1. **2026-07-28 protocol era** (``subscriptions/listen``): calls
     ``await mcp.notify_tools_changed()`` which publishes ``ToolsListChanged`` to all
     subscribed ``subscriptions/listen`` streams.
  2. **Handshake era** (``2025-11-25`` / legacy SSE): calls
     ``await session.send_tool_list_changed()`` (emitting
     ``notifications/tools/list_changed``) on every active tracked ``ServerSession``.
- Catalog sync: after (re)connecting an upstream, lists tools, resources, resource
  templates, and prompts via its provider, applies engine namespacing + ``>64``-char
  aliasing, and persists to SQLite via ``CatalogRepository`` +
  ``ToolNameAliasRepository`` while isolating per-server partial failures.
- Slow upstreams: a list request waits ``LIST_WAIT_S`` for each upstream. After that it gets
  the upstream's last known list, or none on first contact, and ``list_changed`` is sent as
  soon as the upstream has answered. One slow server therefore never blocks the others.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, Literal, Protocol
from weakref import WeakSet

import mcp.types as mt
import structlog
from fastmcp import FastMCP
from fastmcp.prompts.base import Prompt
from fastmcp.resources.base import Resource
from fastmcp.resources.template import ResourceTemplate
from fastmcp.server.dependencies import get_context
from fastmcp.server.middleware import CallNext, Middleware, MiddlewareContext
from fastmcp.server.providers.aggregate import AggregateProvider
from fastmcp.server.providers.base import Provider
from fastmcp.server.providers.proxy import ProxyClient, ProxyProvider, StatefulProxyClient
from fastmcp.tools.base import Tool, ToolResult
from fastmcp.utilities.versions import VersionSpec
from mcp_types.version import MODERN_PROTOCOL_VERSIONS

from mcp_for_mcp.db.repositories import UpstreamHealthState, utc_now_iso
from mcp_for_mcp.engine.namespace import (
    ToolNameAliasTable,
    format_namespaced_tool_name,
    parse_namespaced_name,
    parse_namespaced_uri,
    validate_server_slug,
)
from mcp_for_mcp.engine.transports import (
    SessionModeKind,
    UpstreamSpec,
    _caller_id,
    build_upstream_provider,
)

logger = structlog.get_logger(__name__)

DEFAULT_DRAIN_TIMEOUT_S = 10.0
DEFAULT_DRAIN_POLL_INTERVAL_S = 0.05

# Apps give up on a gateway that is slow to list its tools, some after 10 seconds.
LIST_WAIT_S = 5.0
# Long enough for a first `npx` or `uvx` download on a slow connection.
LOAD_TIMEOUT_S = 300.0

CapabilityKind = Literal["tools", "resources", "resource_templates", "prompts"]


class CatalogRepoLike(Protocol):
    """Duck-typed subset of ``CatalogRepository`` consumed by ``UpstreamRegistry``."""

    async def replace_tools_for_server(
        self, server_id: str, tools: Sequence[Mapping[str, Any]]
    ) -> Any: ...

    async def replace_resources_for_server(
        self, server_id: str, resources: Sequence[Mapping[str, Any]]
    ) -> Any: ...

    async def replace_prompts_for_server(
        self, server_id: str, prompts: Sequence[Mapping[str, Any]]
    ) -> Any: ...


class AliasRepoLike(Protocol):
    """Duck-typed subset of ``ToolNameAliasRepository`` consumed by ``UpstreamRegistry``."""

    async def delete_for_server(self, server_id: str) -> int: ...

    async def upsert(
        self,
        *,
        exposed_name: str,
        server_id: str,
        original_name: str,
        full_namespaced_name: str,
    ) -> Any: ...


class HealthTrackerLike(Protocol):
    """Duck-typed subset of ``HealthTracker`` consumed by ``UpstreamRegistry``."""

    def transition_to(
        self,
        target: UpstreamHealthState,
        *,
        reason: str = "",
        allow_same: bool = False,
    ) -> Any: ...


class PoolHealthAdapterLike(Protocol):
    """Duck-typed subset of ``PoolHealthAdapter`` consumed by ``UpstreamRegistry``."""

    def register_server(
        self,
        spec: UpstreamSpec,
        *,
        startup_mode: str = "eager",
        restart_policy: str = "on_failure",
        per_server_cap: int | None = None,
    ) -> tuple[Any, HealthTrackerLike]: ...

    def get_tracker(self, slug: str) -> HealthTrackerLike: ...

    async def close_server(self, slug: str) -> Any: ...


class ProcessPoolLike(Protocol):
    """Duck-typed subset of ``StdioProcessPool`` consumed by ``UpstreamRegistry``."""

    def register_server(self, spec: UpstreamSpec, *, per_server_cap: int | None = None) -> Any: ...

    async def close_server(self, slug: str) -> Any: ...


ProviderFactory = Callable[[UpstreamSpec, ToolNameAliasTable], Provider | Awaitable[Provider]]
TeardownFn = Callable[[str, Provider], Awaitable[None] | None]
BroadcastListener = Callable[["BroadcastEraReport"], Awaitable[None] | None]
ClockFn = Callable[[], float]
SleepFn = Callable[[float], Awaitable[Any]]


@dataclass(frozen=True, slots=True)
class ServerCatalogSyncResult:
    """Result of syncing one upstream server's discovered capabilities into SQLite."""

    server_id: str
    slug: str
    generation: int
    tools_count: int = 0
    resources_count: int = 0
    prompts_count: int = 0
    aliased_tools_count: int = 0
    errors: tuple[str, ...] = ()
    stale: bool = False

    @property
    def ok(self) -> bool:
        return not self.errors and not self.stale


@dataclass(frozen=True, slots=True)
class BroadcastEraReport:
    """Observability summary for a dual-era ``tools/list_changed`` broadcast."""

    generation: int
    reason: str
    subscriptions_listen_notified: bool
    handshake_sessions_notified: int
    handshake_sessions_failed: int


class DrainableProvider(Provider):
    """``Provider`` wrapper that tracks in-flight calls and bounds how long a list may take."""

    def __init__(
        self,
        inner: Provider,
        *,
        slug: str,
        on_first_list: Callable[[str], Awaitable[Any]] | None = None,
        session_mode: SessionModeKind = "shared_pool",
    ) -> None:
        super().__init__()
        self.inner = inner
        self.slug = slug
        self.on_first_list = on_first_list
        self.session_mode = session_mode
        self._known: dict[CapabilityKind, Sequence[Any]] = {}
        # Kinds an app asked for before this upstream had ever answered.
        self._missed: set[CapabilityKind] = set()
        # Requests that go on after the app that asked got its answer.
        self._late_loads: set[asyncio.Task[Sequence[Any]]] = set()
        # Active list tasks keyed by (capability kind, session scope) to avoid piling up loads.
        self._in_flight_loads: dict[
            tuple[CapabilityKind, str | None], asyncio.Task[Sequence[Any]]
        ] = {}
        self._in_flight = 0
        self._drained = asyncio.Event()
        self._drained.set()

    @property
    def in_flight(self) -> int:
        return self._in_flight

    def begin_call(self) -> None:
        self._in_flight += 1
        self._drained.clear()

    def end_call(self) -> None:
        if self._in_flight > 0:
            self._in_flight -= 1
        if self._in_flight == 0:
            self._drained.set()

    @contextlib.asynccontextmanager
    async def track_call(self) -> AsyncIterator[None]:
        self.begin_call()
        try:
            yield
        finally:
            self.end_call()

    async def wait_for_drain(
        self,
        timeout_s: float,
        *,
        clock: ClockFn = time.monotonic,
        sleep: SleepFn = asyncio.sleep,
        poll_interval_s: float = DEFAULT_DRAIN_POLL_INTERVAL_S,
    ) -> bool:
        """Wait up to ``timeout_s`` for ``in_flight`` to reach 0. Returns True if drained."""
        if self._in_flight == 0:
            return True
        if timeout_s <= 0:
            return self._in_flight == 0

        deadline = clock() + timeout_s
        while self._in_flight > 0:
            remaining = deadline - clock()
            if remaining <= 0:
                return False
            await sleep(min(remaining, poll_interval_s))
        return True

    async def load(self, kind: CapabilityKind, *, deadline: float | None = None) -> Sequence[Any]:
        """Ask the upstream for its current list and remember the answer."""
        if deadline is None:
            deadline = asyncio.get_running_loop().time() + LOAD_TIMEOUT_S
        limit = asyncio.timeout_at(deadline)
        try:
            async with self.track_call(), limit:
                items = await getattr(self.inner, f"list_{kind}")()
        except TimeoutError as exc:
            if limit.expired():
                raise TimeoutError(f"no answer within {LOAD_TIMEOUT_S:.0f} seconds") from exc
            raise
        self._known[kind] = items
        if kind in self._missed:
            self._missed.discard(kind)
            if self.on_first_list is not None:
                with suppress(Exception):
                    await self.on_first_list(self.slug)
        return items

    def _load_key(self, kind: CapabilityKind) -> tuple[CapabilityKind, str | None]:
        if self.session_mode != "per_session":
            return (kind, None)
        try:
            session = get_context().session
            connection = getattr(session, "_connection", None)
        except RuntimeError:
            connection = None
        if getattr(connection, "protocol_version", None) in MODERN_PROTOCOL_VERSIONS:
            return (kind, _caller_id())
        if connection is not None:
            return (kind, f"conn-{id(connection)}")
        return (kind, None)

    async def cancel_late_loads(self) -> None:
        """Cancel and await requests nobody waits for before closing their process."""
        tasks = list(self._late_loads)
        if not tasks:
            return
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        task_set = set(tasks)
        self._late_loads.difference_update(task_set)
        for key, active in list(self._in_flight_loads.items()):
            if active in task_set:
                self._in_flight_loads.pop(key, None)

    def _finish_load(
        self,
        key: tuple[CapabilityKind, str | None],
        task: asyncio.Task[Sequence[Any]],
    ) -> None:
        self._late_loads.discard(task)
        if self._in_flight_loads.get(key) is task:
            self._in_flight_loads.pop(key, None)
        if not task.cancelled() and (exc := task.exception()) is not None:
            logger.warning(
                "upstream.load_failed",
                server_slug=self.slug,
                capability=key[0],
                error=type(exc).__name__,
            )

    async def _list(self, kind: CapabilityKind) -> Sequence[Any]:
        """Return the current list, or the last known one if the upstream is slow."""
        key = self._load_key(kind)
        task = self._in_flight_loads.get(key)
        if task is None or task.done():
            # A task of its own, so that a slow start still completes and helps the next request.
            task = asyncio.create_task(self.load(kind), name=f"mfm-load-{self.slug}-{kind}")
            self._in_flight_loads[key] = task
            task.add_done_callback(
                lambda done_task, load_key=key: self._finish_load(load_key, done_task)
            )
        try:
            await asyncio.wait({task}, timeout=LIST_WAIT_S)
        finally:
            if not task.done():
                self._late_loads.add(task)
            if kind not in self._known:
                self._missed.add(kind)
        if task.done() and not task.cancelled():
            return task.result()
        return self._known.get(kind, [])

    async def _list_tools(self) -> Sequence[Tool]:
        return await self._list("tools")

    async def _get_tool(
        self, name: str, version: VersionSpec | None = None
    ) -> Tool | None:
        async with self.track_call():
            return await self.inner.get_tool(name, version)

    async def _list_resources(self) -> Sequence[Resource]:
        return await self._list("resources")

    async def _get_resource(
        self, uri: str, version: VersionSpec | None = None
    ) -> Resource | None:
        async with self.track_call():
            return await self.inner.get_resource(uri, version)

    async def _list_resource_templates(self) -> Sequence[ResourceTemplate]:
        return await self._list("resource_templates")

    async def _get_resource_template(
        self, uri: str, version: VersionSpec | None = None
    ) -> ResourceTemplate | None:
        async with self.track_call():
            return await self.inner.get_resource_template(uri, version)

    async def _list_prompts(self) -> Sequence[Prompt]:
        return await self._list("prompts")

    async def _get_prompt(
        self, name: str, version: VersionSpec | None = None
    ) -> Prompt | None:
        async with self.track_call():
            return await self.inner.get_prompt(name, version)

    async def get_tasks(self) -> Sequence[Any]:
        return await self.inner.get_tasks()


class HotSwappableAggregateProvider(AggregateProvider):
    """``AggregateProvider(provider_error_strategy='warn')`` with runtime add/remove/replace.

    Preserves the exact ``HotSwappableAggregateProvider`` object identity across all
    mutations so attached ``FastMCP`` servers and active clients see live updates without
    restarting.
    """

    def __init__(self) -> None:
        super().__init__(provider_error_strategy="warn")
        self._by_slug: dict[str, Provider] = {}

    def add_upstream(self, slug: str, provider: Provider) -> None:
        """Register ``provider`` under ``slug``. Raises ``ValueError`` if already present."""
        validate_server_slug(slug)
        if slug in self._by_slug:
            raise ValueError(f"Upstream {slug!r} is already registered")
        before = len(self.providers)
        self.add_provider(provider)
        if len(self.providers) == before + 1:
            self._by_slug[slug] = self.providers[-1]
        else:
            self._by_slug[slug] = provider

    def remove_upstream(self, slug: str) -> Provider | None:
        """Detach and return the provider for ``slug``, or ``None`` if absent."""
        provider = self._by_slug.pop(slug, None)
        if provider is None:
            return None
        if provider in self.providers:
            self.providers.remove(provider)
        return provider

    def replace_upstream(self, slug: str, provider: Provider) -> Provider | None:
        """Atomically replace ``slug``'s provider in-place, returning the previous one."""
        validate_server_slug(slug)
        old = self._by_slug.get(slug)
        self.add_provider(provider)
        new_entry = self.providers[-1]
        self._by_slug[slug] = new_entry
        if old is not None and old in self.providers:
            self.providers.remove(old)
        return old

    def get_upstream(self, slug: str) -> Provider | None:
        """Return the active provider for ``slug``, if registered."""
        return self._by_slug.get(slug)

    def list_upstreams(self) -> list[str]:
        """Return registered upstream slugs in insertion order."""
        return list(self._by_slug.keys())


class RegistryLifecycleMiddleware(Middleware):
    """FastMCP middleware that tracks active sessions (for handshake-era notifications)
    and in-flight tool/resource/prompt calls (for graceful provider drain).
    """

    def __init__(self, registry: UpstreamRegistry) -> None:
        self._registry = registry

    def _capture_session(self, context: MiddlewareContext[Any]) -> None:
        fastmcp_ctx = context.fastmcp_context
        if fastmcp_ctx is None:
            return
        with suppress(RuntimeError):
            session = fastmcp_ctx.session
            if session is not None:
                self._registry.register_session(session)

    async def on_request(
        self,
        context: MiddlewareContext[Any],
        call_next: CallNext[Any, Any],
    ) -> Any:
        self._capture_session(context)
        return await call_next(context)

    async def on_call_tool(
        self,
        context: MiddlewareContext[mt.CallToolRequestParams],
        call_next: CallNext[mt.CallToolRequestParams, ToolResult],
    ) -> ToolResult:
        self._capture_session(context)
        parsed = parse_namespaced_name(
            context.message.name, alias_table=self._registry.alias_table
        )
        if parsed is None:
            return await call_next(context)
        slug, _ = parsed
        async with self._registry.track_in_flight(slug):
            return await call_next(context)

    async def on_read_resource(
        self,
        context: MiddlewareContext[mt.ReadResourceRequestParams],
        call_next: CallNext[mt.ReadResourceRequestParams, Any],
    ) -> Any:
        self._capture_session(context)
        parsed = parse_namespaced_uri(str(context.message.uri))
        if parsed is None:
            return await call_next(context)
        slug, _ = parsed
        async with self._registry.track_in_flight(slug):
            return await call_next(context)

    async def on_get_prompt(
        self,
        context: MiddlewareContext[mt.GetPromptRequestParams],
        call_next: CallNext[mt.GetPromptRequestParams, Any],
    ) -> Any:
        self._capture_session(context)
        parsed = parse_namespaced_name(context.message.name)
        if parsed is None:
            return await call_next(context)
        slug, _ = parsed
        async with self._registry.track_in_flight(slug):
            return await call_next(context)


def _unwrap_provider(provider: Provider) -> Provider:
    current = provider
    seen: set[int] = set()
    while id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, DrainableProvider):
            current = current.inner
            continue
        inner = getattr(current, "_inner", None)
        if isinstance(inner, Provider):
            current = inner
            continue
        break
    return current


async def _default_teardown_provider(slug: str, provider: Provider) -> None:
    """Best-effort teardown of underlying FastMCP ``ProxyClient`` / ``StatefulProxyClient``."""
    base = _unwrap_provider(provider)
    if isinstance(base, ProxyProvider):
        client_factory = getattr(base, "client_factory", None)
        owner = getattr(client_factory, "__self__", None)
        if isinstance(owner, StatefulProxyClient):
            with suppress(Exception):
                await owner.clear()
            with suppress(Exception):
                await owner.close()
        elif isinstance(owner, ProxyClient):
            with suppress(Exception):
                await owner.close()
        else:
            close_fn = getattr(client_factory, "close", None)
            if callable(close_fn):
                with suppress(Exception):
                    res = close_fn()
                    if inspect.isawaitable(res):
                        await res


def _json_dumps(value: Any, *, default: str = "{}") -> str:
    if value is None:
        return default
    if isinstance(value, str):
        return value
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


class UpstreamRegistry:
    """Generation-guarded hot-reload registry, catalog syncer, and broadcaster."""

    def __init__(
        self,
        *,
        aggregate: HotSwappableAggregateProvider | None = None,
        alias_table: ToolNameAliasTable | None = None,
        provider_factory: ProviderFactory | None = None,
        teardown_fn: TeardownFn | None = None,
        drain_timeout_s: float = DEFAULT_DRAIN_TIMEOUT_S,
        drain_poll_interval_s: float = DEFAULT_DRAIN_POLL_INTERVAL_S,
        clock: ClockFn = time.monotonic,
        sleep: SleepFn = asyncio.sleep,
        catalog_repo: CatalogRepoLike | None = None,
        alias_repo: AliasRepoLike | None = None,
        pool_health_adapter: PoolHealthAdapterLike | None = None,
        health_trackers: dict[str, HealthTrackerLike] | None = None,
        process_pool: ProcessPoolLike | None = None,
        mcp_server: FastMCP | None = None,
    ) -> None:
        self._aggregate = aggregate or HotSwappableAggregateProvider()
        self._alias_table = alias_table or ToolNameAliasTable()
        self._provider_factory = provider_factory
        self._teardown_fn = teardown_fn
        self._drain_timeout_s = drain_timeout_s
        self._drain_poll_interval_s = drain_poll_interval_s
        self._clock = clock
        self._sleep = sleep
        self._catalog_repo = catalog_repo
        self._alias_repo = alias_repo
        self._pool_health_adapter = pool_health_adapter
        self._health_trackers: dict[str, HealthTrackerLike] = (
            health_trackers if health_trackers is not None else {}
        )
        self._process_pool = process_pool
        self._mcp_server = mcp_server

        self._lock = asyncio.Lock()
        self._generation = 0
        self._slug_generations: dict[str, int] = {}
        self._specs: dict[str, UpstreamSpec] = {}
        self._server_ids: dict[str, str] = {}
        self._draining_tasks: set[asyncio.Task[None]] = set()
        self._sessions: WeakSet[Any] = WeakSet()
        self._broadcast_listeners: list[BroadcastListener] = []

    @property
    def aggregate(self) -> HotSwappableAggregateProvider:
        return self._aggregate

    @property
    def alias_table(self) -> ToolNameAliasTable:
        return self._alias_table

    @property
    def generation(self) -> int:
        return self._generation

    def slug_generation(self, slug: str) -> int:
        return self._slug_generations.get(slug, 0)

    def list_upstreams(self) -> list[str]:
        return self._aggregate.list_upstreams()

    def get_spec(self, slug: str) -> UpstreamSpec | None:
        return self._specs.get(slug)

    def set_health_tracker(self, slug: str, tracker: HealthTrackerLike) -> None:
        """Register or replace the health tracker associated with ``slug``."""
        self._health_trackers[slug] = tracker

    def get_health_tracker(self, slug: str) -> HealthTrackerLike | None:
        """Return the health tracker for ``slug``, if registered."""
        return self._health_trackers.get(slug)

    def list_health_trackers(self) -> dict[str, HealthTrackerLike]:
        """Return a shallow copy of registered ``{slug: tracker}`` entries."""
        return dict(self._health_trackers)

    def attach_mcp_server(self, mcp_server: FastMCP) -> None:
        self._mcp_server = mcp_server

    def register_session(self, session: Any) -> None:
        """Register a handshake-era ``ServerSession`` for ``notifications/tools/list_changed``."""
        with suppress(TypeError):
            self._sessions.add(session)

    def unregister_session(self, session: Any) -> None:
        with suppress(KeyError, TypeError):
            self._sessions.discard(session)

    def add_broadcast_listener(self, listener: BroadcastListener) -> None:
        self._broadcast_listeners.append(listener)

    def build_middleware(self) -> RegistryLifecycleMiddleware:
        """Return a FastMCP middleware that tracks sessions and in-flight calls."""
        return RegistryLifecycleMiddleware(self)

    @contextlib.asynccontextmanager
    async def track_in_flight(self, slug: str) -> AsyncIterator[None]:
        """Increment/decrement in-flight count on ``slug``'s current provider."""
        provider = self._aggregate.get_upstream(slug)
        if isinstance(provider, DrainableProvider):
            async with provider.track_call():
                yield
        else:
            yield

    async def _create_provider(self, spec: UpstreamSpec) -> DrainableProvider:
        if self._provider_factory is not None:
            built = self._provider_factory(spec, self._alias_table)
            if inspect.isawaitable(built):
                built = await built
        else:
            built = build_upstream_provider(
                spec,
                alias_table=self._alias_table,
                pool_health_adapter=self._pool_health_adapter,
                process_pool=self._process_pool,
            )
        if not isinstance(built, DrainableProvider):
            built = DrainableProvider(built, slug=spec.slug, session_mode=spec.session_mode)
        if built.on_first_list is None:
            built.on_first_list = self._announce_first_list
        return built

    async def _announce_first_list(self, slug: str) -> None:
        await self.broadcast_tools_changed(
            reason=f"upstream_ready:{slug}", include_resources=True, include_prompts=True
        )

    async def _teardown_provider(self, slug: str, provider: Provider) -> None:
        if self._teardown_fn is not None:
            res = self._teardown_fn(slug, provider)
            if inspect.isawaitable(res):
                await res
        await _default_teardown_provider(slug, provider)

    async def _drain_and_teardown(self, slug: str, provider: Provider) -> None:
        try:
            if isinstance(provider, DrainableProvider):
                await provider.wait_for_drain(
                    self._drain_timeout_s,
                    clock=self._clock,
                    sleep=self._sleep,
                    poll_interval_s=self._drain_poll_interval_s,
                )
        finally:
            await self._teardown_provider(slug, provider)

    def _schedule_drain(self, slug: str, provider: Provider) -> asyncio.Task[None]:
        task = asyncio.create_task(
            self._drain_and_teardown(slug, provider),
            name=f"mfm-drain-{slug}",
        )
        self._draining_tasks.add(task)
        task.add_done_callback(self._draining_tasks.discard)
        return task

    async def add_upstream(
        self,
        spec: UpstreamSpec,
        *,
        server_id: str | None = None,
        sync_catalog: bool = True,
        broadcast: bool = True,
        replace_if_exists: bool = False,
    ) -> int:
        """Add (or optionally replace) an upstream atomically with generation guarding."""
        validate_server_slug(spec.slug)
        async with self._lock:
            if spec.slug in self._specs and not replace_if_exists:
                raise ValueError(f"Upstream {spec.slug!r} is already registered")
            self._generation += 1
            op_gen = self._generation
            self._slug_generations[spec.slug] = op_gen

        provider = await self._create_provider(spec)

        old_provider: Provider | None = None
        stale = False
        async with self._lock:
            if self._slug_generations.get(spec.slug) != op_gen:
                stale = True
            else:
                if self._pool_health_adapter is not None and spec.transport == "stdio":
                    _, tracker = self._pool_health_adapter.register_server(
                        spec,
                        startup_mode=spec.startup_mode,
                        restart_policy=spec.restart_policy,
                        per_server_cap=spec.max_sessions,
                    )
                    self._health_trackers[spec.slug] = tracker
                    with suppress(Exception):
                        tracker.transition_to(
                            UpstreamHealthState.STARTING,
                            reason="registry_add",
                        )
                elif self._process_pool is not None and spec.transport == "stdio":
                    self._process_pool.register_server(
                        spec, per_server_cap=spec.max_sessions
                    )

                self._specs[spec.slug] = spec
                self._server_ids[spec.slug] = server_id or spec.slug
                if self._aggregate.get_upstream(spec.slug) is not None:
                    old_provider = self._aggregate.replace_upstream(spec.slug, provider)
                else:
                    self._aggregate.add_upstream(spec.slug, provider)

        if stale:
            await self._teardown_provider(spec.slug, provider)
            return op_gen

        if old_provider is not None:
            if isinstance(old_provider, DrainableProvider):
                await old_provider.cancel_late_loads()
            self._schedule_drain(spec.slug, old_provider)

        if sync_catalog:
            await self.sync_server_catalog(spec.slug, expected_generation=op_gen)

        if broadcast:
            await self.broadcast_tools_changed(reason=f"upstream_added:{spec.slug}")

        return op_gen

    async def replace_upstream(
        self,
        spec: UpstreamSpec,
        *,
        server_id: str | None = None,
        sync_catalog: bool = True,
        broadcast: bool = True,
    ) -> int:
        """Atomically replace an existing upstream (or add if missing) and drain the old one."""
        return await self.add_upstream(
            spec,
            server_id=server_id,
            sync_catalog=sync_catalog,
            broadcast=broadcast,
            replace_if_exists=True,
        )

    async def remove_upstream(
        self,
        slug: str,
        *,
        broadcast: bool = True,
        wait_for_drain: bool = False,
    ) -> bool:
        """Remove an upstream, invalidate older generations, and drain before teardown."""
        validate_server_slug(slug)
        async with self._lock:
            self._generation += 1
            self._slug_generations[slug] = self._generation
            self._specs.pop(slug, None)
            self._server_ids.pop(slug, None)
            removed = self._aggregate.remove_upstream(slug)
            self._health_trackers.pop(slug, None)

        if isinstance(removed, DrainableProvider):
            await removed.cancel_late_loads()
        if self._pool_health_adapter is not None:
            with suppress(Exception):
                await self._pool_health_adapter.close_server(slug)
        elif self._process_pool is not None:
            with suppress(Exception):
                await self._process_pool.close_server(slug)

        if removed is None:
            return False

        if wait_for_drain:
            await self._drain_and_teardown(slug, removed)
        else:
            self._schedule_drain(slug, removed)

        if broadcast:
            await self.broadcast_tools_changed(reason=f"upstream_removed:{slug}")
        return True

    async def boot(
        self,
        specs: Sequence[UpstreamSpec],
        *,
        server_ids: Mapping[str, str] | None = None,
        sync_catalog: bool = True,
    ) -> list[ServerCatalogSyncResult]:
        """Register initial upstreams and sync their catalogs without failing boot on one error."""
        for spec in specs:
            sid = server_ids.get(spec.slug) if server_ids else None
            await self.add_upstream(
                spec,
                server_id=sid,
                sync_catalog=False,
                broadcast=False,
                replace_if_exists=True,
            )
        if not sync_catalog:
            return []
        return await self.sync_all_catalogs()

    async def sync_server_catalog(
        self,
        slug: str,
        *,
        expected_generation: int | None = None,
    ) -> ServerCatalogSyncResult:
        """Discover tools/resources/prompts from ``slug`` and persist to SQLite."""
        provider = self._aggregate.get_upstream(slug)
        server_id = self._server_ids.get(slug, slug)
        gen = (
            expected_generation
            if expected_generation is not None
            else self._slug_generations.get(slug, 0)
        )
        if provider is None:
            return ServerCatalogSyncResult(
                server_id=server_id,
                slug=slug,
                generation=gen,
                errors=(f"Unknown upstream {slug!r}",),
            )

        # One deadline for the whole sync, so that a stuck server cannot use it up four times.
        deadline = asyncio.get_running_loop().time() + LOAD_TIMEOUT_S

        async def _load(kind: CapabilityKind) -> Sequence[Any]:
            if isinstance(provider, DrainableProvider):
                return await provider.load(kind, deadline=deadline)
            return await getattr(provider, f"list_{kind}")()

        errors: list[str] = []
        now = utc_now_iso()
        tool_rows: list[dict[str, Any]] = []
        alias_rows: list[dict[str, str]] = []
        resource_rows: list[dict[str, Any]] = []
        prompt_rows: list[dict[str, Any]] = []

        # 1. Tools
        try:
            tools = await _load("tools")
            for tool in tools:
                parsed = parse_namespaced_name(tool.name, alias_table=self._alias_table)
                original_name = parsed[1] if parsed is not None else tool.name
                entry = format_namespaced_tool_name(slug, original_name)
                self._alias_table.register(slug, original_name)
                tool_rows.append(
                    {
                        "original_name": original_name,
                        "exposed_name": entry.exposed_name,
                        "is_aliased": entry.is_aliased,
                        "description": tool.description,
                        "input_schema_json": _json_dumps(tool.parameters, default="{}"),
                        "output_schema_json": (
                            _json_dumps(tool.output_schema)
                            if tool.output_schema is not None
                            else None
                        ),
                        "annotations_json": (
                            _json_dumps(tool.annotations.model_dump(exclude_none=True))
                            if tool.annotations is not None
                            else None
                        ),
                        "last_seen_at": now,
                    }
                )
                if entry.is_aliased:
                    alias_rows.append(
                        {
                            "exposed_name": entry.exposed_name,
                            "server_id": server_id,
                            "original_name": original_name,
                            "full_namespaced_name": entry.full_name,
                        }
                    )
        except Exception as exc:
            errors.append(f"tools: {exc}")

        # 2. Resources & templates
        try:
            resources = await _load("resources")
            for res in resources:
                exposed_uri = str(res.uri)
                parsed_uri = parse_namespaced_uri(exposed_uri)
                original_uri = parsed_uri[1] if parsed_uri is not None else exposed_uri
                resource_rows.append(
                    {
                        "original_uri": original_uri,
                        "exposed_uri": exposed_uri,
                        "is_template": 0,
                        "name": res.name,
                        "title": res.title,
                        "description": res.description,
                        "mime_type": res.mime_type,
                        "annotations_json": (
                            _json_dumps(res.annotations.model_dump(exclude_none=True))
                            if res.annotations is not None
                            else None
                        ),
                        "last_seen_at": now,
                    }
                )
        except Exception as exc:
            errors.append(f"resources: {exc}")

        try:
            templates = await _load("resource_templates")
            for tmpl in templates:
                exposed_uri = tmpl.uri_template
                parsed_uri = parse_namespaced_uri(exposed_uri)
                original_uri = parsed_uri[1] if parsed_uri is not None else exposed_uri
                resource_rows.append(
                    {
                        "original_uri": original_uri,
                        "exposed_uri": exposed_uri,
                        "is_template": 1,
                        "name": tmpl.name,
                        "title": tmpl.title,
                        "description": tmpl.description,
                        "mime_type": tmpl.mime_type,
                        "annotations_json": (
                            _json_dumps(tmpl.annotations.model_dump(exclude_none=True))
                            if tmpl.annotations is not None
                            else None
                        ),
                        "last_seen_at": now,
                    }
                )
        except Exception as exc:
            errors.append(f"resource_templates: {exc}")

        # 3. Prompts
        try:
            prompts = await _load("prompts")
            for prompt in prompts:
                parsed_prompt = parse_namespaced_name(prompt.name)
                original_name = (
                    parsed_prompt[1] if parsed_prompt is not None else prompt.name
                )
                prompt_rows.append(
                    {
                        "original_name": original_name,
                        "exposed_name": prompt.name,
                        "title": prompt.title,
                        "description": prompt.description,
                        "arguments_json": _json_dumps(
                            [
                                arg.model_dump(exclude_none=True)
                                for arg in (prompt.arguments or [])
                            ],
                            default="[]",
                        ),
                        "last_seen_at": now,
                    }
                )
        except Exception as exc:
            errors.append(f"prompts: {exc}")

        # Guard against stale async completion across SQLite persistence awaits.
        async with self._lock:
            if self._slug_generations.get(slug) != gen:
                return ServerCatalogSyncResult(
                    server_id=server_id,
                    slug=slug,
                    generation=gen,
                    stale=True,
                    errors=tuple(errors),
                )

            if self._catalog_repo is not None:
                if not any(e.startswith("tools:") for e in errors):
                    await self._catalog_repo.replace_tools_for_server(server_id, tool_rows)
                if not (
                    any(e.startswith("resources:") for e in errors)
                    and any(e.startswith("resource_templates:") for e in errors)
                ):
                    await self._catalog_repo.replace_resources_for_server(
                        server_id, resource_rows
                    )
                if not any(e.startswith("prompts:") for e in errors):
                    await self._catalog_repo.replace_prompts_for_server(
                        server_id, prompt_rows
                    )

            if self._alias_repo is not None and not any(
                e.startswith("tools:") for e in errors
            ):
                await self._alias_repo.delete_for_server(server_id)
                for alias in alias_rows:
                    await self._alias_repo.upsert(
                        exposed_name=alias["exposed_name"],
                        server_id=alias["server_id"],
                        original_name=alias["original_name"],
                        full_namespaced_name=alias["full_namespaced_name"],
                    )

            tracker = self._health_trackers.get(slug)
            if tracker is not None and not errors:
                with suppress(Exception):
                    tracker.transition_to(
                        UpstreamHealthState.HEALTHY,
                        reason="catalog_sync_ok",
                    )

        return ServerCatalogSyncResult(
            server_id=server_id,
            slug=slug,
            generation=gen,
            tools_count=len(tool_rows),
            resources_count=len(resource_rows),
            prompts_count=len(prompt_rows),
            aliased_tools_count=len(alias_rows),
            errors=tuple(errors),
        )

    async def sync_all_catalogs(self) -> list[ServerCatalogSyncResult]:
        """Sync all registered upstreams concurrently; one failure never fails others."""
        slugs = self.list_upstreams()
        tasks = [
            self.sync_server_catalog(slug, expected_generation=self._slug_generations.get(slug))
            for slug in slugs
        ]
        if not tasks:
            return []
        return list(await asyncio.gather(*tasks))

    async def broadcast_tools_changed(
        self,
        *,
        reason: str = "registry_update",
        include_resources: bool = False,
        include_prompts: bool = False,
    ) -> BroadcastEraReport:
        """Broadcast ``tools/list_changed`` across both FastMCP 4.2.10 protocol eras.

        - 2026-07-28 ``subscriptions/listen`` era: ``await mcp_server.notify_tools_changed()``
        - Handshake era (``2025-11-25`` / legacy SSE): ``await session.send_tool_list_changed()``
          on every active tracked ``ServerSession``.
        """
        subscriptions_notified = False
        if self._mcp_server is not None:
            await self._mcp_server.notify_tools_changed()
            if include_resources:
                await self._mcp_server.notify_resources_changed()
            if include_prompts:
                await self._mcp_server.notify_prompts_changed()
            subscriptions_notified = True

        sessions_notified = 0
        sessions_failed = 0
        for session in list(self._sessions):
            try:
                await session.send_tool_list_changed()
                if include_resources and hasattr(session, "send_resource_list_changed"):
                    await session.send_resource_list_changed()
                if include_prompts and hasattr(session, "send_prompt_list_changed"):
                    await session.send_prompt_list_changed()
                sessions_notified += 1
            except Exception:
                sessions_failed += 1
                self.unregister_session(session)

        report = BroadcastEraReport(
            generation=self._generation,
            reason=reason,
            subscriptions_listen_notified=subscriptions_notified,
            handshake_sessions_notified=sessions_notified,
            handshake_sessions_failed=sessions_failed,
        )
        for listener in list(self._broadcast_listeners):
            res = listener(report)
            if inspect.isawaitable(res):
                await res
        return report

    async def notify_policy_changed(self) -> BroadcastEraReport:
        """Broadcast ``tools/list_changed`` when policy rules or discovery modes reload."""
        return await self.broadcast_tools_changed(reason="policy_changed")

    async def cancel_late_loads(self) -> None:
        """Cancel and await list requests that outlived the app that asked."""
        providers = [
            provider
            for slug in self.list_upstreams()
            if isinstance((provider := self._aggregate.get_upstream(slug)), DrainableProvider)
        ]
        if providers:
            await asyncio.gather(
                *(provider.cancel_late_loads() for provider in providers),
                return_exceptions=True,
            )

    async def wait_for_pending_drains(self) -> None:
        """Await all in-flight background drain+teardown tasks."""
        pending = list(self._draining_tasks)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    async def close(self) -> None:
        """Remove and tear down all active upstreams and await pending drains."""
        for slug in list(self.list_upstreams()):
            await self.remove_upstream(slug, broadcast=False, wait_for_drain=True)
        await self.wait_for_pending_drains()
