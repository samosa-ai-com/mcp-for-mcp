"""Stdio process pool, ``per_session`` router, and process-cap enforcement.

Manages subprocess-backed MCP upstreams in two session modes:

- ``shared_pool``: bounded pool of reusable ``StdioTransport(..., keep_alive=True)``
  clients shared across callers for a server.
- ``per_session``: isolated ``StatefulProxyClient`` instances keyed by
  ``(server_slug, session_id)`` with shielded ``anyio.CancelScope`` teardown on
  disconnect and configurable idle-timeout eviction (default 15 minutes).

Process isolation:
  - Explicit ``argv`` sequence execution (never ``shell=True``).
  - Curated child environment via :func:`sanitize_child_env`.
  - On POSIX, ``mcp.client.stdio`` spawns each child with ``start_new_session=True``
    and terminates the entire process group on disconnect. On Windows, ``mcp.client.stdio``
    assigns a Job Object; ``taskkill /F /T /PID <pid>`` is the documented fallback if
    a child tree must be terminated outside a Job Object.
"""

from __future__ import annotations

import contextlib
import ctypes
import subprocess
import sys
import time
import uuid
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal

import anyio
import mcp.client.stdio as _mcp_stdio
from fastmcp.client.transports import StdioTransport
from fastmcp.server.providers.proxy import ProxyClient, StatefulProxyClient

from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor.env_sanitizer import (
    EnvRefResolver,
    RedactorLike,
    sanitize_child_env,
    validate_argv,
)
from mcp_for_mcp.supervisor.stderr_buffer import StderrPipeCapture, StderrRingBuffer
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor

DEFAULT_GLOBAL_PROCESS_CAP = 32
DEFAULT_PER_SERVER_CAP = 3
DEFAULT_IDLE_TIMEOUT_S = 15 * 60.0  # 15 minutes

_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9
_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
_PROCESS_TERMINATE = 0x0001
_PROCESS_SET_QUOTA = 0x0100


class _JobObjectBasicLimitInformation(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", ctypes.c_uint32),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", ctypes.c_uint32),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", ctypes.c_uint32),
        ("SchedulingClass", ctypes.c_uint32),
    ]


class _IoCounters(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]


