"""Unit and integration tests for YAML/JSON export-import & SQLite backup."""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest

from mcp_for_mcp.api.routers.backup import router as backup_router
from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.admin import AdminAuthService
from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    CapabilityType,
    ClientTokenRepository,
    ClientType,
    DiscoveryMode,
    MachineRepository,
    OsHint,
    RuleEffect,
    RuleScopeType,
    SecretMetadataRepository,
    UpstreamServerRepository,
    UpstreamTransport,
    VaultBackend,
)
from mcp_for_mcp.export_import import (
    ExportImportValidationError,
    dump_yaml,
    export_config,
    import_config,
    load_yaml,
)
from mcp_for_mcp.http.security import AuthRateLimiter
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

SECRET_GITHUB_VAL = "ghp_SuperSecretGitHubToken1234567890"
SECRET_LINEAR_VAL = "lin_api_SuperSecretLinearKey0987654321"
ADMIN_PASSWORD_VAL = "CorrectHorseBatteryStaple!99"


def _make_config(tmp_path: Path, name: str = "data") -> EnvConfig:
    data_dir = tmp_path / name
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


async def _seed_sample_state(
    conn: Any,
    vault: VaultResolver,
) -> dict[str, Any]:
    """Seed servers, machines, agents, rules, secrets, and sensitive auth/token rows."""
    vault.store.set("GITHUB_PAT", SECRET_GITHUB_VAL)
    vault.store.set("LINEAR_KEY", SECRET_LINEAR_VAL)
    vault.redactor.register(SECRET_GITHUB_VAL)
    vault.redactor.register(SECRET_LINEAR_VAL)

    sec_repo = SecretMetadataRepository(conn)
    await sec_repo.upsert(
        name="GITHUB_PAT",
        backend=VaultBackend.ENCRYPTED_FILE,
        description="GitHub personal access token",
    )
    await sec_repo.upsert(
        name="LINEAR_KEY",
        backend=VaultBackend.ENCRYPTED_FILE,
        description="Linear API key",
    )

    srv_repo = UpstreamServerRepository(conn)
    srv_gh = await srv_repo.create(
        slug="github",
        display_name="GitHub MCP",
        transport=UpstreamTransport.STDIO,
        command="npx",
        args_json=json.dumps(["-y", "@modelcontextprotocol/server-github"]),
        env_refs_json=json.dumps({"GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_PAT}"}),
        tags_json=json.dumps(["vcs", "code"]),
    )
    srv_lin = await srv_repo.create(
        slug="linear",
        display_name="Linear MCP",
        transport=UpstreamTransport.STREAMABLE_HTTP,
        url="https://mcp.linear.app/mcp",
        headers_refs_json=json.dumps({"Authorization": "Bearer ${secret:LINEAR_KEY}"}),
        accept_encoding_identity=True,
    )

    mach_repo = MachineRepository(conn)
    mach = await mach_repo.create(
        slug="laptop",
        display_name="Dev Laptop",
        os_hint=OsHint.LINUX,
        allowed_cidrs_json=json.dumps(["192.168.1.0/24"]),
    )

    ag_repo = AgentRepository(conn)
    ag = await ag_repo.create(
        machine_id=mach.id,
        slug="cursor",
        display_name="Cursor IDE",
        client_type=ClientType.CURSOR,
        discovery_mode=DiscoveryMode.LAZY_BM25,
        pinned_tools_json=json.dumps(["github__get_issue"]),
    )

    rule_repo = AccessRuleRepository(conn)
    await rule_repo.create(
        scope_type=RuleScopeType.MACHINE,
        scope_id=mach.id,
        server_id=srv_gh.id,
        capability_type=CapabilityType.ALL,
        target_pattern="*",
        effect=RuleEffect.ALLOW,
    )
    await rule_repo.create(
        scope_type=RuleScopeType.AGENT,
        scope_id=ag.id,
        server_id=srv_lin.id,
        capability_type=CapabilityType.TOOL,
        target_pattern="create_issue",
        effect=RuleEffect.DENY,
    )

    # Seed sensitive auth/token rows that MUST NEVER be exported
    client_tok_raw, client_tok_prefix, client_tok_hash = generate_client_token()
    await ClientTokenRepository(conn).create(
        agent_id=ag.id,
        label="primary",
        token_prefix=client_tok_prefix,
        token_hash=client_tok_hash,
    )

    from mcp_for_mcp.db.repositories import AdminAuthRepository, AdminSessionRepository

    admin_svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))
    await admin_svc.set_password(ADMIN_PASSWORD_VAL)
    admin_auth_row = await AdminAuthRepository(conn).get()
    pat_issue = await admin_svc.issue_pat(label="cli-test")

    return {
        "client_token_raw": client_tok_raw,
        "client_token_hash": client_tok_hash,
        "admin_password_hash": admin_auth_row.password_hash,
        "admin_pat_raw": pat_issue.token,
        "admin_pat_hash": pat_issue.session.token_hash,
    }


