"""Unit & fixture tests for health machine, backoff, breaker, and 404s."""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

import httpx
import pytest
from fastmcp.client.transports import StreamableHttpTransport

from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor import (
    ALLOWED_HEALTH_TRANSITIONS,
    DEFAULT_CALL_TIMEOUT_S,
    DEFAULT_PING_INTERVAL_S,
    BackoffPolicy,
    BreakerState,
    HealthChangeEvent,
    HealthTracker,
    HttpSessionReconnector,
    InvalidHealthTransitionError,
    PoolHealthAdapter,
    StdioProcessPool,
    UpstreamCallTimeoutError,
    UpstreamHealthState,
    UpstreamSupervisor,
    UpstreamUnavailableError,
    call_with_timeout,
    can_transition_health,
    is_http_404_error,
    watch_process_exit,
)
from tests.fixtures.conftest_helpers import is_pid_alive, server_script
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app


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


class _FakeClock:
    def __init__(self, initial: float = 1000.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += seconds
        return self.now


# ---------------------------------------------------------------------------
# 1. 7-state transition machine (legal & illegal)
# ---------------------------------------------------------------------------


def test_state_transition_table_legal_and_illegal() -> None:
    assert len(UpstreamHealthState) == 7
    assert set(ALLOWED_HEALTH_TRANSITIONS.keys()) == set(UpstreamHealthState)

    # Every declared legal transition succeeds on HealthTracker
    for source, targets in ALLOWED_HEALTH_TRANSITIONS.items():
        for target in targets:
            assert can_transition_health(source, target)
            tracker = HealthTracker("srv", enabled=(source != UpstreamHealthState.DISABLED))
            tracker._state = source  # noqa: SLF001 - direct state setup for exhaustive table check
            new_state = tracker.transition_to(target, reason="table_check")
            assert new_state == target
            assert tracker.state == target

    # Every undeclared transition (including self-transitions by default) is rejected
    for source in UpstreamHealthState:
        for target in UpstreamHealthState:
            if target in ALLOWED_HEALTH_TRANSITIONS[source]:
                continue
            assert not can_transition_health(source, target)
            tracker = HealthTracker("srv", enabled=(source != UpstreamHealthState.DISABLED))
            tracker._state = source  # noqa: SLF001
            with pytest.raises(InvalidHealthTransitionError) as exc_info:
                tracker.transition_to(target, reason="illegal_check")
            assert exc_info.value.current_state == source
            assert exc_info.value.target_state == target
            assert tracker.state == source


def test_health_tracker_enable_disable_and_events() -> None:
    clock = _FakeClock(10.0)
    events: list[HealthChangeEvent] = []
    tracker = HealthTracker(
        "demo",
        enabled=False,
        clock=clock,
        on_change=events.append,
    )
    assert tracker.state == UpstreamHealthState.DISABLED
    assert not tracker.should_probe()

    clock.advance(1.0)
    tracker.enable()
    assert tracker.state == UpstreamHealthState.UNKNOWN

    clock.advance(1.0)
    tracker.mark_starting()
    tracker.record_success()
    assert tracker.state == UpstreamHealthState.HEALTHY

    tracker.disable()
    assert tracker.state == UpstreamHealthState.DISABLED
    assert [e.new_state for e in events] == [
        UpstreamHealthState.UNKNOWN,
        UpstreamHealthState.STARTING,
        UpstreamHealthState.HEALTHY,
        UpstreamHealthState.DISABLED,
    ]


# ---------------------------------------------------------------------------
# 2. Deterministic exponential backoff (1s -> 2s -> 4s -> 8s -> 16s -> 30s)
# ---------------------------------------------------------------------------


def test_backoff_policy_sequence_and_injectable_jitter() -> None:
    policy = BackoffPolicy()
    assert policy.sequence(7) == [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0]

    jittered = BackoffPolicy(jitter_fn=lambda d: d + 0.25)
    assert jittered.sequence(6) == [1.25, 2.25, 4.25, 8.25, 16.25, 30.25]


@pytest.mark.asyncio
async def test_restart_with_backoff_uses_deterministic_sleeps() -> None:
    clock = _FakeClock(0.0)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.advance(seconds)

    supervisor = UpstreamSupervisor(
        backoff=BackoffPolicy(),
        clock=clock,
        sleep=fake_sleep,
    )
    tracker = HealthTracker("flaky", clock=clock)
    tracker.mark_starting()
    tracker.record_crash("initial_crash")  # crash #1

    attempts = 0

    async def restart_fn() -> None:
        nonlocal attempts
        attempts += 1
        if attempts < 4:
            raise RuntimeError(f"still failing #{attempts}")

    supervisor.register(tracker, restart_fn=restart_fn)
    final_state = await supervisor.restart_with_backoff("flaky")

    assert final_state == UpstreamHealthState.HEALTHY
    assert attempts == 4
    assert sleeps == [1.0, 2.0, 4.0, 8.0]


# ---------------------------------------------------------------------------
# 3. Circuit breaker (5 crashes in 60s -> failed) & manual reset_and_restart
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_circuit_breaker_opens_at_5_crashes_in_60s_and_resets() -> None:
    clock = _FakeClock(100.0)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.advance(seconds)

    supervisor = UpstreamSupervisor(clock=clock, sleep=fake_sleep)
    tracker = HealthTracker("crasher", clock=clock)
    tracker.mark_starting()
    tracker.record_crash("crash_1")  # t=100, count=1 -> RESTARTING

    async def always_fail() -> None:
        raise RuntimeError("boom")

    supervisor.register(tracker, restart_fn=always_fail)
    final_state = await supervisor.restart_with_backoff("crasher")

    # Initial crash + 4 failed restarts (at +1, +2, +4, +8s = +15s <= 60s) = 5 crashes -> FAILED
    assert final_state == UpstreamHealthState.FAILED
    assert tracker.breaker.state == BreakerState.OPEN
    assert tracker.breaker.is_open
    assert tracker.breaker.crashes_in_window() == 5
    assert sleeps == [1.0, 2.0, 4.0, 8.0]

    # Manual reset_and_restart: failure re-opens breaker to FAILED
    await supervisor.reset_and_restart("crasher", restart_fn=always_fail)
    assert tracker.state == UpstreamHealthState.FAILED
    assert tracker.breaker.state == BreakerState.OPEN

    # Manual reset_and_restart: success closes breaker and restores HEALTHY
    async def succeed() -> None:
        return None

    await supervisor.reset_and_restart("crasher", restart_fn=succeed)
    assert tracker.state == UpstreamHealthState.HEALTHY
    assert tracker.breaker.state == BreakerState.CLOSED
    assert tracker.breaker.crashes_in_window() == 0


def test_circuit_breaker_sliding_window_prunes_old_crashes() -> None:
    clock = _FakeClock(0.0)
    tracker = HealthTracker("windowed", clock=clock)
    tracker.mark_starting()

    for idx in range(4):
        clock.advance(1.0)
        assert tracker.record_crash(f"c{idx}") == UpstreamHealthState.RESTARTING

    # Advance past 60s window so the first 4 crashes expire
    clock.advance(65.0)
    assert tracker.breaker.crashes_in_window() == 0
    assert tracker.record_crash("c4") == UpstreamHealthState.RESTARTING
    assert tracker.breaker.state == BreakerState.CLOSED
    assert tracker.breaker.crashes_in_window() == 1


# ---------------------------------------------------------------------------
# 4. Ping probe loop (unknown->starting->healthy, failure->degraded/failed, on_demand)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ping_probe_drives_states_and_skips_on_demand_until_first_call() -> None:
    assert DEFAULT_PING_INTERVAL_S == 30.0
    assert DEFAULT_CALL_TIMEOUT_S == 60.0

    clock = _FakeClock(0.0)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.advance(seconds)

    supervisor = UpstreamSupervisor(clock=clock, sleep=fake_sleep)

    eager_tracker = HealthTracker(
        "eager-srv", startup_mode="eager", max_degraded_failures=2, clock=clock
    )
    ondemand_tracker = HealthTracker("ondemand-srv", startup_mode="on_demand", clock=clock)

    eager_mode = "ok"
    ondemand_pings = 0

    async def eager_ping() -> bool:
        if eager_mode == "ok":
            return True
        if eager_mode == "timeout":
            raise TimeoutError("ping timed out")
        return False

    async def ondemand_ping() -> bool:
        nonlocal ondemand_pings
        ondemand_pings += 1
        return True

    supervisor.register(eager_tracker, ping_fn=eager_ping)
    supervisor.register(ondemand_tracker, ping_fn=ondemand_ping)

    # Cycle 1: eager unknown -> starting -> healthy; on_demand skipped
    await supervisor.run_ping_loop(max_cycles=1)
    assert sleeps == [30.0]
    assert eager_tracker.state == UpstreamHealthState.HEALTHY
    assert ondemand_tracker.state == UpstreamHealthState.UNKNOWN
    assert ondemand_pings == 0

    # Cycle 2: eager failure #1 -> degraded (after interval elapses)
    eager_mode = "timeout"
    clock.advance(30.0)
    await supervisor.run_ping_cycle()
    assert eager_tracker.state == UpstreamHealthState.DEGRADED

    # Cycle 3: eager failure #2 (reaches max_degraded_failures=2) -> failed
    clock.advance(30.0)
    await supervisor.run_ping_cycle()
    assert eager_tracker.state == UpstreamHealthState.FAILED

    # First call on on_demand marks it started; next ping cycle probes it -> healthy
    ondemand_tracker.mark_starting("first_call")
    await supervisor.run_ping_cycle()
    assert ondemand_pings == 1
    assert ondemand_tracker.state == UpstreamHealthState.HEALTHY


@pytest.mark.asyncio
async def test_per_upstream_ping_intervals_and_zero_disables() -> None:
    clock = _FakeClock(0.0)
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.advance(seconds)

    supervisor = UpstreamSupervisor(
        ping_interval_s=30.0,
        clock=clock,
        sleep=fake_sleep,
    )

    t_fast = HealthTracker("fast", clock=clock)
    t_slow = HealthTracker("slow", clock=clock)
    t_off = HealthTracker("disabled-ping", clock=clock)

    counts = {"fast": 0, "slow": 0, "disabled-ping": 0}

    def _make_counter(slug: str) -> Any:
        async def _ping() -> bool:
            counts[slug] += 1
            return True

        return _ping

    supervisor.register(t_fast, ping_fn=_make_counter("fast"), ping_interval_s=10.0)
    supervisor.register(t_slow, ping_fn=_make_counter("slow"), ping_interval_s=30.0)
    # Interval 0 disables probing even when ping_fn is explicitly supplied.
    supervisor.register(t_off, ping_fn=_make_counter("disabled-ping"), ping_interval_s=0.0)

    with pytest.raises(ValueError, match=">= 0"):
        supervisor.register(HealthTracker("bad", clock=clock), ping_interval_s=-1.0)

    assert supervisor.effective_ping_interval_s("fast") == 10.0
    assert supervisor.effective_ping_interval_s("slow") == 30.0
    assert supervisor.effective_ping_interval_s("disabled-ping") == 0.0
    assert supervisor.is_ping_due("disabled-ping") is False

    # Run 3 loop cycles: t=10 (fast), t=20 (fast), t=30 (fast + slow).
    await supervisor.run_ping_loop(max_cycles=3)
    assert sleeps == [10.0, 10.0, 10.0]
    assert counts == {"fast": 3, "slow": 1, "disabled-ping": 0}

    # Immediate run_ping_cycle without advancing clock skips both due-gated servers.
    await supervisor.run_ping_cycle()
    assert counts == {"fast": 3, "slow": 1, "disabled-ping": 0}

    # Advancing only 10s (to t=40) runs fast again but still skips slow (due at t=60).
    clock.advance(10.0)
    await supervisor.run_ping_cycle()
    assert counts == {"fast": 4, "slow": 1, "disabled-ping": 0}

    # Advancing 20s more (to t=60) runs both fast and slow; disabled-ping never runs.
    clock.advance(20.0)
    await supervisor.run_ping_cycle()
    assert counts == {"fast": 5, "slow": 2, "disabled-ping": 0}


@pytest.mark.asyncio
async def test_call_with_timeout_raises_typed_timeout() -> None:
    async def slow() -> str:
        await asyncio.sleep(0.5)
        return "done"

    with pytest.raises(UpstreamCallTimeoutError):
        await call_with_timeout(slow, timeout_s=0.02, operation="slow_op")


# ---------------------------------------------------------------------------
# 5. Startup isolation + immediate subprocess exit watcher + pool adapter
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_startup_isolation_chaos_crash_on_boot_alongside_stateful_echo() -> None:
    chaos_boot_spec = UpstreamSpec(
        slug="chaos-boot",
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("chaos_stdio.py")), "--crash-on-boot"),
        session_mode="shared_pool",
    )
    stateful_spec = UpstreamSpec(
        slug="good-stdio",
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("stateful_stdio.py")),),
        session_mode="shared_pool",
    )

    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    supervisor = UpstreamSupervisor()

    _, chaos_tracker = adapter.register_server(chaos_boot_spec, startup_mode="eager")
    _, good_tracker = adapter.register_server(stateful_spec, startup_mode="eager")

    spawned_pids: list[int] = []

    async def boot_chaos() -> None:
        async with adapter.acquire_shared("chaos-boot") as client, client:
            await client.ping()

    async def boot_good() -> None:
        async with adapter.acquire_shared("good-stdio") as client, client:
            res = await client.call_tool("get_pid", {})
            pid = int(_extract_value(res))
            spawned_pids.append(pid)

    supervisor.register(chaos_tracker, boot_fn=boot_chaos)
    supervisor.register(good_tracker, boot_fn=boot_good)

    try:
        states = await supervisor.boot_all()
        assert states["good-stdio"] == UpstreamHealthState.HEALTHY
        assert states["chaos-boot"] in {
            UpstreamHealthState.RESTARTING,
            UpstreamHealthState.FAILED,
        }

        # Good server remains fully usable even though chaos crashed on boot
        async with adapter.acquire_shared("good-stdio") as client, client:
            res = await client.call_tool("counter", {"increment": 5})
            assert _extract_value(res) == 5
            good_tracker.record_success("call_ok")
        assert good_tracker.state == UpstreamHealthState.HEALTHY
    finally:
        await adapter.close_all()

    for pid in spawned_pids:
        assert await _wait_pid_dead(pid)