class _JobObjectExtendedLimitInformation(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JobObjectBasicLimitInformation),
        ("IoInfo", _IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


def _resolve_kernel32(kernel32: Any | None) -> Any | None:
    if kernel32 is not None:
        return kernel32
    windll = getattr(ctypes, "windll", None)
    if windll is None:
        return None
    return getattr(windll, "kernel32", None)


def create_kill_on_close_job(
    *,
    kernel32: Any | None = None,
    platform: str | None = None,
) -> int | None:
    """Create a Windows Job Object configured with ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE``."""
    plat = sys.platform if platform is None else platform
    if plat != "win32":
        return None
    k32 = _resolve_kernel32(kernel32)
    if k32 is None:
        return None

    handle: Any = None
    try:
        handle = k32.CreateJobObjectW(None, None)
        if not handle:
            return None

        info = _JobObjectExtendedLimitInformation()
        info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = k32.SetInformationJobObject(
            handle,
            _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        if not ok:
            with suppress(Exception):
                k32.CloseHandle(handle)
            return None
        return int(handle)
    except Exception:
        if handle:
            with suppress(Exception):
                k32.CloseHandle(handle)
        return None


def assign_pid_to_job(
    job_handle: int,
    pid: int,
    *,
    kernel32: Any | None = None,
    platform: str | None = None,
) -> bool:
    """Assign ``pid`` to an existing Windows Job Object handle."""
    plat = sys.platform if platform is None else platform
    if plat != "win32" or not job_handle or pid <= 0:
        return False
    k32 = _resolve_kernel32(kernel32)
    if k32 is None:
        return False

    proc_handle: Any = None
    try:
        proc_handle = k32.OpenProcess(_PROCESS_SET_QUOTA | _PROCESS_TERMINATE, False, pid)
        if not proc_handle:
            return False
        return bool(k32.AssignProcessToJobObject(job_handle, proc_handle))
    except Exception:
        return False
    finally:
        if proc_handle:
            with suppress(Exception):
                k32.CloseHandle(proc_handle)


def close_job_handle(
    job_handle: int,
    *,
    kernel32: Any | None = None,
    platform: str | None = None,
) -> bool:
    """Close a Windows Job Object handle (terminating its tree if ``KILL_ON_JOB_CLOSE``)."""
    plat = sys.platform if platform is None else platform
    if plat != "win32" or not job_handle:
        return False
    k32 = _resolve_kernel32(kernel32)
    if k32 is None:
        return False
    try:
        return bool(k32.CloseHandle(job_handle))
    except Exception:
        return False


def _default_taskkill_runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )


def terminate_windows_process_tree(
    pid: int | None = None,
    *,
    job_handle: int | None = None,
    kernel32: Any | None = None,
    runner: Callable[[Sequence[str]], Any] | None = None,
    platform: str | None = None,
) -> bool:
    """Terminate a Windows child process tree via ``taskkill /T /F /PID`` and Job Object.

    ``taskkill /T`` runs while the root PID is still alive so descendants spawned
    before Job Object assignment (e.g. by uv/console-script trampolines) are
    included. Closing the Job Object then reaps any remaining captured members.

    No-op on non-Windows platforms (returns ``False``) so POSIX process-group
    handling remains unchanged.
    """
    plat = sys.platform if platform is None else platform
    if plat != "win32":
        return False

    exec_runner = _default_taskkill_runner if runner is None else runner
    tree_terminated = False
    if pid is not None and pid > 0:
        proc = exec_runner(["taskkill", "/T", "/F", "/PID", str(pid)])
        tree_terminated = getattr(proc, "returncode", 1) == 0

    job_closed = False
    if job_handle:
        job_closed = close_job_handle(job_handle, kernel32=kernel32, platform=plat)

    if tree_terminated or job_closed:
        return True

    if pid is None or pid <= 0:
        return False

    ephemeral_job = create_kill_on_close_job(kernel32=kernel32, platform=plat)
    if ephemeral_job:
        assigned = assign_pid_to_job(ephemeral_job, pid, kernel32=kernel32, platform=plat)
        closed = close_job_handle(ephemeral_job, kernel32=kernel32, platform=plat)
        if assigned and closed:
            return True
    return False


_SPAWN_PID_CALLBACK: ContextVar[Callable[[int], None] | None] = ContextVar(
    "_SPAWN_PID_CALLBACK", default=None
)
_STDIO_SPAWN_HOOK_INSTALLED = False


def _ensure_stdio_spawn_hook() -> None:
    """Wrap ``mcp.client.stdio._create_platform_compatible_process`` once to capture child PIDs."""
    global _STDIO_SPAWN_HOOK_INSTALLED
    if _STDIO_SPAWN_HOOK_INSTALLED:
        return

    orig_create: Any = getattr(_mcp_stdio, "_create_platform_compatible_process", None)
    if not callable(orig_create):
        _STDIO_SPAWN_HOOK_INSTALLED = True
        return

    orig_fn: Any = orig_create

    async def _wrapped_create_process(*args: Any, **kwargs: Any) -> Any:
        process = await orig_fn(*args, **kwargs)
        with suppress(Exception):
            cb = _SPAWN_PID_CALLBACK.get()
            if cb is not None:
                pid = getattr(process, "pid", None)
                if isinstance(pid, int) and pid > 0:
                    cb(pid)
        return process

    with suppress(Exception):
        _mcp_stdio._create_platform_compatible_process = _wrapped_create_process  # type: ignore[assignment]
    _STDIO_SPAWN_HOOK_INSTALLED = True


class _TrackedStdioTransport(StdioTransport):
    """``StdioTransport`` that captures spawned child PID and Windows Job Object handle."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.pid: int | None = None
        self.win_job_handle: int | None = None
        # Set before a deliberate teardown so exit watchers do not count it as a crash.
        self.closed_by_pool = False
        self._on_spawn: Callable[[int, int | None], None] | None = None

    def set_on_spawn(self, callback: Callable[[int, int | None], None]) -> None:
        self._on_spawn = callback

    async def connect(self, *args: Any, **kwargs: Any) -> Any:
        with suppress(Exception):
            _ensure_stdio_spawn_hook()

        def _on_process_spawn(pid: int) -> None:
            self.pid = pid
            if sys.platform == "win32" and self.win_job_handle is None:
                job: int | None = None
                try:
                    job = create_kill_on_close_job()
                    if job is not None:
                        if assign_pid_to_job(job, pid):
                            self.win_job_handle = job
                        else:
                            with suppress(Exception):
                                close_job_handle(job)
                except Exception:
                    self.win_job_handle = None
                    if job is not None:
                        with suppress(Exception):
                            close_job_handle(job)
            if self._on_spawn is not None:
                with suppress(Exception):
                    self._on_spawn(pid, self.win_job_handle)

        token = _SPAWN_PID_CALLBACK.set(_on_process_spawn)
        try:
            return await super().connect(*args, **kwargs)
        finally:
            _SPAWN_PID_CALLBACK.reset(token)

    def _reset(self) -> None:
        self.pid = None
        self.win_job_handle = None
        super()._reset()


class ProcessPoolError(RuntimeError):
    """Base error for stdio process pool and session router operations."""


class ProcessCapExceededError(ProcessPoolError):
    """Raised when a per-server or global stdio process cap is reached."""

    def __init__(
        self,
        *,
        scope: Literal["server", "global"],
        server_slug: str,
        current: int,
        limit: int,
    ) -> None:
        self.scope = scope
        self.server_slug = server_slug
        self.current = current
        self.limit = limit
        super().__init__(
            f"Stdio process cap exceeded ({scope} limit for {server_slug!r}: {current}/{limit})"
        )


class ServerNotRegisteredError(ProcessPoolError, KeyError):
    """Raised when an operation references an unregistered server slug."""


class InvalidSessionModeError(ProcessPoolError, ValueError):
    """Raised when a server's session_mode does not match the requested operation."""


@dataclass(slots=True)
class _RegisteredServer:
    spec: UpstreamSpec
    argv: list[str]
    per_server_cap: int
    sanitized_env: dict[str, str]
    stderr_buffer: StderrRingBuffer


@dataclass(slots=True)
class SharedPoolSlot:
    """A reusable ``shared_pool`` stdio transport + proxy client slot."""

    server_slug: str
    slot_id: str
    transport: _TrackedStdioTransport
    client: ProxyClient[StdioTransport]
    stderr_capture: StderrPipeCapture
    created_at: float
    last_used_at: float
    in_use: bool = False
    pid: int | None = None
    win_job_handle: int | None = None

    async def close(self) -> None:
        """Disconnect the proxy client/transport and close stderr capture under shield."""
        self.transport.closed_by_pool = True
        with anyio.CancelScope(shield=True):
            with suppress(Exception):
                await self.client._disconnect(force=True)
            with suppress(Exception):
                await self.transport.disconnect()
            if sys.platform == "win32" and (
                self.pid is not None or self.win_job_handle is not None
            ):
                with suppress(Exception):
                    terminate_windows_process_tree(
                        self.pid, job_handle=self.win_job_handle
                    )
                self.win_job_handle = None
            self.stderr_capture.close()


@dataclass(slots=True)
class PerSessionEntry:
    """An isolated ``per_session`` stdio transport + ``StatefulProxyClient`` entry."""

    server_slug: str
    session_id: str
    transport: _TrackedStdioTransport
    proxy_client: StatefulProxyClient[StdioTransport]
    stderr_capture: StderrPipeCapture
    created_at: float
    last_active_at: float
    pid: int | None = None
    win_job_handle: int | None = None

    async def close(self) -> None:
        """Force-disconnect the session client/transport and close stderr capture under shield."""
        self.transport.closed_by_pool = True
        with anyio.CancelScope(shield=True):
            with suppress(Exception):
                await self.proxy_client.clear()
            with suppress(Exception):
                await self.proxy_client._disconnect(force=True)
            with suppress(Exception):
                await self.transport.disconnect()
            if sys.platform == "win32" and (
                self.pid is not None or self.win_job_handle is not None
            ):
                with suppress(Exception):
                    terminate_windows_process_tree(
                        self.pid, job_handle=self.win_job_handle
                    )
                self.win_job_handle = None
            self.stderr_capture.close()


@dataclass(slots=True)
class PoolStats:
    """Snapshot of active process counts across the pool."""

    total_processes: int
    global_cap: int
    per_server_counts: dict[str, int] = field(default_factory=dict)


class StdioProcessPool:
    """Bounded stdio process pool and ``per_session`` router for upstream MCP servers."""

    def __init__(
        self,
        *,
        global_cap: int = DEFAULT_GLOBAL_PROCESS_CAP,
        default_per_server_cap: int = DEFAULT_PER_SERVER_CAP,
        idle_timeout_s: float = DEFAULT_IDLE_TIMEOUT_S,
        clock: Callable[[], float] | None = None,
        resolver: EnvRefResolver | None = None,
        redactor: SecretRedactor | RedactorLike | None = None,
        stderr_max_lines: int = 1000,
    ) -> None:
        if global_cap < 1:
            raise ValueError(f"global_cap must be >= 1, got {global_cap}")
        if default_per_server_cap < 1:
            raise ValueError(
                f"default_per_server_cap must be >= 1, got {default_per_server_cap}"
            )
        if idle_timeout_s <= 0:
            raise ValueError(f"idle_timeout_s must be > 0, got {idle_timeout_s}")

        self._global_cap = global_cap
        self._default_per_server_cap = default_per_server_cap
        self._idle_timeout_s = idle_timeout_s
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock
        self._resolver = resolver
        self._redactor: RedactorLike = global_redactor if redactor is None else redactor
        self._stderr_max_lines = stderr_max_lines

        self._lock = anyio.Lock()
        # Shares ``_lock``; notified whenever pool capacity may have been released.
        self._capacity = anyio.Condition(self._lock)
        self._servers: dict[str, _RegisteredServer] = {}
        self._shared_slots: dict[str, list[SharedPoolSlot]] = {}
        self._sessions: dict[tuple[str, str], PerSessionEntry] = {}

    @property
    def global_cap(self) -> int:
        return self._global_cap

    @property
    def idle_timeout_s(self) -> float:
        return self._idle_timeout_s

    def register_server(
        self,
        spec: UpstreamSpec,
        *,
        per_server_cap: int | None = None,
        env_refs: Mapping[str, str] | None = None,
        parent_env: Mapping[str, str] | None = None,
    ) -> StderrRingBuffer:
        """Register a stdio ``UpstreamSpec`` and return its ``StderrRingBuffer``."""
        if spec.transport != "stdio":
            raise ValueError(
                f"StdioProcessPool only supports stdio upstreams, got {spec.transport!r}"
            )
        argv = validate_argv(spec.command, spec.args)
        cap = self._default_per_server_cap if per_server_cap is None else per_server_cap
        if cap < 1:
            raise ValueError(f"per_server_cap must be >= 1, got {cap}")

        raw_env = spec.env if env_refs is None else env_refs
        sanitized_env = sanitize_child_env(
            raw_env,
            parent_env=parent_env,
            resolver=self._resolver,
            redactor=self._redactor,
        )

        existing = self._servers.get(spec.slug)
        stderr_buffer = (
            existing.stderr_buffer
            if existing is not None
            else StderrRingBuffer(
                spec.slug,
                max_lines=self._stderr_max_lines,
                redactor=self._redactor,
            )
        )
        self._servers[spec.slug] = _RegisteredServer(
            spec=spec,
            argv=argv,
            per_server_cap=cap,
            sanitized_env=sanitized_env,
            stderr_buffer=stderr_buffer,
        )
        self._shared_slots.setdefault(spec.slug, [])
        return stderr_buffer

    def get_stderr_buffer(self, slug: str) -> StderrRingBuffer:
        """Return the ``StderrRingBuffer`` for a registered server."""
        reg = self._servers.get(slug)
        if reg is None:
            raise ServerNotRegisteredError(f"Unknown upstream server: {slug!r}")
        return reg.stderr_buffer

    def _server_process_count_unlocked(self, slug: str) -> int:
        shared_count = len(self._shared_slots.get(slug, ()))
        session_count = sum(1 for (s, _) in self._sessions if s == slug)
        return shared_count + session_count

    def _total_process_count_unlocked(self) -> int:
        shared_count = sum(len(slots) for slots in self._shared_slots.values())
        return shared_count + len(self._sessions)

    def stats(self) -> PoolStats:
        """Return a snapshot of active process counts."""
        per_server: dict[str, int] = {}
        for slug in self._servers:
            per_server[slug] = self._server_process_count_unlocked(slug)
        return PoolStats(
            total_processes=self._total_process_count_unlocked(),
            global_cap=self._global_cap,
            per_server_counts=per_server,
        )

    def _check_caps_unlocked(self, reg: _RegisteredServer) -> None:
        slug = reg.spec.slug
        server_count = self._server_process_count_unlocked(slug)
        if server_count >= reg.per_server_cap:
            raise ProcessCapExceededError(
                scope="server",
                server_slug=slug,
                current=server_count,
                limit=reg.per_server_cap,
            )
        total_count = self._total_process_count_unlocked()
        if total_count >= self._global_cap:
            raise ProcessCapExceededError(
                scope="global",
                server_slug=slug,
                current=total_count,
                limit=self._global_cap,
            )

    def _build_stdio_transport(
        self, reg: _RegisteredServer
    ) -> tuple[_TrackedStdioTransport, StderrPipeCapture]:
        capture = StderrPipeCapture(reg.stderr_buffer)
        transport = _TrackedStdioTransport(
            command=reg.argv[0],
            args=reg.argv[1:],
            env=dict(reg.sanitized_env),
            cwd=reg.spec.cwd,
            keep_alive=True,
            log_file=capture.write_file,
        )
        return transport, capture

    def _idle_slot_unlocked(self, reg: _RegisteredServer) -> SharedPoolSlot | None:
        """Return an idle slot, unless a lowered cap is already used up by busy slots."""
        slots = self._shared_slots.get(reg.spec.slug, [])
        if sum(slot.in_use for slot in slots) >= reg.per_server_cap:
            return None
        return next((slot for slot in slots if not slot.in_use), None)

    def _pop_surplus_slots_unlocked(self, slug: str) -> list[SharedPoolSlot]:
        """Detach idle slots beyond the server's cap (it may have been lowered by an edit)."""
        reg = self._servers.get(slug)
        slots = self._shared_slots.get(slug)
        if reg is None or not slots:
            return []
        excess = len(slots) - reg.per_server_cap
        surplus = [slot for slot in slots if not slot.in_use][: max(0, excess)]
        for slot in surplus:
            slots.remove(slot)
        return surplus

    async def _wait_for_shared_slot_unlocked(self, slug: str) -> None:
        """Wait (caller holds ``_lock``) while ``slug`` has only busy slots and no headroom.

        Returns immediately when the server has no slots of its own, since nothing it
        owns would be released; the cap check then reports the error as before.
        """
        reg = self._servers.get(slug)
        if reg is None:
            return
        with anyio.move_on_after(reg.spec.request_timeout_s):
            while True:
                reg = self._servers.get(slug)
                slots = self._shared_slots.get(slug)
                if reg is None or not slots or self._idle_slot_unlocked(reg) is not None:
                    return
                try:
                    self._check_caps_unlocked(reg)
                except ProcessCapExceededError:
                    await self._capacity.wait()
                else:
                    return

    @contextlib.asynccontextmanager
    async def acquire_shared(self, slug: str) -> AsyncIterator[ProxyClient[StdioTransport]]:
        """Acquire a reusable ``shared_pool`` ``ProxyClient`` for ``slug``.

        If all slots are busy and no process may be added, waits for a slot to be released
        and raises ``ProcessCapExceededError`` only once the server's timeout elapses.
        """
        async with self._lock:
            await self._wait_for_shared_slot_unlocked(slug)
            reg = self._servers.get(slug)
            if reg is None:
                raise ServerNotRegisteredError(f"Unknown upstream server: {slug!r}")
            if reg.spec.session_mode != "shared_pool":
                raise InvalidSessionModeError(
                    f"Server {slug!r} is configured as {reg.spec.session_mode!r}, not 'shared_pool'"
                )

            slots = self._shared_slots.setdefault(slug, [])
            selected = self._idle_slot_unlocked(reg)
            now = self._clock()
            if selected is not None:
                selected.in_use = True
                selected.last_used_at = now
            else:
                self._check_caps_unlocked(reg)
                transport, capture = self._build_stdio_transport(reg)
                client: ProxyClient[StdioTransport] = ProxyClient(
                    transport, forward_incoming_headers=False
                )
                selected = SharedPoolSlot(
                    server_slug=slug,
                    slot_id=uuid.uuid4().hex,
                    transport=transport,
                    client=client,
                    stderr_capture=capture,
                    created_at=now,
                    last_used_at=now,
                    in_use=True,
                )

                def _bind_slot_process(
                    pid: int,
                    win_job_handle: int | None,
                    *,
                    _slot: SharedPoolSlot = selected,
                ) -> None:
                    _slot.pid = pid
                    _slot.win_job_handle = win_job_handle

                transport.set_on_spawn(_bind_slot_process)
                slots.append(selected)

        try:
            yield selected.client
        finally:
            with anyio.CancelScope(shield=True):
                async with self._lock:
                    selected.in_use = False
                    selected.last_used_at = self._clock()
                    surplus = self._pop_surplus_slots_unlocked(slug)
                    self._capacity.notify_all()
                for slot in surplus:
                    await slot.close()

    async def get_session_client(
        self, slug: str, session_id: str
    ) -> StatefulProxyClient[StdioTransport]:
        """Get or create an isolated ``StatefulProxyClient`` for ``(slug, session_id)``."""
        if not session_id:
            raise ValueError("session_id must be a non-empty string")

        async with self._lock:
            reg = self._servers.get(slug)
            if reg is None:
                raise ServerNotRegisteredError(f"Unknown upstream server: {slug!r}")
            if reg.spec.session_mode != "per_session":
                raise InvalidSessionModeError(
                    f"Server {slug!r} is configured as {reg.spec.session_mode!r}, not 'per_session'"
                )

            key = (slug, session_id)
            now = self._clock()
            entry = self._sessions.get(key)
            if entry is not None:
                entry.last_active_at = now
                return entry.proxy_client

            self._check_caps_unlocked(reg)
            transport, capture = self._build_stdio_transport(reg)
            proxy_client: StatefulProxyClient[StdioTransport] = StatefulProxyClient(
                transport, forward_incoming_headers=False
            )
            entry = PerSessionEntry(
                server_slug=slug,
                session_id=session_id,
                transport=transport,
                proxy_client=proxy_client,
                stderr_capture=capture,
                created_at=now,
                last_active_at=now,
            )

            def _bind_entry_process(
                pid: int,
                win_job_handle: int | None,
                *,
                _entry: PerSessionEntry = entry,
            ) -> None:
                _entry.pid = pid
                _entry.win_job_handle = win_job_handle

            transport.set_on_spawn(_bind_entry_process)
            self._sessions[key] = entry
            return entry.proxy_client

    async def close_session(self, slug: str, session_id: str) -> bool:
        """Teardown a single ``per_session`` entry using shielded cancellation."""
        entry: PerSessionEntry | None = None
        with anyio.CancelScope(shield=True):
            async with self._lock:
                entry = self._sessions.pop((slug, session_id), None)
            if entry is not None:
                await entry.close()
        return entry is not None

    async def close_all_for_session(self, session_id: str) -> int:
        """Teardown all ``per_session`` upstreams belonging to ``session_id``."""
        entries: list[PerSessionEntry] = []
        with anyio.CancelScope(shield=True):
            async with self._lock:
                keys = [k for k in self._sessions if k[1] == session_id]
                entries = [self._sessions.pop(k) for k in keys]
            for entry in entries:
                await entry.close()
        return len(entries)

    async def evict_idle(self) -> list[tuple[str, str]]:
        """Evict ``per_session`` entries idle for at least ``idle_timeout_s``."""
        expired_keys: list[tuple[str, str]] = []
        with anyio.CancelScope(shield=True):
            now = self._clock()
            async with self._lock:
                expired_keys = [
                    key
                    for key, entry in self._sessions.items()
                    if (now - entry.last_active_at) >= self._idle_timeout_s
                ]
                entries = [self._sessions.pop(key) for key in expired_keys]
            for entry in entries:
                await entry.close()
        return expired_keys

    async def close_server(self, slug: str) -> None:
        """Teardown all shared slots and per-session entries for ``slug``."""
        with anyio.CancelScope(shield=True):
            async with self._lock:
                slots = self._shared_slots.pop(slug, [])
                session_keys = [k for k in self._sessions if k[0] == slug]
                entries = [self._sessions.pop(k) for k in session_keys]
                self._capacity.notify_all()
            for slot in slots:
                await slot.close()
            for entry in entries:
                await entry.close()

    async def close_all(self) -> None:
        """Teardown every managed shared slot and per-session entry."""
        with anyio.CancelScope(shield=True):
            async with self._lock:
                all_slots = [
                    slot for slots in self._shared_slots.values() for slot in slots
                ]
                self._shared_slots.clear()
                all_entries = list(self._sessions.values())
                self._sessions.clear()
                self._capacity.notify_all()
            for slot in all_slots:
                await slot.close()
            for entry in all_entries:
                await entry.close()

    async def __aenter__(self) -> StdioProcessPool:
        return self

    async def __aexit__(self, exc_type: object, exc_val: object, exc_tb: object) -> None:
        await self.close_all()


__all__ = [
    "DEFAULT_GLOBAL_PROCESS_CAP",
    "DEFAULT_IDLE_TIMEOUT_S",
    "DEFAULT_PER_SERVER_CAP",
    "InvalidSessionModeError",
    "PerSessionEntry",
    "PoolStats",
    "ProcessCapExceededError",
    "ProcessPoolError",
    "ServerNotRegisteredError",
    "SharedPoolSlot",
    "StdioProcessPool",
    "assign_pid_to_job",
    "close_job_handle",
    "create_kill_on_close_job",
    "terminate_windows_process_tree",
]
