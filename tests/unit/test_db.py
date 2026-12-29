"""Smoke and contract tests for `mcp_for_mcp.db` (WAL, migrations, FKs, CRUD)."""

from __future__ import annotations

import os
import stat
from pathlib import Path

import aiosqlite
import pytest

from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db import (
    AccessRuleRepository,
    AdminAuthRepository,
    AdminSessionRepository,
    AdminSessionType,
    AgentRepository,
    AppSettingsRepository,
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    CatalogRepository,
    ClientTokenRepository,
    ClientType,
    DiscoveryMode,
    MachineRepository,
    MigrationError,
    OsHint,
    RuleEffect,
    RuleScopeType,
    SecretMetadataRepository,
    ToolNameAliasRepository,
    UpstreamServerRepository,
    UpstreamTransport,
    VaultBackend,
    check_db_health,
    get_connection,
    run_migrations,
)

EXPECTED_TABLES = {
    "schema_migrations",
    "app_settings",
    "admin_auth",
    "admin_sessions",
    "upstream_servers",
    "discovered_tools",
    "discovered_resources",
    "discovered_prompts",
    "tool_name_aliases",
    "machines",
    "agents",
    "client_tokens",
    "access_rules",
    "secret_metadata",
    "audit_logs",
}


async def _fetch_scalar(conn: aiosqlite.Connection, sql: str) -> object:
    cursor = await conn.execute(sql)
    try:
        row = await cursor.fetchone()
        return row[0] if row is not None else None
    finally:
        await cursor.close()


async def test_fresh_migration_tables_wal_and_perms(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(data_dir)})

    result = await run_migrations(config=cfg)
    assert result.db_path == cfg.db_path
    assert result.applied_versions == (1,)
    assert result.backup_path is None

    if os.name == "posix":
        assert stat.S_IMODE(data_dir.stat().st_mode) == 0o700
        assert stat.S_IMODE(cfg.db_path.stat().st_mode) == 0o600

    async with get_connection(config=cfg) as conn:
        assert await check_db_health(conn) is True
        assert str(await _fetch_scalar(conn, "PRAGMA journal_mode;")).lower() == "wal"
        assert await _fetch_scalar(conn, "PRAGMA foreign_keys;") == 1
        assert await _fetch_scalar(conn, "PRAGMA busy_timeout;") == 5000

        cursor = await conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
        tables = {str(row["name"]) for row in await cursor.fetchall()}
        await cursor.close()
        assert tables == EXPECTED_TABLES

        settings = await AppSettingsRepository(conn).get()
        assert settings.id == 1
        assert settings.bind_host == "127.0.0.1"
        assert settings.bind_port == 8765

        admin_auth = await AdminAuthRepository(conn).get()
        assert admin_auth.id == 1
        assert admin_auth.password_hash is None

    # Idempotent re-run applies nothing
    second = await run_migrations(config=cfg)
    assert second.applied_versions == ()
    assert second.backup_path is None


async def test_migrator_backup_and_checksum_verification(tmp_path: Path) -> None:
    migrations_dir = tmp_path / "migrations"
    migrations_dir.mkdir()
    m1 = migrations_dir / "0001_init.sql"
    m1.write_text(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n",
        encoding="utf-8",
    )

    db_path = tmp_path / "state.db"
    res1 = await run_migrations(db_path, migrations_dir=migrations_dir)
    assert res1.applied_versions == (1,)
    assert res1.backup_path is None

    # Adding v2 on non-empty DB creates .bak before applying v2
    m2 = migrations_dir / "0002_add_col.sql"
    m2.write_text("ALTER TABLE items ADD COLUMN note TEXT;\n", encoding="utf-8")
    res2 = await run_migrations(db_path, migrations_dir=migrations_dir)
    assert res2.applied_versions == (2,)
    assert res2.backup_path is not None
    assert res2.backup_path.exists()
    assert ".pre-v2-" in res2.backup_path.name
    if os.name == "posix":
        assert stat.S_IMODE(res2.backup_path.stat().st_mode) == 0o600

    # Tampering with applied migration triggers fast failure
    m1.write_text("CREATE TABLE items (id INTEGER PRIMARY KEY);\n", encoding="utf-8")
    with pytest.raises(MigrationError, match="Checksum mismatch"):
        await run_migrations(db_path, migrations_dir=migrations_dir)


