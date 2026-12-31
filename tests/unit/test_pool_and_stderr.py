"""Unit and fixture-process tests for ``mcp_for_mcp.supervisor``."""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

import anyio
import pytest

from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor import (
    DEFAULT_GLOBAL_PROCESS_CAP,
    DEFAULT_IDLE_TIMEOUT_S,
    EnvSanitizationError,
    InvalidSessionModeError,
    ProcessCapExceededError,
    ServerNotRegisteredError,
    StderrRingBuffer,
    StdioProcessPool,
    is_forbidden_gateway_env_key,
    redact_env_for_display,
    sanitize_child_env,
    validate_argv,
)
from mcp_for_mcp.vault.redactor import REDACTED, SecretRedactor
from tests.fixtures.conftest_helpers import is_pid_alive, server_script


def _extract_value(result: Any) -> Any:
    data = getattr(result, "data", None)
    if data is not None:
        return data
    content = getattr(result, "content", None) or []
    if content:
        text = getattr(content[0], "text", None)
        if isinstance(text, str):
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                return text
    return None


async def _wait_pid_dead(pid: int, timeout: float = 3.0) -> bool:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if not is_pid_alive(pid):
            return True
        await asyncio.sleep(0.05)
    return not is_pid_alive(pid)


def _stateful_spec(
    slug: str = "stateful-srv", *, session_mode: str = "shared_pool"
) -> UpstreamSpec:
    return UpstreamSpec(
        slug=slug,
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("stateful_stdio.py")),),
        session_mode=session_mode,  # type: ignore[arg-type]
    )


def _chaos_spec(slug: str = "chaos-srv", *, session_mode: str = "shared_pool") -> UpstreamSpec:
    return UpstreamSpec(
        slug=slug,
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("chaos_stdio.py")),),
        session_mode=session_mode,  # type: ignore[arg-type]
    )


# ---------------------------------------------------------------------------
# env_sanitizer tests
# ---------------------------------------------------------------------------


def test_env_sanitizer_strips_gateway_secrets_and_allows_safe_base() -> None:
    parent_env = {
        "PATH": "/usr/bin:/bin",
        "HOME": "/home/tester",
        "LANG": "C.UTF-8",
        "MFM_TOKEN": "mfm_gateway_secret_token",
        "MFM_MASTER_KEY": "super-secret-master-key",
        "MFM_MASTER_KEY_FILE": "/etc/mfm/master.key",
        "MFM_ADMIN_PASSWORD": "admin-password-123",
        "MFM_ADMIN_TOKEN": "mfm_adm_12345678_secret",
        "MFM_SESSION_SECRET": "session-secret",
        "MFM_CUSTOM_SECRET": "custom-mfm-secret",
        "UNRELATED_HOST_SECRET": "should-not-inherit",
    }
    redactor = SecretRedactor()
    resolved_api_key = "sk-live-secret-99887766"

    def _resolve(ref: str) -> str:
        mapping = {
            "${secret:UPSTREAM_API_KEY}": resolved_api_key,
            "secret:BARE_KEY": "bare-secret-value-55",
            "${env:CUSTOM_HOST_VAR}": "host-env-val",
        }
        return mapping[ref]

    curated = sanitize_child_env(
        {
            "API_KEY": "${secret:UPSTREAM_API_KEY}",
            "BARE_API_KEY": "secret:BARE_KEY",
            "HOST_VAR": "${env:CUSTOM_HOST_VAR}",
            "PLAIN_VAR": "plain-value",
            # Attempted injection of gateway secret keys in upstream_env is stripped:
            "MFM_TOKEN": "should-be-stripped",
            "MFM_MASTER_KEY_FILE": "/tmp/evil",
            "MFM_ADMIN_PASSWORD": "nope",
        },
        parent_env=parent_env,
        resolver=_resolve,
        redactor=redactor,
    )

    assert curated["PATH"] == "/usr/bin:/bin"
    assert curated["HOME"] == "/home/tester"
    assert curated["LANG"] == "C.UTF-8"
    assert curated["API_KEY"] == resolved_api_key
    assert curated["BARE_API_KEY"] == "bare-secret-value-55"
    assert curated["HOST_VAR"] == "host-env-val"
    assert curated["PLAIN_VAR"] == "plain-value"

    for forbidden in (
        "MFM_TOKEN",
        "MFM_MASTER_KEY",
        "MFM_MASTER_KEY_FILE",
        "MFM_ADMIN_PASSWORD",
        "MFM_ADMIN_TOKEN",
        "MFM_SESSION_SECRET",
        "MFM_CUSTOM_SECRET",
        "UNRELATED_HOST_SECRET",
    ):
        assert forbidden not in curated

    # Resolved secrets are registered with the redactor.
    assert redactor.scrub_str(f"leaked {resolved_api_key}") == f"leaked {REDACTED}"
    assert redactor.scrub_str("leaked bare-secret-value-55") == f"leaked {REDACTED}"

    # Display helper redacts registered secrets.
    displayed = redact_env_for_display(curated, redactor=redactor)
    assert displayed["API_KEY"] == REDACTED
    assert displayed["PLAIN_VAR"] == "plain-value"