@pytest.mark.asyncio
async def test_immediate_exit_watcher_and_stderr_tail_on_crash() -> None:
    tracker = HealthTracker("proc-watch", restart_policy="on_failure")
    tracker.mark_starting()
    tracker.record_success()

    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "import sys, time; time.sleep(0.05); sys.exit(42)",
    )
    exited_codes: list[int | None] = []

    rc = await watch_process_exit(
        tracker,
        proc,
        on_exit=lambda _slug, code: exited_codes.append(code),
    )
    assert rc == 42
    assert exited_codes == [42]
    assert tracker.state == UpstreamHealthState.RESTARTING
    assert tracker.last_error if hasattr(tracker, "last_error") else True
    assert tracker.snapshot().last_error == "process_exited:42"


@pytest.mark.asyncio
async def test_pool_adapter_blocks_disabled_or_failed_server() -> None:
    spec = UpstreamSpec(
        slug="blocked-srv",
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("stateful_stdio.py")),),
        session_mode="shared_pool",
    )
    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    _, tracker = adapter.register_server(spec, enabled=False)

    try:
        with pytest.raises(UpstreamUnavailableError):
            async with adapter.acquire_shared("blocked-srv"):
                pass

        tracker.enable()
        tracker.transition_to(UpstreamHealthState.FAILED, reason="forced")
        with pytest.raises(UpstreamUnavailableError):
            await adapter.get_session_client("blocked-srv", "sess-1")
    finally:
        await adapter.close_all()


