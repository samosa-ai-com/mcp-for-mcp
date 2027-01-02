"""Regression tests for validation findings VAL-F-01..VAL-F-10 (excluding snippets/UI/install)."""

from __future__ import annotations

import asyncio
import datetime as dt
import ipaddress
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

from mcp_for_mcp.api.export_openapi import DEFAULT_OUTPUT_PATH
from mcp_for_mcp.api.routers import events as events_router_mod
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    AppSettingsRepository,
    CapabilityType,
    ClientTokenRepository,
    MachineRepository,
    ReadinessStatus,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    UpstreamHealthState,
    UpstreamServerRepository,
    UpstreamTransport,
)
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.http.security import AuthRateLimiter
from mcp_for_mcp.supervisor.health import HealthTracker
from mcp_for_mcp.supervisor.reconnector import (
    HttpSessionReconnector,
    UpstreamSupervisor,
    make_remote_ping_fn,
)
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver
from tests.fixtures.servers.legacy_sse import mcp as legacy_sse_mcp
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app
from tests.integration.conftest import wait_for_servers

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"
CLI_EXE = Path(sys.executable).parent / "mcp-for-mcp"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _run_uvicorn(app: Any) -> Generator[str, None, None]:
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10.0)


def _wait_for_healthz(
    base_url: str,
    proc: subprocess.Popen[str],
    *,
    timeout_s: float = 15.0,
    verify_tls: bool = True,
) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stdout, stderr = proc.communicate(timeout=5)
            raise RuntimeError(
                f"Gateway exited early ({proc.returncode}):\nstdout={stdout}\nstderr={stderr}"
            )
        try:
            resp = httpx.get(f"{base_url}/healthz", timeout=1.0, verify=verify_tls)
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
                f"Gateway did not exit cleanly on SIGTERM; killed.\nstderr={stderr}"
            ) from None
    else:
        stdout, stderr = proc.communicate(timeout=5)
    return proc.returncode, stdout, stderr


def _assert_clean_termination(rc: int, stderr: str) -> None:
    allowed = (0, 1) if sys.platform == "win32" else (0, -signal.SIGTERM)
    assert rc in allowed, stderr


def _write_self_signed_cert(target_dir: Path) -> tuple[Path, Path]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name(
        [x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")]
    )
    now = dt.datetime.now(dt.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [
                    x509.DNSName("localhost"),
                    x509.IPAddress(ipaddress.IPv4Address("127.0.0.1")),
                ]
            ),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    cert_path = target_dir / "cert.pem"
    key_path = target_dir / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    return cert_path, key_path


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


def _make_wired_app(
    tmp_path: Path,
    *,
    rate_limiter: AuthRateLimiter | None = None,
    supervisor: UpstreamSupervisor | None = None,
) -> Any:
    data_dir = tmp_path / "data"
    cfg = EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )
    data_dir.mkdir(parents=True, exist_ok=True)
    redactor = SecretRedactor()
    vault = VaultResolver(
        EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file),
        EnvLoader(cfg.env_file),
        redactor=redactor,
    )
    return create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        rate_limiter=rate_limiter,
        supervisor=supervisor,
    )


# ---------------------------------------------------------------------------
# VAL-F-01 & VAL-F-10: OpenAPI 1.1.0 & explicit snake_case operation_ids
# ---------------------------------------------------------------------------


def test_openapi_version_and_explicit_snake_case_operation_ids() -> None:
    """VAL-F-01 & VAL-F-10: version is 1.1.0 and owned /api/v1 routes declare operationId."""
    schema = json.loads(DEFAULT_OUTPUT_PATH.read_text(encoding="utf-8"))
    assert schema["info"]["version"] == "1.1.0"

    snake_case_re = re.compile(r"^[a-z][a-z0-9_]*$")
    seen: set[str] = set()
    for path, path_item in schema["paths"].items():
        if not path.startswith("/api/v1/"):
            continue
        if path == "/api/v1/agents/{agent_id}/snippets":
            continue  # Owned by another worker.
        for method, operation in path_item.items():
            if method.lower() not in {"get", "post", "put", "patch", "delete"}:
                continue
            op_id = operation.get("operationId")
            assert isinstance(op_id, str) and op_id, f"Missing operationId on {method} {path}"
            assert snake_case_re.match(op_id), f"Non-snake_case operationId {op_id!r}"
            assert "_api_v1_" not in op_id, (
                f"Auto-generated operationId {op_id!r} on {method} {path}"
            )
            assert op_id not in seen, f"Duplicate operationId {op_id!r}"
            seen.add(op_id)
    assert len(seen) >= 50


