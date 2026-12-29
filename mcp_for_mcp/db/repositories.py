"""Typed async CRUD repositories and canonical database models."""

from __future__ import annotations

import re
import secrets
import time
import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any

import aiosqlite
from pydantic import BaseModel, ConfigDict, Field

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
SECRET_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


def new_uuid7() -> str:
    """Generate a lowercase canonical RFC 9562 UUIDv7 string."""
    unix_ms = time.time_ns() // 1_000_000
    rand_a = secrets.randbits(12)
    rand_b = secrets.randbits(62)
    value = (
        ((unix_ms & 0xFFFFFFFFFFFF) << 80)
        | (0x7 << 76)
        | (rand_a << 64)
        | (0b10 << 62)
        | rand_b
    )
    return str(uuid.UUID(int=value))


def utc_now_iso() -> str:
    """Return current UTC timestamp in `YYYY-MM-DDTHH:MM:SS.sssZ` format."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _validate_slug(slug: str) -> str:
    if not SLUG_RE.match(slug):
        raise ValueError(
            f"Invalid slug {slug!r}; expected ^[a-z0-9][a-z0-9-]{{0,31}}$"
        )
    return slug


def _validate_secret_name(name: str) -> str:
    if not SECRET_NAME_RE.match(name):
        raise ValueError(
            f"Invalid secret name {name!r}; expected ^[A-Za-z_][A-Za-z0-9_]{{0,63}}$"
        )
    return name


# ---------------------------------------------------------------------------
# Canonical Enums
# ---------------------------------------------------------------------------


class UpstreamTransport(StrEnum):
    STDIO = "stdio"
    STREAMABLE_HTTP = "streamable_http"
    SSE = "sse"


class SessionMode(StrEnum):
    SHARED_POOL = "shared_pool"
    PER_SESSION = "per_session"


class StartupMode(StrEnum):
    EAGER = "eager"
    ON_DEMAND = "on_demand"


class RestartPolicy(StrEnum):
    ALWAYS = "always"
    ON_FAILURE = "on_failure"
    NEVER = "never"


class UpstreamHealthState(StrEnum):
    DISABLED = "disabled"
    UNKNOWN = "unknown"
    STARTING = "starting"
    HEALTHY = "healthy"
    DEGRADED = "degraded"
    RESTARTING = "restarting"
    FAILED = "failed"


class ReadinessStatus(StrEnum):
    INITIALIZING = "initializing"
    OK = "ok"
    DEGRADED = "degraded"
    UNAVAILABLE = "unavailable"


class ClientType(StrEnum):
    CLAUDE_DESKTOP = "claude_desktop"
    CURSOR = "cursor"
    CODEX = "codex"
    OPENCODE = "opencode"
    CLAUDE_CODE = "claude_code"
    VSCODE = "vscode"
    WINDSURF = "windsurf"
    CUSTOM = "custom"


class OsHint(StrEnum):
    MACOS = "macos"
    LINUX = "linux"
    WINDOWS = "windows"
    OTHER = "other"


class DiscoveryMode(StrEnum):
    DIRECT = "direct"
    LAZY_BM25 = "lazy_bm25"


class RuleScopeType(StrEnum):
    MACHINE = "machine"
    AGENT = "agent"


class CapabilityType(StrEnum):
    ALL = "*"
    TOOL = "tool"
    RESOURCE = "resource"
    PROMPT = "prompt"


class RuleEffect(StrEnum):
    ALLOW = "allow"
    DENY = "deny"


class VaultBackend(StrEnum):
    KEYCHAIN = "keychain"
    ENCRYPTED_FILE = "encrypted_file"
    ENV = "env"


class AdminSessionType(StrEnum):
    COOKIE = "cookie"
    PAT = "pat"


class AuditActorType(StrEnum):
    AGENT = "agent"
    ADMIN_PLAYGROUND = "admin_playground"
    ANONYMOUS = "anonymous"
    SYSTEM = "system"


class AuditStatus(StrEnum):
    OK = "ok"
    ERROR = "error"
    DENIED = "denied"
    TIMEOUT = "timeout"


class ThemePreference(StrEnum):
    SYSTEM = "system"
    LIGHT = "light"
    DARK = "dark"


# ---------------------------------------------------------------------------
# Typed Models (matching database column names)
# ---------------------------------------------------------------------------


class _RowModel(BaseModel):
    model_config = ConfigDict(frozen=True, from_attributes=True)

    @classmethod
    def from_row(cls, row: aiosqlite.Row) -> Any:
        return cls.model_validate(dict(row))


class AppSettings(_RowModel):
    id: int = 1
    setup_completed: bool = False
    bind_host: str = "127.0.0.1"
    bind_port: int = Field(default=8765, ge=1, le=65535)
    lan_mode_enabled: bool = False
    allowed_hosts_json: str = '["localhost","127.0.0.1","[::1]"]'
    allowed_origins_json: str = "[]"
    tls_enabled: bool = False
    tls_cert_path: str | None = None
    tls_key_path: str | None = None
    admin_session_ttl_hours: int = Field(default=168, ge=1, le=8760)
    global_max_sessions: int = Field(default=32, ge=1, le=512)
    idle_session_timeout_s: int = Field(default=900, ge=30, le=86400)
    audit_retention_days: int = Field(default=30, ge=1, le=3650)
    audit_max_rows: int = Field(default=100000, ge=1000, le=10000000)
    update_check_enabled: bool = True
    theme_preference: ThemePreference = ThemePreference.SYSTEM
    updated_at: str


class AdminAuth(_RowModel):
    id: int = 1
    password_hash: str | None = None
    password_updated_at: str | None = None
    created_at: str
    updated_at: str


class AdminSession(_RowModel):
    id: str
    session_type: AdminSessionType
    label: str
    token_prefix: str
    token_hash: str
    expires_at: str | None = None
    revoked_at: str | None = None
    last_used_at: str | None = None
    last_ip: str | None = None
    user_agent: str | None = None
    created_at: str


class UpstreamServer(_RowModel):
    id: str
    slug: str
    display_name: str
    transport: UpstreamTransport
    enabled: bool = True
    command: str | None = None
    args_json: str = "[]"
    cwd: str | None = None
    env_refs_json: str = "{}"
    url: str | None = None
    headers_refs_json: str = "{}"
    accept_encoding_identity: bool = False
    oauth_config_json: str | None = None
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    request_timeout_s: int = Field(default=60, ge=1, le=3600)
    ping_interval_s: int = Field(default=30, ge=0, le=3600)
    max_sessions: int = Field(default=3, ge=1, le=64)
    restart_policy: RestartPolicy = RestartPolicy.ON_FAILURE
    tags_json: str = "[]"
    created_at: str
    updated_at: str


class DiscoveredTool(_RowModel):
    server_id: str
    original_name: str
    exposed_name: str
    is_aliased: bool = False
    description: str | None = None
    input_schema_json: str = "{}"
    output_schema_json: str | None = None
    annotations_json: str | None = None
    last_seen_at: str


class DiscoveredResource(_RowModel):
    server_id: str
    original_uri: str
    exposed_uri: str
    is_template: bool = False
    name: str
    title: str | None = None
    description: str | None = None
    mime_type: str | None = None
    annotations_json: str | None = None
    last_seen_at: str


class DiscoveredPrompt(_RowModel):
    server_id: str
    original_name: str
    exposed_name: str
    title: str | None = None
    description: str | None = None
    arguments_json: str = "[]"
    last_seen_at: str


class ToolNameAlias(_RowModel):
    exposed_name: str
    server_id: str
    original_name: str
    full_namespaced_name: str
    created_at: str


class Machine(_RowModel):
    id: str
    slug: str
    display_name: str
    os_hint: OsHint | None = None
    allowed_cidrs_json: str | None = None
    enabled: bool = True
    last_seen_at: str | None = None
    created_at: str
    updated_at: str


class Agent(_RowModel):
    id: str
    machine_id: str
    slug: str
    display_name: str
    client_type: ClientType = ClientType.CUSTOM
    discovery_mode: DiscoveryMode = DiscoveryMode.DIRECT
    pinned_tools_json: str = "[]"
    enabled: bool = True
    last_seen_at: str | None = None
    created_at: str
    updated_at: str


class ClientToken(_RowModel):
    id: str
    agent_id: str
    label: str = "default"
    token_prefix: str
    token_hash: str
    expires_at: str | None = None
    revoked_at: str | None = None
    last_used_at: str | None = None
    last_ip: str | None = None
    created_at: str


class AccessRule(_RowModel):
    id: str
    scope_type: RuleScopeType
    scope_id: str
    server_id: str
    capability_type: CapabilityType = CapabilityType.ALL
    target_pattern: str = "*"
    effect: RuleEffect
    created_at: str


class SecretMetadata(_RowModel):
    name: str
    description: str | None = None
    backend: VaultBackend
    created_at: str
    updated_at: str


class AuditLog(_RowModel):
    id: int
    ts: str
    machine_id: str | None = None
    agent_id: str | None = None
    actor_type: AuditActorType = AuditActorType.AGENT
    token_prefix: str | None = None
    client_ip: str | None = None
    mcp_method: str
    server_slug: str | None = None
    tool_name: str | None = None
    status: AuditStatus
    duration_ms: int = Field(ge=0)
    error_code: str | None = None
    redacted_args: str | None = None


# ---------------------------------------------------------------------------
# Repository Helpers
# ---------------------------------------------------------------------------


def _serialize_db_value(value: Any) -> Any:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, StrEnum):
        return value.value
    return value


def _build_update_clause(
    fields: Mapping[str, Any],
    *,
    allowed_columns: frozenset[str],
    bool_columns: frozenset[str] = frozenset(),
) -> tuple[str, list[Any]]:
    if not fields:
        raise ValueError("No fields provided for update")
    unknown = set(fields) - allowed_columns
    if unknown:
        raise ValueError(f"Unsupported update columns: {sorted(unknown)}")
    assignments: list[str] = []
    params: list[Any] = []
    for col, val in fields.items():
        assignments.append(f"{col} = ?")
        if col in bool_columns and val is not None:
            params.append(int(bool(val)))
        else:
            params.append(_serialize_db_value(val))
    return ", ".join(assignments), params


class _BaseRepository:
    def __init__(self, conn: aiosqlite.Connection) -> None:
        self._conn = conn

    async def _fetchone(self, sql: str, params: Sequence[Any] = ()) -> aiosqlite.Row | None:
        cursor = await self._conn.execute(sql, params)
        try:
            return await cursor.fetchone()
        finally:
            await cursor.close()

    async def _fetchall(self, sql: str, params: Sequence[Any] = ()) -> list[aiosqlite.Row]:
        cursor = await self._conn.execute(sql, params)
        try:
            rows = await cursor.fetchall()
            return list(rows)
        finally:
            await cursor.close()

    async def _execute_rowcount(self, sql: str, params: Sequence[Any] = ()) -> int:
        cursor = await self._conn.execute(sql, params)
        try:
            return cursor.rowcount
        finally:
            await cursor.close()


# ---------------------------------------------------------------------------
# Concrete Repositories
# ---------------------------------------------------------------------------


class AppSettingsRepository(_BaseRepository):
    """CRUD repository for singleton `app_settings` (`id = 1`)."""

    _UPDATABLE = frozenset(
        {
            "setup_completed",
            "bind_host",
            "bind_port",
            "lan_mode_enabled",
            "allowed_hosts_json",
            "allowed_origins_json",
            "tls_enabled",
            "tls_cert_path",
            "tls_key_path",
            "admin_session_ttl_hours",
            "global_max_sessions",
            "idle_session_timeout_s",
            "audit_retention_days",
            "audit_max_rows",
            "update_check_enabled",
            "theme_preference",
        }
    )
    _BOOL_COLS = frozenset(
        {
            "setup_completed",
            "lan_mode_enabled",
            "tls_enabled",
            "update_check_enabled",
        }
    )

    async def get(self) -> AppSettings:
        row = await self._fetchone("SELECT * FROM app_settings WHERE id = 1")
        if row is None:
            raise RuntimeError("Singleton app_settings row (id=1) is missing")
        return AppSettings.from_row(row)

    async def update(self, **fields: Any) -> AppSettings:
        if not fields:
            return await self.get()
        clause, params = _build_update_clause(
            fields,
            allowed_columns=self._UPDATABLE,
            bool_columns=self._BOOL_COLS,
        )
        now = utc_now_iso()
        await self._conn.execute(
            f"UPDATE app_settings SET {clause}, updated_at = ? WHERE id = 1",
            [*params, now],
        )
        await self._conn.commit()
        return await self.get()


class AdminAuthRepository(_BaseRepository):
    """Repository for singleton `admin_auth` (`id = 1`)."""

    async def get(self) -> AdminAuth:
        row = await self._fetchone("SELECT * FROM admin_auth WHERE id = 1")
        if row is None:
            raise RuntimeError("Singleton admin_auth row (id=1) is missing")
        return AdminAuth.from_row(row)

    async def set_password_hash(self, password_hash: str | None) -> AdminAuth:
        now = utc_now_iso()
        pwd_updated_at = now if password_hash is not None else None
        await self._conn.execute(
            """
            UPDATE admin_auth
            SET password_hash = ?, password_updated_at = ?, updated_at = ?
            WHERE id = 1
            """,
            (password_hash, pwd_updated_at, now),
        )
        await self._conn.commit()
        return await self.get()


class AdminSessionRepository(_BaseRepository):
    """CRUD repository for `admin_sessions`."""

    async def create(
        self,
        *,
        session_type: AdminSessionType | str = AdminSessionType.COOKIE,
        label: str = "browser",
        token_prefix: str,
        token_hash: str,
        expires_at: str | None = None,
        last_ip: str | None = None,
        user_agent: str | None = None,
        session_id: str | None = None,
    ) -> AdminSession:
        sid = session_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO admin_sessions (
                id, session_type, label, token_prefix, token_hash,
                expires_at, revoked_at, last_used_at, last_ip, user_agent, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
            """,
            (
                sid,
                _serialize_db_value(session_type),
                label,
                token_prefix,
                token_hash,
                expires_at,
                last_ip,
                user_agent,
                now,
            ),
        )
        await self._conn.commit()
        created = await self.get_by_id(sid)
        assert created is not None
        return created

    async def get_by_id(self, session_id: str) -> AdminSession | None:
        row = await self._fetchone("SELECT * FROM admin_sessions WHERE id = ?", (session_id,))
        return AdminSession.from_row(row) if row is not None else None

    async def get_by_prefix(self, token_prefix: str) -> AdminSession | None:
        row = await self._fetchone(
            "SELECT * FROM admin_sessions WHERE token_prefix = ?", (token_prefix,)
        )
        return AdminSession.from_row(row) if row is not None else None

    async def list_active(
        self,
        *,
        session_type: AdminSessionType | str | None = None,
        now_iso: str | None = None,
    ) -> list[AdminSession]:
        now = now_iso or utc_now_iso()
        clauses = ["revoked_at IS NULL", "(expires_at IS NULL OR expires_at > ?)"]
        params: list[Any] = [now]
        if session_type is not None:
            clauses.append("session_type = ?")
            params.append(_serialize_db_value(session_type))
        where_sql = " AND ".join(clauses)
        rows = await self._fetchall(
            f"SELECT * FROM admin_sessions WHERE {where_sql} ORDER BY created_at DESC",
            params,
        )
        return [AdminSession.from_row(r) for r in rows]

    async def touch(
        self,
        session_id: str,
        *,
        last_ip: str | None = None,
        user_agent: str | None = None,
    ) -> None:
        await self._conn.execute(
            """
            UPDATE admin_sessions
            SET last_used_at = ?,
                last_ip = COALESCE(?, last_ip),
                user_agent = COALESCE(?, user_agent)
            WHERE id = ?
            """,
            (utc_now_iso(), last_ip, user_agent, session_id),
        )
        await self._conn.commit()

    async def revoke(self, session_id: str) -> bool:
        count = await self._execute_rowcount(
            "UPDATE admin_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
            (utc_now_iso(), session_id),
        )
        await self._conn.commit()
        return count > 0

    async def delete_expired(self, before_iso: str | None = None) -> int:
        cutoff = before_iso or utc_now_iso()
        count = await self._execute_rowcount(
            "DELETE FROM admin_sessions WHERE expires_at IS NOT NULL AND expires_at <= ?",
            (cutoff,),
        )
        await self._conn.commit()
        return count


