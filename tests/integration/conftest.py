"""Shared boot, DB-seeding, and process-leak helpers for integration tests."""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Generator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn

from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    CapabilityType,
    ClientTokenRepository,
    DiscoveryMode,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    UpstreamServerRepository,
    UpstreamTransport,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVERS_DIR = REPO_ROOT / "tests" / "fixtures" / "servers"
ECHO_STDIO_SCRIPT = SERVERS_DIR / "echo_stdio.py"
STATEFUL_STDIO_SCRIPT = SERVERS_DIR / "stateful_stdio.py"
CHAOS_STDIO_SCRIPT = SERVERS_DIR / "chaos_stdio.py"
ENV_PROBE_STDIO_SCRIPT = SERVERS_DIR / "env_probe_stdio.py"
REMOTE_HTTP_SCRIPT = SERVERS_DIR / "remote_http.py"
LEGACY_SSE_SCRIPT = SERVERS_DIR / "legacy_sse.py"

CLI_EXE = Path(sys.executable).parent / "mcp-for-mcp"
MFM_EXE = Path(sys.executable).parent / "mfm"

FIXTURE_SCRIPT_NAMES: tuple[str, ...] = (
    "echo_stdio.py",
    "stateful_stdio.py",
    "chaos_stdio.py",
    "env_probe_stdio.py",
    "remote_http.py",
    "legacy_sse.py",
)


def free_port() -> int:
    """Return an available ephemeral loopback TCP port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def run_uvicorn_app(app: Any) -> Generator[str, None, None]:
    """Run an ASGI app in a background uvicorn thread on an ephemeral loopback port."""
    port = free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn server startup")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10.0)


def make_test_config(tmp_path: Path, *, host: str | None = None, port: int = 8765) -> EnvConfig:
    """Create an isolated ``EnvConfig`` rooted in ``tmp_path / 'data'``."""
    data_dir = tmp_path / "data"
    return EnvConfig(
        data_dir=data_dir,
        host=host,
        port=port,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
    )


def find_fixture_pids_for_ppid(
    ppid: int,
    *,
    script_names: Sequence[str] = FIXTURE_SCRIPT_NAMES,
) -> list[int]:
    """Return any live child PIDs of ``ppid`` running any fixture server script on Linux."""
    if not Path("/proc").exists():
        return []
    found: list[int] = []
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
            if proc_ppid != ppid:
                continue
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if any(name in cmdline for name in script_names):
                found.append(int(entry.name))
        except OSError:
            continue
    return found


def wait_for_zero_fixture_children(
    ppid: int,
    *,
    timeout_s: float = 2.0,
    script_names: Sequence[str] = FIXTURE_SCRIPT_NAMES,
) -> list[int]:
    """Poll briefly for child fixture processes to exit, returning any remaining PIDs."""
    deadline = time.monotonic() + timeout_s
    remaining = find_fixture_pids_for_ppid(ppid, script_names=script_names)
    while remaining and time.monotonic() < deadline:
        time.sleep(0.05)
        remaining = find_fixture_pids_for_ppid(ppid, script_names=script_names)
    return remaining


def wait_for_healthz(
    base_url: str,
    proc: subprocess.Popen[str],
    timeout_s: float = 15.0,
) -> None:
    """Wait until ``GET /healthz`` returns 200 or fail if ``proc`` exits early."""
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


def wait_for_servers(base_url: str, timeout_s: float = 30.0) -> None:
    """Wait until no server is starting; the gateway itself does not wait for them."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        items = httpx.get(f"{base_url}/api/v1/servers", timeout=5.0).json()["items"]
        if not any(item["runtime"]["health_state"] == "starting" for item in items):
            return
        time.sleep(0.1)
    raise TimeoutError(f"Servers at {base_url} were still starting after {timeout_s}s")


def terminate_process(proc: subprocess.Popen[str]) -> tuple[int, str, str]:
    """Send SIGTERM and wait for clean exit, raising AssertionError if forced kill needed."""
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            stdout, stderr = proc.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            stdout, stderr = proc.communicate(timeout=5)
            raise AssertionError(
                f"Process did not shut down cleanly on SIGTERM; killed.\nstderr={stderr}"
            ) from None
    else:
        stdout, stderr = proc.communicate(timeout=5)
    return proc.returncode, stdout, stderr