# ---------------------------------------------------------------------------
# VAL-F-02 (+ VAL-F-06 & VAL-F-07 live check): serve restart resolves secrets
# ---------------------------------------------------------------------------


async def test_serve_restart_resolves_vault_secrets_and_isolates_missing_secret(
    tmp_path: Path,
) -> None:
    """VAL-F-02: Secrets in env_refs/headers_refs resolve across restarts with isolation."""
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "state.db"
    await run_migrations(db_path)

    stdio_secret = "stdio-secret-restart-999"
    http_bearer = "http-bearer-restart-888"

    vault_store = EncryptedFileVault(data_dir / "secrets.enc", data_dir / "master.key")
    vault_store.set("STDIO_SECRET", stdio_secret)
    vault_store.set("HTTP_BEARER", http_bearer)

    secret_stdio_script = tmp_path / "secret_stdio.py"
    secret_stdio_script.write_text(
        "import os\n"
        "from fastmcp import FastMCP\n"
        "mcp = FastMCP('secret-stdio-fixture')\n"
        "@mcp.tool\n"
        "def read_secret_env() -> str:\n"
        "    return os.environ.get('MY_SECRET', '')\n"
        "if __name__ == '__main__':\n"
        "    mcp.run(transport='stdio')\n",
        encoding="utf-8",
    )

    with _run_uvicorn(build_remote_http_app()) as remote_url:
        conn = await open_connection(db_path)
        try:
            srv_repo = UpstreamServerRepository(conn)
            machine_repo = MachineRepository(conn)
            agent_repo = AgentRepository(conn)
            token_repo = ClientTokenRepository(conn)
            rule_repo = AccessRuleRepository(conn)

            s_stdio = await srv_repo.create(
                slug="secret-stdio",
                display_name="Secret Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args_json=json.dumps([str(secret_stdio_script)]),
                env_refs_json=json.dumps({"MY_SECRET": "${secret:STDIO_SECRET}"}),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            )
            s_http = await srv_repo.create(
                slug="remote-http",
                display_name="Remote HTTP",
                transport=UpstreamTransport.STREAMABLE_HTTP,
                url=f"{remote_url}/mcp",
                headers_refs_json=json.dumps({"Authorization": "Bearer ${secret:HTTP_BEARER}"}),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            )
            # Broken secret upstream must fail in isolation without blocking siblings.
            await srv_repo.create(
                slug="broken-secret",
                display_name="Broken Secret",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
                env_refs_json=json.dumps({"MISSING": "${secret:DOES_NOT_EXIST}"}),
                session_mode=SessionMode.SHARED_POOL,
                startup_mode=StartupMode.EAGER,
            )

            machine = await machine_repo.create(slug="devbox", display_name="DevBox")
            agent = await agent_repo.create(
                machine_id=machine.id, slug="cli", display_name="CLI"
            )
            raw_token, prefix, tok_hash = generate_client_token()
            await token_repo.create(
                agent_id=agent.id, token_prefix=prefix, token_hash=tok_hash, label="test"
            )
            for srv in (s_stdio, s_http):
                for scope_type, scope_id in (
                    (RuleScopeType.MACHINE, machine.id),
                    (RuleScopeType.AGENT, agent.id),
                ):
                    await rule_repo.create(
                        scope_type=scope_type,
                        scope_id=scope_id,
                        server_id=srv.id,
                        capability_type=CapabilityType.TOOL,
                        target_pattern="*",
                        effect=RuleEffect.ALLOW,
                    )
        finally:
            await conn.close()

        env = os.environ.copy()
        env["MFM_DATA_DIR"] = str(data_dir)
        env["MFM_VAULT_BACKEND"] = "encrypted_file"

        # Boot twice against the exact same data_dir to verify persistence across restarts.
        for _boot in range(2):
            port = _free_port()
            base_url = f"http://127.0.0.1:{port}"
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

                async with Client(
                    StreamableHttpTransport(
                        f"{base_url}/mcp",
                        headers={"Authorization": f"Bearer {raw_token}"},
                    )
                ) as mcp_client:
                    env_res = await mcp_client.call_tool("secret-stdio__read_secret_env", {})
                    assert _extract_value(env_res) == stdio_secret

                    hdr_res = await mcp_client.call_tool("remote-http__echo_headers", {})
                    headers = _extract_value(hdr_res)
                    assert headers.get("authorization") == f"Bearer {http_bearer}"

                async with httpx.AsyncClient(base_url=base_url, timeout=5.0) as http:
                    rz = await http.get("/readyz")
                    assert rz.status_code == 200
                    rz_body = rz.json()
                    assert rz_body["status"] == ReadinessStatus.DEGRADED.value
                    assert rz_body["upstreams"] == {
                        "total": 3,
                        "enabled": 3,
                        "healthy": 2,
                        "degraded": 0,
                        "failed": 1,
                    }

                    srvs = await http.get("/api/v1/servers")
                    assert srvs.status_code == 200
                    srv_states = {
                        s["slug"]: s["runtime"]["health_state"] for s in srvs.json()["items"]
                    }
                    assert srv_states == {
                        "secret-stdio": "healthy",
                        "remote-http": "healthy",
                        "broken-secret": "failed",
                    }

                    ov = await http.get("/api/v1/overview")
                    assert ov.status_code == 200
                    ov_body = ov.json()
                    assert ov_body["kpis"]["upstreams_healthy"] == 2
                    assert ov_body["kpis"]["upstreams_enabled"] == 3
                    assert ov_body["kpis"]["upstreams_total"] == 3
                    ov_states = {
                        s["slug"]: s["health_state"] for s in ov_body["topology"]["servers"]
                    }
                    assert ov_states == srv_states
            finally:
                rc, stdout, stderr = _terminate_process(proc)

            _assert_clean_termination(rc, stderr)
            assert stdio_secret not in stdout
            assert stdio_secret not in stderr
            assert http_bearer not in stdout
            assert http_bearer not in stderr