def _assert_zero_secrets(serialized: str, sensitive: dict[str, Any]) -> None:
    forbidden_values = [
        SECRET_GITHUB_VAL,
        SECRET_LINEAR_VAL,
        ADMIN_PASSWORD_VAL,
        sensitive["client_token_raw"],
        sensitive["client_token_hash"],
        sensitive["admin_password_hash"],
        sensitive["admin_pat_raw"],
        sensitive["admin_pat_hash"],
    ]
    for val in forbidden_values:
        assert val, "Test fixture value must be non-empty"
        assert val not in serialized, f"Sensitive value leaked into export: {val[:8]}..."
    for forbidden_key in ("token_hash", "password_hash", "admin_sessions", "client_tokens"):
        assert forbidden_key not in serialized, f"Forbidden key {forbidden_key!r} found in export"


@asynccontextmanager
async def _gateway_client(
    tmp_path: Path,
) -> AsyncIterator[tuple[Any, httpx.AsyncClient, EnvConfig]]:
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
    before_len = len(app.router.routes)
    app.include_router(backup_router, prefix="/api/v1")
    new_routes = app.router.routes[before_len:]
    del app.router.routes[before_len:]
    insert_idx = next(
        i
        for i, r in enumerate(app.router.routes)
        if getattr(r, "path", None) == "/api/v1/{rest:path}"
    )
    app.router.routes[insert_idx:insert_idx] = new_routes
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://127.0.0.1:8765",
        ) as client:
            yield app, client, cfg


def test_yaml_subset_roundtrip() -> None:
    payload = {
        "schema_version": 1,
        "empty_list": [],
        "empty_dict": {},
        "bool_true": True,
        "bool_false": False,
        "null_val": None,
        "special_str": "Bearer ${secret:GITHUB_PAT}",
        "reserved_like": "true",
        "items": [
            {"slug": "github", "args": ["-y", "@scope/pkg"], "timeout": 60},
            {"slug": "linear", "tags": ["pm", "issues"]},
        ],
    }
    dumped = dump_yaml(payload)
    parsed = load_yaml(dumped)
    assert parsed == payload

    # Also verify comments and flow collections parse cleanly
    commented = """
    # Top-level comment
    schema_version: 1
    tags: ["a", "b"] # inline comment
    meta: {key: 'val''s', count: 2}
    """
    parsed_commented = load_yaml(commented)
    assert parsed_commented == {
        "schema_version": 1,
        "tags": ["a", "b"],
        "meta": {"key": "val's", "count": 2},
    }


@pytest.mark.asyncio
async def test_roundtrip_export_wipe_import_and_zero_secret_scan(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path, "src")
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    vault = _make_vault(cfg, SecretRedactor())

    try:
        sensitive = await _seed_sample_state(conn, vault)
        yaml_text = await export_config(conn, format="yaml")
        json_text = await export_config(conn, format="json")

        _assert_zero_secrets(yaml_text, sensitive)
        _assert_zero_secrets(json_text, sensitive)
        assert "${secret:GITHUB_PAT}" in yaml_text
        assert "${secret:LINEAR_KEY}" in yaml_text

        # Snapshot expected entities (excluding ids/timestamps)
        expected_doc = json.loads(json_text)
    finally:
        await conn.close()

    # Import into a fresh wiped DB
    dst_cfg = _make_config(tmp_path, "dst")
    await run_migrations(dst_cfg.db_path)
    dst_conn = await open_connection(dst_cfg.db_path)
    try:
        result = await import_config(
            dst_conn,
            content=yaml_text,
            format="yaml",
            mode="replace",
            vault_resolver=vault,
        )
        assert result.servers_added == 2
        assert result.machines_added == 1
        assert result.agents_added == 1
        assert result.rules_applied == 2
        assert result.missing_secrets == []

        reexported = json.loads(await export_config(dst_conn, format="json"))
        for key in ("schema_version", "servers", "machines", "agents", "rules", "settings"):
            assert reexported[key] == expected_doc[key]
        # secrets_required contains names & descriptions for referenced secrets
        assert {s["name"] for s in reexported["secrets_required"]} == {"GITHUB_PAT", "LINEAR_KEY"}
    finally:
        await dst_conn.close()


