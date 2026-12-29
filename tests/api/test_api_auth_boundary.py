"""Cross-router auth boundary, OpenAPI snapshot, and family reachability tests."""

from __future__ import annotations

import json
import shutil
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx

from mcp_for_mcp.api.export_openapi import (
    DEFAULT_OUTPUT_PATH,
    check_openapi_snapshot,
)
from mcp_for_mcp.api.export_openapi import (
    main as export_openapi_main,
)
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.http.security import AuthRateLimiter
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


@asynccontextmanager
async def _wired_gateway_client(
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


async def test_live_docs_and_openapi_disabled(tmp_path: Path) -> None:
    """Live app must serve 404 on /docs and /openapi.json."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        docs_res = await client.get("/docs")
        assert docs_res.status_code == 404
        openapi_res = await client.get("/openapi.json")
        assert openapi_res.status_code == 404


def test_openapi_snapshot_valid_and_drift_check_detects_stale(tmp_path: Path) -> None:
    """Committed docs/openapi.json is valid, covers all /api/v1 families, and catches drift."""
    assert DEFAULT_OUTPUT_PATH.exists(), f"Missing {DEFAULT_OUTPUT_PATH}"
    raw = DEFAULT_OUTPUT_PATH.read_text(encoding="utf-8")
    schema = json.loads(raw)

    assert schema["openapi"].startswith("3.1")
    assert schema["info"]["title"] == "MCP for MCP Admin API"

    paths: dict[str, Any] = schema["paths"]
    assert "/healthz" in paths
    assert "/readyz" in paths
    api_paths = [p for p in paths if p.startswith("/api/v1/")]
    assert len(api_paths) >= 48

    expected_prefixes = (
        "/api/v1/auth/",
        "/api/v1/settings",
        "/api/v1/servers",
        "/api/v1/machines",
        "/api/v1/agents",
        "/api/v1/tokens/",
        "/api/v1/rules",
        "/api/v1/secrets",
        "/api/v1/tools",
        "/api/v1/resources",
        "/api/v1/prompts",
        "/api/v1/audit",
        "/api/v1/overview",
        "/api/v1/events/sse",
        "/api/v1/importers/",
        "/api/v1/backup/",
    )
    for prefix in expected_prefixes:
        assert any(p.startswith(prefix) for p in api_paths), f"Missing family {prefix}"

    ok, msg = check_openapi_snapshot(DEFAULT_OUTPUT_PATH)
    assert ok, msg
    assert export_openapi_main(["--check"]) == 0

    stale_copy = tmp_path / "openapi.json"
    shutil.copy2(DEFAULT_OUTPUT_PATH, stale_copy)
    mutated = json.loads(stale_copy.read_text(encoding="utf-8"))
    mutated["info"]["title"] = "Stale Title"
    stale_copy.write_text(json.dumps(mutated, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    ok_stale, stale_msg = check_openapi_snapshot(stale_copy)
    assert not ok_stale
    assert "drift" in stale_msg.lower()
    assert export_openapi_main(["--check", "--output", str(stale_copy)]) == 1


async def test_client_token_forbidden_on_every_admin_family(tmp_path: Path) -> None:
    """Client mfm_* bearer tokens must return 403 CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API."""
    client_token = "mfm_deadbeef_" + ("B" * 43)
    endpoints: list[tuple[str, str, dict[str, Any] | None]] = [
        ("GET", "/api/v1/auth/status", None),
        ("GET", "/api/v1/auth/pats", None),
        ("GET", "/api/v1/settings", None),
        ("GET", "/api/v1/servers", None),
        ("POST", "/api/v1/servers/test", {"slug": "x", "transport": "stdio", "command": "echo"}),
        ("GET", "/api/v1/machines", None),
        ("GET", "/api/v1/agents", None),
        ("GET", "/api/v1/agents/agent-1/snippets", None),
        ("GET", "/api/v1/rules", None),
        ("GET", "/api/v1/rules/matrix", None),
        ("GET", "/api/v1/secrets", None),
        ("GET", "/api/v1/tools", None),
        ("POST", "/api/v1/tools/invoke", {"exposed_name": "a__b", "arguments": {}}),
        ("GET", "/api/v1/audit", None),
        ("GET", "/api/v1/overview", None),
        ("GET", "/api/v1/events/sse", None),
        ("GET", "/api/v1/importers/local-scan", None),
        ("GET", "/api/v1/backup/export", None),
    ]

    async with _wired_gateway_client(tmp_path) as (_app, client):
        for method, path, body in endpoints:
            headers = {"Authorization": f"Bearer {client_token}"}
            resp = await client.request(method, path, headers=headers, json=body)
            assert resp.status_code == 403, (
                f"{method} {path} returned {resp.status_code}: {resp.text}"
            )
            err = resp.json()["error"]
            assert err["code"] == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API", (method, path, err)


async def test_non_loopback_peer_rejected_and_pat_session_lifecycle(tmp_path: Path) -> None:
    """Unauthenticated non-loopback peer is rejected; admin PAT & session lifecycle works."""
    async with _wired_gateway_client(tmp_path, client_ip="192.168.1.50") as (_app, remote_client):
        status_res = await remote_client.get("/api/v1/auth/status")
        assert status_res.status_code == 200
        assert status_res.json()["authenticated"] is False

        settings_res = await remote_client.get("/api/v1/settings")
        assert settings_res.status_code == 403
        assert settings_res.json()["error"]["code"] == "LAN_PASSWORD_REQUIRED"

    async with _wired_gateway_client(tmp_path, client_ip="127.0.0.1") as (_app, client):
        pw_res = await client.post(
            "/api/v1/auth/password",
            json={"new_password": "correct-horse-battery-staple"},
        )
        assert pw_res.status_code == 200

        pat_res = await client.post("/api/v1/auth/pats", json={"label": "ci-pat"})
        assert pat_res.status_code == 201, pat_res.text
        pat_data = pat_res.json()
        pat_token = pat_data["token"]
        pat_id = pat_data["pat"]["id"]
        assert pat_token.startswith("mfm_adm_")

        # List sessions and PATs
        pats_list = await client.get("/api/v1/auth/pats")
        assert pats_list.status_code == 200
        assert any(p["id"] == pat_id for p in pats_list.json()["items"])

        sess_list = await client.get("/api/v1/auth/sessions")
        assert sess_list.status_code == 200
        assert len(sess_list.json()["items"]) >= 1

        # Logout clears cookie; PAT still authenticates
        logout_res = await client.post("/api/v1/auth/logout")
        assert logout_res.status_code == 200
        client.cookies.clear()

        unauth = await client.get("/api/v1/settings")
        assert unauth.status_code == 401

        pat_auth = await client.get(
            "/api/v1/settings",
            headers={"Authorization": f"Bearer {pat_token}"},
        )
        assert pat_auth.status_code == 200

        # Revoke PAT -> subsequent call 401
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


async def test_all_api_families_success_and_error_envelopes(tmp_path: Path) -> None:
    """Verify wired reachability + error envelopes across servers, importers, backup, secrets."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        # Servers templates + 404
        tpl = await client.get("/api/v1/servers/templates")
        assert tpl.status_code == 200
        assert len(tpl.json()["items"]) >= 1
        srv_404 = await client.get("/api/v1/servers/does-not-exist")
        assert srv_404.status_code == 404
        assert srv_404.json()["error"]["code"] == "NOT_FOUND"

        # Secrets invalid name error
        bad_secret = await client.put("/api/v1/secrets/123-invalid", json={"value": "abc"})
        assert bad_secret.status_code in (400, 422)
        assert "error" in bad_secret.json()

        # Importers local-scan + parse error + parse/commit collision flow
        scan = await client.get("/api/v1/importers/local-scan")
        assert scan.status_code == 200
        assert "sources" in scan.json()

        bad_parse = await client.post(
            "/api/v1/importers/parse",
            json={"format": "mcp_servers_json", "content": "{not-json"},
        )
        assert bad_parse.status_code in (400, 422)
        assert "error" in bad_parse.json()

        claude_cfg = json.dumps(
            {
                "mcpServers": {
                    "echo-imported": {
                        "command": sys.executable,
                        "args": [str(ECHO_STDIO_SCRIPT)],
                    }
                }
            }
        )
        parsed = await client.post(
            "/api/v1/importers/parse",
            json={"format": "mcp_servers_json", "content": claude_cfg},
        )
        assert parsed.status_code == 200, parsed.text
        items = parsed.json()["candidates"]
        assert len(items) == 1
        assert items[0]["collision_status"] == "new"

        commit1 = await client.post(
            "/api/v1/importers/commit",
            json={
                "test_before_import": False,
                "items": [
                    {
                        "slug": "echo-imported",
                        "display_name": "Echo Imported",
                        "transport": "stdio",
                        "command": sys.executable,
                        "args": [str(ECHO_STDIO_SCRIPT)],
                        "action": "create",
                    }
                ],
            },
        )
        assert commit1.status_code == 200, commit1.text
        assert commit1.json()["imported_count"] == 1

        # Re-parse sees collision; commit with rename creates a second server
        parsed2 = await client.post(
            "/api/v1/importers/parse",
            json={"format": "mcp_servers_json", "content": claude_cfg},
        )
        assert parsed2.status_code == 200
        assert parsed2.json()["candidates"][0]["collision_status"] != "new"

        commit2 = await client.post(
            "/api/v1/importers/commit",
            json={
                "test_before_import": False,
                "items": [
                    {
                        "slug": "echo-imported-2",
                        "display_name": "Echo Imported Copy",
                        "transport": "stdio",
                        "command": sys.executable,
                        "args": [str(ECHO_STDIO_SCRIPT)],
                        "action": "rename",
                    }
                ],
            },
        )
        assert commit2.status_code == 200, commit2.text
        assert commit2.json()["imported_count"] == 1

        # Backup YAML export + import roundtrip + invalid schema error + sqlite backup
        exp = await client.get("/api/v1/backup/export?format=yaml")
        assert exp.status_code == 200
        yaml_text = exp.text
        assert "echo-imported" in yaml_text

        imp = await client.post(
            "/api/v1/backup/import",
            json={"format": "yaml", "content": yaml_text, "mode": "merge", "dry_run": True},
        )
        assert imp.status_code == 200, imp.text
        assert imp.json()["dry_run"] is True

        bad_imp = await client.post(
            "/api/v1/backup/import",
            json={"format": "json", "content": json.dumps({"schema_version": 999})},
        )
        assert bad_imp.status_code == 400
        assert bad_imp.json()["error"]["code"] == "VALIDATION_ERROR"

        sqlite_res = await client.get("/api/v1/backup/sqlite")
        assert sqlite_res.status_code == 200
        assert sqlite_res.content.startswith(b"SQLite format 3\x00")


async def test_password_clear_rate_limited_on_bad_current_password(tmp_path: Path) -> None:
    """POST /api/v1/auth/password/clear enforces AuthRateLimiter on current_password."""
    async with _wired_gateway_client(tmp_path) as (_app, client):
        set_res = await client.post(
            "/api/v1/auth/password",
            json={"new_password": "correct-horse-battery-staple"},
        )
        assert set_res.status_code == 200

        got_429 = False
        for _ in range(10):
            res = await client.post(
                "/api/v1/auth/password/clear",
                json={"current_password": "wrong-password"},
            )
            if res.status_code == 429:
                assert res.json()["error"]["code"] == "RATE_LIMITED"
                assert "retry-after" in res.headers
                got_429 = True
                break
            assert res.status_code == 401
        assert got_429, "Expected 429 RATE_LIMITED after repeated failed password/clear attempts"