class UpstreamServerRepository(_BaseRepository):
    """CRUD repository for `upstream_servers`."""

    _UPDATABLE = frozenset(
        {
            "slug",
            "display_name",
            "transport",
            "enabled",
            "command",
            "args_json",
            "cwd",
            "env_refs_json",
            "url",
            "headers_refs_json",
            "accept_encoding_identity",
            "oauth_config_json",
            "session_mode",
            "startup_mode",
            "request_timeout_s",
            "ping_interval_s",
            "max_sessions",
            "restart_policy",
            "tags_json",
        }
    )
    _BOOL_COLS = frozenset({"enabled", "accept_encoding_identity"})

    async def create(
        self,
        *,
        slug: str,
        display_name: str,
        transport: UpstreamTransport | str,
        enabled: bool = True,
        command: str | None = None,
        args_json: str = "[]",
        cwd: str | None = None,
        env_refs_json: str = "{}",
        url: str | None = None,
        headers_refs_json: str = "{}",
        accept_encoding_identity: bool = False,
        oauth_config_json: str | None = None,
        session_mode: SessionMode | str = SessionMode.SHARED_POOL,
        startup_mode: StartupMode | str = StartupMode.EAGER,
        request_timeout_s: int = 60,
        ping_interval_s: int = 30,
        max_sessions: int = 3,
        restart_policy: RestartPolicy | str = RestartPolicy.ON_FAILURE,
        tags_json: str = "[]",
        server_id: str | None = None,
    ) -> UpstreamServer:
        _validate_slug(slug)
        sid = server_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO upstream_servers (
                id, slug, display_name, transport, enabled,
                command, args_json, cwd, env_refs_json,
                url, headers_refs_json, accept_encoding_identity, oauth_config_json,
                session_mode, startup_mode, request_timeout_s, ping_interval_s,
                max_sessions, restart_policy, tags_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                sid,
                slug,
                display_name,
                _serialize_db_value(transport),
                int(enabled),
                command,
                args_json,
                cwd,
                env_refs_json,
                url,
                headers_refs_json,
                int(accept_encoding_identity),
                oauth_config_json,
                _serialize_db_value(session_mode),
                _serialize_db_value(startup_mode),
                request_timeout_s,
                ping_interval_s,
                max_sessions,
                _serialize_db_value(restart_policy),
                tags_json,
                now,
                now,
            ),
        )
        await self._conn.commit()
        created = await self.get_by_id(sid)
        assert created is not None
        return created

    async def get_by_id(self, server_id: str) -> UpstreamServer | None:
        row = await self._fetchone("SELECT * FROM upstream_servers WHERE id = ?", (server_id,))
        return UpstreamServer.from_row(row) if row is not None else None

    async def get_by_slug(self, slug: str) -> UpstreamServer | None:
        row = await self._fetchone("SELECT * FROM upstream_servers WHERE slug = ?", (slug,))
        return UpstreamServer.from_row(row) if row is not None else None

    async def list_all(self, *, enabled_only: bool = False) -> list[UpstreamServer]:
        sql = "SELECT * FROM upstream_servers"
        if enabled_only:
            sql += " WHERE enabled = 1"
        sql += " ORDER BY slug ASC"
        rows = await self._fetchall(sql)
        return [UpstreamServer.from_row(r) for r in rows]

    async def update(self, server_id: str, **fields: Any) -> UpstreamServer | None:
        if "slug" in fields and fields["slug"] is not None:
            _validate_slug(str(fields["slug"]))
        if not fields:
            return await self.get_by_id(server_id)
        clause, params = _build_update_clause(
            fields,
            allowed_columns=self._UPDATABLE,
            bool_columns=self._BOOL_COLS,
        )
        count = await self._execute_rowcount(
            f"UPDATE upstream_servers SET {clause}, updated_at = ? WHERE id = ?",
            [*params, utc_now_iso(), server_id],
        )
        await self._conn.commit()
        if count == 0:
            return None
        return await self.get_by_id(server_id)

    async def delete(self, server_id: str) -> bool:
        count = await self._execute_rowcount(
            "DELETE FROM upstream_servers WHERE id = ?", (server_id,)
        )
        await self._conn.commit()
        return count > 0