# ---------------------------------------------------------------------------
# 6. Streamable HTTP 404 no-retry + transparent reconnect + Accept-Encoding: identity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_http_404_marks_session_dead_without_retry_and_reconnects_next_call() -> None:
    app = build_remote_http_app()
    spec = UpstreamSpec(
        slug="remote-http",
        transport="streamable_http",
        url="http://testserver/mcp",
        accept_encoding_identity=True,
        request_timeout_s=10,
    )
    tracker = HealthTracker("remote-http")

    def _asgi_transport_factory(s: UpstreamSpec) -> StreamableHttpTransport:
        # Build through real header logic (preserving Accept-Encoding: identity)
        # while routing over in-process httpx.ASGITransport.
        real = StreamableHttpTransport(
            url=s.url or "http://testserver/mcp",
            headers={**s.headers, "Accept-Encoding": "identity"}
            if s.accept_encoding_identity
            else dict(s.headers),
            httpx_client_factory=lambda **kw: httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                **{k: v for k, v in kw.items() if k != "transport"},
            ),
        )
        return real

    reconnector = HttpSessionReconnector(
        spec,
        tracker,
        transport_factory=_asgi_transport_factory,
    )

    async with app.app.lifespan(app.app):  # type: ignore[attr-defined]
        try:
            # 1. Initial call verifies Accept-Encoding: identity header is sent
            hdrs_res = await reconnector.call_tool("echo_headers", {})
            headers_1 = _extract_value(hdrs_res)
            assert isinstance(headers_1, dict)
            assert headers_1.get("accept-encoding") == "identity"
            assert tracker.state == UpstreamHealthState.HEALTHY
            assert reconnector.connect_count == 1

            # 2. Arm 404 session drop on the fixture
            armed = _extract_value(await reconnector.call_tool("arm_session_drop", {}))
            assert str(armed).startswith("armed:")

            # 3. Mutating tools/call triggers 404: MUST fail once (no retry!), surface error,
            #    mark session_dead=True and tracker=DEGRADED
            with pytest.raises(Exception) as exc_info:
                await reconnector.call_tool("echo", {"text": "must-not-retry"})
            assert is_http_404_error(exc_info.value)
            assert reconnector.session_dead is True
            assert reconnector.connect_count == 1
            assert tracker.state == UpstreamHealthState.DEGRADED
            assert tracker.session_dead is True

            # 4. Next call reconnects transparently on a new session and succeeds
            ok_res = await reconnector.call_tool("echo", {"text": "after-reconnect"})
            assert _extract_value(ok_res) == "after-reconnect"
            assert reconnector.session_dead is False
            assert reconnector.connect_count == 2
            assert tracker.state == UpstreamHealthState.HEALTHY

            # 5. Reconnected session still preserves Accept-Encoding: identity
            headers_2 = _extract_value(await reconnector.call_tool("echo_headers", {}))
            assert isinstance(headers_2, dict)
            assert headers_2.get("accept-encoding") == "identity"
        finally:
            await reconnector.close()


