"""Unit and API tests for Config Importers & Secret Extractor."""

from __future__ import annotations

import json
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest

from mcp_for_mcp.api.routers.importers import (
    ImportCommitItemDTO,
    _failure_text,
    _run_preflight_test,
)
from mcp_for_mcp.api.routers.importers import router as importers_router
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.repositories import (
    SecretMetadataRepository,
    UpstreamServerRepository,
    UpstreamTransport,
)
from mcp_for_mcp.http.security import AuthRateLimiter
from mcp_for_mcp.importers.local_scan import ScanRootsConfig, default_scan_roots, scan_local_configs
from mcp_for_mcp.importers.parsers import ConfigParseError, parse_config_content
from mcp_for_mcp.importers.secret_detector import detect_and_rewrite_secrets
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

REPO_ROOT = Path(__file__).resolve().parents[2]
ECHO_STDIO_SCRIPT = REPO_ROOT / "tests" / "fixtures" / "servers" / "echo_stdio.py"

CLAUDE_CURSOR_FIXTURE = json.dumps(
    {
        "mcpServers": {
            "GitHub": {
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-github"],
                "env": {
                    "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_1234567890abcdefghijklmnopqr",
                    "EXISTING_SECRET": "${secret:already_stored}",
                    "HOST_ENV": "${env:HOME}",
                    "PLACEHOLDER_KEY": "YOUR_API_KEY",
                },
            },
            "remote-sse": {
                "url": "https://mcp.example.com/sse",
                "headers": {
                    "Authorization": "Bearer sk-ant-1234567890abcdefghijklmnop",
                    "X-Existing": "${secret:header_tok}",
                },
            },
        }
    }
)

VSCODE_FIXTURE = json.dumps(
    {
        "servers": {
            "memory-local": {
                "type": "stdio",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-memory"],
            },
            "docs-http": {
                "type": "http",
                "url": "https://docs.example.com/mcp",
            },
        }
    }
)

OPENCODE_FIXTURE = json.dumps(
    {
        "$schema": "https://opencode.ai/config.json",
        "mcp": {
            "local-echo": {
                "type": "local",
                "command": ["python3", "-m", "my_server"],
                "enabled": True,
                "environment": {
                    "SERVICE_API_KEY": "sk-proj-abcdefghijklmnopqrstuvwxyz1234",
                    "DEBUG_MODE": "true",
                },
            },
            "remote-api": {
                "type": "remote",
                "url": "https://api.example.com/mcp",
                "headers": {
                    "X-API-KEY": "supersecretvalue123",
                },
            },
        },
    }
)

CODEX_TOML_FIXTURE = """
[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
cwd = "/tmp"

[mcp_servers.filesystem.env]
FS_TOKEN = "xoxb-123456789012-123456789012-abcdefghijklmnop"
KEEP_REF = "${secret:fs_keep}"

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"

[mcp_servers.linear.http_headers]
X-Workspace-Secret = "whsec_abcdef1234567890"
"""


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
async def _gateway_with_importers(
    tmp_path: Path,
    *,
    scan_config: ScanRootsConfig | None = None,
) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    cfg = EnvConfig(
        data_dir=data_dir,
        host="127.0.0.1",
        port=8765,
        master_key_file=data_dir / "master.key",
        env_file=data_dir / ".env",
        vault_backend="encrypted_file",
    )
    redactor = SecretRedactor()
    store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    vault = VaultResolver(store, EnvLoader(cfg.env_file), redactor=redactor)
    rate_limiter = AuthRateLimiter(max_failures=5, window_seconds=60.0, block_seconds=60.0)
    app = create_gateway_app(
        config=cfg,
        vault_resolver=vault,
        redactor=redactor,
        rate_limiter=rate_limiter,
    )
    # Mount importers router before first request (wired in api/__init__.py in production).
    # Place its routes ahead of the `/api/v1/{rest:path}` 404 fallthrough guard.
    before_count = len(app.router.routes)
    app.include_router(importers_router, prefix="/api/v1")
    added_routes = app.router.routes[before_count:]
    app.router.routes[before_count:] = []
    guard_idx = next(
        (
            i
            for i, r in enumerate(app.router.routes)
            if getattr(r, "path", None) == "/api/v1/{rest:path}"
        ),
        len(app.router.routes),
    )
    app.router.routes[guard_idx:guard_idx] = added_routes
    if scan_config is not None:
        app.state.importer_scan_roots = scan_config

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client