class CatalogRepository(_BaseRepository):
    """CRUD repository for `discovered_tools`, `discovered_resources`, and `discovered_prompts`."""

    async def upsert_tools(
        self,
        server_id: str,
        tools: Sequence[Mapping[str, Any]],
    ) -> None:
        now = utc_now_iso()
        for item in tools:
            await self._conn.execute(
                """
                INSERT INTO discovered_tools (
                    server_id, original_name, exposed_name, is_aliased,
                    description, input_schema_json, output_schema_json,
                    annotations_json, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(server_id, original_name) DO UPDATE SET
                    exposed_name = excluded.exposed_name,
                    is_aliased = excluded.is_aliased,
                    description = excluded.description,
                    input_schema_json = excluded.input_schema_json,
                    output_schema_json = excluded.output_schema_json,
                    annotations_json = excluded.annotations_json,
                    last_seen_at = excluded.last_seen_at
                """,
                (
                    server_id,
                    item["original_name"],
                    item["exposed_name"],
                    int(bool(item.get("is_aliased", False))),
                    item.get("description"),
                    item.get("input_schema_json", "{}"),
                    item.get("output_schema_json"),
                    item.get("annotations_json"),
                    item.get("last_seen_at") or now,
                ),
            )
        await self._conn.commit()

    async def replace_tools_for_server(
        self,
        server_id: str,
        tools: Sequence[Mapping[str, Any]],
    ) -> list[DiscoveredTool]:
        await self._conn.execute(
            "DELETE FROM discovered_tools WHERE server_id = ?", (server_id,)
        )
        await self.upsert_tools(server_id, tools)
        return await self.list_tools(server_id=server_id)

    async def get_tool(self, server_id: str, original_name: str) -> DiscoveredTool | None:
        row = await self._fetchone(
            "SELECT * FROM discovered_tools WHERE server_id = ? AND original_name = ?",
            (server_id, original_name),
        )
        return DiscoveredTool.from_row(row) if row is not None else None

    async def list_tools(self, *, server_id: str | None = None) -> list[DiscoveredTool]:
        if server_id is not None:
            rows = await self._fetchall(
                "SELECT * FROM discovered_tools WHERE server_id = ? ORDER BY exposed_name ASC",
                (server_id,),
            )
        else:
            rows = await self._fetchall(
                "SELECT * FROM discovered_tools ORDER BY exposed_name ASC"
            )
        return [DiscoveredTool.from_row(r) for r in rows]

    async def delete_tools_for_server(self, server_id: str) -> int:
        count = await self._execute_rowcount(
            "DELETE FROM discovered_tools WHERE server_id = ?", (server_id,)
        )
        await self._conn.commit()
        return count

    async def upsert_resources(
        self,
        server_id: str,
        resources: Sequence[Mapping[str, Any]],
    ) -> None:
        now = utc_now_iso()
        for item in resources:
            await self._conn.execute(
                """
                INSERT INTO discovered_resources (
                    server_id, original_uri, exposed_uri, is_template,
                    name, title, description, mime_type, annotations_json, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(server_id, original_uri, is_template) DO UPDATE SET
                    exposed_uri = excluded.exposed_uri,
                    name = excluded.name,
                    title = excluded.title,
                    description = excluded.description,
                    mime_type = excluded.mime_type,
                    annotations_json = excluded.annotations_json,
                    last_seen_at = excluded.last_seen_at
                """,
                (
                    server_id,
                    item["original_uri"],
                    item["exposed_uri"],
                    int(bool(item.get("is_template", False))),
                    item["name"],
                    item.get("title"),
                    item.get("description"),
                    item.get("mime_type"),
                    item.get("annotations_json"),
                    item.get("last_seen_at") or now,
                ),
            )
        await self._conn.commit()

    async def replace_resources_for_server(
        self,
        server_id: str,
        resources: Sequence[Mapping[str, Any]],
    ) -> list[DiscoveredResource]:
        await self._conn.execute(
            "DELETE FROM discovered_resources WHERE server_id = ?", (server_id,)
        )
        await self.upsert_resources(server_id, resources)
        return await self.list_resources(server_id=server_id)

    async def list_resources(
        self, *, server_id: str | None = None
    ) -> list[DiscoveredResource]:
        if server_id is not None:
            rows = await self._fetchall(
                "SELECT * FROM discovered_resources WHERE server_id = ? ORDER BY exposed_uri ASC",
                (server_id,),
            )
        else:
            rows = await self._fetchall(
                "SELECT * FROM discovered_resources ORDER BY exposed_uri ASC"
            )
        return [DiscoveredResource.from_row(r) for r in rows]

    async def delete_resources_for_server(self, server_id: str) -> int:
        count = await self._execute_rowcount(
            "DELETE FROM discovered_resources WHERE server_id = ?", (server_id,)
        )
        await self._conn.commit()
        return count

    async def upsert_prompts(
        self,
        server_id: str,
        prompts: Sequence[Mapping[str, Any]],
    ) -> None:
        now = utc_now_iso()
        for item in prompts:
            await self._conn.execute(
                """
                INSERT INTO discovered_prompts (
                    server_id, original_name, exposed_name, title,
                    description, arguments_json, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(server_id, original_name) DO UPDATE SET
                    exposed_name = excluded.exposed_name,
                    title = excluded.title,
                    description = excluded.description,
                    arguments_json = excluded.arguments_json,
                    last_seen_at = excluded.last_seen_at
                """,
                (
                    server_id,
                    item["original_name"],
                    item["exposed_name"],
                    item.get("title"),
                    item.get("description"),
                    item.get("arguments_json", "[]"),
                    item.get("last_seen_at") or now,
                ),
            )
        await self._conn.commit()

    async def replace_prompts_for_server(
        self,
        server_id: str,
        prompts: Sequence[Mapping[str, Any]],
    ) -> list[DiscoveredPrompt]:
        await self._conn.execute(
            "DELETE FROM discovered_prompts WHERE server_id = ?", (server_id,)
        )
        await self.upsert_prompts(server_id, prompts)
        return await self.list_prompts(server_id=server_id)

    async def list_prompts(self, *, server_id: str | None = None) -> list[DiscoveredPrompt]:
        if server_id is not None:
            rows = await self._fetchall(
                "SELECT * FROM discovered_prompts WHERE server_id = ? ORDER BY exposed_name ASC",
                (server_id,),
            )
        else:
            rows = await self._fetchall(
                "SELECT * FROM discovered_prompts ORDER BY exposed_name ASC"
            )
        return [DiscoveredPrompt.from_row(r) for r in rows]

    async def delete_prompts_for_server(self, server_id: str) -> int:
        count = await self._execute_rowcount(
            "DELETE FROM discovered_prompts WHERE server_id = ?", (server_id,)
        )
        await self._conn.commit()
        return count


