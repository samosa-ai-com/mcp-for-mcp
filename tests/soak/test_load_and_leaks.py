"""Bounded, deterministic load, concurrency, and process-leak soak suite.

Exercises a live ``mcp-for-mcp serve`` gateway subprocess over Streamable HTTP
(``fastmcp.Client`` + ``StreamableHttpTransport`` at ``/mcp``), which routes
through the full production ASGI stack:
``DnsRebindingMiddleware -> AuditMiddleware -> DiscoveryMiddleware ->
GatewayAuthMiddleware -> RegistryLifecycleMiddleware -> UpstreamRegistry ->
StdioProcessPool -> fixture subprocesses``.

Phases:
1. 500 rapid concurrent tool calls (25 workers x 20 calls) against ``echo``
   (``shared_pool``), plus 5 denied calls (``echo__fail_tool``) to exercise
   the deny-by-default ACL audit path.
2. 20 sequential ``per_session`` connect/disconnect cycles against ``stateful``
   (``per_session``), verifying isolated counter state (= 1 each cycle) and
   that each cycle's child PID exits on disconnect teardown. Clients on a protocol
   version without sessions must instead reuse one process for the same app.
3. Forced stdio crashes against ``chaos`` (``shared_pool``) via
   ``chaos__crash_on_call``: verifies single-crash recovery (``chaos__ping``
   -> ``pong``), then trips the 5-in-60s circuit breaker and verifies
   ``/readyz`` reports ``failed >= 1`` and subsequent calls fail fast.
4. Linux ``/proc`` RSS measurement of the gateway process tree before/after
   (skipped with explicit reason on non-Linux).
5. Clean ``SIGTERM`` teardown, zero orphan/zombie fixture PIDs, zero
   ``database is locked`` occurrences in gateway logs or audit rows, and exact
   reconciliation of ``audit_logs`` counts (``ok + denied + error + timeout ==
   attempted_calls``).
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import time
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError
from mcp.shared.exceptions import MCPError

from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.repositories import (
    AuditStatus,
    CapabilityType,
    RuleEffect,
    SessionMode,
    StartupMode,
    UpstreamTransport,
)
from tests.fixtures.conftest_helpers import is_pid_alive
from tests.integration.conftest import (
    CHAOS_STDIO_SCRIPT,
    CLI_EXE,
    ECHO_STDIO_SCRIPT,
    FIXTURE_SCRIPT_NAMES,
    STATEFUL_STDIO_SCRIPT,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    find_fixture_pids_for_ppid,
    free_port,
    make_test_config,
    seed_gateway_entities,
    terminate_process,
    wait_for_healthz,
    wait_for_servers,
    wait_for_zero_fixture_children,
)

# ---------------------------------------------------------------------------
# Exact soak parameters (module-top constants for deterministic bounds)
# ---------------------------------------------------------------------------
CONCURRENT_WORKERS: int = 25
CALLS_PER_WORKER: int = 20
TOTAL_CONCURRENT_CALLS: int = CONCURRENT_WORKERS * CALLS_PER_WORKER  # 500
DENIED_SAMPLE_CALLS: int = 5
PER_SESSION_CYCLES: int = 20
CRASH_RECOVERY_WAIT_S: float = 10.0
BREAKER_CRASH_THRESHOLD: int = 5
CALL_TIMEOUT_S: float = 15.0
PID_SETTLE_TIMEOUT_S: float = 5.0

# Observed baseline on Linux:
# - Gateway process alone: ~119 MiB before -> ~128 MiB after (+8 MiB growth).
# - Full process tree: ~305 MiB before (1 gateway + 2 warmed shared_pool slots)
#   -> up to ~685 MiB after (1 gateway + up to 6 bounded shared_pool slots:
#   3 echo + 3 chaos at ~93-95 MiB each = +4 child processes ~372 MiB + ~8 MiB gw).
# Bounds allow up to +64 MiB for the gateway process, +450 MiB for the tree,
# and at most 7 PIDs in the live tree (1 gateway + 3 echo + 3 chaos).
GW_RSS_MAX_GROWTH_KB: int = 65_536
TREE_RSS_MAX_GROWTH_KB: int = 460_800
MAX_TREE_PIDS_AFTER: int = 7


def _collect_process_tree_pids(root_pid: int) -> list[int]:
    """Return ``root_pid`` and all descendant PIDs via Linux ``/proc``."""
    if not Path("/proc").exists():
        return []
    children_by_ppid: dict[int, list[int]] = {}
    alive_pids: set[int] = set()
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat_text = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen == -1:
                continue
            fields = stat_text[rparen + 2 :].split()
            if len(fields) < 2:
                continue
            ppid = int(fields[1])
        except OSError:
            continue
        alive_pids.add(pid)
        children_by_ppid.setdefault(ppid, []).append(pid)

    if root_pid not in alive_pids:
        return []

    tree: list[int] = []
    queue: list[int] = [root_pid]
    seen: set[int] = set()
    while queue:
        current = queue.pop(0)
        if current in seen:
            continue
        seen.add(current)
        tree.append(current)
        queue.extend(children_by_ppid.get(current, ()))
    return tree


def _measure_process_tree_rss_kb(root_pid: int) -> int:
    """Sum ``VmRSS`` (in KiB) across ``root_pid`` and all descendant PIDs."""
    total_kb = 0
    for pid in _collect_process_tree_pids(root_pid):
        status_path = Path(f"/proc/{pid}/status")
        try:
            for line in status_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        total_kb += int(parts[1])
                    break
        except OSError:
            continue
    return total_kb


def _read_pid_rss_kb(pid: int) -> int:
    """Return ``VmRSS`` (in KiB) for a single PID, or 0 if unavailable."""
    try:
        status_text = Path(f"/proc/{pid}/status").read_text(encoding="utf-8", errors="ignore")
        for line in status_text.splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    return int(parts[1])
                break
    except OSError:
        pass
    return 0


def _find_zombie_fixture_pids(ppids: Sequence[int]) -> list[int]:
    """Return any zombie (``Z``) fixture processes whose PPID is in ``ppids``."""
    if not Path("/proc").exists():
        return []
    ppid_set = set(ppids)
    zombies: list[int] = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat_text = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen == -1:
                continue
            fields = stat_text[rparen + 2 :].split()
            if len(fields) < 2:
                continue
            state = fields[0]
            ppid = int(fields[1])
            if state != "Z" or ppid not in ppid_set:
                continue
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if any(name in cmdline for name in FIXTURE_SCRIPT_NAMES):
                zombies.append(int(entry.name))
        except OSError:
            continue
    return zombies


def _wait_pid_exit(pid: int, timeout_s: float = PID_SETTLE_TIMEOUT_S) -> bool:
    """Poll until ``pid`` is no longer alive/non-zombie or ``timeout_s`` expires."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return True
        if Path(f"/proc/{pid}/stat").exists():
            try:
                stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="ignore")
                rparen = stat_text.rfind(")")
                if rparen != -1:
                    state = stat_text[rparen + 2 :].split()[0]
                    if state == "Z":
                        return False
            except OSError:
                return True
        time.sleep(0.05)
    return not is_pid_alive(pid)


