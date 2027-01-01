"""Integration tests for CLI `serve` and `connect` stdio bridge."""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    CapabilityType,
    ClientTokenRepository,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    UpstreamServerRepository,
    UpstreamTransport,
)
from tests.integration.conftest import wait_for_servers

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"
CHAOS_STDIO_SCRIPT = ECHO_STDIO_SCRIPT.with_name("chaos_stdio.py")
CLI_EXE = Path(sys.executable).parent / "mcp-for-mcp"
MFM_EXE = Path(sys.executable).parent / "mfm"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _iter_posix_processes() -> list[tuple[int, int, str]]:
    """Return ``(pid, ppid, cmdline)`` tuples for live processes on POSIX hosts."""
    if Path("/proc").exists():
        procs: list[tuple[int, int, str]] = []
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                stat_text = (entry / "stat").read_text(encoding="utf-8", errors="ignore")
                rparen = stat_text.rfind(")")
                if rparen == -1:
                    continue
                fields = stat_text[rparen + 2 :].split()
                proc_ppid = int(fields[1])
                cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
                procs.append((int(entry.name), proc_ppid, cmdline))
            except (OSError, ValueError, IndexError):
                continue
        return procs

    ps_exe = shutil.which("ps")
    if ps_exe is None:
        return []
    res = subprocess.run(
        [ps_exe, "-eww", "-o", "pid=,ppid=,command="],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return []
    procs = []
    for line in res.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            procs.append((int(parts[0]), int(parts[1]), parts[2]))
        except ValueError:
            continue
    return procs


def parse_tasklist_csv(text: str) -> list[tuple[int, int, str]]:
    """Parse ``tasklist /FO CSV`` output into ``(pid, ppid, name)`` rows.

    Windows ``tasklist`` does not emit a PPID column, so ``ppid`` defaults to
    ``0`` for standard 5-column ``tasklist /FO CSV`` rows
    (``"Image Name","PID","Session Name","Session#","Mem Usage"``). Header
    rows and malformed lines are skipped.
    """
    rows: list[tuple[int, int, str]] = []
    for row in csv.reader(io.StringIO(text)):
        if len(row) < 2:
            continue
        name = row[0].strip()
        pid_raw = row[1].strip()
        if not name or not pid_raw or not pid_raw.isdigit():
            continue
        rows.append((int(pid_raw), 0, name))
    return rows


def _iter_win32_processes() -> list[tuple[int, int, str]]:
    """Return ``(pid, ppid, name)`` tuples via ``tasklist /FO CSV /NH`` on Windows."""
    tasklist_exe = shutil.which("tasklist") or "tasklist"
    res = subprocess.run(
        [tasklist_exe, "/FO", "CSV", "/NH"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return []
    return parse_tasklist_csv(res.stdout)


def _iter_processes() -> list[tuple[int, int, str]]:
    """Return ``(pid, ppid, cmdline_or_name)`` tuples for live processes."""
    if sys.platform == "win32":
        return _iter_win32_processes()
    return _iter_posix_processes()


def _find_echo_stdio_pids_for_ppid(ppid: int) -> list[int]:
    """Return any live descendant PIDs of ``ppid`` running ``echo_stdio.py``."""
    procs = _iter_processes()
    if sys.platform == "win32":
        # Windows tasklist CSV reports Image Name + PID without PPID or command line,
        # so match Python interpreter processes other than the test/gateway/parent PIDs.
        excluded = {ppid, os.getpid(), os.getppid()}
        return [
            pid
            for pid, _proc_ppid, name in procs
            if pid not in excluded and "python" in name.lower()
        ]

    children: dict[int, list[int]] = {}
    cmd_by_pid: dict[int, str] = {}
    for pid, proc_ppid, cmdline in procs:
        children.setdefault(proc_ppid, []).append(pid)
        cmd_by_pid[pid] = cmdline

    found: list[int] = []
    seen: set[int] = {ppid}
    queue: deque[int] = deque(children.get(ppid, ()))
    while queue:
        cur = queue.popleft()
        if cur in seen:
            continue
        seen.add(cur)
        if "echo_stdio.py" in cmd_by_pid.get(cur, ""):
            found.append(cur)
        queue.extend(children.get(cur, ()))
    return found


def _find_live_echo_stdio_pids(pids: list[int]) -> list[int]:
    """Return any PIDs from ``pids`` that are still alive running ``echo_stdio.py``."""
    if not pids:
        return []
    target = set(pids)
    procs = _iter_processes()
    if sys.platform == "win32":
        return [pid for pid, _ppid, _name in procs if pid in target]
    return [
        pid
        for pid, _ppid, cmdline in procs
        if pid in target and "echo_stdio.py" in cmdline
    ]


async def _seed_gateway_db(
    data_dir: Path,
    *,
    script: Path = ECHO_STDIO_SCRIPT,
    allowed_tool: str = "echo",
    session_mode: SessionMode = SessionMode.SHARED_POOL,
) -> str:
    """Create and seed a gateway SQLite DB with one stdio upstream, principal, token, and ACLs."""
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "state.db"
    await run_migrations(db_path)

    conn = await open_connection(db_path)
    try:
        server_repo = UpstreamServerRepository(conn)
        machine_repo = MachineRepository(conn)
        agent_repo = AgentRepository(conn)
        token_repo = ClientTokenRepository(conn)
        rule_repo = AccessRuleRepository(conn)

        echo_srv = await server_repo.create(
            slug="echo",
            display_name="Echo Stdio",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(script)]),
            session_mode=session_mode,
            startup_mode=StartupMode.EAGER,
        )
        machine = await machine_repo.create(
            slug="workstation",
            display_name="Workstation",
        )
        agent = await agent_repo.create(
            machine_id=machine.id,
            slug="cli-agent",
            display_name="CLI Agent",
        )
        raw_token, token_prefix, token_hash = generate_client_token()
        await token_repo.create(
            agent_id=agent.id,
            token_prefix=token_prefix,
            token_hash=token_hash,
            label="cli-integration-test",
        )

        # Allow one tool (echo__echo), deny echo__add on both machine and agent.
        for scope_type, scope_id in (
            (RuleScopeType.MACHINE, machine.id),
            (RuleScopeType.AGENT, agent.id),
        ):
            await rule_repo.create(
                scope_type=scope_type,
                scope_id=scope_id,
                server_id=echo_srv.id,
                capability_type=CapabilityType.TOOL,
                target_pattern=allowed_tool,
                effect=RuleEffect.ALLOW,
            )
            await rule_repo.create(
                scope_type=scope_type,
                scope_id=scope_id,
                server_id=echo_srv.id,
                capability_type=CapabilityType.TOOL,
                target_pattern="add",
                effect=RuleEffect.DENY,
            )
        return raw_token
    finally:
        await conn.close()


def _wait_for_healthz(base_url: str, proc: subprocess.Popen[str], timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stdout, stderr = proc.communicate(timeout=5)
            raise RuntimeError(
                f"Gateway process exited early ({proc.returncode}):\n"
                f"stdout={stdout}\nstderr={stderr}"
            )
        try:
            resp = httpx.get(f"{base_url}/healthz", timeout=1.0)
            if resp.status_code == 200:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.1)
    raise TimeoutError(f"Gateway at {base_url} did not become healthy within {timeout_s}s")


def _terminate_process(proc: subprocess.Popen[str]) -> tuple[int, str, str]:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            stdout, stderr = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            stdout, stderr = proc.communicate(timeout=5)
            raise AssertionError(
                f"Gateway did not shut down cleanly on SIGTERM; killed.\nstderr={stderr}"
            ) from None
    else:
        stdout, stderr = proc.communicate(timeout=5)
    return proc.returncode, stdout, stderr


def test_cli_help_and_version_exit_zero() -> None:
    for exe in (CLI_EXE, MFM_EXE):
        help_res = subprocess.run(
            [str(exe), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert help_res.returncode == 0, help_res.stderr
        assert "serve" in help_res.stdout
        assert "connect" in help_res.stdout

        ver_res = subprocess.run(
            [str(exe), "--version"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert ver_res.returncode == 0, ver_res.stderr
        assert "1.0.0" in ver_res.stdout

    connect_help = subprocess.run(
        [str(CLI_EXE), "connect", "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert connect_help.returncode == 0
    assert "--token-stdin" not in connect_help.stdout


async def test_serve_lan_without_admin_password_refuses_to_start(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    raw_token = await _seed_gateway_db(data_dir)
    port = _free_port()

    env = os.environ.copy()
    env["MFM_DATA_DIR"] = str(data_dir)
    env["MFM_TOKEN"] = raw_token

    res = subprocess.run(
        [str(CLI_EXE), "serve", "--lan", "--port", str(port)],
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert res.returncode != 0
    combined = res.stdout + "\n" + res.stderr
    assert "admin password" in combined.lower() or "LanPasswordRequiredError" in combined
    assert raw_token not in combined


async def test_serve_boot_http_tools_list_and_sigterm_zero_orphans(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    raw_token = await _seed_gateway_db(data_dir)
    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env["MFM_DATA_DIR"] = str(data_dir)
    env["MFM_TOKEN"] = raw_token

    echo_pids: list[int] = []
    proc = subprocess.Popen(
        [str(CLI_EXE), "serve", "--host", "127.0.0.1", "--port", str(port)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(base_url, proc)
        wait_for_servers(base_url)

        hz = httpx.get(f"{base_url}/healthz", timeout=2.0)
        assert hz.status_code == 200
        assert hz.json()["status"] == "ok"

        async with Client(
            StreamableHttpTransport(
                f"{base_url}/mcp",
                headers={"Authorization": f"Bearer {raw_token}"},
            )
        ) as client:
            tools = await client.list_tools()
            tool_names = {t.name for t in tools}
            assert "echo__echo" in tool_names
            assert "echo__add" not in tool_names

            # Live stdio tool calls flow through the pooled shared child process (1 PID).
            r1 = await client.call_tool("echo__echo", {"text": "pool-1"})
            r2 = await client.call_tool("echo__echo", {"text": "pool-2"})
            assert "pool-1" in str(r1.content)
            assert "pool-2" in str(r2.content)
            echo_pids = _find_echo_stdio_pids_for_ppid(proc.pid)
            if sys.platform == "win32":
                assert len(echo_pids) >= 1
            else:
                assert len(echo_pids) == 1
    finally:
        gw_pid = proc.pid
        rc, stdout, stderr = _terminate_process(proc)

    assert proc.poll() is not None
    # On POSIX, uvicorn handles SIGTERM gracefully (rc=0) or exits -SIGTERM.
    # On Windows, Popen.send_signal(SIGTERM) calls TerminateProcess(..., 1), yielding rc=1.
    expected_rcs = (0, 1, -signal.SIGTERM) if sys.platform == "win32" else (0, -signal.SIGTERM)
    assert rc in expected_rcs, f"Unexpected exit code {rc}; stderr={stderr}"
    if sys.platform != "win32" or rc == 0:
        assert "Application shutdown complete." in stderr
    assert raw_token not in stdout
    assert raw_token not in stderr
    time.sleep(0.15)
    if sys.platform != "win32":
        assert _find_echo_stdio_pids_for_ppid(gw_pid) == []
    assert _find_live_echo_stdio_pids(echo_pids) == []


@pytest.mark.skipif(sys.platform == "win32", reason="Windows ends the process without a shutdown")
async def test_serve_stops_while_apps_are_connected(tmp_path: Path) -> None:
    """Open streams and a slow tool call must not keep the gateway from stopping."""
    data_dir = tmp_path / "data"
    raw_token = await _seed_gateway_db(data_dir, script=CHAOS_STDIO_SCRIPT, allowed_tool="hang")
    base_url = f"http://127.0.0.1:{_free_port()}"
    proc = subprocess.Popen(
        [str(CLI_EXE), "serve", "--port", base_url.rsplit(":", 1)[1]],
        env=os.environ | {"MFM_DATA_DIR": str(data_dir)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    calling = asyncio.Event()

    def app() -> Client[Any]:
        headers = {"Authorization": f"Bearer {raw_token}"}
        return Client(StreamableHttpTransport(f"{base_url}/mcp", headers=headers))

    async def call_slow_tool() -> None:
        async with app() as client:
            await client.list_tools()
            calling.set()
            await client.call_tool("echo__hang", {"seconds": 60})

    try:
        _wait_for_healthz(base_url, proc)
        async with (
            httpx.AsyncClient(timeout=10) as http,
            http.stream("GET", f"{base_url}/api/v1/events/sse") as events,
        ):
            assert events.status_code == 200
            call = asyncio.create_task(call_slow_tool())
            await asyncio.wait_for(calling.wait(), timeout=10)
            await asyncio.sleep(0.5)
            assert not call.done()
            servers = {pid for pid, ppid, _name in _iter_processes() if ppid == proc.pid}
            assert servers

            # Fails after 10 seconds if the gateway is still waiting for the apps.
            rc, _stdout, stderr = await asyncio.to_thread(_terminate_process, proc)
            await asyncio.wait([call], timeout=10)
            assert call.done() and call.exception() is not None
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate(timeout=5)

    assert rc in (0, -signal.SIGTERM), stderr
    assert "Application shutdown complete." in stderr
    assert servers.isdisjoint(pid for pid, _ppid, _name in _iter_processes())


async def test_serve_starts_while_a_server_is_still_loading(tmp_path: Path) -> None:
    """A server that is slow to start joins later instead of keeping the gateway offline."""
    release = tmp_path / "release"
    slow_script = tmp_path / "slow_stdio.py"
    slow_script.write_text(
        "import pathlib, runpy, time\n"
        f"while not pathlib.Path({str(release)!r}).exists():\n"
        "    time.sleep(0.1)\n"
        f"runpy.run_path({str(ECHO_STDIO_SCRIPT)!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    data_dir = tmp_path / "data"
    raw_token = await _seed_gateway_db(
        data_dir, script=slow_script, session_mode=SessionMode.PER_SESSION
    )
    base_url = f"http://127.0.0.1:{_free_port()}"
    proc = subprocess.Popen(
        [str(CLI_EXE), "serve", "--port", base_url.rsplit(":", 1)[1]],
        env=os.environ | {"MFM_DATA_DIR": str(data_dir)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    transport = StreamableHttpTransport(
        f"{base_url}/mcp", headers={"Authorization": f"Bearer {raw_token}"}
    )
    try:
        _wait_for_healthz(base_url, proc)
        assert httpx.get(f"{base_url}/readyz", timeout=5).json()["upstreams"]["healthy"] == 0
        async with Client(transport) as client:
            assert await asyncio.wait_for(client.list_tools(), timeout=10) == []
            release.touch()
            async with asyncio.timeout(30):
                while "echo__echo" not in {tool.name for tool in await client.list_tools()}:
                    await asyncio.sleep(0.2)
            result = await client.call_tool("echo__echo", {"text": "joined"})
            assert "joined" in str(result.content)
        wait_for_servers(base_url)
        assert httpx.get(f"{base_url}/readyz", timeout=5).json()["status"] == "ok"

        # An app whose own process is still starting gets the known tools in the meantime.
        release.unlink()
        async with Client(transport) as client:
            tools = await asyncio.wait_for(client.list_tools(), timeout=10)
            assert "echo__echo" in {tool.name for tool in tools}
        # Fails after 10 seconds if stopping waits for that process.
        _terminate_process(proc)
    finally:
        release.touch()
        if proc.poll() is None:
            proc.kill()
            proc.communicate(timeout=5)


async def test_connect_stdio_bridge_e2e_and_token_redaction(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    raw_token = await _seed_gateway_db(data_dir)
    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"

    # Verify missing token fails fast with exit code 2.
    no_tok_env = os.environ.copy()
    no_tok_env.pop("MFM_TOKEN", None)
    missing_tok = subprocess.run(
        [str(CLI_EXE), "connect", "--url", f"{base_url}/mcp"],
        env=no_tok_env,
        input="",
        capture_output=True,
        text=True,
        check=False,
    )
    assert missing_tok.returncode == 2
    assert "token" in missing_tok.stderr.lower()

    gw_env = os.environ.copy()
    gw_env["MFM_DATA_DIR"] = str(data_dir)
    gw_proc = subprocess.Popen(
        [str(MFM_EXE), "serve", "--host", "127.0.0.1", "--port", str(port)],
        env=gw_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(base_url, gw_proc)
        wait_for_servers(base_url)

        # Feed initialize, notifications/initialized, tools/list, and tools/call (ok + denied).
        rpc_lines = [
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "test-stdio-client", "version": "0.1.0"},
                    },
                }
            ),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {"name": "echo__echo", "arguments": {"text": "hello-bridge"}},
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {"name": "echo__add", "arguments": {"a": 1, "b": 2}},
                }
            ),
        ]
        stdin_payload = "\n".join(rpc_lines) + "\n"

        # Test MFM_TOKEN env var resolution via `mfm connect`.
        conn_env = os.environ.copy()
        conn_env["MFM_TOKEN"] = raw_token
        conn_res = subprocess.run(
            [str(MFM_EXE), "connect", "--url", f"{base_url}/mcp"],
            env=conn_env,
            input=stdin_payload,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        assert conn_res.returncode == 0, f"connect stderr={conn_res.stderr}"
        assert raw_token not in conn_res.stdout
        assert raw_token not in conn_res.stderr

        responses: dict[Any, dict[str, Any]] = {}
        for line in conn_res.stdout.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            msg = json.loads(stripped)
            if "id" in msg:
                responses[msg["id"]] = msg

        assert set(responses.keys()) == {1, 2, 3, 4}
        assert "result" in responses[1]
        assert "serverInfo" in responses[1]["result"]

        listed_tools = {t["name"] for t in responses[2]["result"]["tools"]}
        assert "echo__echo" in listed_tools
        assert "echo__add" not in listed_tools

        call_ok = responses[3]
        assert "result" in call_ok
        assert not call_ok["result"].get("isError", False)
        assert "hello-bridge" in json.dumps(call_ok["result"])

        call_denied = responses[4]
        assert "error" in call_denied or call_denied.get("result", {}).get("isError") is True

        # Also verify --token flag (without MFM_TOKEN env) works and never leaks token.
        flag_env = os.environ.copy()
        flag_env.pop("MFM_TOKEN", None)
        flag_res = subprocess.run(
            [str(CLI_EXE), "connect", "--url", f"{base_url}/mcp", "--token", raw_token],
            env=flag_env,
            input="\n".join(rpc_lines[:3]) + "\n",
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        assert flag_res.returncode == 0, f"connect --token stderr={flag_res.stderr}"
        assert raw_token not in flag_res.stdout
        assert raw_token not in flag_res.stderr
    finally:
        gw_pid = gw_proc.pid
        rc, gw_stdout, gw_stderr = _terminate_process(gw_proc)

    assert gw_proc.poll() is not None
    # On POSIX, uvicorn handles SIGTERM gracefully (rc=0) or exits -SIGTERM.
    # On Windows, Popen.send_signal(SIGTERM) calls TerminateProcess(..., 1), yielding rc=1.
    expected_rcs = (0, 1, -signal.SIGTERM) if sys.platform == "win32" else (0, -signal.SIGTERM)
    assert rc in expected_rcs, gw_stderr
    if sys.platform != "win32" or rc == 0:
        assert "Application shutdown complete." in gw_stderr
    assert raw_token not in gw_stdout
    assert raw_token not in gw_stderr
    time.sleep(0.15)
    if sys.platform != "win32":
        assert _find_echo_stdio_pids_for_ppid(gw_pid) == []
