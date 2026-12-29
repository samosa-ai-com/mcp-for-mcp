"""Exponential backoff restarter, ping probe loop, timeout helper, and 404 handler.

Provides:
- :class:`BackoffPolicy` (`1s -> 2s -> 4s -> 8s -> 16s -> 30s` cap) with injectable jitter.
- :func:`call_with_timeout` (default 60s per-call timeout).
- :func:`is_http_404_error` & :class:`HttpSessionReconnector` (marks Streamable HTTP
  session dead on 404 WITHOUT retrying mutating ``tools/call``, reconnects
  transparently on the next call while preserving ``Accept-Encoding: identity``).
- :class:`UpstreamSupervisor` for isolated concurrent boot, 30s ping probes
  (skipping ``on_demand`` upstreams until their first call), backoff restarts,
  and manual ``reset_and_restart``.
"""

from __future__ import annotations

import inspect
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

import anyio
import httpx
from fastmcp.client import Client
from fastmcp.client.transports import SSETransport, StreamableHttpTransport
from mcp.shared.exceptions import MCPError

from mcp_for_mcp.db.repositories import UpstreamHealthState
from mcp_for_mcp.engine.transports import UpstreamSpec, build_upstream_transport
from mcp_for_mcp.supervisor.health import (
    DEFAULT_CALL_TIMEOUT_S,
    DEFAULT_PING_INTERVAL_S,
    HealthSnapshot,
    HealthTracker,
    UpstreamUnavailableError,
)

DEFAULT_BACKOFF_INITIAL_S = 1.0
DEFAULT_BACKOFF_MULTIPLIER = 2.0
DEFAULT_BACKOFF_CAP_S = 30.0

SleepFn = Callable[[float], Awaitable[None]]
TransportFactory = Callable[[UpstreamSpec], StreamableHttpTransport | SSETransport]


class UpstreamCallTimeoutError(TimeoutError):
    """Raised when an upstream MCP call or probe exceeds its per-call timeout."""

    def __init__(self, timeout_s: float, *, operation: str = "upstream_call") -> None:
        self.timeout_s = timeout_s
        self.operation = operation
        super().__init__(f"{operation} timed out after {timeout_s:.2f}s")


@dataclass(frozen=True, slots=True)
class BackoffPolicy:
    """Exponential backoff calculator (`1s -> 2s -> 4s -> 8s -> 16s -> 30s`)."""

    initial_s: float = DEFAULT_BACKOFF_INITIAL_S
    multiplier: float = DEFAULT_BACKOFF_MULTIPLIER
    cap_s: float = DEFAULT_BACKOFF_CAP_S
    jitter_fn: Callable[[float], float] | None = None

    def delay_for_attempt(self, attempt: int) -> float:
        """Return delay in seconds for 0-based ``attempt``."""
        if attempt < 0:
            raise ValueError(f"attempt must be >= 0, got {attempt}")
        raw = min(self.cap_s, self.initial_s * (self.multiplier**attempt))
        if self.jitter_fn is not None:
            return max(0.0, float(self.jitter_fn(raw)))
        return raw

    def sequence(self, count: int) -> list[float]:
        """Return the first ``count`` backoff delays."""
        return [self.delay_for_attempt(idx) for idx in range(count)]


async def call_with_timeout[T](
    target: Callable[[], Awaitable[T]] | Awaitable[T],
    *,
    timeout_s: float = DEFAULT_CALL_TIMEOUT_S,
    operation: str = "upstream_call",
) -> T:
    """Execute ``target`` bounded by ``timeout_s`` (default 60s)."""
    if timeout_s <= 0:
        raise ValueError(f"timeout_s must be > 0, got {timeout_s}")
    try:
        with anyio.fail_after(timeout_s):
            awaitable = target() if callable(target) else target
            return await awaitable
    except TimeoutError as exc:
        raise UpstreamCallTimeoutError(timeout_s, operation=operation) from exc