async def test_crud_roundtrips_and_fk_enforcement(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    await run_migrations(db_path)

    async with get_connection(db_path) as conn:
        servers = UpstreamServerRepository(conn)
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)
        rules = AccessRuleRepository(conn)
        catalog = CatalogRepository(conn)
        aliases = ToolNameAliasRepository(conn)
        secrets_repo = SecretMetadataRepository(conn)
        audits = AuditLogRepository(conn)
        settings_repo = AppSettingsRepository(conn)
        admin_auth_repo = AdminAuthRepository(conn)
        admin_sessions = AdminSessionRepository(conn)

        # Upstreams CRUD
        srv = await servers.create(
            slug="github",
            display_name="GitHub MCP",
            transport=UpstreamTransport.STDIO,
            command="npx",
            args_json='["-y", "@modelcontextprotocol/server-github"]',
            env_refs_json='{"GITHUB_TOKEN": "${secret:github_pat}"}',
        )
        assert (await servers.get_by_slug("github")) is not None
        updated_srv = await servers.update(srv.id, enabled=False, request_timeout_s=90)
        assert updated_srv is not None
        assert updated_srv.enabled is False
        assert updated_srv.request_timeout_s == 90
        assert len(await servers.list_all(enabled_only=True)) == 0
        await servers.update(srv.id, enabled=True)

        # Catalog + alias round-trip
        await catalog.upsert_tools(
            srv.id,
            [
                {
                    "original_name": "list_issues",
                    "exposed_name": "github__list_issues",
                    "description": "List issues",
                }
            ],
        )
        assert (await catalog.get_tool(srv.id, "list_issues")) is not None
        alias = await aliases.upsert(
            exposed_name="github__very_long_tool_123456",
            server_id=srv.id,
            original_name="very_long_tool_name_exceeding_64",
            full_namespaced_name="github__very_long_tool_name_exceeding_64",
        )
        assert alias.server_id == srv.id

        # Machine -> Agent -> Token -> Rule round-trip
        machine = await machines.create(
            slug="laptop",
            display_name="Work Laptop",
            os_hint=OsHint.MACOS,
        )
        agent = await agents.create(
            machine_id=machine.id,
            slug="cursor",
            display_name="Cursor IDE",
            client_type=ClientType.CURSOR,
            discovery_mode=DiscoveryMode.LAZY_BM25,
        )
        assert (await agents.get_by_machine_and_slug(machine.id, "cursor")) is not None

        tok = await tokens.create(
            agent_id=agent.id,
            label="primary",
            token_prefix="mfm_abcd1234",
            token_hash="0" * 64,
        )
        assert (await tokens.get_by_prefix("mfm_abcd1234")) is not None
        assert await tokens.revoke(tok.id) is True

        m_rule = await rules.create(
            scope_type=RuleScopeType.MACHINE,
            scope_id=machine.id,
            server_id=srv.id,
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )
        a_rule = await rules.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=agent.id,
            server_id=srv.id,
            capability_type=CapabilityType.TOOL,
            target_pattern="list_issues",
            effect=RuleEffect.ALLOW,
        )
        assert m_rule.effect == RuleEffect.ALLOW
        assert len(await rules.list_for_scope(RuleScopeType.AGENT, agent.id)) == 1

        # Secret metadata (metadata only)
        meta = await secrets_repo.upsert(
            name="github_pat",
            backend=VaultBackend.ENCRYPTED_FILE,
            description="GitHub PAT",
        )
        assert meta.backend == VaultBackend.ENCRYPTED_FILE

        # Audit log append & query
        entry = await audits.append(
            machine_id=machine.id,
            agent_id=agent.id,
            mcp_method="tools/call",
            server_slug="github",
            tool_name="list_issues",
            status=AuditStatus.OK,
            duration_ms=42,
            redacted_args='{"token": "***REDACTED***"}',
        )
        assert entry.id >= 1
        assert len(await audits.list_recent(agent_id=agent.id)) == 1

        # Settings & Admin auth/sessions
        updated_settings = await settings_repo.update(setup_completed=True, bind_port=8888)
        assert updated_settings.setup_completed is True
        assert updated_settings.bind_port == 8888

        auth = await admin_auth_repo.set_password_hash("$argon2id$v=19$m=65536,t=3,p=4$test")
        assert auth.password_hash is not None
        sess = await admin_sessions.create(
            session_type=AdminSessionType.PAT,
            label="cli",
            token_prefix="mfm_adm_12345678",
            token_hash="1" * 64,
        )
        assert len(await admin_sessions.list_active(session_type=AdminSessionType.PAT)) == 1
        assert await admin_sessions.revoke(sess.id) is True

        # FK enforcement: nonexistent machine_id must fail
        with pytest.raises(aiosqlite.IntegrityError):
            await agents.create(
                machine_id="00000000-0000-7000-8000-000000000000",
                slug="orphan",
                display_name="Orphan",
            )

        # Cascade + BEFORE DELETE trigger cleanup when deleting machine
        assert await machines.delete(machine.id) is True
        assert await agents.get_by_id(agent.id) is None
        assert await tokens.get_by_id(tok.id) is None
        assert await rules.get_by_id(m_rule.id) is None
        assert await rules.get_by_id(a_rule.id) is None