def test_env_sanitizer_fails_closed_and_scrubs_errors() -> None:
    with pytest.raises(EnvSanitizationError, match="no resolver"):
        sanitize_child_env({"API_KEY": "${secret:MY_KEY}"}, parent_env={"PATH": "/usr/bin"})

    redactor = SecretRedactor()
    leaked_secret = "super-sensitive-secret-value"
    redactor.register(leaked_secret)

    def _failing_resolver(ref: str) -> str:
        raise RuntimeError(f"boom while handling {leaked_secret} for {ref}")

    with pytest.raises(EnvSanitizationError) as exc_info:
        sanitize_child_env(
            {"API_KEY": "${secret:MY_KEY}"},
            parent_env={"PATH": "/usr/bin"},
            resolver=_failing_resolver,
            redactor=redactor,
        )

    assert leaked_secret not in str(exc_info.value)
    assert REDACTED in str(exc_info.value)


def test_is_forbidden_gateway_env_key_and_validate_argv() -> None:
    assert is_forbidden_gateway_env_key("MFM_MASTER_KEY")
    assert is_forbidden_gateway_env_key("mfm_admin_token")
    assert is_forbidden_gateway_env_key("MFM_OAUTH_SECRET")
    assert not is_forbidden_gateway_env_key("MFM_CHAOS_NOISY_BOOT")
    assert not is_forbidden_gateway_env_key("PATH")

    assert validate_argv("python3", ("-m", "server")) == ["python3", "-m", "server"]
    with pytest.raises(EnvSanitizationError):
        validate_argv("", ())
    with pytest.raises(EnvSanitizationError):
        validate_argv("python3", [123])  # type: ignore[list-item]


# ---------------------------------------------------------------------------
# StderrRingBuffer tests
# ---------------------------------------------------------------------------


def test_stderr_buffer_caps_at_1000_lines_and_redacts_secrets() -> None:
    redactor = SecretRedactor()
    secret = "FAKE_TEST_SECRET_MARKER_12345"
    redactor.register(secret)

    buf = StderrRingBuffer("test-srv", redactor=redactor)
    assert buf.max_lines == 1000

    for idx in range(1200):
        buf.append(f"line-{idx} token={secret}\n")

    assert len(buf) == 1000
    lines = buf.lines()
    assert len(lines) == 1000
    assert lines[0] == f"line-200 token={REDACTED}"
    assert lines[-1] == f"line-1199 token={REDACTED}"
    assert all(secret not in line for line in lines)
    assert buf.lines(limit=2) == [
        f"line-1198 token={REDACTED}",
        f"line-1199 token={REDACTED}",
    ]