class ToolNameAliasRepository(_BaseRepository):
    """CRUD repository for `tool_name_aliases`."""

    async def upsert(
        self,
        *,
        exposed_name: str,
        server_id: str,
        original_name: str,
        full_namespaced_name: str,
    ) -> ToolNameAlias:
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO tool_name_aliases (
                exposed_name, server_id, original_name, full_namespaced_name, created_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(server_id, original_name) DO UPDATE SET
                exposed_name = excluded.exposed_name,
                full_namespaced_name = excluded.full_namespaced_name
            """,
            (exposed_name, server_id, original_name, full_namespaced_name, now),
        )
        await self._conn.commit()
        alias = await self.get_by_exposed_name(exposed_name)
        assert alias is not None
        return alias

    async def get_by_exposed_name(self, exposed_name: str) -> ToolNameAlias | None:
        row = await self._fetchone(
            "SELECT * FROM tool_name_aliases WHERE exposed_name = ?", (exposed_name,)
        )
        return ToolNameAlias.from_row(row) if row is not None else None

    async def get_by_server_and_original(
        self, server_id: str, original_name: str
    ) -> ToolNameAlias | None:
        row = await self._fetchone(
            "SELECT * FROM tool_name_aliases WHERE server_id = ? AND original_name = ?",
            (server_id, original_name),
        )
        return ToolNameAlias.from_row(row) if row is not None else None

    async def list_for_server(self, server_id: str) -> list[ToolNameAlias]:
        rows = await self._fetchall(
            "SELECT * FROM tool_name_aliases WHERE server_id = ? ORDER BY exposed_name ASC",
            (server_id,),
        )
        return [ToolNameAlias.from_row(r) for r in rows]

    async def delete_for_server(self, server_id: str) -> int:
        count = await self._execute_rowcount(
            "DELETE FROM tool_name_aliases WHERE server_id = ?", (server_id,)
        )
        await self._conn.commit()
        return count


class MachineRepository(_BaseRepository):
    """CRUD repository for `machines`."""

    _UPDATABLE = frozenset(
        {"slug", "display_name", "os_hint", "allowed_cidrs_json", "enabled", "last_seen_at"}
    )
    _BOOL_COLS = frozenset({"enabled"})

    async def create(
        self,
        *,
        slug: str,
        display_name: str,
        os_hint: OsHint | str | None = None,
        allowed_cidrs_json: str | None = None,
        enabled: bool = True,
        machine_id: str | None = None,
    ) -> Machine:
        _validate_slug(slug)
        mid = machine_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO machines (
                id, slug, display_name, os_hint, allowed_cidrs_json,
                enabled, last_seen_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
            """,
            (
                mid,
                slug,
                display_name,
                _serialize_db_value(os_hint),
                allowed_cidrs_json,
                int(enabled),
                now,
                now,
            ),
        )
        await self._conn.commit()
        created = await self.get_by_id(mid)
        assert created is not None
        return created

    async def get_by_id(self, machine_id: str) -> Machine | None:
        row = await self._fetchone("SELECT * FROM machines WHERE id = ?", (machine_id,))
        return Machine.from_row(row) if row is not None else None

    async def get_by_slug(self, slug: str) -> Machine | None:
        row = await self._fetchone("SELECT * FROM machines WHERE slug = ?", (slug,))
        return Machine.from_row(row) if row is not None else None

    async def list_all(self) -> list[Machine]:
        rows = await self._fetchall("SELECT * FROM machines ORDER BY slug ASC")
        return [Machine.from_row(r) for r in rows]

    async def update(self, machine_id: str, **fields: Any) -> Machine | None:
        if "slug" in fields and fields["slug"] is not None:
            _validate_slug(str(fields["slug"]))
        if not fields:
            return await self.get_by_id(machine_id)
        clause, params = _build_update_clause(
            fields,
            allowed_columns=self._UPDATABLE,
            bool_columns=self._BOOL_COLS,
        )
        count = await self._execute_rowcount(
            f"UPDATE machines SET {clause}, updated_at = ? WHERE id = ?",
            [*params, utc_now_iso(), machine_id],
        )
        await self._conn.commit()
        if count == 0:
            return None
        return await self.get_by_id(machine_id)

    async def delete(self, machine_id: str) -> bool:
        count = await self._execute_rowcount(
            "DELETE FROM machines WHERE id = ?", (machine_id,)
        )
        await self._conn.commit()
        return count > 0


