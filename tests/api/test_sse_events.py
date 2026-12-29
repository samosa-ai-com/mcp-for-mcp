"""Integration tests for live SSE delivery, heartbeat, and Last-Event-ID replay."""

from __future__ import annotations

import asyncio
import json
import socket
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

from mcp_for_mcp.api.routers import events as events_router_mod
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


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


def _build_wired_app(tmp_path: Path) -> Any:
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
    return create_gateway_app(config=cfg, vault_resolver=vault, redactor=redactor)


async def test_sse_live_policy_changed_audit_entry_heartbeat_and_replay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Subscribe to SSE, trigger policy.changed + audit.entry, verify heartbeat and replay."""
    monkeypatch.setattr(events_router_mod, "SSE_HEARTBEAT_INTERVAL_S", 0.1)
    app = _build_wired_app(tmp_path)

    with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=15.0) as client:
            # Seed echo server, machine, and agent
            srv = await client.post(
                "/api/v1/servers",
                json={
                    "slug": "echo-sse",
                    "display_name": "Echo SSE",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": True,
                },
            )
            assert srv.status_code == 201, srv.text
            server_id = srv.json()["id"]

            mach = await client.post(
                "/api/v1/machines",
                json={"slug": "sse-box", "display_name": "SSE Box"},
            )
            assert mach.status_code == 201, mach.text
            machine_id = mach.json()["id"]

            ag = await client.post(
                f"/api/v1/machines/{machine_id}/agents",
                json={"slug": "sse-agent", "display_name": "SSE Agent"},
            )
            assert ag.status_code == 201, ag.text

            received_events: list[dict[str, Any]] = []
            saw_retry = False
            saw_heartbeat = False

            async def _consume_sse() -> None:
                nonlocal saw_retry, saw_heartbeat
                async with client.stream(
                    "GET",
                    "/api/v1/events/sse?topics=policy.changed,audit.entry",
                ) as resp:
                    assert resp.status_code == 200
                    cur_id: str | None = None
                    cur_event: str | None = None
                    async for line in resp.aiter_lines():
                        if line.startswith("retry:"):
                            saw_retry = True
                        elif line.startswith(": ping"):
                            saw_heartbeat = True
                        elif line.startswith("id:"):
                            cur_id = line.split(":", 1)[1].strip()
                        elif line.startswith("event:"):
                            cur_event = line.split(":", 1)[1].strip()
                        elif line.startswith("data:"):
                            payload = json.loads(line.split(":", 1)[1].strip())
                            received_events.append(
                                {"id": cur_id, "event": cur_event, "payload": payload}
                            )
                            if (
                                saw_heartbeat
                                and any(e["event"] == "policy.changed" for e in received_events)
                                and any(e["event"] == "audit.entry" for e in received_events)
                            ):
                                return

            consumer = asyncio.create_task(_consume_sse())
            await asyncio.sleep(0.25)

            # 1. Trigger policy.changed via PUT /api/v1/rules/{scope_type}/{scope_id}
            rule_res = await client.put(
                f"/api/v1/rules/machine/{machine_id}",
                json={
                    "rules": [
                        {
                            "server_id": server_id,
                            "capability_type": "tool",
                            "target_pattern": "*",
                            "effect": "allow",
                        }
                    ]
                },
            )
            assert rule_res.status_code == 200, rule_res.text

            # 2. Trigger audit.entry via POST /api/v1/tools/invoke (playground)
            inv_res = await client.post(
                "/api/v1/tools/invoke",
                json={"exposed_name": "echo-sse__echo", "arguments": {"text": "hello-sse"}},
            )
            assert inv_res.status_code == 200, inv_res.text

            await asyncio.wait_for(consumer, timeout=10.0)
            assert saw_retry
            assert saw_heartbeat

            policy_ev = next(e for e in received_events if e["event"] == "policy.changed")
            assert policy_ev["payload"]["scope_id"] == machine_id

            audit_ev = next(e for e in received_events if e["event"] == "audit.entry")
            assert audit_ev["payload"]["actor_type"] == "admin_playground"
            assert audit_ev["payload"]["tool_name"] == "echo"

            # 3. Last-Event-ID replay: reconnect from policy_ev["id"] -> receives audit_ev
            first_id = str(policy_ev["id"])
            replayed: list[str] = []
            async with client.stream(
                "GET",
                "/api/v1/events/sse?topics=policy.changed,audit.entry",
                headers={"Last-Event-ID": first_id},
            ) as replay_resp:
                assert replay_resp.status_code == 200
                async for line in replay_resp.aiter_lines():
                    if line.startswith("event:"):
                        ev_name = line.split(":", 1)[1].strip()
                        replayed.append(ev_name)
                        if ev_name == "audit.entry":
                            break
            assert "audit.entry" in replayed


async def test_sse_invalid_topic_returns_400_error_envelope(tmp_path: Path) -> None:
    """Unknown SSE topic returns canonical 400 VALIDATION_ERROR envelope."""
    app = _build_wired_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            resp = await client.get("/api/v1/events/sse?topics=not.a.real.topic")
            assert resp.status_code == 400
            assert resp.json()["error"]["code"] == "VALIDATION_ERROR"


async def test_sse_concurrent_stderr_subscribers_receive_line_once_and_history_is_unicast(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two SSE clients each receive a stderr line once; history is unicast."""
    monkeypatch.setattr(events_router_mod, "SSE_HEARTBEAT_INTERVAL_S", 0.2)
    app = _build_wired_app(tmp_path)

    with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=15.0) as client:
            srv = await client.post(
                "/api/v1/servers",
                json={
                    "slug": "stderr-test",
                    "display_name": "Stderr Test",
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "enabled": True,
                },
            )
            assert srv.status_code == 201, srv.text

            buf = app.state.pool.get_stderr_buffer("stderr-test")
            buf.append("historical-line-0")

            c1_lines: list[str] = []
            c2_lines: list[str] = []
            c1_connected = asyncio.Event()
            c2_connected = asyncio.Event()

            async def _consume(
                *,
                include_history: bool,
                out: list[str],
                connected_ev: asyncio.Event,
            ) -> None:
                url = (
                    "/api/v1/events/sse?topics=server.stderr&server_slug=stderr-test"
                    f"&include_stderr_history={'true' if include_history else 'false'}"
                )
                async with client.stream("GET", url) as resp:
                    assert resp.status_code == 200
                    cur_event: str | None = None
                    async for line in resp.aiter_lines():
                        if line == ": connected":
                            connected_ev.set()
                        elif line.startswith("event:"):
                            cur_event = line.split(":", 1)[1].strip()
                        elif line.startswith("data:") and cur_event == "server.stderr":
                            payload = json.loads(line.split(":", 1)[1].strip())
                            out.append(payload["line"])

            t1 = asyncio.create_task(
                _consume(include_history=False, out=c1_lines, connected_ev=c1_connected)
            )
            await asyncio.wait_for(c1_connected.wait(), timeout=5.0)
            await asyncio.sleep(0.1)

            t2 = asyncio.create_task(
                _consume(include_history=True, out=c2_lines, connected_ev=c2_connected)
            )
            await asyncio.wait_for(c2_connected.wait(), timeout=5.0)
            await asyncio.sleep(0.15)

            # Emit exactly one live line into the shared buffer
            buf.append("live-line-1")

            # Wait long enough for any duplicate fan-out to surface
            await asyncio.sleep(0.35)

            t1.cancel()
            t2.cancel()
            for t in (t1, t2):
                with suppress(asyncio.CancelledError):
                    await t

            assert c1_lines == ["live-line-1"]
            assert c2_lines[-2:] == ["historical-line-0", "live-line-1"]
            assert c2_lines.count("historical-line-0") == 1
            assert c2_lines.count("live-line-1") == 1