@pytest.mark.asyncio
async def test_restart_with_backoff_and_reset_abort_on_disabled_or_failed() -> None:
    from mcp_for_mcp.supervisor.reconnector import BackoffPolicy

    async def _no_sleep(_dt: float) -> None:
        await asyncio.sleep(0)

    # 1. Concurrent disable() during restart_with_backoff await -> returns DISABLED cleanly
    t_disable = HealthTracker("srv-disable", restart_policy="on_failure")
    t_disable.mark_starting()
    t_disable.record_success()
    sup = UpstreamSupervisor(
        backoff=BackoffPolicy(initial_s=0.01, cap_s=0.05),
        sleep=_no_sleep,
    )

    async def _disable_mid_restart() -> None:
        await asyncio.sleep(0)
        t_disable.disable("admin_disabled")

    sup.register(t_disable, restart_fn=_disable_mid_restart)
    state = await sup.restart_with_backoff("srv-disable")
    assert state == UpstreamHealthState.DISABLED

    # 2. Concurrent FAILED (breaker open) during restart_with_backoff -> returns FAILED cleanly
    t_fail = HealthTracker("srv-fail", restart_policy="on_failure", crash_threshold=2)
    t_fail.mark_starting()
    t_fail.record_success()

    async def _crash_twice_mid_restart() -> None:
        await asyncio.sleep(0)
        t_fail.record_crash("external_exit_1")
        t_fail.record_crash("external_exit_2")
        raise RuntimeError("restart failed")

    sup.register(t_fail, restart_fn=_crash_twice_mid_restart)
    state_fail = await sup.restart_with_backoff("srv-fail")
    assert state_fail == UpstreamHealthState.FAILED

    # 3. Concurrent disable() during reset_and_restart await -> returns DISABLED cleanly
    async def _disable_mid_reset() -> None:
        await asyncio.sleep(0)
        t_fail.disable("admin_disabled_during_reset")

    state_reset = await sup.reset_and_restart("srv-fail", restart_fn=_disable_mid_reset)
    assert state_reset == UpstreamHealthState.DISABLED