async def test_migrator_error_cases_and_rollback(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"

    # Missing migrations dir
    with pytest.raises(MigrationError, match="does not exist"):
        await run_migrations(db_path, migrations_dir=tmp_path / "missing")

    # Empty migrations dir (no SQL files)
    empty_dir = tmp_path / "empty_migs"
    empty_dir.mkdir()
    (empty_dir / "README.txt").write_text("ignored", encoding="utf-8")
    res_empty = await run_migrations(db_path, migrations_dir=empty_dir)
    assert res_empty.applied_versions == ()

    # Invalid filename
    bad_name_dir = tmp_path / "bad_name"
    bad_name_dir.mkdir()
    (bad_name_dir / "not_numbered.sql").write_text("SELECT 1;", encoding="utf-8")
    with pytest.raises(MigrationError, match="Invalid migration filename"):
        await run_migrations(db_path, migrations_dir=bad_name_dir)

    # Duplicate version
    dup_dir = tmp_path / "dup_ver"
    dup_dir.mkdir()
    (dup_dir / "0001_first.sql").write_text("SELECT 1;", encoding="utf-8")
    (dup_dir / "0001_second.sql").write_text("SELECT 2;", encoding="utf-8")
    with pytest.raises(MigrationError, match="Duplicate migration version"):
        await run_migrations(db_path, migrations_dir=dup_dir)

    # Incomplete trailing SQL statement
    inc_dir = tmp_path / "incomplete"
    inc_dir.mkdir()
    (inc_dir / "0001_init.sql").write_text(
        "CREATE TABLE t (id INT);\nSELECT * FROM", encoding="utf-8"
    )
    with pytest.raises(MigrationError, match="Incomplete trailing SQL"):
        await run_migrations(tmp_path / "inc.db", migrations_dir=inc_dir)

    # Rollback on SQL error during migration
    fail_dir = tmp_path / "fail_sql"
    fail_dir.mkdir()
    (fail_dir / "0001_ok.sql").write_text(
        "CREATE TABLE ok_tbl (id INTEGER PRIMARY KEY);\n", encoding="utf-8"
    )
    fail_db = tmp_path / "fail.db"
    await run_migrations(fail_db, migrations_dir=fail_dir)

    (fail_dir / "0002_bad.sql").write_text(
        "CREATE TABLE partial_tbl (id INTEGER PRIMARY KEY);\n"
        "INSERT INTO nonexistent_table VALUES (1);\n",
        encoding="utf-8",
    )
    with pytest.raises(MigrationError, match="Failed applying migration v2"):
        await run_migrations(fail_db, migrations_dir=fail_dir)

    # Verify rollback: partial_tbl must NOT exist
    async with get_connection(fail_db) as conn:
        row = await _fetch_scalar(
            conn, "SELECT name FROM sqlite_master WHERE type='table' AND name='partial_tbl'"
        )
        assert row is None

    # Applied migration missing from disk triggers MigrationError
    (fail_dir / "0001_ok.sql").unlink()
    (fail_dir / "0002_bad.sql").unlink()
    with pytest.raises(MigrationError, match="missing from"):
        await run_migrations(fail_db, migrations_dir=fail_dir)


async def test_repositories_exhaustive_crud_and_pruning(tmp_path: Path) -> None:
    db_path = tmp_path / "state.db"
    await run_migrations(db_path)

    async with get_connection(db_path) as conn:
        servers = UpstreamServerRepository(conn)
        catalog = CatalogRepository(conn)
        aliases = ToolNameAliasRepository(conn)
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)
        rules = AccessRuleRepository(conn)
        secrets_repo = SecretMetadataRepository(conn)
        audits = AuditLogRepository(conn)

        srv = await servers.create(
            slug="fs-local",
            display_name="Local FS",
            transport=UpstreamTransport.STDIO,
            command="npx",
        )
        # Empty update returns current record; unknown id returns None; slug update works
        same_srv = await servers.update(srv.id)
        assert same_srv is not None and same_srv.id == srv.id
        assert await servers.update("nonexistent-id", display_name="X") is None
        renamed_srv = await servers.update(srv.id, slug="fs-main")
        assert renamed_srv is not None and renamed_srv.slug == "fs-main"

        # Catalog tools/resources/prompts replace, list, delete
        tools_list = await catalog.replace_tools_for_server(
            srv.id,
            [
                {"original_name": "read_file", "exposed_name": "fs-main__read_file"},
                {"original_name": "write_file", "exposed_name": "fs-main__write_file"},
            ],
        )
        assert len(tools_list) == 2
        assert len(await catalog.list_tools()) == 2
        assert len(await catalog.list_tools(server_id=srv.id)) == 2
        assert await catalog.delete_tools_for_server(srv.id) == 2

        res_list = await catalog.replace_resources_for_server(
            srv.id,
            [
                {
                    "original_uri": "file:///tmp/a.txt",
                    "exposed_uri": "file://fs-main/tmp/a.txt",
                    "name": "a.txt",
                }
            ],
        )
        assert len(res_list) == 1
        assert len(await catalog.list_resources()) == 1
        assert len(await catalog.list_resources(server_id=srv.id)) == 1
        assert await catalog.delete_resources_for_server(srv.id) == 1

        prompt_list = await catalog.replace_prompts_for_server(
            srv.id,
            [{"original_name": "summarize", "exposed_name": "fs-main__summarize"}],
        )
        assert len(prompt_list) == 1
        assert len(await catalog.list_prompts()) == 1
        assert len(await catalog.list_prompts(server_id=srv.id)) == 1
        assert await catalog.delete_prompts_for_server(srv.id) == 1

        # Aliases
        await aliases.upsert(
            exposed_name="fs-main__long_123456",
            server_id=srv.id,
            original_name="very_long_tool_name",
            full_namespaced_name="fs-main__very_long_tool_name",
        )
        assert (await aliases.get_by_server_and_original(srv.id, "very_long_tool_name")) is not None
        assert len(await aliases.list_for_server(srv.id)) == 1
        assert await aliases.delete_for_server(srv.id) == 1

        # Machines & Agents full methods
        mach = await machines.create(slug="desk", display_name="Desktop")
        assert (await machines.get_by_slug("desk")) is not None
        assert len(await machines.list_all()) == 1
        assert (await machines.update(mach.id)) is not None
        assert (await machines.update("missing-id", display_name="Nope")) is None
        mach_renamed = await machines.update(mach.id, slug="desk-2")
        assert mach_renamed is not None and mach_renamed.slug == "desk-2"

        ag = await agents.create(machine_id=mach.id, slug="claude", display_name="Claude")
        assert len(await agents.list_by_machine(mach.id)) == 1
        assert len(await agents.list_all()) == 1
        assert (await agents.update(ag.id)) is not None
        assert (await agents.update("missing-id", display_name="Nope")) is None
        ag_renamed = await agents.update(ag.id, slug="claude-2")
        assert ag_renamed is not None and ag_renamed.slug == "claude-2"

        # Tokens list & touch & delete
        tok = await tokens.create(
            agent_id=ag.id,
            token_prefix="mfm_12345678",
            token_hash="a" * 64,
        )
        assert len(await tokens.list_by_agent(ag.id)) == 1
        assert len(await tokens.list_all()) == 1
        await tokens.touch(tok.id, last_ip="192.168.1.5")
        touched = await tokens.get_by_id(tok.id)
        assert touched is not None and touched.last_ip == "192.168.1.5"
        assert await tokens.delete(tok.id) is True

        # Rules replace_for_scope_server, list_for_server, delete
        replaced = await rules.replace_for_scope_server(
            RuleScopeType.AGENT,
            ag.id,
            srv.id,
            [
                {
                    "capability_type": CapabilityType.TOOL,
                    "target_pattern": "read_file",
                    "effect": RuleEffect.ALLOW,
                },
                {
                    "capability_type": CapabilityType.TOOL,
                    "target_pattern": "write_file",
                    "effect": RuleEffect.DENY,
                },
            ],
        )
        assert len(replaced) == 2
        assert len(await rules.list_for_server(srv.id)) == 2
        assert await rules.delete(replaced[0].id) is True

        # Secret metadata list & delete
        await secrets_repo.upsert(name="openai_key", backend=VaultBackend.ENCRYPTED_FILE)
        assert len(await secrets_repo.list_all()) == 1
        assert await secrets_repo.delete("openai_key") is True
        assert await secrets_repo.delete("openai_key") is False

        # Audit logs filtering & pruning
        await audits.append(
            machine_id=mach.id,
            agent_id=ag.id,
            mcp_method="tools/call",
            server_slug="fs-main",
            tool_name="read_file",
            status=AuditStatus.OK,
            duration_ms=5,
            ts="2020-01-01T00:00:00.000Z",
        )
        await audits.append(
            machine_id=mach.id,
            agent_id=ag.id,
            mcp_method="tools/call",
            server_slug="fs-main",
            tool_name="write_file",
            status=AuditStatus.DENIED,
            duration_ms=1,
            ts="2026-12-16T10:00:00.000Z",
        )
        await audits.append(
            machine_id=mach.id,
            agent_id=ag.id,
            mcp_method="tools/call",
            server_slug="other",
            tool_name="ping",
            status=AuditStatus.OK,
            duration_ms=2,
            ts="2026-12-16T11:00:00.000Z",
        )
        filtered = await audits.list_recent(server_slug="fs-main", status=AuditStatus.DENIED)
        assert len(filtered) == 1
        assert filtered[0].tool_name == "write_file"

        # Prune old (cutoff) + cap max_rows=1
        pruned = await audits.prune(cutoff_ts="2025-01-01T00:00:00.000Z", max_rows=1)
        assert pruned == 2
        remaining = await audits.list_recent()
        assert len(remaining) == 1
        assert remaining[0].server_slug == "other"

        # Delete agent and server directly
        assert await agents.delete(ag.id) is True
        assert await servers.delete(srv.id) is True
        assert await servers.delete(srv.id) is False