# ---------------------------------------------------------------------------
# VAL-F-04: Persisted bind_host/bind_port/tls_* honored on serve restart
# ---------------------------------------------------------------------------


async def test_serve_applies_persisted_bind_port_and_tls_with_precedence(
    tmp_path: Path,
) -> None:
    """VAL-F-04: Persisted bind/TLS applied on serve; CLI/env override; missing TLS fails."""
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "state.db"
    await run_migrations(db_path)

    cert_path, key_path = _write_self_signed_cert(tmp_path)
    persisted_port = _free_port()

    conn = await open_connection(db_path)
    try:
        await AppSettingsRepository(conn).update(
            bind_host="127.0.0.1",
            bind_port=persisted_port,
            tls_enabled=True,
            tls_cert_path=str(cert_path),
            tls_key_path=str(key_path),
        )
    finally:
        await conn.close()

    base_env = os.environ.copy()
    base_env["MFM_DATA_DIR"] = str(data_dir)
    base_env["MFM_VAULT_BACKEND"] = "encrypted_file"
    base_env.pop("MFM_HOST", None)
    base_env.pop("MFM_PORT", None)

    # 1. No CLI flags or MFM_HOST/MFM_PORT -> uses persisted port + HTTPS TLS.
    proc = subprocess.Popen(
        [str(CLI_EXE), "serve"],
        env=base_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        base_url = f"https://127.0.0.1:{persisted_port}"
        _wait_for_healthz(base_url, proc, verify_tls=False)
        async with httpx.AsyncClient(
            base_url=base_url, verify=False, timeout=5.0
        ) as http:
            settings_res = await http.get("/api/v1/settings")
            assert settings_res.status_code == 200, settings_res.text
            net = settings_res.json()["network_info"]
            assert net["effective_bind_host"] == "127.0.0.1"
            assert net["effective_bind_port"] == persisted_port
            assert net["effective_scheme"] == "https"
            assert net["restart_required"] is False
    finally:
        rc, _stdout, stderr = _terminate_process(proc)
    _assert_clean_termination(rc, stderr)

    # 2. MFM_PORT env var overrides persisted bind_port.
    env_port = _free_port()
    env_override = dict(base_env, MFM_PORT=str(env_port))
    proc_env = subprocess.Popen(
        [str(CLI_EXE), "serve"],
        env=env_override,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(f"https://127.0.0.1:{env_port}", proc_env, verify_tls=False)
    finally:
        rc, _stdout, stderr = _terminate_process(proc_env)
    _assert_clean_termination(rc, stderr)

    # 3. CLI --port overrides both MFM_PORT and persisted bind_port.
    cli_port = _free_port()
    proc_cli = subprocess.Popen(
        [str(CLI_EXE), "serve", "--port", str(cli_port)],
        env=env_override,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(f"https://127.0.0.1:{cli_port}", proc_cli, verify_tls=False)
    finally:
        rc, _stdout, stderr = _terminate_process(proc_cli)
    _assert_clean_termination(rc, stderr)

    # 4. Missing TLS cert file fails clearly with non-zero exit.
    cert_path.unlink()
    bad_res = subprocess.run(
        [str(CLI_EXE), "serve"],
        env=base_env,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert bad_res.returncode != 0
    assert "tls_cert_path" in bad_res.stderr


# ---------------------------------------------------------------------------
# VAL-F-05: CIDR mismatch on /p/{machine}/{agent}/mcp returns 403, no RL burn
# ---------------------------------------------------------------------------


async def test_principal_endpoint_cidr_mismatch_returns_403_without_rate_limit_burn(
    tmp_path: Path,
) -> None:
    """VAL-F-05: CIDR mismatch yields 403 FORBIDDEN and never consumes rate-limit budget."""
    limiter = AuthRateLimiter(max_failures=3, window_seconds=60.0, block_seconds=60.0)
    app = _make_wired_app(tmp_path, rate_limiter=limiter)

    async with app.router.lifespan_context(app):
        conn = app.state.db_conn
        machine = await MachineRepository(conn).create(
            slug="office",
            display_name="Office",
            allowed_cidrs_json=json.dumps(["10.0.0.0/8"]),
        )
        agent = await AgentRepository(conn).create(
            machine_id=machine.id, slug="cursor", display_name="Cursor"
        )
        raw_token, prefix, tok_hash = generate_client_token()
        await ClientTokenRepository(conn).create(
            agent_id=agent.id, token_prefix=prefix, token_hash=tok_hash, label="cidr"
        )
        await app.state.policy_engine.reload(
            server_repo=UpstreamServerRepository(conn),
            machine_repo=MachineRepository(conn),
            agent_repo=AgentRepository(conn),
            token_repo=ClientTokenRepository(conn),
            rule_repo=AccessRuleRepository(conn),
        )

        bad_transport = httpx.ASGITransport(app=app, client=("192.168.1.99", 50000))
        async with httpx.AsyncClient(
            transport=bad_transport, base_url="http://127.0.0.1:8765"
        ) as bad_client:
            for _ in range(6):
                resp = await bad_client.post(
                    "/p/office/cursor/mcp",
                    headers={"Authorization": f"Bearer {raw_token}"},
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                assert resp.status_code == 403, resp.text
                body = resp.json()["error"]
                assert body["code"] == "FORBIDDEN"
                assert "cidr_mismatch" in body["message"]

        # Valid CIDR client is not blocked by 429 and passes auth check.
        ok_transport = httpx.ASGITransport(app=app, client=("10.0.0.5", 50000))
        async with httpx.AsyncClient(
            transport=ok_transport, base_url="http://127.0.0.1:8765"
        ) as ok_client:
            ok_resp = await ok_client.post(
                "/p/office/cursor/mcp",
                headers={
                    "Authorization": f"Bearer {raw_token}",
                    "Accept": "application/json, text/event-stream",
                },
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "cidr-test", "version": "1.0.0"},
                    },
                },
            )
            assert ok_resp.status_code not in (401, 403, 429), ok_resp.text

        # Invalid token still burns rate-limit budget and hits 429.
        async with httpx.AsyncClient(
            transport=bad_transport, base_url="http://127.0.0.1:8765"
        ) as bad_client:
            codes = []
            for _ in range(4):
                r = await bad_client.post(
                    "/p/office/cursor/mcp",
                    headers={
                        "Authorization": (
                            "Bearer mfm_badtoken_000000000000000000000000000000000"
                        )
                    },
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                codes.append(r.status_code)
            assert codes == [401, 401, 401, 429]


# ---------------------------------------------------------------------------
# VAL-F-06: /readyz reads supervisor.snapshots() & SSE health has no N x fanout
# ---------------------------------------------------------------------------


async def test_readyz_reports_supervisor_snapshots_and_sse_health_no_nx_fanout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """VAL-F-06: /readyz reports real counts and 2 SSE clients get 1 health event each."""
    supervisor = UpstreamSupervisor()
    t_healthy = HealthTracker("srv-healthy", enabled=True, startup_mode="eager")
    t_healthy.record_success("ok")
    t_failed = HealthTracker("srv-failed", enabled=True, startup_mode="eager")
    t_failed.record_transient_error("boom", is_fatal=True)
    t_ondemand = HealthTracker("srv-ondemand", enabled=True, startup_mode="on_demand")
    t_disabled = HealthTracker("srv-disabled", enabled=False, startup_mode="eager")

    for t in (t_healthy, t_failed, t_ondemand, t_disabled):
        supervisor.register(t)

    app = _make_wired_app(tmp_path, supervisor=supervisor)
    monkeypatch.setattr(events_router_mod, "_HEALTH_POLL_INTERVAL_S", 0.05)
    monkeypatch.setattr(events_router_mod, "SSE_HEARTBEAT_INTERVAL_S", 0.2)

    with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=10.0) as client:
            rz = await client.get("/readyz")
            assert rz.status_code == 200
            body = rz.json()
            assert body["status"] == ReadinessStatus.DEGRADED.value
            assert body["upstreams"] == {
                "total": 4,
                "enabled": 3,
                "healthy": 1,
                "degraded": 0,
                "failed": 1,
            }

            c1_events: list[dict[str, Any]] = []
            c2_events: list[dict[str, Any]] = []
            c1_connected = asyncio.Event()
            c2_connected = asyncio.Event()

            async def _consume(
                out: list[dict[str, Any]],
                connected_ev: asyncio.Event,
            ) -> None:
                url = "/api/v1/events/sse?topics=server.health&server_slug=srv-healthy"
                async with client.stream("GET", url) as resp:
                    assert resp.status_code == 200
                    cur_event: str | None = None
                    async for line in resp.aiter_lines():
                        if line == ": connected":
                            connected_ev.set()
                        elif line.startswith("event:"):
                            cur_event = line.split(":", 1)[1].strip()
                        elif line.startswith("data:") and cur_event == "server.health":
                            out.append(json.loads(line.split(":", 1)[1].strip()))

            t1 = asyncio.create_task(_consume(c1_events, c1_connected))
            t2 = asyncio.create_task(_consume(c2_events, c2_connected))
            await asyncio.wait_for(c1_connected.wait(), timeout=5.0)
            await asyncio.wait_for(c2_connected.wait(), timeout=5.0)
            await asyncio.sleep(0.15)

            t_healthy.record_transient_error("transient-hiccup")
            await asyncio.sleep(0.3)

            t1.cancel()
            t2.cancel()
            for task in (t1, t2):
                with suppress(asyncio.CancelledError):
                    await task

            assert len(c1_events) == 1, c1_events
            assert len(c2_events) == 1, c2_events
            assert c1_events[0]["previous_state"] == "healthy"
            assert c1_events[0]["state"] == "degraded"
            assert c2_events[0]["state"] == "degraded"


# ---------------------------------------------------------------------------
# VAL-F-07: Overview, /servers, /readyz, /rules/matrix agree on HTTP/SSE health
# ---------------------------------------------------------------------------


async def test_overview_servers_readyz_and_matrix_agree_for_all_transports(
    tmp_path: Path,
) -> None:
    """VAL-F-07: Uniform health tracking for stdio, streamable_http, and sse upstreams."""
    app = _make_wired_app(tmp_path)
    sse_app = legacy_sse_mcp.http_app(transport="sse")

    with (
        _run_uvicorn(build_remote_http_app()) as http_url,
        _run_uvicorn(sse_app) as sse_url,
        _run_uvicorn(app) as base_url,
    ):
        async with httpx.AsyncClient(base_url=base_url, timeout=15.0) as client:
            for payload in (
                {
                    "slug": "echo-stdio",
                    "display_name": "Echo Stdio",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": True,
                },
                {
                    "slug": "remote-http",
                    "display_name": "Remote HTTP",
                    "transport": "streamable_http",
                    "url": f"{http_url}/mcp",
                    "enabled": True,
                },
                {
                    "slug": "legacy-sse",
                    "display_name": "Legacy SSE",
                    "transport": "sse",
                    "url": f"{sse_url}/sse",
                    "enabled": True,
                },
            ):
                res = await client.post("/api/v1/servers", json=payload)
                assert res.status_code == 201, res.text

            mach = await client.post(
                "/api/v1/machines", json={"slug": "m1", "display_name": "M1"}
            )
            assert mach.status_code == 201
            machine_id = mach.json()["id"]

            srvs = (await client.get("/api/v1/servers")).json()["items"]
            srv_states = {s["slug"]: s["runtime"]["health_state"] for s in srvs}
            assert srv_states == {
                "echo-stdio": "healthy",
                "remote-http": "healthy",
                "legacy-sse": "healthy",
            }

            ov = (await client.get("/api/v1/overview")).json()
            assert ov["kpis"]["upstreams_healthy"] == 3
            assert ov["kpis"]["upstreams_enabled"] == 3
            assert {
                s["slug"]: s["health_state"] for s in ov["topology"]["servers"]
            } == srv_states

            rz = (await client.get("/readyz")).json()
            assert rz["status"] == "ok"
            assert rz["upstreams"] == {
                "total": 3,
                "enabled": 3,
                "healthy": 3,
                "degraded": 0,
                "failed": 0,
            }

            matrix = (
                await client.get(f"/api/v1/rules/matrix?scope_type=machine&scope_id={machine_id}")
            ).json()
            assert {
                s["server_slug"]: s["health_state"] for s in matrix["servers"]
            } == srv_states


# ---------------------------------------------------------------------------
# VAL-F-08: Remote HTTP/SSE periodic ping probes (incl. 404 & no double count)
# ---------------------------------------------------------------------------


async def test_supervisor_remote_ping_handles_404_and_no_double_failure_count() -> None:
    """VAL-F-08: Supervisor pings remote HTTP upstream, handles 404, and cleans up."""

    class _FakeClock:
        def __init__(self) -> None:
            self.now = 100.0

        def __call__(self) -> float:
            return self.now

        def advance(self, seconds: float) -> None:
            self.now += seconds

    clock = _FakeClock()
    with _run_uvicorn(build_remote_http_app()) as http_url:
        spec = UpstreamSpec(
            slug="remote-ping",
            transport="streamable_http",
            url=f"{http_url}/mcp",
            request_timeout_s=10,
        )
        tracker = HealthTracker("remote-ping", clock=clock)
        reconnector = HttpSessionReconnector(spec, tracker)
        supervisor = UpstreamSupervisor(clock=clock)
        supervisor.register(
            tracker,
            ping_fn=make_remote_ping_fn(reconnector),
            close_fn=reconnector.close,
            ping_interval_s=30.0,
        )
        try:
            states = await supervisor.run_ping_cycle()
            assert states["remote-ping"] == UpstreamHealthState.HEALTHY
            assert tracker.consecutive_failures == 0

            # Arm 404 drop on next POST -> ping marks session dead & DEGRADED once.
            await reconnector.call_tool("arm_session_drop", {})
            clock.advance(30.0)
            states_404 = await supervisor.run_ping_cycle()
            assert states_404["remote-ping"] == UpstreamHealthState.DEGRADED
            assert reconnector.session_dead is True

            # Subsequent ping after interval reconnects transparently.
            clock.advance(30.0)
            states_recovered = await supervisor.run_ping_cycle()
            assert states_recovered["remote-ping"] == UpstreamHealthState.HEALTHY
            assert reconnector.session_dead is False
        finally:
            await supervisor.close()

    # Unreachable endpoint records exactly 1 failure per ping cycle (no double counting).
    bad_spec = UpstreamSpec(
        slug="remote-bad",
        transport="streamable_http",
        url="http://127.0.0.1:1/mcp",
        request_timeout_s=2,
    )
    bad_tracker = HealthTracker("remote-bad")
    bad_reconnector = HttpSessionReconnector(bad_spec, bad_tracker)
    bad_sup = UpstreamSupervisor()
    bad_sup.register(
        bad_tracker,
        ping_fn=make_remote_ping_fn(bad_reconnector),
        close_fn=bad_reconnector.close,
    )
    try:
        states_bad = await bad_sup.run_ping_cycle()
        assert states_bad["remote-bad"] == UpstreamHealthState.DEGRADED
        assert bad_tracker.consecutive_failures == 1
    finally:
        await bad_sup.close()


# ---------------------------------------------------------------------------
# VAL-F-09: POST /api/v1/auth/password enforces AuthRateLimiter
# ---------------------------------------------------------------------------


async def test_password_change_rate_limited_on_bad_current_password(tmp_path: Path) -> None:
    """VAL-F-09: POST /api/v1/auth/password enforces AuthRateLimiter on current_password."""
    limiter = AuthRateLimiter(max_failures=5, window_seconds=60.0, block_seconds=60.0)
    app = _make_wired_app(tmp_path, rate_limiter=limiter)

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport, base_url="http://127.0.0.1:8765"
        ) as client:
            set_res = await client.post(
                "/api/v1/auth/password",
                json={"new_password": "initial-strong-password"},
            )
            assert set_res.status_code == 200, set_res.text

            got_429 = False
            for _ in range(10):
                res = await client.post(
                    "/api/v1/auth/password",
                    json={
                        "current_password": "wrong-current-password",
                        "new_password": "another-strong-password",
                    },
                )
                if res.status_code == 429:
                    assert res.json()["error"]["code"] == "RATE_LIMITED"
                    assert "retry-after" in res.headers
                    got_429 = True
                    break
                assert res.status_code == 401, res.text
            assert got_429, "Expected 429 RATE_LIMITED after repeated bad current_password"


async def test_audit_health_resolution_uses_public_registry_api_and_logs_unexpected_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Public registry health tracker API works and unexpected errors are logged redacted."""
    from mcp_for_mcp.api.routers import audit as audit_router_mod

    app = _make_wired_app(tmp_path)
    async with app.router.lifespan_context(app):
        tracker = HealthTracker("pub-srv")
        tracker.record_success("ok")
        app.state.registry.set_health_tracker("pub-srv", tracker)
        assert app.state.registry.get_health_tracker("pub-srv") is tracker
        assert "pub-srv" in app.state.registry.list_health_trackers()

        secret_val = "audit-error-secret-marker-777"
        app.state.redactor.register(secret_val)
        warnings: list[tuple[str, dict[str, Any]]] = []

        def _capture_warning(event: str, **kwargs: Any) -> None:
            warnings.append((event, kwargs))

        class _BrokenSupervisor:
            def get_tracker(self, slug: str) -> Any:
                raise RuntimeError(f"boom-{secret_val}-{slug}")

            def snapshots(self) -> list[Any]:
                return []

        app.state.supervisor = _BrokenSupervisor()
        monkeypatch.setattr(audit_router_mod.logger, "warning", _capture_warning)

        from starlette.requests import Request

        req = Request({"type": "http", "app": app, "headers": []})
        state = audit_router_mod._resolve_server_health_state(req, "pub-srv", True)
        assert state == UpstreamHealthState.HEALTHY.value
        assert warnings
        event_name, fields = warnings[0]
        assert event_name == "overview.health_lookup_failed"
        assert fields["source"] == "supervisor"
        assert secret_val not in fields["error"]


async def test_readyz_upstream_totals_consistent_across_restart(tmp_path: Path) -> None:
    """/readyz upstream totals match before and after restart with enabled + disabled servers."""
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["MFM_DATA_DIR"] = str(data_dir)
    env["MFM_VAULT_BACKEND"] = "encrypted_file"
    env["MFM_DISABLE_UPDATE_CHECK"] = "1"

    port1 = _free_port()
    base1 = f"http://127.0.0.1:{port1}"
    proc1 = subprocess.Popen(
        [str(CLI_EXE), "serve", "--host", "127.0.0.1", "--port", str(port1)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(base1, proc1)
        async with httpx.AsyncClient(base_url=base1, timeout=15.0) as http:
            r_enabled = await http.post(
                "/api/v1/servers",
                json={
                    "slug": "enabled-echo",
                    "display_name": "Enabled Echo",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": True,
                },
            )
            assert r_enabled.status_code == 201, r_enabled.text

            r_disabled_new = await http.post(
                "/api/v1/servers",
                json={
                    "slug": "disabled-created",
                    "display_name": "Disabled Created",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": False,
                },
            )
            assert r_disabled_new.status_code == 201, r_disabled_new.text
            disabled_created_id = r_disabled_new.json()["id"]

            rz_two = (await http.get("/readyz")).json()
            assert rz_two["status"] == ReadinessStatus.OK.value
            assert rz_two["upstreams"] == {
                "total": 2,
                "enabled": 1,
                "healthy": 1,
                "degraded": 0,
                "failed": 0,
            }

            r_rename = await http.patch(
                f"/api/v1/servers/{disabled_created_id}",
                json={"slug": "disabled-renamed"},
            )
            assert r_rename.status_code == 200, r_rename.text
            rz_renamed = (await http.get("/readyz")).json()
            assert rz_renamed["upstreams"] == rz_two["upstreams"]

            r_to_disable = await http.post(
                "/api/v1/servers",
                json={
                    "slug": "disabled-after",
                    "display_name": "Disabled After",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": True,
                },
            )
            assert r_to_disable.status_code == 201, r_to_disable.text
            to_disable_id = r_to_disable.json()["id"]

            r_disable = await http.patch(
                f"/api/v1/servers/{to_disable_id}",
                json={"enabled": False},
            )
            assert r_disable.status_code == 200, r_disable.text

            rz_three = (await http.get("/readyz")).json()
            assert rz_three["status"] == ReadinessStatus.OK.value
            assert rz_three["upstreams"] == {
                "total": 3,
                "enabled": 1,
                "healthy": 1,
                "degraded": 0,
                "failed": 0,
            }

            r_del = await http.delete(f"/api/v1/servers/{disabled_created_id}")
            assert r_del.status_code == 200, r_del.text

            rz_before_resp = await http.get("/readyz")
            assert rz_before_resp.status_code == 200
            rz_before = rz_before_resp.json()
            assert rz_before["status"] == ReadinessStatus.OK.value
            assert rz_before["upstreams"] == {
                "total": 2,
                "enabled": 1,
                "healthy": 1,
                "degraded": 0,
                "failed": 0,
            }
    finally:
        _terminate_process(proc1)

    port2 = _free_port()
    base2 = f"http://127.0.0.1:{port2}"
    proc2 = subprocess.Popen(
        [str(CLI_EXE), "serve", "--host", "127.0.0.1", "--port", str(port2)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        _wait_for_healthz(base2, proc2)
        wait_for_servers(base2)
        async with httpx.AsyncClient(base_url=base2, timeout=15.0) as http:
            rz_after_resp = await http.get("/readyz")
            assert rz_after_resp.status_code == 200
            rz_after = rz_after_resp.json()
            assert rz_after == rz_before

            srvs = (await http.get("/api/v1/servers")).json()["items"]
            states = {s["slug"]: s["runtime"]["health_state"] for s in srvs}
            assert states == {
                "enabled-echo": "healthy",
                "disabled-after": "disabled",
            }
    finally:
        _terminate_process(proc2)
