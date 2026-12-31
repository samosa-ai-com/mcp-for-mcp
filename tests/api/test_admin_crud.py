"""Integration tests for Core Admin CRUD routers."""

from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
from collections.abc import AsyncIterator, Generator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.http.security import AuthRateLimiter
from mcp_for_mcp.vault.base import VaultBackend
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"


def _make_config(tmp_path: Path) -> EnvConfig:
    data_dir = tmp_path / "data"
    return EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )


def _make_vault(cfg: EnvConfig, redactor: SecretRedactor) -> VaultResolver:
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    return VaultResolver(store, EnvLoader(cfg.env_file), redactor=redactor)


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


def _find_echo_stdio_pids(ppid: int) -> list[int]:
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
            if int(fields[1]) != ppid:
                continue
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if "echo_stdio.py" in cmdline:
                found.append(int(entry.name))
        except OSError:
            continue
    return found


@asynccontextmanager
async def _gateway_client(
    tmp_path: Path,
    *,
    client_ip: str = "127.0.0.1",
) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    cfg = _make_config(tmp_path)
    redactor = SecretRedactor()
    vault = _make_vault(cfg, redactor)
    rate_limiter = AuthRateLimiter(max_failures=5, window_seconds=60.0, block_seconds=60.0)
    app = create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        rate_limiter=rate_limiter,
    )
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=(client_ip, 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client


async def test_auth_boundary_and_error_envelopes(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        # 1. Docs / OpenAPI disabled by default
        docs_res = await client.get("/docs")
        assert docs_res.status_code != 200
        openapi_res = await client.get("/openapi.json")
        assert openapi_res.status_code != 200

        # 2. Unknown /api/v1/* returns canonical JSON 404 NOT_FOUND (never falls through to MCP)
        nf_res = await client.get("/api/v1/does-not-exist")
        assert nf_res.status_code == 404
        assert nf_res.json()["error"]["code"] == "NOT_FOUND"
        assert "details" in nf_res.json()["error"]

        # 3. Loopback-unlocked bootstrap works when password_hash is NULL
        status_res = await client.get("/api/v1/auth/status")
        assert status_res.status_code == 200
        status_body = status_res.json()
        assert status_body["authenticated"] is True
        assert status_body["auth_mode"] == "loopback_unlocked"
        assert status_body["password_set"] is False

        # 4. Client mfm_* token is ALWAYS 403 CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API
        fake_client_token = "mfm_abcd1234_" + ("A" * 43)
        for headers in (
            {"Authorization": f"Bearer {fake_client_token}"},
            {"X-API-Key": fake_client_token},
            {"Cookie": f"mfm_session={fake_client_token}"},
        ):
            r = await client.get("/api/v1/auth/status", headers=headers)
            assert r.status_code == 403
            assert r.json()["error"]["code"] == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"

            r2 = await client.get("/api/v1/settings", headers=headers)
            assert r2.status_code == 403
            assert r2.json()["error"]["code"] == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"

        # 5. Set admin password in loopback_unlocked mode -> issues HttpOnly SameSite=Strict cookie
        pw_res = await client.post(
            "/api/v1/auth/password",
            json={"new_password": "correct-horse-battery-staple"},
        )
        assert pw_res.status_code == 200
        pw_body = pw_res.json()
        assert pw_body["password_set"] is True
        assert pw_body["session_issued"] is True
        set_cookie = pw_res.headers.get("set-cookie", "")
        assert "mfm_session=" in set_cookie
        assert "HttpOnly" in set_cookie
        assert "SameSite=strict" in set_cookie.lower() or "samesite=strict" in set_cookie.lower()

        # Clear client cookies -> unauthenticated requests now return 401
        client.cookies.clear()
        unauth_res = await client.get("/api/v1/settings")
        assert unauth_res.status_code == 401
        assert unauth_res.json()["error"]["code"] == "UNAUTHENTICATED"

        # 6. Rate limiting on login (5 failures -> 429 RATE_LIMITED)
        for i in range(4):
            bad = await client.post("/api/v1/auth/login", json={"password": f"wrong-{i}"})
            assert bad.status_code == 401
            assert bad.json()["error"]["code"] == "INVALID_CREDENTIALS"
        fifth = await client.post("/api/v1/auth/login", json={"password": "wrong-5"})
        assert fifth.status_code == 429
        assert fifth.json()["error"]["code"] == "RATE_LIMITED"
        assert "retry-after" in fifth.headers

        # Reset limiter for clean login test
        app.state.rate_limiter.reset()
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"password": "correct-horse-battery-staple", "label": "test-browser"},
        )
        assert login_res.status_code == 200
        assert login_res.json()["authenticated"] is True

        # 7. PAT creation (once-only plaintext), auth, and revocation
        pat_res = await client.post("/api/v1/auth/pats", json={"label": "ci-cli"})
        assert pat_res.status_code == 201
        pat_data = pat_res.json()
        pat_token = pat_data["token"]
        pat_id = pat_data["pat"]["id"]
        assert pat_token.startswith("mfm_adm_")

        # Use PAT without cookies
        client.cookies.clear()
        settings_via_pat = await client.get(
            "/api/v1/settings",
            headers={"Authorization": f"Bearer {pat_token}"},
        )
        assert settings_via_pat.status_code == 200

        # Revoke PAT -> immediate 401
        del_pat = await client.delete(
            f"/api/v1/auth/pats/{pat_id}",
            headers={"Authorization": f"Bearer {pat_token}"},
        )
        assert del_pat.status_code == 200
        after_revoke = await client.get(
            "/api/v1/settings",
            headers={"Authorization": f"Bearer {pat_token}"},
        )
        assert after_revoke.status_code == 401

        # 8. 422 validation envelope never echoes raw password input
        bad_pw = await client.post("/api/v1/auth/login", json={})
        assert bad_pw.status_code == 422
        assert bad_pw.json()["error"]["code"] == "UNPROCESSABLE_ENTITY"
        assert "fields" in bad_pw.json()["error"]["details"]