class AgentRepository(_BaseRepository):
    """CRUD repository for `agents`."""

    _UPDATABLE = frozenset(
        {
            "slug",
            "display_name",
            "client_type",
            "discovery_mode",
            "pinned_tools_json",
            "enabled",
            "last_seen_at",
        }
    )
    _BOOL_COLS = frozenset({"enabled"})

    async def create(
        self,
        *,
        machine_id: str,
        slug: str,
        display_name: str,
        client_type: ClientType | str = ClientType.CUSTOM,
        discovery_mode: DiscoveryMode | str = DiscoveryMode.DIRECT,
        pinned_tools_json: str = "[]",
        enabled: bool = True,
        agent_id: str | None = None,
    ) -> Agent:
        _validate_slug(slug)
        aid = agent_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO agents (
                id, machine_id, slug, display_name, client_type,
                discovery_mode, pinned_tools_json, enabled, last_seen_at,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
            """,
            (
                aid,
                machine_id,
                slug,
                display_name,
                _serialize_db_value(client_type),
                _serialize_db_value(discovery_mode),
                pinned_tools_json,
                int(enabled),
                now,
                now,
            ),
        )
        await self._conn.commit()
        created = await self.get_by_id(aid)
        assert created is not None
        return created

    async def get_by_id(self, agent_id: str) -> Agent | None:
        row = await self._fetchone("SELECT * FROM agents WHERE id = ?", (agent_id,))
        return Agent.from_row(row) if row is not None else None

    async def get_by_machine_and_slug(self, machine_id: str, slug: str) -> Agent | None:
        row = await self._fetchone(
            "SELECT * FROM agents WHERE machine_id = ? AND slug = ?",
            (machine_id, slug),
        )
        return Agent.from_row(row) if row is not None else None

    async def list_by_machine(self, machine_id: str) -> list[Agent]:
        rows = await self._fetchall(
            "SELECT * FROM agents WHERE machine_id = ? ORDER BY slug ASC",
            (machine_id,),
        )
        return [Agent.from_row(r) for r in rows]

    async def list_all(self) -> list[Agent]:
        rows = await self._fetchall("SELECT * FROM agents ORDER BY machine_id ASC, slug ASC")
        return [Agent.from_row(r) for r in rows]

    async def update(self, agent_id: str, **fields: Any) -> Agent | None:
        if "slug" in fields and fields["slug"] is not None:
            _validate_slug(str(fields["slug"]))
        if not fields:
            return await self.get_by_id(agent_id)
        clause, params = _build_update_clause(
            fields,
            allowed_columns=self._UPDATABLE,
            bool_columns=self._BOOL_COLS,
        )
        count = await self._execute_rowcount(
            f"UPDATE agents SET {clause}, updated_at = ? WHERE id = ?",
            [*params, utc_now_iso(), agent_id],
        )
        await self._conn.commit()
        if count == 0:
            return None
        return await self.get_by_id(agent_id)

    async def delete(self, agent_id: str) -> bool:
        count = await self._execute_rowcount("DELETE FROM agents WHERE id = ?", (agent_id,))
        await self._conn.commit()
        return count > 0


class ClientTokenRepository(_BaseRepository):
    """CRUD repository for `client_tokens`."""

    async def create(
        self,
        *,
        agent_id: str,
        token_prefix: str,
        token_hash: str,
        label: str = "default",
        expires_at: str | None = None,
        token_id: str | None = None,
    ) -> ClientToken:
        tid = token_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO client_tokens (
                id, agent_id, label, token_prefix, token_hash,
                expires_at, revoked_at, last_used_at, last_ip, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
            """,
            (tid, agent_id, label, token_prefix, token_hash, expires_at, now),
        )
        await self._conn.commit()
        created = await self.get_by_id(tid)
        assert created is not None
        return created

    async def get_by_id(self, token_id: str) -> ClientToken | None:
        row = await self._fetchone("SELECT * FROM client_tokens WHERE id = ?", (token_id,))
        return ClientToken.from_row(row) if row is not None else None

    async def get_by_prefix(self, token_prefix: str) -> ClientToken | None:
        row = await self._fetchone(
            "SELECT * FROM client_tokens WHERE token_prefix = ?", (token_prefix,)
        )
        return ClientToken.from_row(row) if row is not None else None

    async def list_by_agent(self, agent_id: str) -> list[ClientToken]:
        rows = await self._fetchall(
            "SELECT * FROM client_tokens WHERE agent_id = ? ORDER BY created_at DESC",
            (agent_id,),
        )
        return [ClientToken.from_row(r) for r in rows]

    async def list_all(self) -> list[ClientToken]:
        rows = await self._fetchall("SELECT * FROM client_tokens ORDER BY created_at DESC")
        return [ClientToken.from_row(r) for r in rows]

    async def touch(self, token_id: str, *, last_ip: str | None = None) -> None:
        await self._conn.execute(
            """
            UPDATE client_tokens
            SET last_used_at = ?, last_ip = COALESCE(?, last_ip)
            WHERE id = ?
            """,
            (utc_now_iso(), last_ip, token_id),
        )
        await self._conn.commit()

    async def set_expires_at(self, token_id: str, expires_at: str | None) -> bool:
        """Update `expires_at` for an existing client token (used during rotation overlap)."""
        count = await self._execute_rowcount(
            "UPDATE client_tokens SET expires_at = ? WHERE id = ?",
            (expires_at, token_id),
        )
        await self._conn.commit()
        return count > 0

    async def revoke(self, token_id: str) -> bool:
        count = await self._execute_rowcount(
            "UPDATE client_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
            (utc_now_iso(), token_id),
        )
        await self._conn.commit()
        return count > 0

    async def delete(self, token_id: str) -> bool:
        count = await self._execute_rowcount(
            "DELETE FROM client_tokens WHERE id = ?", (token_id,)
        )
        await self._conn.commit()
        return count > 0