@dataclass(frozen=True, slots=True)
class SeededServerSpec:
    slug: str
    display_name: str
    transport: UpstreamTransport
    command: str | None = None
    args: tuple[str, ...] = ()
    url: str | None = None
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER


@dataclass(frozen=True, slots=True)
class SeededRuleSpec:
    server_slug: str
    capability_type: CapabilityType
    target_pattern: str
    effect: RuleEffect


@dataclass(frozen=True, slots=True)
class SeededAgentSpec:
    slug: str
    display_name: str
    discovery_mode: DiscoveryMode = DiscoveryMode.DIRECT
    rules: tuple[SeededRuleSpec, ...] = ()


@dataclass(frozen=True, slots=True)
class SeededTokenInfo:
    agent_slug: str
    raw_token: str
    token_prefix: str
    agent_id: str
    machine_id: str


async def seed_gateway_entities(
    cfg: EnvConfig,
    *,
    servers: Sequence[SeededServerSpec],
    machine_slug: str = "test-machine",
    machine_display_name: str = "Test Machine",
    machine_rules: Sequence[SeededRuleSpec] = (),
    agents: Sequence[SeededAgentSpec],
) -> tuple[dict[str, str], dict[str, SeededTokenInfo]]:
    """Migrate ``cfg.db_path`` and seed servers, machine, agents, tokens, and rules.

    Returns ``(server_ids_by_slug, tokens_by_agent_slug)``.
    """
    import json

    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    conn = await open_connection(cfg.db_path)
    try:
        server_repo = UpstreamServerRepository(conn)
        machine_repo = MachineRepository(conn)
        agent_repo = AgentRepository(conn)
        token_repo = ClientTokenRepository(conn)
        rule_repo = AccessRuleRepository(conn)

        server_ids: dict[str, str] = {}
        for srv in servers:
            row = await server_repo.create(
                slug=srv.slug,
                display_name=srv.display_name,
                transport=srv.transport,
                command=srv.command,
                args_json=json.dumps(list(srv.args)),
                url=srv.url,
                session_mode=srv.session_mode,
                startup_mode=srv.startup_mode,
            )
            server_ids[srv.slug] = row.id

        machine = await machine_repo.create(
            slug=machine_slug,
            display_name=machine_display_name,
        )
        for m_rule in machine_rules:
            await rule_repo.create(
                scope_type=RuleScopeType.MACHINE,
                scope_id=machine.id,
                server_id=server_ids[m_rule.server_slug],
                capability_type=m_rule.capability_type,
                target_pattern=m_rule.target_pattern,
                effect=m_rule.effect,
            )

        tokens: dict[str, SeededTokenInfo] = {}
        for ag in agents:
            agent_row = await agent_repo.create(
                machine_id=machine.id,
                slug=ag.slug,
                display_name=ag.display_name,
                discovery_mode=ag.discovery_mode,
            )
            raw_token, token_prefix, token_hash = generate_client_token()
            await token_repo.create(
                agent_id=agent_row.id,
                token_prefix=token_prefix,
                token_hash=token_hash,
                label=f"{ag.slug}-token",
            )
            for a_rule in ag.rules:
                await rule_repo.create(
                    scope_type=RuleScopeType.AGENT,
                    scope_id=agent_row.id,
                    server_id=server_ids[a_rule.server_slug],
                    capability_type=a_rule.capability_type,
                    target_pattern=a_rule.target_pattern,
                    effect=a_rule.effect,
                )
            tokens[ag.slug] = SeededTokenInfo(
                agent_slug=ag.slug,
                raw_token=raw_token,
                token_prefix=token_prefix,
                agent_id=agent_row.id,
                machine_id=machine.id,
            )

        return server_ids, tokens
    finally:
        await conn.close()


@pytest.fixture(scope="session", autouse=True)
def _assert_no_leaked_fixture_children() -> Generator[None, None, None]:
    """Session-wide gate: verify zero orphan fixture child PIDs remain after integration tests."""
    yield
    leaked = wait_for_zero_fixture_children(os.getpid(), timeout_s=2.0)
    assert leaked == [], f"Leaked fixture child PIDs after integration suite: {leaked}"
