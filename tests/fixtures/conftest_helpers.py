"""Spawn, health-check, and clean teardown helpers for MCP fixture servers."""

from __future__ import annotations

import asyncio
import errno
import os
import signal
import socket
import subprocess
import sys
import time
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from pathlib import Path

import httpx

FIXTURES_DIR: Path = Path(__file__).resolve().parent
SERVERS_DIR: Path = FIXTURES_DIR / "servers"


def server_script(name: str) -> Path:
    """Return the path to a fixture server script under ``tests/fixtures/servers/``."""
    path = SERVERS_DIR / name
    if not path.is_file():
        raise FileNotFoundError(f"Fixture server script not found: {path}")
    return path


def free_port() -> int:
    """Allocate an ephemeral loopback TCP port on 127.0.0.1."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def is_pid_alive(pid: int) -> bool:
    """Return True if ``pid`` still exists in the OS process table.

    On POSIX, ``os.kill(pid, 0)`` raises ``ProcessLookupError`` (``ESRCH``)
    when the PID has exited and ``PermissionError`` (``EPERM``) when it exists
    under another user.

    On Windows (``sys.platform == "win32"``), ``os.kill(pid, 0)`` calls
    ``OpenProcess`` and raises ``OSError`` with ``winerror == 87``
    (``ERROR_INVALID_PARAMETER``) for exited/non-existent PIDs rather than
    ``ProcessLookupError``. Those ``WinError 87`` / ``ESRCH``-equivalent errors
    are treated as not alive; ``PermissionError`` (including
    ``ERROR_ACCESS_DENIED``) means the process still exists; any other
    ``OSError`` is re-raised so unexpected OS failures are not masked.
    """
    if pid <= 0:
        return False
    if os.name == "nt":
        # os.kill(pid, 0) on real Windows terminates the process (TerminateProcess),
        # so query the process status through kernel32 instead.
        try:
            import ctypes
            from ctypes import wintypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_ACCESS_DENIED = 5
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return ctypes.get_last_error() == ERROR_ACCESS_DENIED
            try:
                code = wintypes.DWORD()
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                    return False
                return code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        if sys.platform == "win32":
            winerror = getattr(exc, "winerror", None)
            if winerror == 87 or exc.errno in (87, errno.ESRCH):
                return False
        raise
    return True


async def wait_http_ready(
    url: str,
    timeout: float = 10.0,
    proc: subprocess.Popen[bytes] | None = None,
) -> None:
    """Poll ``url`` until a non-5xx HTTP response is received or timeout/process-exit."""
    deadline = time.monotonic() + timeout
    async with httpx.AsyncClient() as client:
        while time.monotonic() < deadline:
            if proc is not None and proc.poll() is not None:
                stderr_bytes = proc.stderr.read() if proc.stderr is not None else b""
                stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()
                raise RuntimeError(
                    f"Fixture process exited early (rc={proc.returncode}): {stderr_text}"
                )
            try:
                async with client.stream("GET", url, timeout=1.0) as resp:
                    if resp.status_code < 500:
                        return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.05)
    raise TimeoutError(f"Fixture server at {url} did not become ready within {timeout}s")


def _signal_process_tree(proc: subprocess.Popen[bytes], sig: int) -> None:
    """Send ``sig`` to ``proc``'s process group if it leads one, else to ``proc``."""
    if os.name == "posix":
        is_pg_leader = False
        with suppress(ProcessLookupError, PermissionError):
            is_pg_leader = os.getpgid(proc.pid) == proc.pid
        if is_pg_leader:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, sig)
            return
    if sig == signal.SIGTERM:
        proc.terminate()
    else:
        proc.kill()


def terminate_process(proc: subprocess.Popen[bytes], timeout: float = 5.0) -> None:
    """Terminate a spawned subprocess (and its process group on POSIX) with zero orphans."""
    if proc.poll() is None:
        _signal_process_tree(proc, signal.SIGTERM)
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            _signal_process_tree(proc, getattr(signal, "SIGKILL", 9))
            proc.wait(timeout=timeout)

    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            with suppress(OSError):
                stream.close()


@dataclass(frozen=True, slots=True)
class ManagedServer:
    """Handle to a running loopback HTTP/SSE fixture server process."""

    proc: subprocess.Popen[bytes]
    host: str
    port: int
    url: str

    @property
    def pid(self) -> int:
        return self.proc.pid


@asynccontextmanager
async def _spawn_uvicorn_fixture(
    script_name: str,
    endpoint_path: str,
    extra_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    timeout: float = 10.0,
) -> AsyncIterator[ManagedServer]:
    port = free_port()
    host = "127.0.0.1"
    cmd = [
        sys.executable,
        str(server_script(script_name)),
        "--host",
        host,
        "--port",
        str(port),
        *extra_args,
    ]
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=merged_env,
        start_new_session=(os.name == "posix"),
    )
    url = f"http://{host}:{port}{endpoint_path}"
    try:
        await wait_http_ready(url, timeout=timeout, proc=proc)
        yield ManagedServer(proc=proc, host=host, port=port, url=url)
    finally:
        terminate_process(proc)


@asynccontextmanager
async def spawn_http_server(
    extra_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    timeout: float = 10.0,
) -> AsyncIterator[ManagedServer]:
    """Spawn ``remote_http.py`` on a free loopback port and tear it down on exit."""
    async with _spawn_uvicorn_fixture(
        script_name="remote_http.py",
        endpoint_path="/mcp",
        extra_args=extra_args,
        env=env,
        timeout=timeout,
    ) as srv:
        yield srv


@asynccontextmanager
async def spawn_sse_server(
    extra_args: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
    timeout: float = 10.0,
) -> AsyncIterator[ManagedServer]:
    """Spawn ``legacy_sse.py`` on a free loopback port and tear it down on exit."""
    async with _spawn_uvicorn_fixture(
        script_name="legacy_sse.py",
        endpoint_path="/sse",
        extra_args=extra_args,
        env=env,
        timeout=timeout,
    ) as srv:
        yield srv
