"""Numbered SQLite schema migrator with checksum verification and online `.bak` backups."""

from __future__ import annotations

import asyncio
import hashlib
import re
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import aiosqlite

from mcp_for_mcp.config import (
    EnvConfig,
    enforce_private_dir_mode,
    enforce_private_file_mode,
)
from mcp_for_mcp.db.connection import open_connection, resolve_db_path

MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"
_MIGRATION_FILE_RE = re.compile(r"^(\d+)_([A-Za-z0-9_]+)\.sql$")

_SCHEMA_MIGRATIONS_DDL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    checksum   TEXT NOT NULL,
    applied_at TEXT NOT NULL
);
"""


class MigrationError(RuntimeError):
    """Fatal database migration or integrity error."""


@dataclass(frozen=True, slots=True)
class MigrationFile:
    """Discovered numbered SQL migration file."""

    version: int
    name: str
    path: Path
    checksum: str
    sql_text: str


@dataclass(frozen=True, slots=True)
class AppliedMigration:
    """Row recorded in `schema_migrations`."""

    version: int
    name: str
    checksum: str
    applied_at: str


@dataclass(frozen=True, slots=True)
class MigrationResult:
    """Summary returned by `run_migrations`."""

    db_path: Path
    applied_versions: tuple[int, ...]
    backup_path: Path | None


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _strip_sql_comments_and_ws(chunk: str) -> str:
    lines = [
        line
        for line in chunk.splitlines()
        if line.strip() and not line.lstrip().startswith("--")
    ]
    return "\n".join(lines).strip()


def split_sql_statements(sql_text: str) -> list[str]:
    """Split a SQL script into complete statements using `sqlite3.complete_statement`.

    Preserves multi-statement blocks such as `CREATE TRIGGER ... BEGIN ... END;`.
    """
    statements: list[str] = []
    buffer = ""
    for line in sql_text.splitlines(keepends=True):
        buffer += line
        if sqlite3.complete_statement(buffer):
            cleaned = buffer.strip()
            if _strip_sql_comments_and_ws(cleaned):
                statements.append(cleaned)
            buffer = ""

    if _strip_sql_comments_and_ws(buffer):
        raise MigrationError(f"Incomplete trailing SQL statement: {buffer[:120]!r}")
    return statements


def discover_migrations(migrations_dir: Path | None = None) -> list[MigrationFile]:
    """Discover `NNNN_<name>.sql` files in ascending integer `version` order."""
    directory = MIGRATIONS_DIR if migrations_dir is None else migrations_dir
    if not directory.is_dir():
        raise MigrationError(f"Migrations directory does not exist: {directory}")

    discovered: list[MigrationFile] = []
    seen_versions: set[int] = set()

    for entry in sorted(directory.iterdir(), key=lambda p: p.name):
        if not entry.is_file() or entry.suffix != ".sql":
            continue
        match = _MIGRATION_FILE_RE.match(entry.name)
        if match is None:
            raise MigrationError(
                f"Invalid migration filename {entry.name!r}; expected NNNN_<name>.sql"
            )
        version = int(match.group(1))
        name = match.group(2)
        if version in seen_versions:
            raise MigrationError(f"Duplicate migration version {version}: {entry.name}")
        seen_versions.add(version)

        raw_bytes = entry.read_bytes()
        checksum = hashlib.sha256(raw_bytes).hexdigest()
        sql_text = raw_bytes.decode("utf-8")
        discovered.append(
            MigrationFile(
                version=version,
                name=name,
                path=entry,
                checksum=checksum,
                sql_text=sql_text,
            )
        )

    discovered.sort(key=lambda m: m.version)
    return discovered


def _create_sqlite_backup_sync(db_path: Path, backup_path: Path) -> None:
    backup_path.parent.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(backup_path.parent)
    src = sqlite3.connect(db_path)
    try:
        dst = sqlite3.connect(backup_path)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    enforce_private_file_mode(backup_path)


async def _fetch_applied_migrations(conn: aiosqlite.Connection) -> dict[int, AppliedMigration]:
    cursor = await conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    )
    try:
        exists = await cursor.fetchone()
    finally:
        await cursor.close()

    if exists is None:
        return {}

    cursor = await conn.execute(
        "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC"
    )
    try:
        rows = await cursor.fetchall()
    finally:
        await cursor.close()

    return {
        int(row["version"]): AppliedMigration(
            version=int(row["version"]),
            name=str(row["name"]),
            checksum=str(row["checksum"]),
            applied_at=str(row["applied_at"]),
        )
        for row in rows
    }


async def run_migrations(
    db_path: Path | None = None,
    *,
    config: EnvConfig | None = None,
    migrations_dir: Path | None = None,
) -> MigrationResult:
    """Apply pending numbered SQL migrations with checksum checks and `.bak` backup."""
    target = resolve_db_path(db_path, config=config)
    discovered = discover_migrations(migrations_dir)
    existed_nonempty = target.exists() and target.stat().st_size > 0

    conn = await open_connection(target, config=config, isolation_level=None)
    backup_path: Path | None = None
    applied_now: list[int] = []

    try:
        applied = await _fetch_applied_migrations(conn)
        by_version = {m.version: m for m in discovered}

        for version, record in applied.items():
            migration = by_version.get(version)
            if migration is None:
                source_dir = migrations_dir or MIGRATIONS_DIR
                raise MigrationError(
                    f"Applied migration v{version} ({record.name}) is missing from {source_dir}"
                )
            if migration.checksum != record.checksum:
                raise MigrationError(
                    f"Checksum mismatch for migration v{version} ({migration.path.name}): "
                    f"expected {record.checksum}, found {migration.checksum}"
                )

        pending = [m for m in discovered if m.version not in applied]
        if not pending:
            if not applied:
                await conn.execute(_SCHEMA_MIGRATIONS_DDL)
            return MigrationResult(
                db_path=target,
                applied_versions=(),
                backup_path=None,
            )

        if existed_nonempty:
            ts = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
            target_version = pending[-1].version
            backup_path = (
                target.parent
                / "backups"
                / f"{target.name}.pre-v{target_version}-{ts}.bak"
            )
            await asyncio.to_thread(_create_sqlite_backup_sync, target, backup_path)

        await conn.execute(_SCHEMA_MIGRATIONS_DDL)

        for migration in pending:
            statements = split_sql_statements(migration.sql_text)
            await conn.execute("BEGIN IMMEDIATE")
            try:
                for stmt in statements:
                    await conn.execute(stmt)
                await conn.execute(
                    """
                    INSERT INTO schema_migrations (version, name, checksum, applied_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    (
                        migration.version,
                        migration.name,
                        migration.checksum,
                        _utc_now_iso(),
                    ),
                )
                await conn.execute("COMMIT")
            except Exception as exc:
                await conn.execute("ROLLBACK")
                raise MigrationError(
                    f"Failed applying migration v{migration.version} ({migration.path.name}): {exc}"
                ) from exc
            applied_now.append(migration.version)

        return MigrationResult(
            db_path=target,
            applied_versions=tuple(applied_now),
            backup_path=backup_path,
        )
    finally:
        await conn.close()


__all__ = [
    "MIGRATIONS_DIR",
    "AppliedMigration",
    "MigrationError",
    "MigrationFile",
    "MigrationResult",
    "discover_migrations",
    "run_migrations",
    "split_sql_statements",
]