@pytest.mark.asyncio
async def test_atomic_rollback_on_invalid_doc(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    vault = _make_vault(cfg, SecretRedactor())

    try:
        await _seed_sample_state(conn, vault)
        before = json.loads(await export_config(conn, format="json"))

        # Valid servers/machines, but rule references a non-existent server slug
        bad_doc = {
            "schema_version": 1,
            "servers": [
                {
                    "slug": "new-srv",
                    "display_name": "New Server",
                    "transport": "stdio",
                    "command": "echo",
                }
            ],
            "machines": [],
            "agents": [],
            "rules": [
                {
                    "scope_type": "machine",
                    "machine_slug": "laptop",
                    "server_slug": "does-not-exist",
                    "capability_type": "*",
                    "target_pattern": "*",
                    "effect": "allow",
                }
            ],
        }
        with pytest.raises(ExportImportValidationError):
            await import_config(
                conn,
                content=json.dumps(bad_doc),
                format="json",
                mode="merge",
            )

        after = json.loads(await export_config(conn, format="json"))
        for key in ("servers", "machines", "agents", "rules"):
            assert after[key] == before[key]

        # Reject embedded secret/hash keys during validation
        forged_doc = {
            "schema_version": 1,
            "servers": [],
            "machines": [],
            "agents": [
                {
                    "machine_slug": "laptop",
                    "slug": "x",
                    "display_name": "X",
                    "token_hash": "abc",
                }
            ],
            "rules": [],
        }
        with pytest.raises(ExportImportValidationError, match="Forbidden"):
            await import_config(conn, content=json.dumps(forged_doc), format="json")
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_collision_policies_and_dry_run(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    vault = _make_vault(cfg, SecretRedactor())

    try:
        await _seed_sample_state(conn, vault)
        before_servers = await UpstreamServerRepository(conn).list_all()
        before_count = len(before_servers)

        colliding_doc = {
            "schema_version": 1,
            "servers": [
                {
                    "slug": "github",
                    "display_name": "Updated GitHub",
                    "transport": "stdio",
                    "command": "uvx",
                    "args": ["mcp-server-git"],
                }
            ],
            "machines": [
                {
                    "slug": "laptop",
                    "display_name": "Updated Laptop",
                    "os_hint": "macos",
                }
            ],
            "agents": [
                {
                    "machine_slug": "laptop",
                    "slug": "cursor",
                    "display_name": "Updated Cursor",
                    "client_type": "cursor",
                }
            ],
            "rules": [
                {
                    "scope_type": "agent",
                    "machine_slug": "laptop",
                    "agent_slug": "cursor",
                    "server_slug": "github",
                    "capability_type": "tool",
                    "target_pattern": "list_issues",
                    "effect": "allow",
                }
            ],
        }

        # 1. Dry-run applies nothing
        dry_res = await import_config(
            conn,
            content=json.dumps(colliding_doc),
            format="json",
            mode="merge",
            collision_policy="replace",
            dry_run=True,
        )
        assert dry_res.dry_run is True
        assert dry_res.servers_updated == 1
        assert dry_res.machines_updated == 1
        assert dry_res.agents_updated == 1
        gh_srv = await UpstreamServerRepository(conn).get_by_slug("github")
        assert gh_srv is not None and gh_srv.display_name == "GitHub MCP"

        # 2. Skip keeps existing entities untouched
        skip_res = await import_config(
            conn,
            content=json.dumps(colliding_doc),
            format="json",
            mode="merge",
            collision_policy="skip",
        )
        assert skip_res.servers_added == 0
        assert skip_res.servers_updated == 0
        gh_srv = await UpstreamServerRepository(conn).get_by_slug("github")
        assert gh_srv is not None and gh_srv.display_name == "GitHub MCP"

        # 3. Rename creates -2 slugs and maps rule references to renamed entities
        rename_res = await import_config(
            conn,
            content=json.dumps(colliding_doc),
            format="json",
            mode="merge",
            collision_policy="rename",
        )
        assert rename_res.servers_added == 1
        assert rename_res.machines_added == 1
        assert rename_res.agents_added == 1
        assert len(await UpstreamServerRepository(conn).list_all()) == before_count + 1
        assert await UpstreamServerRepository(conn).get_by_slug("github-2") is not None
        assert await MachineRepository(conn).get_by_slug("laptop-2") is not None

        # 4. Replace updates existing entities in place
        replace_res = await import_config(
            conn,
            content=json.dumps(colliding_doc),
            format="json",
            mode="merge",
            collision_policy="replace",
        )
        assert replace_res.servers_updated == 1
        gh_srv = await UpstreamServerRepository(conn).get_by_slug("github")
        assert gh_srv is not None and gh_srv.display_name == "Updated GitHub"
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_backup_api_endpoints_and_sqlite_backup(tmp_path: Path) -> None:
    async with _gateway_client(tmp_path) as (app, client, cfg):
        sensitive = await _seed_sample_state(app.state.db_conn, app.state.vault_resolver)

        # Client token MUST be rejected with 403 on /api/v1/backup/*
        resp_forbidden = await client.get(
            "/api/v1/backup/export",
            headers={"Authorization": f"Bearer {sensitive['client_token_raw']}"},
        )
        assert resp_forbidden.status_code == 403
        assert resp_forbidden.json()["error"]["code"] == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"

        # Valid Admin PAT works for export (YAML & JSON)
        pat_headers = {"Authorization": f"Bearer {sensitive['admin_pat_raw']}"}
        resp_yaml = await client.get("/api/v1/backup/export?format=yaml", headers=pat_headers)
        assert resp_yaml.status_code == 200
        assert "application/yaml" in resp_yaml.headers["content-type"]
        assert "attachment;" in resp_yaml.headers["content-disposition"]
        _assert_zero_secrets(resp_yaml.text, sensitive)

        resp_json = await client.get("/api/v1/backup/export?format=json", headers=pat_headers)
        assert resp_json.status_code == 200
        assert "application/json" in resp_json.headers["content-type"]

        # POST /backup/import dry-run + invalid rejection + live apply with PolicyEngine reload
        resp_bad = await client.post(
            "/api/v1/backup/import",
            headers=pat_headers,
            json={"format": "json", "content": '{"schema_version": 99}', "mode": "merge"},
        )
        assert resp_bad.status_code == 400
        assert resp_bad.json()["error"]["code"] == "VALIDATION_ERROR"

        import_doc = {
            "schema_version": 1,
            "servers": [
                {
                    "slug": "fetch",
                    "display_name": "Fetch MCP",
                    "transport": "streamable_http",
                    "url": "https://example.com/mcp",
                    "headers_refs": {"X-Api-Key": "${secret:MISSING_KEY}"},
                }
            ],
            "machines": [],
            "agents": [],
            "rules": [],
        }
        resp_import = await client.post(
            "/api/v1/backup/import",
            headers=pat_headers,
            json={
                "format": "yaml",
                "content": dump_yaml(import_doc),
                "mode": "merge",
                "dry_run": False,
            },
        )
        assert resp_import.status_code == 200
        body = resp_import.json()
        assert body["servers_added"] == 1
        assert body["missing_secrets"] == ["MISSING_KEY"]
        # PolicyEngine snapshot should include the newly imported server
        assert "fetch" in app.state.policy_engine.snapshot.servers_by_slug

        # GET /backup/sqlite returns a valid consistent SQLite DB matching source counts
        resp_sqlite = await client.get("/api/v1/backup/sqlite", headers=pat_headers)
        assert resp_sqlite.status_code == 200
        assert resp_sqlite.headers["content-type"] == "application/x-sqlite3"
        backup_file = tmp_path / "downloaded.db"
        backup_file.write_bytes(resp_sqlite.content)

        b_conn = sqlite3.connect(str(backup_file))
        try:
            integrity = b_conn.execute("PRAGMA integrity_check;").fetchone()[0]
            assert integrity == "ok"
            srv_count = b_conn.execute("SELECT COUNT(*) FROM upstream_servers").fetchone()[0]
            assert srv_count == 3  # github, linear, fetch
        finally:
            b_conn.close()


@pytest.mark.asyncio
async def test_cli_export_import_subprocess_smoke(tmp_path: Path) -> None:
    src_cfg = _make_config(tmp_path, "cli_src")
    await run_migrations(src_cfg.db_path)
    conn = await open_connection(src_cfg.db_path)
    vault = _make_vault(src_cfg, SecretRedactor())
    try:
        sensitive = await _seed_sample_state(conn, vault)
    finally:
        await conn.close()

    exported_yaml = tmp_path / "exported.yaml"
    src_env = {**os.environ, "MFM_DATA_DIR": str(src_cfg.data_dir)}
    res_export = subprocess.run(
        [
            sys.executable,
            "-m",
            "mcp_for_mcp.cli.main",
            "export",
            "--out",
            str(exported_yaml),
            "--format",
            "yaml",
        ],
        env=src_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_export.returncode == 0, res_export.stderr
    assert exported_yaml.exists()
    content = exported_yaml.read_text(encoding="utf-8")
    _assert_zero_secrets(content, sensitive)
    _assert_zero_secrets(res_export.stdout + res_export.stderr, sensitive)

    dst_cfg = _make_config(tmp_path, "cli_dst")
    dst_env = {**os.environ, "MFM_DATA_DIR": str(dst_cfg.data_dir)}

    res_dry = subprocess.run(
        [
            sys.executable,
            "-m",
            "mcp_for_mcp.cli.main",
            "import",
            "--in",
            str(exported_yaml),
            "--dry-run",
        ],
        env=dst_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_dry.returncode == 0, res_dry.stderr
    assert "Dry-run" in res_dry.stdout

    res_import = subprocess.run(
        [sys.executable, "-m", "mcp_for_mcp.cli.main", "import", "--in", str(exported_yaml)],
        env=dst_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_import.returncode == 0, res_import.stderr
    assert "Imported" in res_import.stdout

    dst_conn = await open_connection(dst_cfg.db_path)
    try:
        servers = await UpstreamServerRepository(dst_conn).list_all()
        assert {s.slug for s in servers} == {"github", "linear"}
    finally:
        await dst_conn.close()


@pytest.mark.asyncio
async def test_concurrent_import_config_serialized_on_shared_connection(tmp_path: Path) -> None:
    """Concurrent import_config calls on the same connection serialize cleanly."""
    cfg = _make_config(tmp_path, "concurrent")
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    try:
        docs = [
            json.dumps(
                {
                    "schema_version": 1,
                    "servers": [
                        {
                            "slug": f"srv-{i}",
                            "display_name": f"Server {i}",
                            "transport": "stdio",
                            "command": "echo",
                        }
                    ],
                    "machines": [],
                    "agents": [],
                    "rules": [],
                }
            )
            for i in range(5)
        ]
        results = await asyncio.gather(
            *(import_config(conn, content=doc, format="json", mode="merge") for doc in docs)
        )
        assert all(r.servers_added == 1 for r in results)
        servers = await UpstreamServerRepository(conn).list_all()
        assert {s.slug for s in servers} == {f"srv-{i}" for i in range(5)}
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_backup_import_refreshes_security_policy_ref(tmp_path: Path) -> None:
    """POST /api/v1/backup/import refreshes app.state.security_policy_ref."""
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from mcp_for_mcp.api.deps import SecurityPolicyRef
    from mcp_for_mcp.api.errors import register_api_exception_handlers
    from mcp_for_mcp.api.routers.backup import router as backup_router
    from mcp_for_mcp.db.repositories import AppSettingsRepository
    from mcp_for_mcp.http.security import SecurityPolicy

    cfg = _make_config(tmp_path, "sec_refresh")
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    try:
        initial_settings = await AppSettingsRepository(conn).get()
        sec_ref = SecurityPolicyRef(SecurityPolicy.from_settings(initial_settings))
        assert "10.99.0.5:8765" not in sec_ref.policy.allowed_hosts

        app = FastAPI()
        app.state.env_config = cfg
        app.state.db_conn = conn
        app.state.security_policy_ref = sec_ref
        app.include_router(backup_router, prefix="/api/v1")
        register_api_exception_handlers(app)

        import_doc = {
            "schema_version": 1,
            "servers": [],
            "machines": [],
            "agents": [],
            "rules": [],
            "settings": {
                "allowed_hosts": ["127.0.0.1:8765", "localhost:8765", "10.99.0.5:8765"],
            },
        }
        transport = ASGITransport(app=app, client=("127.0.0.1", 54321))
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as client:
            dry = await client.post(
                "/api/v1/backup/import",
                json={"format": "json", "content": json.dumps(import_doc), "dry_run": True},
            )
            assert dry.status_code == 200
            assert "10.99.0.5:8765" not in sec_ref.policy.allowed_hosts

            live = await client.post(
                "/api/v1/backup/import",
                json={"format": "json", "content": json.dumps(import_doc), "dry_run": False},
            )
            assert live.status_code == 200
            assert "10.99.0.5:8765" in sec_ref.policy.allowed_hosts
    finally:
        await conn.close()
