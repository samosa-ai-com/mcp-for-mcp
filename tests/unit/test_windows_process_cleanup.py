"""Unit tests for Windows stdio process-tree cleanup hardening."""

from __future__ import annotations

import subprocess
from collections.abc import Sequence
from unittest.mock import AsyncMock, MagicMock

import pytest

import mcp_for_mcp.supervisor.pool as pool_mod
from mcp_for_mcp.cli.upgrade import detect_user_service
from mcp_for_mcp.supervisor.pool import (
    _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
    PerSessionEntry,
    SharedPoolSlot,
    _TrackedStdioTransport,
    assign_pid_to_job,
    close_job_handle,
    create_kill_on_close_job,
    terminate_windows_process_tree,
)
from mcp_for_mcp.supervisor.stderr_buffer import StderrPipeCapture, StderrRingBuffer


def _mock_kernel32(
    *,
    job_handle: int = 4242,
    set_info_ok: int = 1,
    proc_handle: int = 9999,
    assign_ok: int = 1,
    close_ok: int = 1,
) -> MagicMock:
    k32 = MagicMock()
    k32.CreateJobObjectW.return_value = job_handle
    k32.SetInformationJobObject.return_value = set_info_ok
    k32.OpenProcess.return_value = proc_handle
    k32.AssignProcessToJobObject.return_value = assign_ok
    k32.CloseHandle.return_value = close_ok
    return k32


def test_windows_job_object_create_assign_and_close() -> None:
    k32 = _mock_kernel32(job_handle=777, proc_handle=888)

    job = create_kill_on_close_job(kernel32=k32, platform="win32")
    assert job == 777
    k32.CreateJobObjectW.assert_called_once_with(None, None)
    assert k32.SetInformationJobObject.call_count == 1
    set_args = k32.SetInformationJobObject.call_args[0]
    assert set_args[0] == 777
    assert set_args[1] == _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS

    assigned = assign_pid_to_job(777, 12345, kernel32=k32, platform="win32")
    assert assigned is True
    k32.OpenProcess.assert_called_once_with(0x0101, False, 12345)
    k32.AssignProcessToJobObject.assert_called_once_with(777, 888)
    k32.CloseHandle.assert_called_with(888)

    closed = close_job_handle(777, kernel32=k32, platform="win32")
    assert closed is True
    k32.CloseHandle.assert_called_with(777)


def test_terminate_windows_process_tree_uses_existing_job_handle() -> None:
    k32 = _mock_kernel32()
    runner_calls: list[list[str]] = []

    def _runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        runner_calls.append(list(cmd))
        return subprocess.CompletedProcess(list(cmd), 0, stdout="", stderr="")

    ok = terminate_windows_process_tree(
        12345,
        job_handle=555,
        kernel32=k32,
        runner=_runner,
        platform="win32",
    )
    assert ok is True
    k32.CloseHandle.assert_called_once_with(555)
    assert runner_calls == [["taskkill", "/T", "/F", "/PID", "12345"]]


def test_terminate_windows_process_tree_falls_back_to_taskkill() -> None:
    # Simulate Job Object creation failing -> must fall back to taskkill /T /F /PID
    k32 = _mock_kernel32(job_handle=0)
    runner_calls: list[list[str]] = []

    def _runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        runner_calls.append(list(cmd))
        return subprocess.CompletedProcess(list(cmd), 0, stdout="SUCCESS", stderr="")

    ok = terminate_windows_process_tree(
        54321,
        kernel32=k32,
        runner=_runner,
        platform="win32",
    )
    assert ok is True
    assert runner_calls == [["taskkill", "/T", "/F", "/PID", "54321"]]


def test_terminate_windows_process_tree_falls_back_when_assign_fails() -> None:
    k32 = _mock_kernel32(job_handle=321, assign_ok=0)
    runner_calls: list[list[str]] = []

    def _runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        runner_calls.append(list(cmd))
        return subprocess.CompletedProcess(list(cmd), 0, stdout="SUCCESS", stderr="")

    ok = terminate_windows_process_tree(
        67890,
        kernel32=k32,
        runner=_runner,
        platform="win32",
    )
    assert ok is True
    assert runner_calls == [["taskkill", "/T", "/F", "/PID", "67890"]]