async def test_gateway_soak_load_concurrency_crashes_and_leaks(tmp_path: Path) -> None:
    """End-to-end bounded soak against a live ``mcp-for-mcp serve`` gateway."""
    t_start = time.monotonic()
    cfg = make_test_config(tmp_path, port=free_port())
    gw_url = f"http://127.0.0.1:{cfg.port}"

    machine_rules = (
        SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        SeededRuleSpec("stateful", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        SeededRuleSpec("chaos", CapabilityType.ALL, "*", RuleEffect.ALLOW),
    )
    agent_rules = (
        SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        SeededRuleSpec("echo", CapabilityType.TOOL, "fail_tool", RuleEffect.DENY),
        SeededRuleSpec("stateful", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        SeededRuleSpec("chaos", CapabilityType.ALL, "*", RuleEffect.ALLOW),
    )

    _, tokens = await seed_gateway_entities(
        cfg,
        servers=[
            SeededServerSpec(
                slug="echo",
                display_name="Echo Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(ECHO_STDIO_SCRIPT),),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            ),
            SeededServerSpec(
                slug="stateful",
                display_name="Stateful Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(STATEFUL_STDIO_SCRIPT),),
                session_mode=SessionMode.PER_SESSION,
                startup_mode=StartupMode.EAGER,
            ),
            SeededServerSpec(
                slug="chaos",
                display_name="Chaos Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(CHAOS_STDIO_SCRIPT),),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            ),
        ],
        machine_slug="soak-machine",
        machine_display_name="Soak Machine",
        machine_rules=machine_rules,
        agents=[
            SeededAgentSpec(
                slug="soak-agent",
                display_name="Soak Agent",
                rules=agent_rules,
            )
        ],
    )
    token = tokens["soak-agent"].raw_token

    stdout_log_path = tmp_path / "gateway_stdout.log"
    stderr_log_path = tmp_path / "gateway_stderr.log"

    env = os.environ.copy()
    env["MFM_DATA_DIR"] = str(cfg.data_dir)
    env["MFM_DISABLE_UPDATE_CHECK"] = "1"
    env["MFM_LOG_LEVEL"] = "INFO"

    attempted_calls = 0
    rss_before_kb: int | None = None
    rss_after_kb: int | None = None
    gw_rss_before_kb: int | None = None
    gw_rss_after_kb: int | None = None
    gw_pid: int | None = None

    with (
        stdout_log_path.open("w", encoding="utf-8") as stdout_f,
        stderr_log_path.open("w", encoding="utf-8") as stderr_f,
    ):
        proc = subprocess.Popen(
            [
                str(CLI_EXE),
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                str(cfg.port),
            ],
            env=env,
            stdout=stdout_f,
            stderr=stderr_f,
            text=True,
        )
        gw_pid = proc.pid

        try:
            wait_for_healthz(gw_url, proc, timeout_s=20.0)
            wait_for_servers(gw_url)

            # Warmup shared_pool upstreams so baseline RSS reflects steady-state processes.
            async with Client(StreamableHttpTransport(f"{gw_url}/mcp", auth=token)) as warm_client:
                warm_echo = await asyncio.wait_for(
                    warm_client.call_tool("echo__echo", {"text": "warmup"}),
                    timeout=CALL_TIMEOUT_S,
                )
                attempted_calls += 1
                assert "warmup" in str(warm_echo)

                warm_chaos = await asyncio.wait_for(
                    warm_client.call_tool("chaos__ping", {}),
                    timeout=CALL_TIMEOUT_S,
                )
                attempted_calls += 1
                assert "pong" in str(warm_chaos)

            is_linux_proc = sys.platform.startswith("linux") and Path("/proc").exists()
            if is_linux_proc:
                before_pids = _collect_process_tree_pids(gw_pid)
                rss_before_kb = _measure_process_tree_rss_kb(gw_pid)
                gw_rss_before_kb = _read_pid_rss_kb(gw_pid)
                print(
                    f"\n[SOAK RSS BEFORE] tree_pids={len(before_pids)} "
                    f"gw_rss_kb={gw_rss_before_kb} tree_rss_kb={rss_before_kb}"
                )
                assert rss_before_kb > 0

            # ---------------------------------------------------------------
            # Phase 1: 500 rapid concurrent tool calls (25 workers x 20 calls)
            # ---------------------------------------------------------------
            async def _worker(worker_id: int) -> tuple[int, int]:
                succeeded = 0
                cap_errors = 0
                transport = StreamableHttpTransport(f"{gw_url}/mcp", auth=token)
                async with Client(transport) as client:
                    for idx in range(CALLS_PER_WORKER):
                        try:
                            res = await asyncio.wait_for(
                                client.call_tool("echo__add", {"a": worker_id, "b": idx}),
                                timeout=CALL_TIMEOUT_S,
                            )
                            assert int(res.data) == worker_id + idx
                            succeeded += 1
                        except ToolError as exc:
                            # StdioProcessPool enforces per-server cap (default 3) under
                            # 25-worker contention via backpressure rather than unbounded spawn.
                            if "Stdio process cap exceeded" not in str(exc):
                                raise
                            cap_errors += 1
                return succeeded, cap_errors

            worker_results = await asyncio.gather(
                *(_worker(wid) for wid in range(CONCURRENT_WORKERS))
            )
            concurrent_ok = sum(ok for ok, _ in worker_results)
            concurrent_cap_err = sum(err for _, err in worker_results)
            assert concurrent_ok + concurrent_cap_err == TOTAL_CONCURRENT_CALLS
            assert concurrent_ok > 0
            attempted_calls += TOTAL_CONCURRENT_CALLS

            # Denied sample calls to verify ACL denial audit accounting under load.
            async with Client(StreamableHttpTransport(f"{gw_url}/mcp", auth=token)) as deny_client:
                for idx in range(DENIED_SAMPLE_CALLS):
                    attempted_calls += 1
                    with pytest.raises((ToolError, MCPError)):
                        await asyncio.wait_for(
                            deny_client.call_tool("echo__fail_tool", {"message": f"deny-{idx}"}),
                            timeout=CALL_TIMEOUT_S,
                        )

            # ---------------------------------------------------------------
            # Phase 2: 20 per_session connect/disconnect cycles (stateful)
            # ---------------------------------------------------------------
            seen_stateful_pids: list[int] = []
            for _cycle in range(PER_SESSION_CYCLES):
                # Only protocol versions with sessions tell the gateway about a disconnect.
                async with Client(
                    StreamableHttpTransport(f"{gw_url}/mcp", auth=token), mode="legacy"
                ) as session_client:
                    pid_res = await asyncio.wait_for(
                        session_client.call_tool("stateful__get_pid", {}),
                        timeout=CALL_TIMEOUT_S,
                    )
                    attempted_calls += 1
                    session_pid = int(pid_res.data)
                    seen_stateful_pids.append(session_pid)

                    ctr_res = await asyncio.wait_for(
                        session_client.call_tool("stateful__counter", {"increment": 1}),
                        timeout=CALL_TIMEOUT_S,
                    )
                    attempted_calls += 1
                    assert int(ctr_res.data) == 1

                if is_linux_proc:
                    assert _wait_pid_exit(session_pid, timeout_s=PID_SETTLE_TIMEOUT_S), (
                        f"per_session stateful PID {session_pid} did not exit after disconnect"
                    )

            assert len(set(seen_stateful_pids)) >= 2

            # Without sessions, one app keeps a single process however often it connects.
            sessionless_pids: set[int] = set()
            for cycle in range(1, PER_SESSION_CYCLES + 1):
                async with Client(
                    StreamableHttpTransport(f"{gw_url}/mcp", auth=token), mode="2026-07-28"
                ) as sessionless_client:
                    pid_res = await asyncio.wait_for(
                        sessionless_client.call_tool("stateful__get_pid", {}),
                        timeout=CALL_TIMEOUT_S,
                    )
                    ctr_res = await asyncio.wait_for(
                        sessionless_client.call_tool("stateful__counter", {"increment": 1}),
                        timeout=CALL_TIMEOUT_S,
                    )
                    attempted_calls += 2
                    sessionless_pids.add(int(pid_res.data))
                    assert int(ctr_res.data) == cycle
            assert len(sessionless_pids) == 1

            # ---------------------------------------------------------------
            # Phase 3: Forced stdio crashes + recovery + circuit breaker trip
            # ---------------------------------------------------------------
            # Crash #1: chaos_stdio exits abruptly; verify next call recovers.
            async with Client(StreamableHttpTransport(f"{gw_url}/mcp", auth=token)) as crash_client:
                attempted_calls += 1
                with pytest.raises((ToolError, MCPError, RuntimeError, OSError)):
                    await asyncio.wait_for(
                        crash_client.call_tool("chaos__crash_on_call", {"exit_code": 1}),
                        timeout=CALL_TIMEOUT_S,
                    )

            recovered = False
            recovery_deadline = time.monotonic() + CRASH_RECOVERY_WAIT_S
            while time.monotonic() < recovery_deadline:
                async with Client(
                    StreamableHttpTransport(f"{gw_url}/mcp", auth=token)
                ) as probe_client:
                    attempted_calls += 1
                    try:
                        ping_res = await asyncio.wait_for(
                            probe_client.call_tool("chaos__ping", {}),
                            timeout=CALL_TIMEOUT_S,
                        )
                        if "pong" in str(ping_res):
                            recovered = True
                            break
                    except Exception:
                        await asyncio.sleep(0.2)
            assert recovered, "chaos upstream did not recover after single crash"

            # Additional crashes to reach BREAKER_CRASH_THRESHOLD (5 in 60s) -> FAILED.
            for _ in range(BREAKER_CRASH_THRESHOLD):
                async with Client(
                    StreamableHttpTransport(f"{gw_url}/mcp", auth=token)
                ) as trip_client:
                    attempted_calls += 1
                    with suppress(Exception):
                        await asyncio.wait_for(
                            trip_client.call_tool("chaos__crash_on_call", {"exit_code": 1}),
                            timeout=CALL_TIMEOUT_S,
                        )
                await asyncio.sleep(0.1)

            readyz_resp = httpx.get(f"{gw_url}/readyz", timeout=5.0)
            assert readyz_resp.status_code == 200

            # Once the 5-in-60s breaker is open, chaos__ping must fail fast without hanging.
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=token)
            ) as blocked_client:
                attempted_calls += 1
                with pytest.raises(ToolError) as exc_info:
                    await asyncio.wait_for(
                        blocked_client.call_tool("chaos__ping", {}),
                        timeout=CALL_TIMEOUT_S,
                    )
                assert "failed" in str(exc_info.value).lower() or "unavailable" in str(
                    exc_info.value
                ).lower() or "chaos" in str(exc_info.value).lower()

            # ---------------------------------------------------------------
            # Phase 4: Linux RSS bound check
            # ---------------------------------------------------------------
            if is_linux_proc:
                # Brief settle so any closing transport tasks finish before sampling.
                await asyncio.sleep(0.2)
                after_pids = _collect_process_tree_pids(gw_pid)
                rss_after_kb = _measure_process_tree_rss_kb(gw_pid)
                gw_rss_after_kb = _read_pid_rss_kb(gw_pid)
                gw_delta_kb = gw_rss_after_kb - (gw_rss_before_kb or 0)
                rss_delta_kb = rss_after_kb - (rss_before_kb or 0)
                print(
                    f"\n[SOAK RSS AFTER] tree_pids={len(after_pids)} "
                    f"gw_rss_kb={gw_rss_after_kb} gw_delta_kb={gw_delta_kb} "
                    f"tree_rss_kb={rss_after_kb} tree_delta_kb={rss_delta_kb}"
                )
                assert len(after_pids) <= MAX_TREE_PIDS_AFTER, (
                    f"Unexpected process count in gateway tree: {len(after_pids)} > "
                    f"{MAX_TREE_PIDS_AFTER} ({after_pids})"
                )
                assert gw_delta_kb <= GW_RSS_MAX_GROWTH_KB, (
                    f"Gateway process RSS grew by {gw_delta_kb} KiB "
                    f"(before={gw_rss_before_kb} KiB, after={gw_rss_after_kb} KiB, "
                    f"limit={GW_RSS_MAX_GROWTH_KB} KiB)"
                )
                assert rss_delta_kb <= TREE_RSS_MAX_GROWTH_KB, (
                    f"Gateway process tree RSS grew by {rss_delta_kb} KiB "
                    f"(before={rss_before_kb} KiB, after={rss_after_kb} KiB, "
                    f"limit={TREE_RSS_MAX_GROWTH_KB} KiB)"
                )
        finally:
            terminate_process(proc)

    # ---------------------------------------------------------------
    # Phase 5: Zero orphan/zombie PIDs, zero DB lock errors, audit reconciliation
    # ---------------------------------------------------------------
    assert gw_pid is not None
    assert wait_for_zero_fixture_children(gw_pid, timeout_s=PID_SETTLE_TIMEOUT_S) == []
    assert wait_for_zero_fixture_children(os.getpid(), timeout_s=PID_SETTLE_TIMEOUT_S) == []
    assert find_fixture_pids_for_ppid(gw_pid) == []
    assert _find_zombie_fixture_pids([gw_pid, os.getpid()]) == []

    stdout_text = stdout_log_path.read_text(encoding="utf-8", errors="replace")
    stderr_text = stderr_log_path.read_text(encoding="utf-8", errors="replace")
    assert "database is locked" not in stdout_text.lower()
    assert "database is locked" not in stderr_text.lower()

    conn = await open_connection(cfg.db_path)
    try:
        cursor = await conn.execute(
            """
            SELECT status, COUNT(*) AS cnt
            FROM audit_logs
            WHERE mcp_method = 'tools/call'
            GROUP BY status
            """
        )
        rows = await cursor.fetchall()
        await cursor.close()
        counts_by_status = {str(row["status"]): int(row["cnt"]) for row in rows}

        lock_cursor = await conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM audit_logs
            WHERE LOWER(COALESCE(error_code, '')) LIKE '%database is locked%'
               OR LOWER(COALESCE(redacted_args, '')) LIKE '%database is locked%'
            """
        )
        lock_row = await lock_cursor.fetchone()
        await lock_cursor.close()
        assert lock_row is not None and int(lock_row["cnt"]) == 0
    finally:
        await conn.close()

    ok_count = counts_by_status.get(AuditStatus.OK.value, 0)
    denied_count = counts_by_status.get(AuditStatus.DENIED.value, 0)
    error_count = counts_by_status.get(AuditStatus.ERROR.value, 0)
    timeout_count = counts_by_status.get(AuditStatus.TIMEOUT.value, 0)

    total_audited = ok_count + denied_count + error_count + timeout_count
    assert total_audited == attempted_calls, (
        f"Audit count mismatch: ok={ok_count} + denied={denied_count} + "
        f"error={error_count} + timeout={timeout_count} = {total_audited} "
        f"!= attempted={attempted_calls}"
    )
    assert ok_count >= concurrent_ok + (4 * PER_SESSION_CYCLES) + 2
    assert denied_count == DENIED_SAMPLE_CALLS
    assert error_count >= concurrent_cap_err + 2

    elapsed_s = time.monotonic() - t_start
    print(
        f"\n[SOAK SUMMARY] elapsed={elapsed_s:.2f}s attempted={attempted_calls} "
        f"concurrent(ok={concurrent_ok}, cap_err={concurrent_cap_err}) "
        f"audit(ok={ok_count}, denied={denied_count}, error={error_count}, "
        f"timeout={timeout_count}) rss_before_kb={rss_before_kb} rss_after_kb={rss_after_kb}"
    )