# ---------------------------------------------------------------------------
# Unit tests: parsers & secret_detector
# ---------------------------------------------------------------------------


def test_parse_claude_cursor_and_vscode_formats() -> None:
    res = parse_config_content(CLAUDE_CURSOR_FIXTURE, format_hint="auto")
    assert res.detected_format == "mcp_servers_json"
    assert len(res.candidates) == 2

    gh = res.candidates[0]
    assert gh.slug == "github"
    assert gh.transport == UpstreamTransport.STDIO
    assert gh.command == "npx"
    assert gh.args == ["-y", "@modelcontextprotocol/server-github"]
    assert gh.env_refs["EXISTING_SECRET"] == "${secret:already_stored}"
    assert gh.env_refs["HOST_ENV"] == "${env:HOME}"

    sse = res.candidates[1]
    assert sse.slug == "remote-sse"
    assert sse.transport == UpstreamTransport.SSE
    assert sse.url == "https://mcp.example.com/sse"

    vs = parse_config_content(VSCODE_FIXTURE, format_hint="mcp_servers_json")
    assert [c.slug for c in vs.candidates] == ["memory-local", "docs-http"]
    assert vs.candidates[0].transport == UpstreamTransport.STDIO
    assert vs.candidates[1].transport == UpstreamTransport.STREAMABLE_HTTP


def test_parse_opencode_2_layout() -> None:
    config = {
        "mcp": {
            "timeout": {"startup": 5000},
            "servers": {
                "web": {"type": "remote", "url": "https://w.dev/mcp"},
                "off": {"type": "local", "command": ["off", "-v"], "disabled": True},
            },
            "old": {"type": "local", "command": ["old"]},
        }
    }
    parsed = parse_config_content(json.dumps(config), format_hint="auto")
    assert parsed.warnings == []
    assert {c.source_key: c.enabled for c in parsed.candidates} == {
        "old": True,
        "web": True,
        "off": False,
    }


def test_parse_opencode_and_codex_toml_formats() -> None:
    oc = parse_config_content(OPENCODE_FIXTURE, format_hint="auto")
    assert oc.detected_format == "opencode_json"
    assert len(oc.candidates) == 2
    assert oc.candidates[0].transport == UpstreamTransport.STDIO
    assert oc.candidates[0].command == "python3"
    assert oc.candidates[0].args == ["-m", "my_server"]
    assert oc.candidates[1].transport == UpstreamTransport.STREAMABLE_HTTP
    assert oc.candidates[1].url == "https://api.example.com/mcp"

    cx = parse_config_content(CODEX_TOML_FIXTURE, format_hint="auto")
    assert cx.detected_format == "codex_toml"
    assert len(cx.candidates) == 2

    fs = cx.candidates[0]
    assert fs.slug == "filesystem"
    assert fs.transport == UpstreamTransport.STDIO
    assert fs.cwd == "/tmp"
    assert fs.env_refs["FS_TOKEN"].startswith("xoxb-")
    assert fs.env_refs["KEEP_REF"] == "${secret:fs_keep}"

    lin = cx.candidates[1]
    assert lin.slug == "linear"
    assert lin.transport == UpstreamTransport.STREAMABLE_HTTP
    assert lin.headers_refs["Authorization"] == "Bearer ${env:LINEAR_TOKEN}"
    assert lin.headers_refs["X-Workspace-Secret"] == "whsec_abcdef1234567890"


def test_parse_rejects_invalid_content() -> None:
    for bad in ("", "not json or toml {{{", '{"foo": "bar"}', "[other_section]\nx = 1"):
        try:
            parse_config_content(bad, format_hint="auto")
            raise AssertionError(f"Expected ConfigParseError for {bad!r}")
        except ConfigParseError:
            pass