def is_http_404_error(exc: BaseException) -> bool:
    """Return True if ``exc`` (or its cause/group) represents an HTTP 404 session loss."""
    stack: list[BaseException] = [exc]
    visited: set[int] = set()

    while stack:
        current = stack.pop()
        obj_id = id(current)
        if obj_id in visited:
            continue
        visited.add(obj_id)

        if isinstance(current, httpx.HTTPStatusError) and current.response.status_code == 404:
            return True

        if isinstance(current, MCPError):
            code = getattr(current, "code", None)
            msg = str(current).lower()
            if (
                code == -32601
                and "not found" in msg
                and "method not found" not in msg
            ):
                return True
            if "404" in msg or "session not found" in msg or "session expired" in msg:
                return True

        msg = str(current).lower()
        if "session not found" in msg or "session expired" in msg or "status_code=404" in msg:
            return True

        if isinstance(current, BaseExceptionGroup):
            stack.extend(current.exceptions)
        if current.__cause__ is not None:
            stack.append(current.__cause__)
        if current.__context__ is not None:
            stack.append(current.__context__)

    return False


def _default_remote_transport_factory(
    spec: UpstreamSpec,
) -> StreamableHttpTransport | SSETransport:
    transport = build_upstream_transport(spec)
    if not isinstance(transport, (StreamableHttpTransport, SSETransport)):
        raise ValueError(
            f"HttpSessionReconnector requires streamable_http or sse, got {spec.transport!r}"
        )
    return transport