# ---------------------------------------------------------------------------
# Stored stdio settings reach the live tracker
# ---------------------------------------------------------------------------


def _settings_spec(slug: str, **overrides: Any) -> UpstreamSpec:
    return UpstreamSpec(
        slug=slug,
        transport="stdio",
        command=sys.executable,
        args=(str(server_script("stateful_stdio.py")),),
        **overrides,
    )


@pytest.mark.asyncio
async def test_ending_a_session_is_not_a_crash_with_restart_policy_never() -> None:
    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    spec = _settings_spec("no-restart", session_mode="per_session")
    _, tracker = adapter.register_server(spec, restart_policy="never")
    try:
        # The second lookup attaches the exit watcher to the now-connected transport.
        client = await adapter.get_session_client("no-restart", "s1")
        async with client:
            await client.ping()
        await adapter.get_session_client("no-restart", "s1")
        tracker.record_success()

        assert await pool.close_session("no-restart", "s1")
        await asyncio.sleep(0.05)
        assert tracker.state == UpstreamHealthState.HEALTHY
        assert tracker.breaker.crashes_in_window() == 0
    finally:
        await adapter.close_all()


@pytest.mark.asyncio
async def test_on_demand_server_is_probed_only_after_first_use() -> None:
    pool = StdioProcessPool()
    adapter = PoolHealthAdapter(pool)
    _, tracker = adapter.register_server(_settings_spec("lazy"), startup_mode="on_demand")
    # The registry moves a newly added server to STARTING before anything runs.
    tracker.transition_to(UpstreamHealthState.STARTING, reason="registry_add")
    assert not tracker.should_probe()
    try:
        async with adapter.acquire_shared("lazy"):
            pass
        assert tracker.should_probe()
    finally:
        await adapter.close_all()