def test_secret_detector_redacts_preserves_refs_and_guards_placeholders() -> None:
    parsed = parse_config_content(CLAUDE_CURSOR_FIXTURE, format_hint="mcp_servers_json")
    used: set[str] = set()

    gh_res = detect_and_rewrite_secrets(parsed.candidates[0], used_names=used)
    assert gh_res.draft.env_refs["EXISTING_SECRET"] == "${secret:already_stored}"
    assert gh_res.draft.env_refs["HOST_ENV"] == "${env:HOME}"
    assert gh_res.draft.env_refs["PLACEHOLDER_KEY"] == "YOUR_API_KEY"
    assert gh_res.draft.env_refs["GITHUB_PERSONAL_ACCESS_TOKEN"] == (
        "${secret:github_github_personal_access_token}"
    )
    assert len(gh_res.detected) == 1
    det = gh_res.detected[0]
    assert det.secret_name == "github_github_personal_access_token"
    assert "ghp_1234567890abcdefghijklmnopqr" not in det.masked_preview
    assert "••••" in det.masked_preview

    sse_res = detect_and_rewrite_secrets(parsed.candidates[1], used_names=used)
    assert sse_res.draft.headers_refs["X-Existing"] == "${secret:header_tok}"
    assert sse_res.draft.headers_refs["Authorization"] == (
        "Bearer ${secret:remote_sse_authorization}"
    )
    assert len(sse_res.detected) == 1
    assert "sk-ant-" not in sse_res.detected[0].masked_preview


# ---------------------------------------------------------------------------
# Unit tests: local_scan (read-only + missing/unreadable)
# ---------------------------------------------------------------------------