class AccessRuleRepository(_BaseRepository):
    """CRUD repository for `access_rules`."""

    async def create(
        self,
        *,
        scope_type: RuleScopeType | str,
        scope_id: str,
        server_id: str,
        capability_type: CapabilityType | str = CapabilityType.ALL,
        target_pattern: str = "*",
        effect: RuleEffect | str,
        rule_id: str | None = None,
    ) -> AccessRule:
        rid = rule_id or new_uuid7()
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO access_rules (
                id, scope_type, scope_id, server_id,
                capability_type, target_pattern, effect, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rid,
                _serialize_db_value(scope_type),
                scope_id,
                server_id,
                _serialize_db_value(capability_type),
                target_pattern,
                _serialize_db_value(effect),
                now,
            ),
        )
        await self._conn.commit()
        created = await self.get_by_id(rid)
        assert created is not None
        return created

    async def get_by_id(self, rule_id: str) -> AccessRule | None:
        row = await self._fetchone("SELECT * FROM access_rules WHERE id = ?", (rule_id,))
        return AccessRule.from_row(row) if row is not None else None

    async def list_all(self) -> list[AccessRule]:
        rows = await self._fetchall(
            "SELECT * FROM access_rules ORDER BY scope_type ASC, scope_id ASC, created_at ASC"
        )
        return [AccessRule.from_row(r) for r in rows]

    async def list_for_scope(
        self,
        scope_type: RuleScopeType | str,
        scope_id: str,
        *,
        server_id: str | None = None,
    ) -> list[AccessRule]:
        params: list[Any] = [_serialize_db_value(scope_type), scope_id]
        sql = "SELECT * FROM access_rules WHERE scope_type = ? AND scope_id = ?"
        if server_id is not None:
            sql += " AND server_id = ?"
            params.append(server_id)
        sql += " ORDER BY created_at ASC"
        rows = await self._fetchall(sql, params)
        return [AccessRule.from_row(r) for r in rows]

    async def list_for_server(self, server_id: str) -> list[AccessRule]:
        rows = await self._fetchall(
            "SELECT * FROM access_rules WHERE server_id = ? ORDER BY created_at ASC",
            (server_id,),
        )
        return [AccessRule.from_row(r) for r in rows]

    async def replace_for_scope_server(
        self,
        scope_type: RuleScopeType | str,
        scope_id: str,
        server_id: str,
        rules: Sequence[Mapping[str, Any]],
    ) -> list[AccessRule]:
        scope_val = _serialize_db_value(scope_type)
        await self._conn.execute(
            "DELETE FROM access_rules WHERE scope_type = ? AND scope_id = ? AND server_id = ?",
            (scope_val, scope_id, server_id),
        )
        now = utc_now_iso()
        for item in rules:
            await self._conn.execute(
                """
                INSERT INTO access_rules (
                    id, scope_type, scope_id, server_id,
                    capability_type, target_pattern, effect, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    item.get("id") or new_uuid7(),
                    scope_val,
                    scope_id,
                    server_id,
                    _serialize_db_value(item.get("capability_type", CapabilityType.ALL)),
                    item.get("target_pattern", "*"),
                    _serialize_db_value(item["effect"]),
                    now,
                ),
            )
        await self._conn.commit()
        return await self.list_for_scope(scope_val, scope_id, server_id=server_id)

    async def delete(self, rule_id: str) -> bool:
        count = await self._execute_rowcount("DELETE FROM access_rules WHERE id = ?", (rule_id,))
        await self._conn.commit()
        return count > 0


class SecretMetadataRepository(_BaseRepository):
    """CRUD repository for `secret_metadata` (names, descriptions, backend tags ONLY)."""

    async def upsert(
        self,
        *,
        name: str,
        backend: VaultBackend | str,
        description: str | None = None,
    ) -> SecretMetadata:
        _validate_secret_name(name)
        now = utc_now_iso()
        await self._conn.execute(
            """
            INSERT INTO secret_metadata (name, description, backend, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET
                description = excluded.description,
                backend = excluded.backend,
                updated_at = excluded.updated_at
            """,
            (name, description, _serialize_db_value(backend), now, now),
        )
        await self._conn.commit()
        saved = await self.get(name)
        assert saved is not None
        return saved

    async def get(self, name: str) -> SecretMetadata | None:
        row = await self._fetchone("SELECT * FROM secret_metadata WHERE name = ?", (name,))
        return SecretMetadata.from_row(row) if row is not None else None

    async def list_all(self) -> list[SecretMetadata]:
        rows = await self._fetchall("SELECT * FROM secret_metadata ORDER BY name ASC")
        return [SecretMetadata.from_row(r) for r in rows]

    async def delete(self, name: str) -> bool:
        count = await self._execute_rowcount("DELETE FROM secret_metadata WHERE name = ?", (name,))
        await self._conn.commit()
        return count > 0


class AuditLogRepository(_BaseRepository):
    """Repository for `audit_logs` append, query, and bounded retention pruning."""

    async def append(
        self,
        *,
        mcp_method: str,
        status: AuditStatus | str,
        duration_ms: int,
        machine_id: str | None = None,
        agent_id: str | None = None,
        actor_type: AuditActorType | str = AuditActorType.AGENT,
        token_prefix: str | None = None,
        client_ip: str | None = None,
        server_slug: str | None = None,
        tool_name: str | None = None,
        error_code: str | None = None,
        redacted_args: str | None = None,
        ts: str | None = None,
    ) -> AuditLog:
        timestamp = ts or utc_now_iso()
        cursor = await self._conn.execute(
            """
            INSERT INTO audit_logs (
                ts, machine_id, agent_id, actor_type, token_prefix, client_ip,
                mcp_method, server_slug, tool_name, status, duration_ms,
                error_code, redacted_args
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                timestamp,
                machine_id,
                agent_id,
                _serialize_db_value(actor_type),
                token_prefix,
                client_ip,
                mcp_method,
                server_slug,
                tool_name,
                _serialize_db_value(status),
                duration_ms,
                error_code,
                redacted_args,
            ),
        )
        row_id = cursor.lastrowid
        await cursor.close()
        await self._conn.commit()
        row = await self._fetchone("SELECT * FROM audit_logs WHERE id = ?", (row_id,))
        assert row is not None
        return AuditLog.from_row(row)

    async def list_recent(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        agent_id: str | None = None,
        server_slug: str | None = None,
        status: AuditStatus | str | None = None,
    ) -> list[AuditLog]:
        clauses: list[str] = []
        params: list[Any] = []
        if agent_id is not None:
            clauses.append("agent_id = ?")
            params.append(agent_id)
        if server_slug is not None:
            clauses.append("server_slug = ?")
            params.append(server_slug)
        if status is not None:
            clauses.append("status = ?")
            params.append(_serialize_db_value(status))

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = await self._fetchall(
            f"SELECT * FROM audit_logs {where_sql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        )
        return [AuditLog.from_row(r) for r in rows]

    @staticmethod
    def _escape_like(value: str) -> str:
        escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return f"%{escaped.lower()}%"

    @classmethod
    def _build_where(
        cls,
        *,
        since: str | None = None,
        until: str | None = None,
        machine_id: str | None = None,
        agent_id: str | None = None,
        actor_type: AuditActorType | str | None = None,
        server_slug: str | None = None,
        tool_name: str | None = None,
        mcp_method: str | None = None,
        status: AuditStatus | str | None = None,
        q: str | None = None,
    ) -> tuple[str, list[Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if since is not None:
            clauses.append("ts >= ?")
            params.append(since)
        if until is not None:
            clauses.append("ts <= ?")
            params.append(until)
        if machine_id is not None:
            clauses.append("machine_id = ?")
            params.append(machine_id)
        if agent_id is not None:
            clauses.append("agent_id = ?")
            params.append(agent_id)
        if actor_type is not None:
            clauses.append("actor_type = ?")
            params.append(_serialize_db_value(actor_type))
        if server_slug is not None:
            clauses.append("server_slug = ?")
            params.append(server_slug)
        if tool_name is not None:
            clauses.append("LOWER(COALESCE(tool_name, '')) LIKE ? ESCAPE '\\'")
            params.append(cls._escape_like(tool_name))
        if mcp_method is not None:
            clauses.append("mcp_method = ?")
            params.append(mcp_method)
        if status is not None:
            clauses.append("status = ?")
            params.append(_serialize_db_value(status))
        if q is not None and q.strip():
            like_val = cls._escape_like(q.strip())
            clauses.append(
                "(LOWER(COALESCE(server_slug, '')) LIKE ? ESCAPE '\\' "
                "OR LOWER(COALESCE(tool_name, '')) LIKE ? ESCAPE '\\' "
                "OR LOWER(COALESCE(error_code, '')) LIKE ? ESCAPE '\\' "
                "OR LOWER(COALESCE(token_prefix, '')) LIKE ? ESCAPE '\\')"
            )
            params.extend([like_val, like_val, like_val, like_val])
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        return where_sql, params

    async def query(
        self,
        *,
        since: str | None = None,
        until: str | None = None,
        machine_id: str | None = None,
        agent_id: str | None = None,
        actor_type: AuditActorType | str | None = None,
        server_slug: str | None = None,
        tool_name: str | None = None,
        mcp_method: str | None = None,
        status: AuditStatus | str | None = None,
        q: str | None = None,
        limit: int = 50,
        offset: int = 0,
        sort_dir: str = "desc",
    ) -> list[AuditLog]:
        where_sql, params = self._build_where(
            since=since,
            until=until,
            machine_id=machine_id,
            agent_id=agent_id,
            actor_type=actor_type,
            server_slug=server_slug,
            tool_name=tool_name,
            mcp_method=mcp_method,
            status=status,
            q=q,
        )
        direction = "ASC" if sort_dir.lower() == "asc" else "DESC"
        rows = await self._fetchall(
            f"SELECT * FROM audit_logs {where_sql} "
            f"ORDER BY ts {direction}, id {direction} LIMIT ? OFFSET ?",
            [*params, limit, offset],
        )
        return [AuditLog.from_row(r) for r in rows]

    async def count(
        self,
        *,
        since: str | None = None,
        until: str | None = None,
        machine_id: str | None = None,
        agent_id: str | None = None,
        actor_type: AuditActorType | str | None = None,
        server_slug: str | None = None,
        tool_name: str | None = None,
        mcp_method: str | None = None,
        status: AuditStatus | str | None = None,
        q: str | None = None,
    ) -> int:
        where_sql, params = self._build_where(
            since=since,
            until=until,
            machine_id=machine_id,
            agent_id=agent_id,
            actor_type=actor_type,
            server_slug=server_slug,
            tool_name=tool_name,
            mcp_method=mcp_method,
            status=status,
            q=q,
        )
        row = await self._fetchone(
            f"SELECT COUNT(*) AS cnt FROM audit_logs {where_sql}",
            params,
        )
        return int(row["cnt"]) if row is not None else 0

    async def prune(self, *, cutoff_ts: str, max_rows: int) -> int:
        deleted = 0
        deleted += await self._execute_rowcount(
            "DELETE FROM audit_logs WHERE ts < ?", (cutoff_ts,)
        )
        deleted += await self._execute_rowcount(
            """
            DELETE FROM audit_logs
            WHERE id NOT IN (
                SELECT id FROM audit_logs ORDER BY ts DESC, id DESC LIMIT ?
            )
            """,
            (max_rows,),
        )
        await self._conn.commit()
        return deleted


__all__ = [
    "AccessRule",
    "AccessRuleRepository",
    "AdminAuth",
    "AdminAuthRepository",
    "AdminSession",
    "AdminSessionRepository",
    "AdminSessionType",
    "Agent",
    "AgentRepository",
    "AppSettings",
    "AppSettingsRepository",
    "AuditActorType",
    "AuditLog",
    "AuditLogRepository",
    "AuditStatus",
    "CapabilityType",
    "CatalogRepository",
    "ClientToken",
    "ClientTokenRepository",
    "ClientType",
    "DiscoveredPrompt",
    "DiscoveredResource",
    "DiscoveredTool",
    "DiscoveryMode",
    "Machine",
    "MachineRepository",
    "OsHint",
    "ReadinessStatus",
    "RestartPolicy",
    "RuleEffect",
    "RuleScopeType",
    "SecretMetadata",
    "SecretMetadataRepository",
    "SessionMode",
    "StartupMode",
    "ThemePreference",
    "ToolNameAlias",
    "ToolNameAliasRepository",
    "UpstreamHealthState",
    "UpstreamServer",
    "UpstreamServerRepository",
    "UpstreamTransport",
    "VaultBackend",
    "new_uuid7",
    "utc_now_iso",
]