async def test_stderr_buffer_subscriber_receives_redacted_lines() -> None:
    redactor = SecretRedactor()
    secret = "SUBSCRIBER_SECRET_98765"
    redactor.register(secret)
    buf = StderrRingBuffer("stream-srv", redactor=redactor)

    received: list[str] = []

    async def _consume() -> None:
        async for line in buf.subscribe():
            received.append(line)
            if len(received) >= 3:
                break

    consumer = asyncio.create_task(_consume())
    await asyncio.sleep(0.02)

    buf.append("booting")
    buf.append(f"auth={secret}")
    buf.append("ready")

    await asyncio.wait_for(consumer, timeout=2.0)
    assert received == ["booting", f"auth={REDACTED}", "ready"]


# ---------------------------------------------------------------------------
# StdioProcessPool: shared_pool, per_session, caps, idle eviction, stderr pipe
# ---------------------------------------------------------------------------


async def test_shared_pool_reuses_process_across_calls() -> None:
    pool = StdioProcessPool()
    pool.register_server(_stateful_spec("stateful-shared", session_mode="shared_pool"))

    pids: list[int] = []
    tokens: list[str] = []
    try:
        async with pool.acquire_shared("stateful-shared") as client, client:
            pids.append(int(_extract_value(await client.call_tool("get_pid", {}))))
            tokens.append(str(_extract_value(await client.call_tool("get_instance_token", {}))))
            c1 = int(_extract_value(await client.call_tool("counter", {"increment": 2})))
            assert c1 == 2

        async with pool.acquire_shared("stateful-shared") as client, client:
            pids.append(int(_extract_value(await client.call_tool("get_pid", {}))))
            tokens.append(str(_extract_value(await client.call_tool("get_instance_token", {}))))
            c2 = int(_extract_value(await client.call_tool("counter", {"increment": 3})))
            assert c2 == 5

        assert len(pids) == 2
        assert pids[0] == pids[1]
        assert tokens[0] == tokens[1]
        assert is_pid_alive(pids[0])
        assert pool.stats().total_processes == 1
        shared_slots = pool._shared_slots["stateful-shared"]
        assert len(shared_slots) == 1
        if sys.platform == "win32":
            # uv venv python.exe is a trampoline that spawns the real Python child.
            assert shared_slots[0].pid is not None and shared_slots[0].pid > 0
            assert shared_slots[0].win_job_handle is not None
        else:
            assert shared_slots[0].pid == pids[0]
            assert shared_slots[0].win_job_handle is None
    finally:
        await pool.close_all()

    assert await _wait_pid_dead(pids[0])
    assert pool.stats().total_processes == 0


async def test_per_session_isolates_two_sessions_and_teardown_kills_both() -> None:
    pool = StdioProcessPool()
    pool.register_server(
        _stateful_spec("stateful-sess", session_mode="per_session"),
        per_server_cap=4,
    )

    pid_a = pid_b = 0
    try:
        client_a = await pool.get_session_client("stateful-sess", "session-alpha")
        client_b = await pool.get_session_client("stateful-sess", "session-beta")

        async with client_a:
            pid_a = int(_extract_value(await client_a.call_tool("get_pid", {})))
            tok_a = str(_extract_value(await client_a.call_tool("get_instance_token", {})))
            assert int(_extract_value(await client_a.call_tool("counter", {"increment": 10}))) == 10

        async with client_b:
            pid_b = int(_extract_value(await client_b.call_tool("get_pid", {})))
            tok_b = str(_extract_value(await client_b.call_tool("get_instance_token", {})))
            assert int(_extract_value(await client_b.call_tool("counter", {"increment": 1}))) == 1

        assert pid_a != pid_b
        assert tok_a != tok_b
        assert is_pid_alive(pid_a)
        assert is_pid_alive(pid_b)
        entry_a = pool._sessions[("stateful-sess", "session-alpha")]
        entry_b = pool._sessions[("stateful-sess", "session-beta")]
        if sys.platform == "win32":
            # uv venv python.exe is a trampoline that spawns the real Python child.
            assert entry_a.pid is not None and entry_a.pid > 0
            assert entry_b.pid is not None and entry_b.pid > 0
            assert entry_a.win_job_handle is not None
            assert entry_b.win_job_handle is not None
        else:
            assert entry_a.pid == pid_a
            assert entry_b.pid == pid_b
            assert entry_a.win_job_handle is None
            assert entry_b.win_job_handle is None

        # Re-acquiring same session_id reuses the same isolated process.
        client_a_again = await pool.get_session_client("stateful-sess", "session-alpha")
        async with client_a_again:
            assert int(_extract_value(await client_a_again.call_tool("get_pid", {}))) == pid_a
            res_a = await client_a_again.call_tool("counter", {"increment": 5})
            assert int(_extract_value(res_a)) == 15

        # Teardown session-alpha under a cancelled scope still kills pid_a (shielded CancelScope).
        with anyio.CancelScope() as scope:
            scope.cancel()
            closed = await pool.close_session("stateful-sess", "session-alpha")
            assert closed is True

        assert await _wait_pid_dead(pid_a)
        assert is_pid_alive(pid_b)

        assert await pool.close_all_for_session("session-beta") == 1
        assert await _wait_pid_dead(pid_b)
        assert pool.stats().total_processes == 0
    finally:
        await pool.close_all()
        if pid_a:
            assert await _wait_pid_dead(pid_a)
        if pid_b:
            assert await _wait_pid_dead(pid_b)