def test_local_scan_is_strictly_read_only_and_handles_missing_dirs(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cursor_file = home / ".cursor" / "mcp.json"
    cursor_file.parent.mkdir(parents=True)
    cursor_file.write_text(CLAUDE_CURSOR_FIXTURE, encoding="utf-8")

    codex_file = home / ".codex" / "config.toml"
    codex_file.parent.mkdir(parents=True)
    codex_file.write_text(CODEX_TOML_FIXTURE, encoding="utf-8")

    # Malformed opencode file
    opencode_file = home / ".config" / "opencode" / "opencode.json"
    opencode_file.parent.mkdir(parents=True)
    opencode_file.write_text("{broken json", encoding="utf-8")

    # Snapshot mtimes & contents
    before = {
        p: (p.stat().st_mtime_ns, p.read_text(encoding="utf-8"))
        for p in (cursor_file, codex_file, opencode_file)
    }

    scan_cfg = ScanRootsConfig(home_dir=home, platform="linux")
    sources = scan_local_configs(config=scan_cfg)
    by_id = {s.source_id: s for s in sources}

    assert by_id["cursor_global"].exists is True
    assert by_id["cursor_global"].readable is True
    assert by_id["cursor_global"].server_count == 2
    assert by_id["cursor_global"].error is None

    assert by_id["codex"].exists is True
    assert by_id["codex"].readable is True
    assert by_id["codex"].server_count == 2

    assert by_id["opencode"].exists is True
    assert by_id["opencode"].readable is True
    assert by_id["opencode"].server_count == 0
    assert by_id["opencode"].error is not None

    # Missing files handled gracefully without creating directories
    assert by_id["claude_desktop"].exists is False
    assert by_id["claude_desktop"].readable is False
    assert by_id["claude_desktop"].error is None
    assert not (home / ".config" / "Claude").exists()

    # Assert zero file modifications
    for p, (mtime_ns, content) in before.items():
        assert p.stat().st_mtime_ns == mtime_ns
        assert p.read_text(encoding="utf-8") == content


# ---------------------------------------------------------------------------
# API tests: /api/v1/importers/* (auth, allowlist, collisions, commit, test)
# ---------------------------------------------------------------------------


async def test_importers_api_auth_allowlist_and_secret_redaction(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cursor_file = home / ".cursor" / "mcp.json"
    cursor_file.parent.mkdir(parents=True)
    cursor_file.write_text(CLAUDE_CURSOR_FIXTURE, encoding="utf-8")
    before_mtime = cursor_file.stat().st_mtime_ns

    scan_cfg = ScanRootsConfig(home_dir=home, platform="linux")
    async with _gateway_with_importers(tmp_path, scan_config=scan_cfg) as (app, client):
        # Client token rejected 403
        fake_client_token = "mfm_abcd1234_" + ("A" * 43)
        res_403 = await client.get(
            "/api/v1/importers/local-scan",
            headers={"Authorization": f"Bearer {fake_client_token}"},
        )
        assert res_403.status_code == 403
        assert res_403.json()["error"]["code"] == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"

        # Local scan succeeds
        scan_res = await client.get("/api/v1/importers/local-scan")
        assert scan_res.status_code == 200
        sources = {s["source_id"]: s for s in scan_res.json()["sources"]}
        assert sources["cursor_global"]["server_count"] == 2

        # Arbitrary source_path rejected 403
        secret_file = tmp_path / "etc_passwd_sim.txt"
        secret_file.write_text("root:x:0:0", encoding="utf-8")
        arb_res = await client.post(
            "/api/v1/importers/parse",
            json={"source_path": str(secret_file)},
        )
        assert arb_res.status_code == 403
        assert arb_res.json()["error"]["code"] == "FORBIDDEN"

        # Allowlisted source_id parses and NEVER echoes raw secret values
        parse_res = await client.post(
            "/api/v1/importers/parse",
            json={"source_id": "cursor_global"},
        )
        assert parse_res.status_code == 200
        raw_json_text = parse_res.text
        assert "ghp_1234567890abcdefghijklmnopqr" not in raw_json_text
        assert "sk-ant-1234567890abcdefghijklmnop" not in raw_json_text

        body = parse_res.json()
        assert body["detected_format"] == "mcp_servers_json"
        assert len(body["candidates"]) == 2
        assert cursor_file.stat().st_mtime_ns == before_mtime


async def test_importers_commit_collisions_vault_promotion_and_preflight(tmp_path: Path) -> None:
    home = tmp_path / "home"
    cursor_file = home / ".cursor" / "mcp.json"
    cursor_file.parent.mkdir(parents=True)
    cursor_file.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "echo-live": {
                        "command": sys.executable,
                        "args": [str(ECHO_STDIO_SCRIPT)],
                        "env": {
                            "ECHO_TOKEN": "ghp_secretvalueforvaultpromotion12345",
                        },
                    },
                    "collide-me": {
                        "command": sys.executable,
                        "args": [str(ECHO_STDIO_SCRIPT)],
                    },
                    "skip-me": {
                        "url": "https://skip.example.com/mcp",
                    },
                }
            }
        ),
        encoding="utf-8",
    )
    scan_cfg = ScanRootsConfig(home_dir=home, platform="linux")

    async with _gateway_with_importers(tmp_path, scan_config=scan_cfg) as (app, client):
        # Seed existing server to trigger collision
        repo = UpstreamServerRepository(app.state.db_conn)
        await repo.create(
            slug="collide-me",
            display_name="Existing Collide Me",
            transport=UpstreamTransport.STREAMABLE_HTTP,
            enabled=False,
            url="https://existing.example.com/mcp",
        )

        # Parse and verify collision statuses
        parse_res = await client.post(
            "/api/v1/importers/parse",
            json={"source_id": "cursor_global"},
        )
        assert parse_res.status_code == 200
        by_key = {c["source_key"]: c for c in parse_res.json()["candidates"]}
        assert by_key["echo-live"]["collision_status"] == "new"
        assert by_key["echo-live"]["default_action"] == "create"
        assert by_key["collide-me"]["collision_status"] == "collision"
        assert by_key["collide-me"]["default_action"] == "skip"
        assert by_key["collide-me"]["suggested_rename_slug"] == "collide-me-2"

        # Commit with server-side local secret promotion + rename + skip + parallel preflight test
        echo_cand = by_key["echo-live"]
        collide_cand = by_key["collide-me"]
        skip_cand = by_key["skip-me"]

        commit_res = await client.post(
            "/api/v1/importers/commit",
            json={
                "items": [
                    {
                        "action": "create",
                        "slug": echo_cand["slug"],
                        "display_name": echo_cand["display_name"],
                        "transport": echo_cand["transport"],
                        "command": echo_cand["command"],
                        "args": echo_cand["args"],
                        "env_refs": echo_cand["env_refs"],
                    },
                    {
                        "action": "rename",
                        "slug": collide_cand["suggested_rename_slug"],
                        "display_name": "Renamed Echo",
                        "transport": collide_cand["transport"],
                        "command": collide_cand["command"],
                        "args": collide_cand["args"],
                        "env_refs": {},
                    },
                    {
                        "action": "skip",
                        "slug": skip_cand["slug"],
                        "transport": skip_cand["transport"],
                        "url": skip_cand["url"],
                    },
                ],
                "promote_local_secrets": [
                    {
                        "source_id": "cursor_global",
                        "source_key": "echo-live",
                        "field": "env_refs",
                        "key": "ECHO_TOKEN",
                        "secret_name": "echo_live_echo_token",
                        "description": "Promoted from Cursor config",
                    }
                ],
                "test_before_import": True,
                "commit_on_test_failure": False,
            },
        )
        assert commit_res.status_code == 200
        commit_body = commit_res.json()
        assert commit_body["secrets_created"] == ["echo_live_echo_token"]
        assert commit_body["imported_count"] == 2
        assert commit_body["skipped_count"] == 1
        assert commit_body["failed_count"] == 0

        results_by_slug = {r["slug"]: r for r in commit_body["results"]}
        assert results_by_slug["echo-live"]["status"] == "imported"
        assert results_by_slug["echo-live"]["test_result"]["ok"] is True
        assert [s["stage"] for s in results_by_slug["echo-live"]["test_result"]["stages"]] == [
            "resolve",
            "connect",
            "initialize",
            "discover",
        ]
        assert results_by_slug["collide-me-2"]["status"] == "imported"
        assert results_by_slug["skip-me"]["status"] == "skipped"

        # Verify secret stored in Vault & metadata without ever echoing over HTTP
        assert (
            app.state.vault_resolver.store.get("echo_live_echo_token")
            == "ghp_secretvalueforvaultpromotion12345"
        )
        meta = await SecretMetadataRepository(app.state.db_conn).get("echo_live_echo_token")
        assert meta is not None
        assert "ghp_secretvalueforvaultpromotion12345" not in commit_res.text

    # After gateway lifespan exit, zero orphan echo_stdio.py subprocesses remain
    assert _find_echo_stdio_pids(os.getpid()) == []


