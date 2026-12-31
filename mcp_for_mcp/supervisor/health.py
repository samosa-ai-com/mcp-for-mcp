"""Upstream health state machine, circuit breaker, and pool lifecycle adapter.

Implements the canonical 7-state ``UpstreamHealthState`` machine,
sliding-window circuit breaker (5 crashes in 60s),
immediate subprocess exit watchers, and a non-invasive ``PoolHealthAdapter``
that wires ``HealthTracker`` into ``StdioProcessPool`` without modifying pool
internals.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import time
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

import anyio
from fastmcp.client.transports import StdioTransport
from fastmcp.server.providers.proxy import ProxyClient, StatefulProxyClient

from mcp_for_mcp.db.repositories import UpstreamHealthState
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor.env_sanitizer import EnvRefResolver
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.supervisor.stderr_buffer import StderrRingBuffer

DEFAULT_CRASH_THRESHOLD = 5
DEFAULT_CRASH_WINDOW_S = 60.0
DEFAULT_STDERR_TAIL_LINES = 50
DEFAULT_PING_INTERVAL_S = 30.0
DEFAULT_CALL_TIMEOUT_S = 60.0


class BreakerState(StrEnum):
    """Circuit breaker states for an upstream server."""

    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


class InvalidHealthTransitionError(ValueError):
    """Raised when an illegal ``UpstreamHealthState`` transition is attempted."""

    def __init__(
        self,
        current_state: UpstreamHealthState,
        target_state: UpstreamHealthState,
        *,
        server_slug: str = "",
    ) -> None:
        self.current_state = current_state
        self.target_state = target_state
        self.server_slug = server_slug
        prefix = f"[{server_slug}] " if server_slug else ""
        super().__init__(
            f"{prefix}Illegal health state transition: "
            f"{current_state.value!r} -> {target_state.value!r}"
        )


class UpstreamUnavailableError(RuntimeError):
    """Raised when a caller attempts to use a disabled or failed upstream."""

    def __init__(self, server_slug: str, state: UpstreamHealthState) -> None:
        self.server_slug = server_slug
        self.state = state
        super().__init__(f"Upstream {server_slug!r} is unavailable (state={state.value})")


ALLOWED_HEALTH_TRANSITIONS: dict[UpstreamHealthState, frozenset[UpstreamHealthState]] = {
    UpstreamHealthState.DISABLED: frozenset(
        {
            UpstreamHealthState.UNKNOWN,
            UpstreamHealthState.STARTING,
        }
    ),
    UpstreamHealthState.UNKNOWN: frozenset(
        {
            UpstreamHealthState.STARTING,
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }
    ),
    UpstreamHealthState.STARTING: frozenset(
        {
            UpstreamHealthState.HEALTHY,
            UpstreamHealthState.DEGRADED,
            UpstreamHealthState.RESTARTING,
            UpstreamHealthState.FAILED,
            UpstreamHealthState.DISABLED,
        }
    ),
    UpstreamHealthState.HEALTHY: frozenset(
        {
            UpstreamHealthState.DEGRADED,
            UpstreamHealthState.RESTARTING,
            UpstreamHealthState.FAILED,
            UpstreamHealthState.DISABLED,
        }
    ),
    UpstreamHealthState.DEGRADED: frozenset(
        {
            UpstreamHealthState.HEALTHY,
            UpstreamHealthState.RESTARTING,
            UpstreamHealthState.FAILED,
            UpstreamHealthState.DISABLED,
        }
    ),
    UpstreamHealthState.RESTARTING: frozenset(
        {
            UpstreamHealthState.STARTING,
            UpstreamHealthState.HEALTHY,
            UpstreamHealthState.DEGRADED,
            UpstreamHealthState.FAILED,
            UpstreamHealthState.DISABLED,
        }
    ),
    UpstreamHealthState.FAILED: frozenset(
        {
            UpstreamHealthState.RESTARTING,
            UpstreamHealthState.STARTING,
            UpstreamHealthState.UNKNOWN,
            UpstreamHealthState.DISABLED,
        }
    ),
}


def can_transition_health(
    current: UpstreamHealthState, target: UpstreamHealthState
) -> bool:
    """Return True if ``current -> target`` is permitted by the 7-state machine."""
    return target in ALLOWED_HEALTH_TRANSITIONS[current]


def validate_health_transition(
    current: UpstreamHealthState,
    target: UpstreamHealthState,
    *,
    server_slug: str = "",
) -> None:
    """Validate ``current -> target`` or raise :class:`InvalidHealthTransitionError`."""
    if not can_transition_health(current, target):
        raise InvalidHealthTransitionError(current, target, server_slug=server_slug)


class WaitableProcess(Protocol):
    """Minimal protocol for a subprocess exposing an async ``wait()`` method."""

    async def wait(self) -> int | None: ...


@dataclass(frozen=True, slots=True)
class HealthChangeEvent:
    """Emitted whenever an upstream transitions between health states."""

    server_slug: str
    previous_state: UpstreamHealthState
    new_state: UpstreamHealthState
    reason: str
    timestamp: float
    breaker_state: BreakerState


@dataclass(frozen=True, slots=True)
class HealthSnapshot:
    """Point-in-time health & circuit-breaker view for an upstream."""

    server_slug: str
    state: UpstreamHealthState
    breaker_state: BreakerState
    crashes_in_window: int
    consecutive_failures: int
    restart_attempts: int
    last_error: str | None
    last_transition_at: float
    last_success_at: float | None
    last_failure_at: float | None
    has_started: bool
    session_dead: bool
    stderr_tail: tuple[str, ...] = ()
    enabled: bool = True
    startup_mode: str = "eager"


HealthEventListener = Callable[[HealthChangeEvent], Awaitable[None] | None]


class CircuitBreaker:
    """Sliding-window crash circuit breaker (default: 5 crashes in 60 seconds)."""

    def __init__(
        self,
        *,
        threshold: int = DEFAULT_CRASH_THRESHOLD,
        window_s: float = DEFAULT_CRASH_WINDOW_S,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if threshold < 1:
            raise ValueError(f"threshold must be >= 1, got {threshold}")
        if window_s <= 0:
            raise ValueError(f"window_s must be > 0, got {window_s}")
        self.threshold = threshold
        self.window_s = window_s
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock
        self._crash_timestamps: deque[float] = deque()
        self._state: BreakerState = BreakerState.CLOSED

    @property
    def state(self) -> BreakerState:
        return self._state

    @property
    def is_open(self) -> bool:
        return self._state == BreakerState.OPEN

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_s
        while self._crash_timestamps and self._crash_timestamps[0] < cutoff:
            self._crash_timestamps.popleft()

    def crashes_in_window(self, now: float | None = None) -> int:
        ts_now = self._clock() if now is None else now
        self._prune(ts_now)
        return len(self._crash_timestamps)

    def record_crash(self, now: float | None = None) -> bool:
        """Record a crash timestamp and return True if the circuit breaker is open."""
        ts_now = self._clock() if now is None else now
        self._prune(ts_now)
        self._crash_timestamps.append(ts_now)
        if self._state == BreakerState.HALF_OPEN:
            self._state = BreakerState.OPEN
            return True
        if len(self._crash_timestamps) >= self.threshold:
            self._state = BreakerState.OPEN
            return True
        return self._state == BreakerState.OPEN

    def mark_half_open(self) -> None:
        """Enter half-open state for a manual recovery probe."""
        self._state = BreakerState.HALF_OPEN

    def record_success(self) -> None:
        """Close the circuit breaker on a healthy probe/call."""
        if self._state == BreakerState.HALF_OPEN:
            self._crash_timestamps.clear()
        self._state = BreakerState.CLOSED

    def reset(self) -> None:
        """Clear crash history and close the circuit breaker."""
        self._crash_timestamps.clear()
        self._state = BreakerState.CLOSED


class HealthTracker:
    """Per-upstream 7-state health tracker with circuit breaker and stderr tail."""

    def __init__(
        self,
        server_slug: str,
        *,
        enabled: bool = True,
        startup_mode: str = "eager",
        restart_policy: str = "on_failure",
        crash_threshold: int = DEFAULT_CRASH_THRESHOLD,
        crash_window_s: float = DEFAULT_CRASH_WINDOW_S,
        max_degraded_failures: int = 0,
        clock: Callable[[], float] | None = None,
        stderr_buffer: StderrRingBuffer | None = None,
        on_change: HealthEventListener | None = None,
    ) -> None:
        self.server_slug = server_slug
        self.enabled = enabled
        self.startup_mode = startup_mode
        self.restart_policy = restart_policy
        self.max_degraded_failures = max_degraded_failures
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock
        self._stderr_buffer = stderr_buffer
        self._listeners: list[HealthEventListener] = []
        if on_change is not None:
            self._listeners.append(on_change)

        self.breaker = CircuitBreaker(
            threshold=crash_threshold,
            window_s=crash_window_s,
            clock=self._clock,
        )
        self._state = (
            UpstreamHealthState.UNKNOWN if enabled else UpstreamHealthState.DISABLED
        )
        self._consecutive_failures = 0
        self._restart_attempts = 0
        self._last_error: str | None = None
        self._last_transition_at = self._clock()
        self._last_success_at: float | None = None
        self._last_failure_at: float | None = None
        self._has_started = False
        self._session_dead = False

    @property
    def state(self) -> UpstreamHealthState:
        return self._state

    @property
    def has_started(self) -> bool:
        return self._has_started

    @property
    def session_dead(self) -> bool:
        return self._session_dead

    @property
    def restart_attempts(self) -> int:
        return self._restart_attempts

    @property
    def consecutive_failures(self) -> int:
        return self._consecutive_failures

    def add_listener(self, listener: HealthEventListener) -> None:
        self._listeners.append(listener)

    def _emit_change(
        self,
        previous: UpstreamHealthState,
        new: UpstreamHealthState,
        reason: str,
        timestamp: float,
    ) -> None:
        event = HealthChangeEvent(
            server_slug=self.server_slug,
            previous_state=previous,
            new_state=new,
            reason=reason,
            timestamp=timestamp,
            breaker_state=self.breaker.state,
        )
        for listener in self._listeners:
            res = listener(event)
            if inspect.isawaitable(res):
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(res)  # type: ignore[arg-type]
                except RuntimeError:
                    pass

    def transition_to(
        self,
        target: UpstreamHealthState,
        *,
        reason: str = "",
        allow_same: bool = False,
    ) -> UpstreamHealthState:
        """Explicitly transition to ``target``, rejecting illegal transitions."""
        if target == self._state:
            if allow_same:
                return self._state
            raise InvalidHealthTransitionError(
                self._state, target, server_slug=self.server_slug
            )
        validate_health_transition(
            self._state, target, server_slug=self.server_slug
        )
        previous = self._state
        now = self._clock()
        self._state = target
        self._last_transition_at = now
        self._emit_change(previous, target, reason, now)
        return self._state

    def should_probe(self) -> bool:
        """Return True if the 30s ping probe should run for this upstream."""
        if self._state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
            UpstreamHealthState.RESTARTING,
        }:
            return False
        return not (self.startup_mode == "on_demand" and not self._has_started)

    def mark_starting(self, reason: str = "starting") -> UpstreamHealthState:
        """Transition an eligible upstream into ``STARTING``."""
        self._has_started = True
        if self._state == UpstreamHealthState.STARTING:
            return self._state
        return self.transition_to(UpstreamHealthState.STARTING, reason=reason)

    def record_success(self, reason: str = "ok") -> UpstreamHealthState:
        """Record a successful probe or MCP call and transition to ``HEALTHY``."""
        self._has_started = True
        self._consecutive_failures = 0
        self._restart_attempts = 0
        self._last_error = None
        self._session_dead = False
        self._last_success_at = self._clock()
        self.breaker.record_success()

        if self._state == UpstreamHealthState.UNKNOWN:
            self.transition_to(UpstreamHealthState.STARTING, reason=f"{reason}:boot")
        if self._state != UpstreamHealthState.HEALTHY:
            return self.transition_to(UpstreamHealthState.HEALTHY, reason=reason)
        return self._state

    def record_transient_error(
        self,
        error: str,
        *,
        is_fatal: bool = False,
    ) -> UpstreamHealthState:
        """Record a non-crash error/timeout (``DEGRADED``, or ``FAILED`` if fatal)."""
        self._consecutive_failures += 1
        self._last_error = error
        self._last_failure_at = self._clock()
        if self._state == UpstreamHealthState.DISABLED:
            return self._state

        if is_fatal or (
            self.max_degraded_failures > 0
            and self._consecutive_failures >= self.max_degraded_failures
        ):
            if self._state != UpstreamHealthState.FAILED:
                return self.transition_to(UpstreamHealthState.FAILED, reason=error)
            return self._state

        if self._state == UpstreamHealthState.UNKNOWN:
            self.transition_to(UpstreamHealthState.STARTING, reason="error_on_start")
        if self._state != UpstreamHealthState.DEGRADED:
            return self.transition_to(UpstreamHealthState.DEGRADED, reason=error)
        return self._state

    def record_crash(self, error: str = "process_exited") -> UpstreamHealthState:
        """Record a subprocess crash/unexpected exit and trip breaker at threshold."""
        self._has_started = True
        self._consecutive_failures += 1
        self._restart_attempts += 1
        self._last_error = error
        now = self._clock()
        self._last_failure_at = now
        if self._state == UpstreamHealthState.DISABLED:
            return self._state

        opened = self.breaker.record_crash(now)
        if opened or self.restart_policy == "never":
            if self._state != UpstreamHealthState.FAILED:
                return self.transition_to(UpstreamHealthState.FAILED, reason=error)
            return self._state

        if self._state == UpstreamHealthState.UNKNOWN:
            self.transition_to(UpstreamHealthState.STARTING, reason="crash_on_boot")
        if self._state != UpstreamHealthState.RESTARTING:
            return self.transition_to(UpstreamHealthState.RESTARTING, reason=error)
        return self._state

    def record_http_404(
        self, error: str = "http_404_session_not_found"
    ) -> UpstreamHealthState:
        """Mark Streamable HTTP session dead without retrying the in-flight call."""
        self._session_dead = True
        self._last_error = error
        self._last_failure_at = self._clock()
        if self._state in {
            UpstreamHealthState.HEALTHY,
            UpstreamHealthState.STARTING,
        }:
            return self.transition_to(UpstreamHealthState.DEGRADED, reason=error)
        return self._state

    def reset_and_restart(self, reason: str = "manual_reset") -> UpstreamHealthState:
        """Reset circuit breaker into half-open mode and transition to ``RESTARTING``."""
        if self._state == UpstreamHealthState.DISABLED:
            raise InvalidHealthTransitionError(
                self._state,
                UpstreamHealthState.RESTARTING,
                server_slug=self.server_slug,
            )
        self._consecutive_failures = 0
        self._restart_attempts = 0
        self._last_error = None
        self._session_dead = False
        self.breaker.reset()
        self.breaker.mark_half_open()
        if self._state == UpstreamHealthState.UNKNOWN:
            return self.transition_to(UpstreamHealthState.STARTING, reason=reason)
        if self._state != UpstreamHealthState.RESTARTING:
            return self.transition_to(UpstreamHealthState.RESTARTING, reason=reason)
        return self._state

    def disable(self, reason: str = "disabled") -> UpstreamHealthState:
        """Transition upstream to ``DISABLED``."""
        if self._state == UpstreamHealthState.DISABLED:
            return self._state
        self.enabled = False
        return self.transition_to(UpstreamHealthState.DISABLED, reason=reason)

    def enable(self, reason: str = "enabled") -> UpstreamHealthState:
        """Re-enable a ``DISABLED`` upstream into ``UNKNOWN``."""
        self.enabled = True
        if self._state == UpstreamHealthState.DISABLED:
            return self.transition_to(UpstreamHealthState.UNKNOWN, reason=reason)
        return self._state

    def snapshot(self) -> HealthSnapshot:
        """Return a point-in-time snapshot including up to 50 redacted stderr lines."""
        tail: tuple[str, ...] = ()
        if self._stderr_buffer is not None:
            tail = tuple(self._stderr_buffer.lines(limit=DEFAULT_STDERR_TAIL_LINES))
        return HealthSnapshot(
            server_slug=self.server_slug,
            state=self._state,
            breaker_state=self.breaker.state,
            crashes_in_window=self.breaker.crashes_in_window(),
            consecutive_failures=self._consecutive_failures,
            restart_attempts=self._restart_attempts,
            last_error=self._last_error,
            last_transition_at=self._last_transition_at,
            last_success_at=self._last_success_at,
            last_failure_at=self._last_failure_at,
            has_started=self._has_started,
            session_dead=self._session_dead,
            stderr_tail=tail,
            enabled=self.enabled,
            startup_mode=self.startup_mode,
        )


async def watch_process_exit(
    tracker: HealthTracker,
    proc: WaitableProcess,
    *,
    on_exit: Callable[[str, int | None], Awaitable[None] | None] | None = None,
) -> int | None:
    """Await ``proc.wait()`` and immediately notify ``tracker`` on unexpected exit.

    Unlike periodic 30s ping probes, this coroutine wakes as soon as the OS
    reports child process termination.
    """
    returncode = await proc.wait()
    if tracker.enabled and tracker.state != UpstreamHealthState.DISABLED:
        tracker.record_crash(f"process_exited:{returncode}")
    if on_exit is not None:
        res = on_exit(tracker.server_slug, returncode)
        if inspect.isawaitable(res):
            await res
    return returncode


async def watch_stdio_transport_exit(
    tracker: HealthTracker,
    transport: StdioTransport,
    *,
    on_exit: Callable[[str], Awaitable[None] | None] | None = None,
) -> None:
    """Watch FastMCP ``StdioTransport._connect_task`` for immediate exit detection.

    A transport the pool closed itself (session end, idle eviction, lowered cap) is not a crash.
    """
    connect_task = getattr(transport, "_connect_task", None)
    if connect_task is None:
        return
    try:
        await asyncio.shield(connect_task)
    except asyncio.CancelledError:
        return
    except Exception as exc:
        if getattr(transport, "closed_by_pool", False):
            return
        if tracker.enabled and tracker.state != UpstreamHealthState.DISABLED:
            tracker.record_crash(f"stdio_transport_exited:{exc}")
    else:
        if getattr(transport, "closed_by_pool", False):
            return
        if tracker.enabled and tracker.state != UpstreamHealthState.DISABLED:
            tracker.record_crash("stdio_transport_exited")
    if on_exit is not None:
        res = on_exit(tracker.server_slug)
        if inspect.isawaitable(res):
            await res


class PoolHealthAdapter:
    """Non-invasive lifecycle adapter wiring :class:`HealthTracker` into :class:`StdioProcessPool`.

    Preserves ``StdioProcessPool`` internals untouched while providing:
    - Per-server ``HealthTracker`` registration and availability gating.
    - Immediate subprocess exit observation on ``StdioTransport`` tasks.
    - Clean shielded watcher cancellation on server/pool close.
    """

    def __init__(
        self,
        pool: StdioProcessPool,
        *,
        clock: Callable[[], float] | None = None,
        crash_threshold: int = DEFAULT_CRASH_THRESHOLD,
        crash_window_s: float = DEFAULT_CRASH_WINDOW_S,
        on_change: HealthEventListener | None = None,
    ) -> None:
        self.pool = pool
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock
        self._crash_threshold = crash_threshold
        self._crash_window_s = crash_window_s
        self._on_change = on_change
        self._trackers: dict[str, HealthTracker] = {}
        self._watchers: dict[str, list[asyncio.Task[None]]] = {}

    def register_server(
        self,
        spec: UpstreamSpec,
        *,
        enabled: bool = True,
        startup_mode: str = "eager",
        restart_policy: str = "on_failure",
        per_server_cap: int | None = None,
        env_refs: Mapping[str, str] | None = None,
        parent_env: Mapping[str, str] | None = None,
        resolver: EnvRefResolver | None = None,
    ) -> tuple[StderrRingBuffer, HealthTracker]:
        """Register a stdio server in ``pool`` and attach a ``HealthTracker``."""
        del resolver  # Pool uses its configured resolver; kept for future adapter parity.
        stderr_buffer = self.pool.register_server(
            spec,
            per_server_cap=per_server_cap,
            env_refs=env_refs,
            parent_env=parent_env,
        )
        tracker = self._trackers.get(spec.slug)
        if tracker is None:
            tracker = HealthTracker(
                spec.slug,
                enabled=enabled,
                startup_mode=startup_mode,
                restart_policy=restart_policy,
                crash_threshold=self._crash_threshold,
                crash_window_s=self._crash_window_s,
                clock=self._clock,
                stderr_buffer=stderr_buffer,
                on_change=self._on_change,
            )
            self._trackers[spec.slug] = tracker
        else:
            # Edited server: keep health history, apply the new settings.
            tracker.startup_mode = startup_mode
            tracker.restart_policy = restart_policy
        return stderr_buffer, tracker

    def get_tracker(self, slug: str) -> HealthTracker:
        return self._trackers[slug]

    def _attach_transport_watcher(self, slug: str, transport: StdioTransport) -> None:
        connect_task = getattr(transport, "_connect_task", None)
        if connect_task is None or connect_task.done():
            return
        tracker = self._trackers[slug]
        for task in self._watchers.get(slug, ()):
            if not task.done():
                return
        try:
            watcher = asyncio.create_task(
                watch_stdio_transport_exit(tracker, transport)
            )
            self._watchers.setdefault(slug, []).append(watcher)
        except RuntimeError:
            pass

    @contextlib.asynccontextmanager
    async def acquire_shared(
        self, slug: str
    ) -> AsyncIterator[ProxyClient[StdioTransport]]:
        """Acquire a shared pool client while driving health state transitions."""
        tracker = self._trackers[slug]
        if tracker.state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }:
            raise UpstreamUnavailableError(slug, tracker.state)

        if tracker.state in {
            UpstreamHealthState.UNKNOWN,
            UpstreamHealthState.STARTING,
            UpstreamHealthState.RESTARTING,
        }:
            tracker.mark_starting("acquire_shared")

        async with self.pool.acquire_shared(slug) as client:
            self._attach_transport_watcher(slug, client.transport)
            try:
                yield client
            except Exception as exc:
                tracker.record_transient_error(str(exc))
                raise

    async def get_session_client(
        self, slug: str, session_id: str
    ) -> StatefulProxyClient[StdioTransport]:
        """Get a ``per_session`` client while driving health state transitions."""
        tracker = self._trackers[slug]
        if tracker.state in {
            UpstreamHealthState.DISABLED,
            UpstreamHealthState.FAILED,
        }:
            raise UpstreamUnavailableError(slug, tracker.state)

        if tracker.state in {
            UpstreamHealthState.UNKNOWN,
            UpstreamHealthState.STARTING,
            UpstreamHealthState.RESTARTING,
        }:
            tracker.mark_starting("get_session_client")

        client = await self.pool.get_session_client(slug, session_id)
        self._attach_transport_watcher(slug, client.transport)
        return client

    async def close_server(self, slug: str) -> None:
        """Cancel exit watchers for ``slug`` and close all pool resources."""
        with anyio.CancelScope(shield=True):
            for task in self._watchers.pop(slug, []):
                task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await task
            await self.pool.close_server(slug)

    async def close_all(self) -> None:
        """Cancel all exit watchers and close the underlying ``StdioProcessPool``."""
        with anyio.CancelScope(shield=True):
            for tasks in self._watchers.values():
                for task in tasks:
                    task.cancel()
                    with suppress(asyncio.CancelledError, Exception):
                        await task
            self._watchers.clear()
            await self.pool.close_all()


__all__ = [
    "ALLOWED_HEALTH_TRANSITIONS",
    "BreakerState",
    "CircuitBreaker",
    "DEFAULT_CALL_TIMEOUT_S",
    "DEFAULT_CRASH_THRESHOLD",
    "DEFAULT_CRASH_WINDOW_S",
    "DEFAULT_PING_INTERVAL_S",
    "DEFAULT_STDERR_TAIL_LINES",
    "HealthChangeEvent",
    "HealthEventListener",
    "HealthSnapshot",
    "HealthTracker",
    "InvalidHealthTransitionError",
    "PoolHealthAdapter",
    "UpstreamHealthState",
    "UpstreamUnavailableError",
    "WaitableProcess",
    "can_transition_health",
    "validate_health_transition",
    "watch_process_exit",
    "watch_stdio_transport_exit",
]