async def test_process_caps_enforced_with_typed_error() -> None:
    assert DEFAULT_GLOBAL_PROCESS_CAP == 32
    pool = StdioProcessPool(global_cap=3, default_per_server_cap=2)
    pool.register_server(_stateful_spec("srv-one", session_mode="per_session"), per_server_cap=2)
    pool.register_server(_stateful_spec("srv-two", session_mode="per_session"), per_server_cap=2)

    try:
        # Per-server cap = 2 on srv-one
        c1 = await pool.get_session_client("srv-one", "s1")
        c2 = await pool.get_session_client("srv-one", "s2")
        async with c1:
            await c1.call_tool("get_pid", {})
        async with c2:
            await c2.call_tool("get_pid", {})

        with pytest.raises(ProcessCapExceededError) as srv_exc:
            await pool.get_session_client("srv-one", "s3")
        assert srv_exc.value.scope == "server"
        assert srv_exc.value.server_slug == "srv-one"
        assert srv_exc.value.current == 2
        assert srv_exc.value.limit == 2

        # 3rd global process on srv-two succeeds, 4th exceeds global_cap=3
        c3 = await pool.get_session_client("srv-two", "s1")
        async with c3:
            await c3.call_tool("get_pid", {})

        with pytest.raises(ProcessCapExceededError) as glob_exc:
            await pool.get_session_client("srv-two", "s2")
        assert glob_exc.value.scope == "global"
        assert glob_exc.value.current == 3
        assert glob_exc.value.limit == 3

        # Closing a session frees capacity.
        await pool.close_session("srv-one", "s1")
        c4 = await pool.get_session_client("srv-two", "s2")
        async with c4:
            assert int(_extract_value(await c4.call_tool("get_pid", {}))) > 0
    finally:
        await pool.close_all()


async def test_per_session_idle_timeout_eviction_with_injectable_clock() -> None:
    now = 1000.0
    pool = StdioProcessPool(idle_timeout_s=DEFAULT_IDLE_TIMEOUT_S, clock=lambda: now)
    pool.register_server(_stateful_spec("idle-srv", session_mode="per_session"))

    pid = 0
    try:
        client = await pool.get_session_client("idle-srv", "sess-idle")
        async with client:
            pid = int(_extract_value(await client.call_tool("get_pid", {})))
        assert is_pid_alive(pid)

        # 14m59s elapsed -> not evicted
        now += 899.0
        assert await pool.evict_idle() == []
        assert is_pid_alive(pid)

        # 15m00s elapsed -> evicted and process terminated
        now += 1.0
        evicted = await pool.evict_idle()
        assert evicted == [("idle-srv", "sess-idle")]
        assert await _wait_pid_dead(pid)
        assert pool.stats().total_processes == 0
    finally:
        await pool.close_all()