# Make sure default_scan_roots works across platforms without error
def test_default_scan_roots_cross_platform(tmp_path: Path) -> None:
    for plat in ("linux", "darwin", "win32"):
        roots = default_scan_roots(ScanRootsConfig(home_dir=tmp_path, platform=plat))
        ids = {r.source_id for r in roots}
        expected = {
            "claude_desktop",
            "cursor_global",
            "vscode_user",
            "windsurf",
            "codex",
            "opencode",
        }
        assert expected <= ids


async def test_importers_parse_oversized_payload_returns_413(tmp_path: Path) -> None:
    """POST /api/v1/importers/parse rejects oversized inline & file payloads with 413."""
    from mcp_for_mcp.api.routers import importers as importers_router_mod

    home = tmp_path / "home"
    cursor_file = home / ".cursor" / "mcp.json"
    cursor_file.parent.mkdir(parents=True)
    oversized_bytes = importers_router_mod.MAX_IMPORT_CONFIG_BYTES + 128
    cursor_file.write_text(" " * oversized_bytes, encoding="utf-8")

    scan_cfg = ScanRootsConfig(home_dir=home, platform="linux")
    async with _gateway_with_importers(tmp_path, scan_config=scan_cfg) as (_app, client):
        inline_res = await client.post(
            "/api/v1/importers/parse",
            json={"format": "mcp_servers_json", "content": " " * oversized_bytes},
        )
        assert inline_res.status_code == 413
        assert inline_res.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"

        file_res = await client.post(
            "/api/v1/importers/parse",
            json={"source_id": "cursor_global"},
        )
        assert file_res.status_code == 413
        assert file_res.json()["error"]["code"] == "PAYLOAD_TOO_LARGE"