def test_posix_platform_is_strict_noop() -> None:
    k32 = _mock_kernel32()
    runner_calls: list[list[str]] = []

    def _runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        runner_calls.append(list(cmd))
        return subprocess.CompletedProcess(list(cmd), 0, stdout="", stderr="")

    assert create_kill_on_close_job(kernel32=k32, platform="linux") is None
    assert assign_pid_to_job(111, 222, kernel32=k32, platform="linux") is False
    assert close_job_handle(111, kernel32=k32, platform="linux") is False
    assert (
        terminate_windows_process_tree(
            222, job_handle=111, kernel32=k32, runner=_runner, platform="linux"
        )
        is False
    )
    k32.CreateJobObjectW.assert_not_called()
    k32.CloseHandle.assert_not_called()
    assert runner_calls == []


async def test_shared_slot_and_per_session_populate_pid_and_call_windows_teardown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Spawn hook populates pid/win_job_handle and close() invokes teardown."""
    monkeypatch.setattr(pool_mod.sys, "platform", "win32")
    monkeypatch.setattr(pool_mod, "create_kill_on_close_job", lambda: 8181)
    monkeypatch.setattr(pool_mod, "assign_pid_to_job", lambda job, pid: job == 8181 and pid > 0)

    terminate_calls: list[tuple[int | None, int | None]] = []

    def _fake_terminate(pid: int | None = None, *, job_handle: int | None = None) -> bool:
        terminate_calls.append((pid, job_handle))
        return True

    monkeypatch.setattr(pool_mod, "terminate_windows_process_tree", _fake_terminate)

    async def _fake_super_connect(self: object, *args: object, **kwargs: object) -> None:
        cb = pool_mod._SPAWN_PID_CALLBACK.get()
        assert cb is not None
        cb(43210 if getattr(self, "command", "") == "shared-cmd" else 54321)

    monkeypatch.setattr(pool_mod.StdioTransport, "connect", _fake_super_connect)

    shared_transport = _TrackedStdioTransport(command="shared-cmd", args=[])
    shared_transport.disconnect = AsyncMock()  # type: ignore[method-assign]
    shared_client = MagicMock()
    shared_client._disconnect = AsyncMock()
    slot = SharedPoolSlot(
        server_slug="srv",
        slot_id="slot-1",
        transport=shared_transport,
        client=shared_client,
        stderr_capture=StderrPipeCapture(StderrRingBuffer("srv")),
        created_at=0.0,
        last_used_at=0.0,
    )
    shared_transport.set_on_spawn(
        lambda pid, job: (setattr(slot, "pid", pid), setattr(slot, "win_job_handle", job))  # type: ignore[func-returns-value]
    )
    await shared_transport.connect()
    assert slot.pid == 43210
    assert slot.win_job_handle == 8181
    await slot.close()
    assert slot.win_job_handle is None

    session_transport = _TrackedStdioTransport(command="session-cmd", args=[])
    session_transport.disconnect = AsyncMock()  # type: ignore[method-assign]
    proxy_client = MagicMock()
    proxy_client.clear = AsyncMock()
    proxy_client._disconnect = AsyncMock()
    entry = PerSessionEntry(
        server_slug="srv",
        session_id="sess-1",
        transport=session_transport,
        proxy_client=proxy_client,
        stderr_capture=StderrPipeCapture(StderrRingBuffer("srv")),
        created_at=0.0,
        last_active_at=0.0,
    )
    session_transport.set_on_spawn(
        lambda pid, job: (setattr(entry, "pid", pid), setattr(entry, "win_job_handle", job))  # type: ignore[func-returns-value]
    )
    await session_transport.connect()
    assert entry.pid == 54321
    assert entry.win_job_handle == 8181
    await entry.close()
    assert entry.win_job_handle is None

    assert terminate_calls == [(43210, 8181), (54321, 8181)]


def test_windows_scheduled_task_name_canonical() -> None:
    """upgrade.py uses the same Scheduled Task name as install.ps1."""
    info = detect_user_service(platform="win32")
    assert info.kind == "schtasks"
    assert info.restart_command == ("schtasks", "/Run", "/TN", "MCP-for-MCP-Gateway")
    assert "MCP-for-MCP-Gateway" in info.instruction


async def test_spawn_hook_swallows_winerror_87_on_job_create_and_assign_and_close_is_safe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """OSError(WinError 87) in Job Object create/assign is fail-soft."""
    monkeypatch.setattr(pool_mod.sys, "platform", "win32")

    winerr_87 = OSError(87, "The parameter is incorrect")

    def _raise_create() -> int | None:
        raise winerr_87

    def _raise_assign(_job: int, _pid: int) -> bool:
        raise winerr_87

    closed_jobs: list[int] = []
    monkeypatch.setattr(pool_mod, "close_job_handle", lambda job: closed_jobs.append(job) or True)

    terminate_calls: list[tuple[int | None, int | None]] = []

    def _fake_terminate(pid: int | None = None, *, job_handle: int | None = None) -> bool:
        terminate_calls.append((pid, job_handle))
        return True

    monkeypatch.setattr(pool_mod, "terminate_windows_process_tree", _fake_terminate)

    async def _fake_super_connect(self: object, *args: object, **kwargs: object) -> None:
        cb = pool_mod._SPAWN_PID_CALLBACK.get()
        assert cb is not None
        cb(11111 if getattr(self, "command", "") == "create-fails" else 22222)

    monkeypatch.setattr(pool_mod.StdioTransport, "connect", _fake_super_connect)

    # Case 1: create_kill_on_close_job raises OSError(WinError 87)
    monkeypatch.setattr(pool_mod, "create_kill_on_close_job", _raise_create)
    t1 = _TrackedStdioTransport(command="create-fails", args=[])
    t1.disconnect = AsyncMock()  # type: ignore[method-assign]
    c1 = MagicMock()
    c1._disconnect = AsyncMock()
    slot = SharedPoolSlot(
        server_slug="srv",
        slot_id="slot-err87",
        transport=t1,
        client=c1,
        stderr_capture=StderrPipeCapture(StderrRingBuffer("srv")),
        created_at=0.0,
        last_used_at=0.0,
    )
    t1.set_on_spawn(
        lambda pid, job: (setattr(slot, "pid", pid), setattr(slot, "win_job_handle", job))  # type: ignore[func-returns-value]
    )
    await t1.connect()
    assert slot.pid == 11111
    assert slot.win_job_handle is None
    await slot.close()
    assert slot.win_job_handle is None

    # Case 2: create succeeds (9090), assign_pid_to_job raises OSError(WinError 87)
    monkeypatch.setattr(pool_mod, "create_kill_on_close_job", lambda: 9090)
    monkeypatch.setattr(pool_mod, "assign_pid_to_job", _raise_assign)
    t2 = _TrackedStdioTransport(command="assign-fails", args=[])
    t2.disconnect = AsyncMock()  # type: ignore[method-assign]
    p2 = MagicMock()
    p2.clear = AsyncMock()
    p2._disconnect = AsyncMock()
    entry = PerSessionEntry(
        server_slug="srv",
        session_id="sess-err87",
        transport=t2,
        proxy_client=p2,
        stderr_capture=StderrPipeCapture(StderrRingBuffer("srv")),
        created_at=0.0,
        last_active_at=0.0,
    )
    t2.set_on_spawn(
        lambda pid, job: (setattr(entry, "pid", pid), setattr(entry, "win_job_handle", job))  # type: ignore[func-returns-value]
    )
    await t2.connect()
    assert entry.pid == 22222
    assert entry.win_job_handle is None
    assert closed_jobs == [9090]
    await entry.close()
    assert entry.win_job_handle is None

    assert terminate_calls == [(11111, None), (22222, None)]


def test_job_object_ctypes_oserror_falls_back_to_taskkill() -> None:
    """Direct ctypes OSError(WinError 87) in Job Object helpers fails soft to taskkill."""
    k32 = _mock_kernel32(job_handle=333, proc_handle=444)
    k32.AssignProcessToJobObject.side_effect = OSError(87, "The parameter is incorrect")

    assert assign_pid_to_job(333, 9876, kernel32=k32, platform="win32") is False
    k32.CloseHandle.assert_called_with(444)

    runner_calls: list[list[str]] = []

    def _runner(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        runner_calls.append(list(cmd))
        return subprocess.CompletedProcess(list(cmd), 0, stdout="SUCCESS", stderr="")

    ok = terminate_windows_process_tree(
        9876,
        kernel32=k32,
        runner=_runner,
        platform="win32",
    )
    assert ok is True
    assert runner_calls == [["taskkill", "/T", "/F", "/PID", "9876"]]