async def test_live_chaos_stderr_captured_redacted_and_streamed() -> None:
    redactor = SecretRedactor()
    marker = "FAKE_TEST_SECRET_MARKER_12345"
    redactor.register(marker)

    pool = StdioProcessPool(redactor=redactor)
    buf = pool.register_server(_chaos_spec("chaos-stderr", session_mode="shared_pool"))

    streamed: list[str] = []

    async def _watch() -> None:
        async for line in buf.subscribe():
            if "chaos-stderr:" in line:
                streamed.append(line)
                break

    watcher = asyncio.create_task(_watch())
    await asyncio.sleep(0.02)

    try:
        async with pool.acquire_shared("chaos-stderr") as client, client:
            res = await client.call_tool("emit_stderr", {"marker": marker})
            assert _extract_value(res) == "stderr-emitted"

        await asyncio.wait_for(watcher, timeout=3.0)
        assert len(streamed) == 1
        assert marker not in streamed[0]
        assert REDACTED in streamed[0]
        assert any(REDACTED in line and marker not in line for line in buf.lines())
    finally:
        if not watcher.done():
            watcher.cancel()
        await pool.close_all()


async def test_pool_registration_and_mode_errors() -> None:
    pool = StdioProcessPool()
    with pytest.raises(ServerNotRegisteredError):
        pool.get_stderr_buffer("missing")
    with pytest.raises(ServerNotRegisteredError):
        async with pool.acquire_shared("missing"):
            pass
    with pytest.raises(ServerNotRegisteredError):
        await pool.get_session_client("missing", "s1")

    pool.register_server(_stateful_spec("only-shared", session_mode="shared_pool"))
    with pytest.raises(InvalidSessionModeError):
        await pool.get_session_client("only-shared", "s1")

    pool.register_server(_stateful_spec("only-session", session_mode="per_session"))
    with pytest.raises(InvalidSessionModeError):
        async with pool.acquire_shared("only-session"):
            pass

    await pool.close_all()


async def test_shared_pool_waits_for_a_free_slot_when_all_are_busy() -> None:
    """More parallel callers than processes must queue, not fail with a cap error."""
    pool = StdioProcessPool(global_cap=4, default_per_server_cap=2)
    pool.register_server(_stateful_spec("busy", session_mode="shared_pool"))
    active = peak = served = 0

    async def _call() -> None:
        nonlocal active, peak, served
        async with pool.acquire_shared("busy"):
            active += 1
            peak = max(peak, active)
            await anyio.sleep(0.01)
            active -= 1
            served += 1

    async with anyio.create_task_group() as tg:
        for _ in range(8):
            tg.start_soon(_call)

    assert served == 8
    assert peak == 2
    assert pool.stats().per_server_counts["busy"] == 2


async def test_shared_pool_reports_cap_error_after_waiting_out_the_timeout() -> None:
    pool = StdioProcessPool(default_per_server_cap=1)
    spec = _stateful_spec("stuck", session_mode="shared_pool")
    pool.register_server(spec.model_copy(update={"request_timeout_s": 1}))
    async with pool.acquire_shared("stuck"):
        with pytest.raises(ProcessCapExceededError):
            async with pool.acquire_shared("stuck"):
                pass
    async with pool.acquire_shared("stuck"):
        pass


async def test_lowered_cap_limits_shared_calls_and_closes_surplus_processes() -> None:
    pool = StdioProcessPool()
    spec = _stateful_spec("shrink", session_mode="shared_pool")
    pool.register_server(spec, per_server_cap=3)
    try:
        async with (
            pool.acquire_shared("shrink"),
            pool.acquire_shared("shrink"),
            pool.acquire_shared("shrink"),
        ):
            assert pool.stats().per_server_counts["shrink"] == 3
            pool.register_server(spec, per_server_cap=1)
        assert pool.stats().per_server_counts["shrink"] == 1

        active = 0
        peak = 0

        async def _call() -> None:
            nonlocal active, peak
            async with pool.acquire_shared("shrink"):
                active += 1
                peak = max(peak, active)
                await anyio.sleep(0.01)
                active -= 1

        async with anyio.create_task_group() as tg:
            for _ in range(4):
                tg.start_soon(_call)
        assert peak == 1
    finally:
        await pool.close_all()
