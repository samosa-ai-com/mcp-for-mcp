"""Pure-logic unit tests for Windows test-helper compatibility fixes (Fix D)."""

from __future__ import annotations

import errno
import os
import subprocess
from typing import Any

import pytest

import tests.fixtures.conftest_helpers as conftest_helpers
import tests.integration.test_cli_connect as test_cli_connect
from tests.fixtures.conftest_helpers import is_pid_alive
from tests.integration.test_cli_connect import (
    _find_echo_stdio_pids_for_ppid,
    _find_live_echo_stdio_pids,
    _iter_processes,
    _iter_win32_processes,
    parse_tasklist_csv,
)


def test_is_pid_alive_win32_treats_winerror_87_and_esrch_as_not_alive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(conftest_helpers, "_NATIVE_WINDOWS", False)
    monkeypatch.setattr(conftest_helpers.sys, "platform", "win32")

    def _raise_err_87(_pid: int, _sig: int) -> None:
        raise OSError(87, "The parameter is incorrect")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_err_87)
    assert is_pid_alive(12345) is False

    class _WinError87(OSError):
        winerror = 87

    def _raise_winerror_attr(_pid: int, _sig: int) -> None:
        raise _WinError87(errno.EINVAL, "The parameter is incorrect")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_winerror_attr)
    assert is_pid_alive(12345) is False

    def _raise_esrch(_pid: int, _sig: int) -> None:
        raise OSError(errno.ESRCH, "No such process")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_esrch)
    assert is_pid_alive(12345) is False


def test_is_pid_alive_handles_permission_alive_nonpositive_and_other_oserror(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(conftest_helpers, "_NATIVE_WINDOWS", False)
    monkeypatch.setattr(conftest_helpers.sys, "platform", "win32")

    called = False

    def _fail_if_called(_pid: int, _sig: int) -> None:
        nonlocal called
        called = True

    monkeypatch.setattr(conftest_helpers.os, "kill", _fail_if_called)
    assert is_pid_alive(0) is False
    assert is_pid_alive(-1) is False
    assert called is False

    def _raise_perm(_pid: int, _sig: int) -> None:
        raise PermissionError(errno.EACCES, "Access is denied")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_perm)
    assert is_pid_alive(999) is True

    def _noop(_pid: int, _sig: int) -> None:
        return None

    monkeypatch.setattr(conftest_helpers.os, "kill", _noop)
    assert is_pid_alive(999) is True

    def _raise_eio(_pid: int, _sig: int) -> None:
        raise OSError(errno.EIO, "Unexpected I/O error")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_eio)
    with pytest.raises(OSError) as exc_info:
        is_pid_alive(999)
    assert exc_info.value.errno == errno.EIO

    # On POSIX, raw errno 87 is not masked (only win32 treats WinError 87 as not-alive).
    monkeypatch.setattr(conftest_helpers.sys, "platform", "linux")

    def _raise_87_posix(_pid: int, _sig: int) -> None:
        raise OSError(87, "Other error")

    monkeypatch.setattr(conftest_helpers.os, "kill", _raise_87_posix)
    with pytest.raises(OSError):
        is_pid_alive(999)


def test_parse_tasklist_csv_parses_standard_and_headered_output() -> None:
    sample = (
        '"Image Name","PID","Session Name","Session#","Mem Usage"\r\n'
        '"System Idle Process","0","Services","0","8 K"\r\n'
        '"python.exe","4321","Console","1","24,512 K"\r\n'
        '"mcp-for-mcp.exe","8765","Console","1","31,000 K"\r\n'
        "\r\n"
        '"malformed-single-col"\r\n'
        '"bad-pid","notanumber","Console","1","100 K"\r\n'
    )
    rows = parse_tasklist_csv(sample)
    assert rows == [
        (0, 0, "System Idle Process"),
        (4321, 0, "python.exe"),
        (8765, 0, "mcp-for-mcp.exe"),
    ]
    assert parse_tasklist_csv("") == []


def test_iter_processes_selects_win32_or_posix_by_sys_platform(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    win_calls: list[list[str]] = []

    def _fake_run(
        cmd: list[str],
        **_kwargs: Any,
    ) -> subprocess.CompletedProcess[str]:
        win_calls.append(list(cmd))
        return subprocess.CompletedProcess(
            cmd,
            0,
            stdout='"python.exe","2222","Console","1","18,000 K"\r\n',
            stderr="",
        )

    posix_called = False

    def _fake_posix() -> list[tuple[int, int, str]]:
        nonlocal posix_called
        posix_called = True
        return [(1111, 1, "python -m echo_stdio.py")]

    tasklist_path = r"C:\Windows\System32\tasklist.exe"
    monkeypatch.setattr(test_cli_connect.shutil, "which", lambda _name: tasklist_path)
    monkeypatch.setattr(test_cli_connect.subprocess, "run", _fake_run)
    monkeypatch.setattr(test_cli_connect, "_iter_posix_processes", _fake_posix)

    monkeypatch.setattr(test_cli_connect.sys, "platform", "win32")
    win_rows = _iter_processes()
    assert win_rows == [(2222, 0, "python.exe")]
    assert posix_called is False
    assert win_calls == [["C:\\Windows\\System32\\tasklist.exe", "/FO", "CSV", "/NH"]]

    monkeypatch.setattr(test_cli_connect.sys, "platform", "linux")
    posix_rows = _iter_processes()
    assert posix_rows == [(1111, 1, "python -m echo_stdio.py")]
    assert posix_called is True


def test_iter_win32_processes_returns_empty_on_nonzero_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _fail_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="ERROR")

    monkeypatch.setattr(test_cli_connect.shutil, "which", lambda _name: None)
    monkeypatch.setattr(test_cli_connect.subprocess, "run", _fail_run)
    assert _iter_win32_processes() == []


def test_find_echo_stdio_pids_on_simulated_win32(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(test_cli_connect.sys, "platform", "win32")
    gw_pid = 5000
    my_pid = os.getpid()
    my_ppid = os.getppid()
    child_py_pid = 9001

    monkeypatch.setattr(
        test_cli_connect,
        "_iter_win32_processes",
        lambda: [
            (gw_pid, 0, "python.exe"),
            (my_pid, 0, "python.exe"),
            (my_ppid, 0, "python.exe"),
            (child_py_pid, 0, "python.exe"),
            (9002, 0, "svchost.exe"),
        ],
    )
    found = _find_echo_stdio_pids_for_ppid(gw_pid)
    assert found == [child_py_pid]
    assert _find_live_echo_stdio_pids(found) == [child_py_pid]

    monkeypatch.setattr(test_cli_connect, "_iter_win32_processes", list)
    assert _find_live_echo_stdio_pids(found) == []