class HttpSessionReconnector:
    """Streamable HTTP / SSE session manager with 404 non-retry semantics.

    - Preserves ``Accept-Encoding: identity`` (and all ``UpstreamSpec`` headers)
      across initial connections and transparent reconnects.
    - On HTTP 404 during ``call_tool``, marks the session dead, closes the
      stale client under a shielded ``CancelScope``, and surfaces the error
      immediately without retrying the in-flight call.
    - On the next call, transparently opens a fresh session.
    """

    def __init__(
        self,
        spec: UpstreamSpec,
        tracker: HealthTracker,
        *,
        transport_factory: TransportFactory | None = None,
    ) -> None:
        if spec.transport not in {"streamable_http", "sse"}:
            raise ValueError(
                f"HttpSessionReconnector only supports streamable_http/sse, got {spec.transport!r}"
            )
        self.spec = spec
        self.tracker = tracker
        self._transport_factory: TransportFactory = (
            _default_remote_transport_factory
            if transport_factory is None
            else transport_factory
        )
        self._lock = anyio.Lock()
        self._client: Client[Any] | None = None
        self._session_dead = False
        self._connect_count = 0

    @property
    def session_dead(self) -> bool:
        return self._session_dead

    @property
    def connect_count(self) -> int:
        return self._connect_count

    async def _close_client_unlocked(self) -> None:
        client = self._client
        self._client = None
        if client is not None:
            with anyio.CancelScope(shield=True):
                with suppress(Exception):
                    await client.__aexit__(None, None, None)

    async def ensure_connected(self, *, update_tracker: bool = True) -> Client[Any]:
        """Return an active ``Client``, reconnecting if none or marked dead."""
        async with self._lock:
            if self.tracker.state in {
                UpstreamHealthState.DISABLED,
                UpstreamHealthState.FAILED,
            }:
                raise UpstreamUnavailableError(self.spec.slug, self.tracker.state)

            if self._client is not None and not self._session_dead:
                return self._client

            await self._close_client_unlocked()
            if update_tracker and self.tracker.state in {
                UpstreamHealthState.UNKNOWN,
                UpstreamHealthState.RESTARTING,
            }:
                self.tracker.mark_starting("http_connect")

            transport = self._transport_factory(self.spec)
            client: Client[Any] = Client(transport)
            try:
                await call_with_timeout(
                    client.__aenter__,
                    timeout_s=float(self.spec.request_timeout_s),
                    operation=f"{self.spec.slug}:connect",
                )
            except Exception as exc:
                with anyio.CancelScope(shield=True):
                    with suppress(Exception):
                        await client.__aexit__(type(exc), exc, exc.__traceback__)
                if update_tracker:
                    self.tracker.record_transient_error(str(exc))
                raise

            self._client = client
            self._session_dead = False
            self._connect_count += 1
            if update_tracker:
                self.tracker.record_success("http_connected")
            return client

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout_s: float | None = None,
    ) -> Any:
        """Execute a tool call once; on HTTP 404 mark session dead without retrying."""
        effective_timeout = (
            float(self.spec.request_timeout_s) if timeout_s is None else timeout_s
        )
        client = await self.ensure_connected()
        try:
            result = await call_with_timeout(
                lambda: client.call_tool(name, arguments or {}),
                timeout_s=effective_timeout,
                operation=f"{self.spec.slug}:tools/call:{name}",
            )
        except Exception as exc:
            if is_http_404_error(exc):
                async with self._lock:
                    self._session_dead = True
                    await self._close_client_unlocked()
                self.tracker.record_http_404(str(exc))
                raise
            self.tracker.record_transient_error(str(exc))
            raise

        self.tracker.record_success("call_ok")
        return result

    async def ping(
        self,
        *,
        timeout_s: float | None = None,
        update_tracker: bool = True,
    ) -> bool:
        """Send an MCP ping on the active HTTP/SSE session."""
        effective_timeout = (
            float(self.spec.request_timeout_s) if timeout_s is None else timeout_s
        )
        client = await self.ensure_connected(update_tracker=update_tracker)
        try:
            try:
                ok = await call_with_timeout(
                    client.ping,
                    timeout_s=effective_timeout,
                    operation=f"{self.spec.slug}:ping",
                )
            except MCPError as ping_exc:
                if (
                    ping_exc.code != -32601
                    or "method not found" not in str(ping_exc).lower()
                ):
                    raise
                # FastMCP 4 / MCP 2026-07-28 Streamable HTTP servers omit `ping`;
                # fall back to read-only `list_tools` so liveness and 404 drops still fire.
                await call_with_timeout(
                    client.list_tools,
                    timeout_s=effective_timeout,
                    operation=f"{self.spec.slug}:ping_list_tools",
                )
                ok = True
        except Exception as exc:
            if is_http_404_error(exc):
                async with self._lock:
                    self._session_dead = True
                    await self._close_client_unlocked()
                if update_tracker:
                    self.tracker.record_http_404(str(exc))
                raise
            if update_tracker:
                self.tracker.record_transient_error(str(exc))
            raise

        if update_tracker:
            if ok:
                self.tracker.record_success("ping_ok")
            else:
                self.tracker.record_transient_error("ping returned False")
        return bool(ok)

    async def close(self) -> None:
        """Close the active client session under a shielded cancel scope."""
        async with self._lock:
            await self._close_client_unlocked()


LifecycleFn = Callable[[], Awaitable[Any]]


def make_remote_ping_fn(reconnector: HttpSessionReconnector) -> LifecycleFn:
    """Build a supervisor ping callback that delegates state updates to the supervisor."""

    async def _ping() -> bool:
        return await reconnector.ping(update_tracker=False)

    return _ping


@dataclass(slots=True)
class _ManagedUpstream:
    slug: str
    tracker: HealthTracker
    boot_fn: LifecycleFn | None = None
    ping_fn: LifecycleFn | None = None
    restart_fn: LifecycleFn | None = None
    close_fn: LifecycleFn | None = None
    is_fatal_error: Callable[[BaseException], bool] | None = None
    ping_interval_s: float | None = None
    last_probe_at: float | None = None
    next_probe_at: float | None = None