async def test_importers_commit_preflight_and_persistence_failure_rollback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Preflight or persistence failure leaves Vault and secret_metadata unchanged."""
    from mcp_for_mcp.api.routers import importers as importers_router_mod
    from mcp_for_mcp.db.repositories import VaultBackend

    async with _gateway_with_importers(tmp_path) as (app, client):
        vault = app.state.vault_resolver
        meta_repo = SecretMetadataRepository(app.state.db_conn)
        vault.store.set("existing_sec", "original-secret-val")
        await meta_repo.upsert(
            name="existing_sec",
            backend=VaultBackend(vault.active_backend.value),
            description="Original description",
        )

        # 1. Preflight failure (bogus command) with commit_on_test_failure=False
        fail_res = await client.post(
            "/api/v1/importers/commit",
            json={
                "create_secrets": [
                    {
                        "name": "new_orphan_sec",
                        "value": "orphan-val-12345",
                        "description": "Should not be persisted",
                    },
                    {
                        "name": "existing_sec",
                        "value": "overwritten-val-12345",
                        "description": "Should not overwrite",
                    },
                ],
                "items": [
                    {
                        "action": "create",
                        "slug": "bogus-preflight",
                        "display_name": "Bogus Preflight",
                        "transport": "stdio",
                        "command": "/nonexistent/binary/mcp-does-not-exist",
                        "args": [],
                        "env_refs": {"TOK": "${secret:new_orphan_sec}"},
                    }
                ],
                "test_before_import": True,
                "commit_on_test_failure": False,
            },
        )
        assert fail_res.status_code == 200
        body = fail_res.json()
        assert body["imported_count"] == 0
        assert body["failed_count"] == 1
        assert body["secrets_created"] == []
        assert vault.store.get("new_orphan_sec") is None
        assert await meta_repo.get("new_orphan_sec") is None
        assert vault.store.get("existing_sec") == "original-secret-val"
        existing_meta = await meta_repo.get("existing_sec")
        assert existing_meta is not None
        assert existing_meta.description == "Original description"

        # 2. Unexpected persistence/registry failure rolls back promoted secrets
        async def _boom(**_kwargs: Any) -> None:
            raise RuntimeError("simulated registry failure")

        monkeypatch.setattr(importers_router_mod, "_add_to_registry_isolated", _boom)
        with pytest.raises(RuntimeError, match="simulated registry failure"):
            await client.post(
                "/api/v1/importers/commit",
                json={
                    "create_secrets": [
                        {
                            "name": "rollback_sec",
                            "value": "rollback-val-12345",
                            "description": "Should be rolled back",
                        },
                        {
                            "name": "existing_sec",
                            "value": "overwritten-during-boom",
                            "description": "Overwritten description",
                        },
                    ],
                    "items": [
                        {
                            "action": "create",
                            "slug": "boom-srv",
                            "display_name": "Boom Server",
                            "transport": "stdio",
                            "command": sys.executable,
                            "args": [str(ECHO_STDIO_SCRIPT)],
                            "env_refs": {
                                "TOK": "${secret:rollback_sec}",
                                "EX": "${secret:existing_sec}",
                            },
                        }
                    ],
                    "test_before_import": False,
                },
            )
        assert vault.store.get("rollback_sec") is None
        assert await meta_repo.get("rollback_sec") is None
        assert vault.store.get("existing_sec") == "original-secret-val"
        existing_meta_after = await meta_repo.get("existing_sec")
        assert existing_meta_after is not None
        assert existing_meta_after.description == "Original description"


async def test_import_test_says_that_the_server_did_not_answer(tmp_path: Path) -> None:
    """A timeout has no text of its own, so the test must supply the reason."""
    redactor = SecretRedactor()
    result = await _run_preflight_test(
        item=ImportCommitItemDTO(
            slug="silent",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args=["-c", "import time; time.sleep(30)"],
        ),
        vault_resolver=VaultResolver(
            EncryptedFileVault(tmp_path / "secrets.enc", tmp_path / "master.key"),
            EnvLoader(tmp_path / ".env"),
            redactor=redactor,
        ),
        redactor=redactor,
        timeout_s=1,
    )
    failed = next(stage for stage in result.stages if stage.status == "failed")
    assert not result.ok
    assert failed.stage == "initialize"
    assert failed.error is not None and failed.error.startswith("No answer within 1 seconds")


def test_import_failure_text_is_never_empty() -> None:
    redactor = SecretRedactor()
    assert _failure_text(ValueError("no such page"), redactor, timeout_s=15) == "no such page"
    assert "ConnectionResetError" in _failure_text(ConnectionResetError(), redactor, timeout_s=15)