async def test_non_loopback_peer_rejected_without_password(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path, client_ip="203.0.113.10") as (_app, client):
        res = await client.get("/api/v1/settings")
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "LAN_PASSWORD_REQUIRED"


async def test_settings_patch_persists_and_reloads_security_policy(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (_app, client):
        # Spoofed Host rejected before patch
        blocked = await client.get("/api/v1/settings", headers={"Host": "gateway.lan:8765"})
        assert blocked.status_code == 403
        assert blocked.json()["error"]["code"] == "HOST_NOT_ALLOWED"

        # Patch allowed_hosts -> immediately accepted without restart
        patch_res = await client.patch(
            "/api/v1/settings",
            json={
                "setup_completed": True,
                "allowed_hosts": ["localhost", "127.0.0.1", "[::1]", "gateway.lan"],
            },
        )
        assert patch_res.status_code == 200
        assert patch_res.json()["setup_completed"] is True
        assert "gateway.lan" in patch_res.json()["allowed_hosts"]

        allowed = await client.get("/api/v1/settings", headers={"Host": "gateway.lan:8765"})
        assert allowed.status_code == 200


async def test_server_crud_hot_reload_and_zero_orphans(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    redactor = SecretRedactor()
    vault = _make_vault(cfg, redactor)
    app = create_gateway_app(config=cfg, vault_resolver=vault, redactor=redactor)

    with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=15.0) as client:
            # Templates endpoint
            tmpl_res = await client.get("/api/v1/servers/templates")
            assert tmpl_res.status_code == 200
            assert tmpl_res.json()["total"] >= 7

            # Create enabled echo_stdio server
            create_res = await client.post(
                "/api/v1/servers",
                json={
                    "slug": "echo",
                    "display_name": "Echo Stdio",
                    "transport": "stdio",
                    "enabled": True,
                    "command": sys.executable,
                    "args": [str(ECHO_STDIO_SCRIPT)],
                    "session_mode": "shared_pool",
                    "startup_mode": "eager",
                },
            )
            assert create_res.status_code == 201, create_res.text
            srv = create_res.json()
            srv_id = srv["id"]
            assert srv["namespace_prefix"] == "echo__"
            assert srv["runtime"]["tool_count"] >= 2

            # Create machine, agent, token, and allow echo__echo only
            m_res = await client.post(
                "/api/v1/machines",
                json={"slug": "workstation", "display_name": "Workstation"},
            )
            assert m_res.status_code == 201
            machine_id = m_res.json()["id"]

            a_res = await client.post(
                f"/api/v1/machines/{machine_id}/agents",
                json={"slug": "cursor", "display_name": "Cursor"},
            )
            assert a_res.status_code == 201
            agent_id = a_res.json()["id"]

            t_res = await client.post(f"/api/v1/agents/{agent_id}/tokens", json={"label": "main"})
            assert t_res.status_code == 201
            client_token = t_res.json()["token"]

            for scope_type, scope_id in (("machine", machine_id), ("agent", agent_id)):
                r_res = await client.put(
                    f"/api/v1/rules/{scope_type}/{scope_id}",
                    json={
                        "server_id": srv_id,
                        "rules": [
                            {
                                "server_id": srv_id,
                                "capability_type": "tool",
                                "target_pattern": "echo",
                                "effect": "allow",
                            }
                        ],
                    },
                )
                assert r_res.status_code == 200

            # Live MCP client sees echo__echo
            async def _list_mcp_tools() -> list[str]:
                transport = StreamableHttpTransport(
                    f"{base_url}/mcp",
                    headers={"Authorization": f"Bearer {client_token}"},
                )
                async with Client(transport) as mcp_client:
                    tools = await mcp_client.list_tools()
                    return [t.name for t in tools]

            tools_before = await _list_mcp_tools()
            assert "echo__echo" in tools_before
            assert "echo__add" not in tools_before

            # Disable server -> gone from gateway tools/list
            disable_res = await client.patch(
                f"/api/v1/servers/{srv_id}",
                json={"enabled": False},
            )
            assert disable_res.status_code == 200
            assert disable_res.json()["runtime"]["health_state"] == "disabled"
            tools_after_disable = await _list_mcp_tools()
            assert "echo__echo" not in tools_after_disable

            # Re-enable -> sync & stderr endpoints work
            enable_res = await client.patch(
                f"/api/v1/servers/{srv_id}",
                json={"enabled": True},
            )
            assert enable_res.status_code == 200
            sync_res = await client.post(f"/api/v1/servers/{srv_id}/sync")
            assert sync_res.status_code == 200
            assert sync_res.json()["ok"] is True

            stderr_res = await client.get(f"/api/v1/servers/{srv_id}/stderr?limit=50")
            assert stderr_res.status_code == 200
            assert stderr_res.json()["slug"] == "echo"

            # Delete server -> gone from DB and zero orphan child processes
            del_res = await client.delete(f"/api/v1/servers/{srv_id}")
            assert del_res.status_code == 200
            assert del_res.json()["deleted"] is True

            get_gone = await client.get(f"/api/v1/servers/{srv_id}")
            assert get_gone.status_code == 404

    assert _find_echo_stdio_pids(os.getpid()) == []


async def test_clients_tokens_rotation_and_rules_matrix_preview(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        # Create disabled stdio server + seed catalog tool rows for matrix/preview
        srv_res = await client.post(
            "/api/v1/servers",
            json={
                "slug": "github",
                "display_name": "GitHub",
                "transport": "stdio",
                "enabled": True,
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
            },
        )
        assert srv_res.status_code == 201
        srv_id = srv_res.json()["id"]

        # Create machine with CIDR validation
        bad_cidr = await client.post(
            "/api/v1/machines",
            json={"slug": "laptop", "display_name": "Laptop", "allowed_cidrs": ["not-a-cidr"]},
        )
        assert bad_cidr.status_code == 400
        assert bad_cidr.json()["error"]["code"] == "VALIDATION_ERROR"

        m_res = await client.post(
            "/api/v1/machines",
            json={
                "slug": "laptop",
                "display_name": "Laptop",
                "allowed_cidrs": ["127.0.0.1/32"],
            },
        )
        assert m_res.status_code == 201
        machine_id = m_res.json()["id"]

        a_res = await client.post(
            f"/api/v1/machines/{machine_id}/agents",
            json={
                "slug": "claude",
                "display_name": "Claude",
                "discovery_mode": "lazy_bm25",
                "pinned_tools": ["github__echo"],
            },
        )
        assert a_res.status_code == 201
        agent_id = a_res.json()["id"]

        # Token create-once plaintext
        tok_res = await client.post(
            f"/api/v1/agents/{agent_id}/tokens",
            json={"label": "primary", "ttl_days": 30},
        )
        assert tok_res.status_code == 201
        tok_id = tok_res.json()["token_record"]["id"]
        old_plaintext = tok_res.json()["token"]
        assert old_plaintext.startswith("mfm_")

        list_toks = await client.get(f"/api/v1/agents/{agent_id}/tokens")
        assert list_toks.status_code == 200
        assert old_plaintext not in list_toks.text
        assert "token_hash" not in list_toks.text

        # Rotate with 10-minute overlap -> both old and new authenticate
        rot_res = await client.post(
            f"/api/v1/tokens/{tok_id}/rotate",
            json={"overlap_minutes": 10},
        )
        assert rot_res.status_code == 201
        new_plaintext = rot_res.json()["token"]
        new_tok_id = rot_res.json()["new_token_record"]["id"]
        assert rot_res.json()["previous_token_valid_until"] is not None

        assert app.state.policy_engine.authenticate_token(
            old_plaintext, client_ip="127.0.0.1"
        ).authenticated
        assert app.state.policy_engine.authenticate_token(
            new_plaintext, client_ip="127.0.0.1"
        ).authenticated

        # Rotate new token with overlap_minutes=0 -> immediate revoke of previous
        rot0 = await client.post(
            f"/api/v1/tokens/{new_tok_id}/rotate",
            json={"overlap_minutes": 0},
        )
        assert rot0.status_code == 201
        newest_plaintext = rot0.json()["token"]
        assert rot0.json()["previous_token"]["status"] == "revoked"
        assert not app.state.policy_engine.authenticate_token(
            new_plaintext, client_ip="127.0.0.1"
        ).authenticated
        assert app.state.policy_engine.authenticate_token(
            newest_plaintext, client_ip="127.0.0.1"
        ).authenticated

        # Revoke newest token -> immediate 401
        newest_id = rot0.json()["new_token_record"]["id"]
        rev = await client.post(f"/api/v1/tokens/{newest_id}/revoke")
        assert rev.status_code == 200
        assert not app.state.policy_engine.authenticate_token(
            newest_plaintext, client_ip="127.0.0.1"
        ).authenticated

        # Rules batch PUT + optimistic concurrency + matrix + preview
        rules_list = await client.get("/api/v1/rules")
        assert rules_list.status_code == 200
        ver = rules_list.json()["policy_version"]

        conflict = await client.put(
            f"/api/v1/rules/machine/{machine_id}",
            json={
                "server_id": srv_id,
                "expected_policy_version": ver + 99,
                "rules": [],
            },
        )
        assert conflict.status_code == 409
        assert conflict.json()["error"]["code"] == "POLICY_VERSION_CONFLICT"

        m_put = await client.put(
            f"/api/v1/rules/machine/{machine_id}",
            json={
                "server_id": srv_id,
                "expected_policy_version": ver,
                "rules": [
                    {
                        "server_id": srv_id,
                        "capability_type": "*",
                        "target_pattern": "*",
                        "effect": "allow",
                    }
                ],
            },
        )
        assert m_put.status_code == 200

        a_put = await client.put(
            f"/api/v1/rules/agent/{agent_id}",
            json={
                "server_id": srv_id,
                "rules": [
                    {
                        "server_id": srv_id,
                        "capability_type": "tool",
                        "target_pattern": "echo",
                        "effect": "allow",
                    }
                ],
            },
        )
        assert a_put.status_code == 200

        matrix = await client.get(f"/api/v1/rules/matrix?scope_type=agent&scope_id={agent_id}")
        assert matrix.status_code == 200
        srv_entry = matrix.json()["servers"][0]
        assert srv_entry["mode"] == "custom"
        assert srv_entry["machine_ceiling_blocked"] is False

        preview = await client.post(
            "/api/v1/rules/preview",
            json={"agent_id": agent_id},
        )
        assert preview.status_code == 200
        assert preview.json()["summary"]["allowed_tools"] >= 1


async def test_secrets_write_only_and_vault_resolution(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client):
        secret_val = "ghp_super_secret_value_1234567890"
        put_res = await client.put(
            "/api/v1/secrets/github_pat",
            json={"value": secret_val, "description": "GitHub token"},
        )
        assert put_res.status_code == 201
        assert secret_val not in put_res.text

        # Overwrite returns 200
        put2 = await client.put(
            "/api/v1/secrets/github_pat",
            json={"value": secret_val, "description": "Updated"},
        )
        assert put2.status_code == 200

        # Create disabled server referencing ${secret:github_pat}
        srv_res = await client.post(
            "/api/v1/servers",
            json={
                "slug": "gh",
                "display_name": "GitHub",
                "transport": "stdio",
                "enabled": False,
                "command": sys.executable,
                "args": [str(ECHO_STDIO_SCRIPT)],
                "env_refs": {"GITHUB_TOKEN": "${secret:github_pat}"},
            },
        )
        assert srv_res.status_code == 201

        # GET /api/v1/secrets lists masked indicator + referencing server, NEVER secret value
        list_res = await client.get("/api/v1/secrets")
        assert list_res.status_code == 200
        assert secret_val not in list_res.text
        body = list_res.json()
        assert body["vault_health"]["active_backend"] == VaultBackend.ENCRYPTED_FILE.value
        assert body["total"] == 1
        assert body["items"][0]["masked_indicator"] == "••••••••"
        assert body["items"][0]["referenced_by"][0]["server_slug"] == "gh"

        # VaultResolver resolves ${secret:github_pat} for stdio env
        resolved = app.state.vault_resolver.resolve_mapping(
            {"GITHUB_TOKEN": "${secret:github_pat}"}
        )
        assert resolved == {"GITHUB_TOKEN": secret_val}

        # Bulk env import
        bulk = await client.post(
            "/api/v1/secrets/bulk-env",
            json={"dotenv_text": "OPENAI_API_KEY=sk-test-abcdef123456\n"},
        )
        assert bulk.status_code == 200
        assert "OPENAI_API_KEY" in bulk.json()["created"]
        assert "sk-test-abcdef123456" not in bulk.text

        # Delete referenced secret without force -> 409 SECRET_IN_USE
        del_blocked = await client.delete("/api/v1/secrets/github_pat")
        assert del_blocked.status_code == 409
        assert del_blocked.json()["error"]["code"] == "SECRET_IN_USE"

        # Force delete succeeds
        del_ok = await client.delete("/api/v1/secrets/github_pat?force=true")
        assert del_ok.status_code == 200
        assert del_ok.json()["deleted"] is True


async def test_stdio_settings_reach_live_pool_and_tracker(tmp_path: Path) -> None:
    def _live(app: Any, slug: str) -> tuple[int, str, str]:
        tracker = app.state.pool_health_adapter.get_tracker(slug)
        return (
            app.state.pool._servers[slug].per_server_cap,
            tracker.restart_policy,
            tracker.startup_mode,
        )

    async with _gateway_client(tmp_path) as (app, client):
        base = {
            "display_name": "Echo",
            "transport": "stdio",
            "command": sys.executable,
            "args": [str(ECHO_STDIO_SCRIPT)],
        }
        res = await client.post(
            "/api/v1/servers",
            json={
                **base,
                "slug": "tuned",
                "max_sessions": 8,
                "restart_policy": "never",
                "startup_mode": "on_demand",
            },
        )
        assert res.status_code == 201, res.text
        assert _live(app, "tuned") == (8, "never", "on_demand")
        # on_demand: nothing is spawned until the server is used.
        assert app.state.pool.stats().total_processes == 0

        tracker = app.state.pool_health_adapter.get_tracker("tuned")
        res = await client.patch(
            f"/api/v1/servers/{res.json()['id']}",
            json={"max_sessions": 1, "restart_policy": "always", "startup_mode": "eager"},
        )
        assert res.status_code == 200, res.text
        assert _live(app, "tuned") == (1, "always", "eager")
        assert app.state.pool_health_adapter.get_tracker("tuned") is tracker

        # Omitted settings match the database and YAML import defaults.
        res = await client.post(
            "/api/v1/servers", json={**base, "slug": "plain", "startup_mode": "on_demand"}
        )
        assert res.json()["max_sessions"] == 3
        assert _live(app, "plain") == (3, "on_failure", "on_demand")

        # A configuration import applies its settings to the live pool too.
        doc = {
            "schema_version": 1,
            "servers": [
                {
                    **base,
                    "slug": "imported",
                    "max_sessions": 5,
                    "restart_policy": "never",
                    "startup_mode": "on_demand",
                }
            ],
            "machines": [],
            "agents": [],
            "rules": [],
        }
        res = await client.post(
            "/api/v1/backup/import",
            json={"format": "json", "content": json.dumps(doc), "mode": "merge"},
        )
        assert res.status_code == 200, res.text
        assert _live(app, "imported") == (5, "never", "on_demand")
