"""Docker container smoke test.

Builds (or reuses ``mcp-for-mcp:local`` unless ``MFM_DOCKER_BUILD=1``) the
production container image, boots it on an ephemeral loopback port with a
temporary Docker volume and dummy ``MFM_ADMIN_PASSWORD``, mounts the in-repo
``echo_stdio.py`` fixture read-only at ``/fixtures/echo_stdio.py``, verifies:

1. ``GET /healthz`` returns HTTP 200.
2. ``GET /`` returns HTTP 200 with the embedded React SPA root.
3. Admin login with the dummy password succeeds and seeds an ``echo`` stdio
   upstream (``python3 /fixtures/echo_stdio.py``), machine, agent, token, and
   allow rules.
4. A real ``fastmcp.Client`` over Streamable HTTP lists ``echo__echo`` and
   executes a live ``tools/call`` returning the echoed payload.
5. ``docker logs`` never contains the dummy ``MFM_ADMIN_PASSWORD``.
6. Teardown removes the container, temp volume, and temp fixture directory with
   zero orphan containers remaining.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

import httpx
import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_FIXTURE_SRC = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"
IMAGE_TAG = os.environ.get("MFM_DOCKER_IMAGE", "mcp-for-mcp:local")
DUMMY_ADMIN_PASSWORD = "mfm-docker-smoke-dummy-pw-42"

pytestmark = pytest.mark.docker


def _docker_available() -> tuple[bool, str]:
    if shutil.which("docker") is None:
        return False, "docker CLI not found on PATH"
    probe = subprocess.run(
        ["docker", "info"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if probe.returncode != 0:
        detail = (probe.stderr or probe.stdout or "docker info failed").strip()
        return False, f"docker daemon unavailable: {detail}"
    return True, ""


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _run_docker(args: list[str], *, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *args],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _ensure_image() -> None:
    force_build = os.environ.get("MFM_DOCKER_BUILD", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }
    if not force_build:
        inspect = _run_docker(["image", "inspect", IMAGE_TAG], timeout=15)
        if inspect.returncode == 0:
            return

    build = _run_docker(["build", "-t", IMAGE_TAG, "."], timeout=600)
    assert build.returncode == 0, (
        f"docker build failed (exit {build.returncode}):\n{build.stdout}\n{build.stderr}"
    )


def _poll_healthz(base_url: str, *, timeout_s: float = 45.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err: str = "no response"
    while time.monotonic() < deadline:
        try:
            resp = httpx.get(f"{base_url}/healthz", timeout=2.0)
            if resp.status_code == 200 and resp.json().get("status") == "ok":
                return
            last_err = f"status={resp.status_code} body={resp.text[:200]}"
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.5)
    raise AssertionError(f"Timed out waiting for {base_url}/healthz: {last_err}")


async def _verify_live_mcp_call(base_url: str, token: str) -> None:
    transport = StreamableHttpTransport(
        url=f"{base_url}/mcp",
        headers={"Authorization": f"Bearer {token}"},
    )
    deadline = time.monotonic() + 20.0
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            async with Client(transport) as client:
                tools = await client.list_tools()
                tool_names = [t.name for t in tools]
                if "echo__echo" not in tool_names:
                    raise AssertionError(f"echo__echo missing from tools/list: {tool_names!r}")

                result = await client.call_tool(
                    "echo__echo",
                    {"text": "docker-smoke-roundtrip"},
                )
                joined = "".join(getattr(c, "text", "") for c in result.content)
                assert "docker-smoke-roundtrip" in joined, (
                    f"Unexpected echo__echo output: {joined!r}"
                )
                return
        except Exception as exc:
            last_error = exc
            await asyncio.sleep(0.5)
    raise AssertionError(f"Live MCP tools/list + tools/call failed: {last_error}")


def test_docker_container_smoke() -> None:
    available, reason = _docker_available()
    if not available:
        pytest.skip(reason)

    _ensure_image()

    suffix = uuid.uuid4().hex[:10]
    container_name = f"mfm-smoke-{suffix}"
    volume_name = f"mfm-smoke-data-{suffix}"
    port = _free_loopback_port()
    base_url = f"http://127.0.0.1:{port}"

    fixture_dir = Path(tempfile.mkdtemp(prefix="mfm_docker_fixture_"))
    fixture_dir.chmod(0o755)
    fixture_copy = fixture_dir / "echo_stdio.py"
    shutil.copy2(ECHO_FIXTURE_SRC, fixture_copy)
    fixture_copy.chmod(0o644)

    try:
        vol_create = _run_docker(["volume", "create", volume_name], timeout=15)
        assert vol_create.returncode == 0, vol_create.stderr

        run_res = _run_docker(
            [
                "run",
                "-d",
                "--name",
                container_name,
                "-p",
                f"127.0.0.1:{port}:8765",
                "-e",
                f"MFM_ADMIN_PASSWORD={DUMMY_ADMIN_PASSWORD}",
                "-e",
                "MFM_DISABLE_UPDATE_CHECK=1",
                "-v",
                f"{volume_name}:/data",
                "-v",
                f"{fixture_copy}:/fixtures/echo_stdio.py:ro",
                IMAGE_TAG,
            ],
            timeout=30,
        )
        assert run_res.returncode == 0, f"docker run failed: {run_res.stderr}"

        _poll_healthz(base_url)

        # Verify SPA root is served from the bundled ui_dist inside the container.
        spa_resp = httpx.get(f"{base_url}/", timeout=5.0)
        assert spa_resp.status_code == 200
        assert '<div id="root"' in spa_resp.text

        # Seed echo upstream + machine + agent + token + allow rules via Admin REST API.
        with httpx.Client(base_url=base_url, timeout=15.0) as admin:
            login_res = admin.post(
                "/api/v1/auth/login",
                json={"password": DUMMY_ADMIN_PASSWORD},
            )
            assert login_res.status_code == 200, login_res.text

            srv_res = admin.post(
                "/api/v1/servers",
                json={
                    "slug": "echo",
                    "display_name": "Echo Fixture",
                    "transport": "stdio",
                    "enabled": True,
                    "command": "python3",
                    "args": ["/fixtures/echo_stdio.py"],
                    "session_mode": "shared_pool",
                    "startup_mode": "eager",
                },
            )
            assert srv_res.status_code == 201, srv_res.text
            server_id = srv_res.json()["id"]

            machine_res = admin.post(
                "/api/v1/machines",
                json={"slug": "docker-smoke-host", "display_name": "Docker Smoke Host"},
            )
            assert machine_res.status_code == 201, machine_res.text
            machine_id = machine_res.json()["id"]

            agent_res = admin.post(
                f"/api/v1/machines/{machine_id}/agents",
                json={
                    "slug": "smoke-agent",
                    "display_name": "Smoke Agent",
                    "discovery_mode": "direct",
                },
            )
            assert agent_res.status_code == 201, agent_res.text
            agent_id = agent_res.json()["id"]

            tok_res = admin.post(
                f"/api/v1/agents/{agent_id}/tokens",
                json={"label": "docker-smoke", "ttl_days": 1},
            )
            assert tok_res.status_code == 201, tok_res.text
            client_token = tok_res.json()["token"]
            assert client_token.startswith("mfm_")

            for scope_type, scope_id in (("machine", machine_id), ("agent", agent_id)):
                rule_res = admin.put(
                    f"/api/v1/rules/{scope_type}/{scope_id}",
                    json={
                        "server_id": server_id,
                        "rules": [
                            {
                                "server_id": server_id,
                                "capability_type": "tool",
                                "target_pattern": "*",
                                "effect": "allow",
                            }
                        ],
                    },
                )
                assert rule_res.status_code == 200, rule_res.text

        # Live MCP Streamable HTTP tools/list + tools/call through the containerized gateway.
        asyncio.run(_verify_live_mcp_call(base_url, client_token))

        # Verify dummy admin password never appears in container logs.
        logs_res = _run_docker(["logs", container_name], timeout=15)
        assert logs_res.returncode == 0
        combined_logs = f"{logs_res.stdout}\n{logs_res.stderr}"
        assert DUMMY_ADMIN_PASSWORD not in combined_logs
    finally:
        _run_docker(["rm", "-f", container_name], timeout=30)
        _run_docker(["volume", "rm", "-f", volume_name], timeout=30)
        shutil.rmtree(fixture_dir, ignore_errors=True)

    # Confirm zero orphan container or volume remains.
    ps_check = _run_docker(["ps", "-a", "-q", "--filter", f"name={container_name}"], timeout=10)
    assert ps_check.stdout.strip() == "", f"Orphan container remained: {ps_check.stdout}"
    vol_check = _run_docker(["volume", "ls", "-q", "--filter", f"name={volume_name}"], timeout=10)
    assert vol_check.stdout.strip() == "", f"Orphan volume remained: {vol_check.stdout}"