class UpstreamSupervisor:
    """Coordinates isolated startup, 30s ping probes, backoff restarts, and resets."""

    def __init__(
        self,
        *,
        backoff: BackoffPolicy | None = None,
        ping_interval_s: float = DEFAULT_PING_INTERVAL_S,
        call_timeout_s: float = DEFAULT_CALL_TIMEOUT_S,
        clock: Callable[[], float] | None = None,
        sleep: SleepFn | None = None,
    ) -> None:
        if ping_interval_s <= 0:
            raise ValueError(f"ping_interval_s must be > 0, got {ping_interval_s}")
        if call_timeout_s <= 0:
            raise ValueError(f"call_timeout_s must be > 0, got {call_timeout_s}")

        self.backoff = BackoffPolicy() if backoff is None else backoff
        self.ping_interval_s = ping_interval_s
        self.call_timeout_s = call_timeout_s
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock
        self._sleep: SleepFn = anyio.sleep if sleep is None else sleep
        self._upstreams: dict[str, _ManagedUpstream] = {}

    def register(
        self,
        tracker: HealthTracker,
        *,
        boot_fn: LifecycleFn | None = None,
        ping_fn: LifecycleFn | None = None,
        restart_fn: LifecycleFn | None = None,
        close_fn: LifecycleFn | None = None,
        is_fatal_error: Callable[[BaseException], bool] | None = None,
        ping_interval_s: float | None = None,
    ) -> HealthTracker:
        """Register an upstream ``HealthTracker`` and its async lifecycle hooks.

        ``ping_interval_s`` overrides the supervisor default for this upstream:
        ``None`` inherits ``self.ping_interval_s``, ``0`` disables probing even
        when ``ping_fn`` is supplied, and positive values set a per-server cadence.
        """
        if ping_interval_s is not None and ping_interval_s < 0:
            raise ValueError(
                f"ping_interval_s must be >= 0, got {ping_interval_s}"
            )
        self._upstreams[tracker.server_slug] = _ManagedUpstream(
            slug=tracker.server_slug,
            tracker=tracker,
            boot_fn=boot_fn,
            ping_fn=ping_fn,
            restart_fn=restart_fn if restart_fn is not None else boot_fn,
            close_fn=close_fn,
            is_fatal_error=is_fatal_error,
            ping_interval_s=float(ping_interval_s) if ping_interval_s is not None else None,
        )
        return tracker

    def effective_ping_interval_s(self, slug: str) -> float:
        """Return the effective ping interval for ``slug`` (``0.0`` disables pings)."""
        entry = self._upstreams[slug]
        if entry.ping_interval_s is None:
            return self.ping_interval_s
        return entry.ping_interval_s

    def is_ping_due(self, slug: str, *, now: float | None = None) -> bool:
        """Return True if ``slug`` is eligible and its ping interval has elapsed."""
        entry = self._upstreams[slug]
        if entry.ping_fn is None or not entry.tracker.should_probe():
            return False
        interval = self.effective_ping_interval_s(slug)
        if interval <= 0:
            return False
        if entry.next_probe_at is None:
            return True
        ts_now = self._clock() if now is None else now
        return ts_now >= entry.next_probe_at

    def _schedule_uninitialized_pings(self, now: float) -> None:
        for entry in self._upstreams.values():
            if entry.ping_fn is None or not entry.tracker.should_probe():
                continue
            interval = self.effective_ping_interval_s(entry.slug)
            if interval <= 0:
                continue
            if entry.next_probe_at is None:
                entry.next_probe_at = now + interval

    def _next_ping_sleep_s(self) -> float:
        now = self._clock()
        self._schedule_uninitialized_pings(now)
        waits: list[float] = []
        for entry in self._upstreams.values():
            if entry.ping_fn is None or not entry.tracker.should_probe():
                continue
            interval = self.effective_ping_interval_s(entry.slug)
            if interval <= 0 or entry.next_probe_at is None:
                continue
            waits.append(max(0.0, entry.next_probe_at - now))
        if not waits:
            return self.ping_interval_s
        return min(self.ping_interval_s, min(waits))

    def has_upstream(self, slug: str) -> bool:
        """Return True if ``slug`` is currently registered with this supervisor."""
        return slug in self._upstreams

    def get_tracker(self, slug: str) -> HealthTracker:
        return self._upstreams[slug].tracker

    def trackers(self) -> dict[str, HealthTracker]:
        """Return a shallow mapping of registered ``{slug: HealthTracker}`` entries."""
        return {slug: entry.tracker for slug, entry in self._upstreams.items()}

    def snapshots(self) -> list[HealthSnapshot]:
        """Return point-in-time ``HealthSnapshot`` objects for all managed upstreams."""
        return [entry.tracker.snapshot() for entry in list(self._upstreams.values())]

    def unregister(self, slug: str) -> HealthTracker | None:
        """Remove ``slug`` from supervision without running async teardown."""
        entry = self._upstreams.pop(slug, None)
        return entry.tracker if entry is not None else None

    async def close_upstream(self, slug: str) -> None:
        """Unregister ``slug`` and invoke its ``close_fn`` if configured."""
        entry = self._upstreams.pop(slug, None)
        if entry is not None and entry.close_fn is not None:
            with anyio.CancelScope(shield=True), suppress(Exception):
                await entry.close_fn()

    async def close(self) -> None:
        """Invoke ``close_fn`` for all registered upstreams under a shielded cancel scope."""
        entries = list(self._upstreams.values())
        self._upstreams.clear()
        with anyio.CancelScope(shield=True):
            for entry in entries:
                if entry.close_fn is not None:
                    with suppress(Exception):
                        await entry.close_fn()

    async def _boot_one(self, entry: _ManagedUpstream) -> None:
        tracker = entry.tracker
        if not tracker.enabled or tracker.state == UpstreamHealthState.DISABLED:
            return
        if tracker.startup_mode == "on_demand":
            return
        if entry.boot_fn is None:
            return

        try:
            tracker.mark_starting("boot")
            await call_with_timeout(
                entry.boot_fn,
                timeout_s=self.call_timeout_s,
                operation=f"{entry.slug}:boot",
            )
            tracker.record_success("boot_ok")
        except Exception as exc:
            if entry.is_fatal_error is not None and entry.is_fatal_error(exc):
                tracker.record_transient_error(str(exc), is_fatal=True)
            else:
                tracker.record_crash(f"boot_failed:{exc}")

    async def boot_all(self) -> dict[str, UpstreamHealthState]:
        """Boot all enabled ``eager`` upstreams concurrently with startup isolation.

        A failing upstream records its own error/crash and never cancels or
        blocks sibling upstreams.
        """
        async with anyio.create_task_group() as tg:
            for entry in self._upstreams.values():
                tg.start_soon(self._boot_one, entry)
        return {slug: entry.tracker.state for slug, entry in self._upstreams.items()}

    async def _probe_one(
        self,
        entry: _ManagedUpstream,
        now: float | None = None,
    ) -> None:
        ts_now = self._clock() if now is None else now
        if not self.is_ping_due(entry.slug, now=ts_now):
            return
        tracker = entry.tracker
        ping_fn = entry.ping_fn
        if ping_fn is None:
            return

        interval = self.effective_ping_interval_s(entry.slug)
        entry.last_probe_at = ts_now
        entry.next_probe_at = ts_now + interval

        if tracker.state == UpstreamHealthState.UNKNOWN:
            tracker.mark_starting("probe_start")

        try:
            result = await call_with_timeout(
                ping_fn,
                timeout_s=self.call_timeout_s,
                operation=f"{entry.slug}:ping",
            )
        except Exception as exc:
            is_fatal = (
                entry.is_fatal_error(exc)
                if entry.is_fatal_error is not None
                else False
            )
            if not is_fatal and is_http_404_error(exc):
                tracker.record_http_404(str(exc))
            else:
                tracker.record_transient_error(str(exc), is_fatal=is_fatal)
            return

        if result is False:
            tracker.record_transient_error("ping returned False")
        else:
            tracker.record_success("ping_ok")

    async def run_ping_cycle(self, *, now: float | None = None) -> dict[str, UpstreamHealthState]:
        """Run one ping probe pass across all eligible upstreams whose interval elapsed."""
        ts_now = self._clock() if now is None else now
        async with anyio.create_task_group() as tg:
            for entry in list(self._upstreams.values()):
                tg.start_soon(self._probe_one, entry, ts_now)
        return {slug: entry.tracker.state for slug, entry in self._upstreams.items()}

    async def run_ping_loop(self, *, max_cycles: int | None = None) -> None:
        """Continuously run ping probes honoring per-upstream ``ping_interval_s``."""
        cycles = 0
        while max_cycles is None or cycles < max_cycles:
            await self._sleep(self._next_ping_sleep_s())
            await self.run_ping_cycle()
            cycles += 1

    async def restart_with_backoff(
        self,
        slug: str,
        *,
        restart_fn: LifecycleFn | None = None,
    ) -> UpstreamHealthState:
        """Retry ``slug`` with exponential backoff until ``HEALTHY`` or breaker ``FAILED``."""
        entry = self._upstreams[slug]
        tracker = entry.tracker
        fn = restart_fn if restart_fn is not None else entry.restart_fn
        if fn is None:
            raise ValueError(f"No restart_fn configured for upstream {slug!r}")

        if tracker.state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }:
            return tracker.state

        if tracker.state != UpstreamHealthState.RESTARTING:
            tracker.record_crash("restart_requested")

        attempt = 0
        while tracker.state == UpstreamHealthState.RESTARTING:
            delay = self.backoff.delay_for_attempt(attempt)
            await self._sleep(delay)
            if tracker.state != UpstreamHealthState.RESTARTING:
                break

            tracker.mark_starting(f"backoff_attempt_{attempt}")
            try:
                res = fn()
                if inspect.isawaitable(res):
                    await call_with_timeout(
                        res,
                        timeout_s=self.call_timeout_s,
                        operation=f"{slug}:restart",
                    )
            except Exception as exc:
                if tracker.state in {
                    UpstreamHealthState.DISABLED,
                    UpstreamHealthState.FAILED,
                }:
                    return tracker.state
                tracker.record_crash(f"restart_failed:{exc}")
                attempt += 1
                continue

            if tracker.state in {
                UpstreamHealthState.DISABLED,
                UpstreamHealthState.FAILED,
            }:
                return tracker.state
            tracker.record_success("restarted")
            break

        return tracker.state

    async def reset_and_restart(
        self,
        slug: str,
        *,
        restart_fn: LifecycleFn | None = None,
    ) -> UpstreamHealthState:
        """Manually reset an open circuit breaker and attempt a half-open restart."""
        entry = self._upstreams[slug]
        tracker = entry.tracker
        fn = restart_fn if restart_fn is not None else entry.restart_fn
        if tracker.state == UpstreamHealthState.DISABLED:
            return tracker.state
        tracker.reset_and_restart("manual_reset_and_restart")
        if fn is None:
            return tracker.state
        if tracker.state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }:
            return tracker.state

        tracker.mark_starting("half_open_probe")
        try:
            await call_with_timeout(
                fn,
                timeout_s=self.call_timeout_s,
                operation=f"{slug}:manual_restart",
            )
        except Exception as exc:
            if tracker.state in {
                UpstreamHealthState.DISABLED,
                UpstreamHealthState.FAILED,
            }:
                return tracker.state
            tracker.record_crash(f"manual_restart_failed:{exc}")
            return tracker.state

        if tracker.state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }:
            return tracker.state
        tracker.record_success("manual_restart_ok")
        return tracker.state


__all__ = [
    "BackoffPolicy",
    "DEFAULT_BACKOFF_CAP_S",
    "DEFAULT_BACKOFF_INITIAL_S",
    "DEFAULT_BACKOFF_MULTIPLIER",
    "HttpSessionReconnector",
    "LifecycleFn",
    "SleepFn",
    "TransportFactory",
    "UpstreamCallTimeoutError",
    "UpstreamSupervisor",
    "call_with_timeout",
    "is_http_404_error",
    "make_remote_ping_fn",
]
