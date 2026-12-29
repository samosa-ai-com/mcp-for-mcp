"""SQLite WAL connection management and POSIX permission enforcement."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import aiosqlite

from mcp_for_mcp.config import (
    EnvConfig,
    enforce_private_dir_mode,
    enforce_private_file_mode,
)

REQUIRED_PRAGMAS: tuple[str, ...] = (
    "PRAGMA journal_mode = WAL;",
    "PRAGMA foreign_keys = ON;",
    "PRAGMA busy_timeout = 5000;",
    "PRAGMA synchronous = NORMAL;",
    "PRAGMA temp_store = MEMORY;",
)


def resolve_db_path(
    db_path: Path | None = None,
    *,
    config: EnvConfig | None = None,
) -> Path:
    """Resolve the SQLite database file path from explicit path or `EnvConfig`."""
    if db_path is not None:
        return db_path
    cfg = EnvConfig.from_env() if config is None else config
    return cfg.db_path


async def configure_connection(conn: aiosqlite.Connection) -> None:
    """Apply `aiosqlite.Row` factory and all required SQLite PRAGMAs."""
    conn.row_factory = aiosqlite.Row
    for pragma in REQUIRED_PRAGMAS:
        await conn.execute(pragma)


async def open_connection(
    db_path: Path | None = None,
    *,
    config: EnvConfig | None = None,
    isolation_level: str | None = "",
) -> aiosqlite.Connection:
    """Open an `aiosqlite.Connection` with `0700`/`0600` POSIX modes and WAL/FK PRAGMAs."""
    target = resolve_db_path(db_path, config=config)
    target.parent.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(target.parent)

    conn = await aiosqlite.connect(target, isolation_level=isolation_level)
    try:
        enforce_private_file_mode(target)
        await configure_connection(conn)
    except Exception:
        await conn.close()
        raise
    return conn


@asynccontextmanager
async def get_connection(
    db_path: Path | None = None,
    *,
    config: EnvConfig | None = None,
    isolation_level: str | None = "",
) -> AsyncIterator[aiosqlite.Connection]:
    """Async context manager yielding a configured `aiosqlite.Connection`."""
    conn = await open_connection(
        db_path,
        config=config,
        isolation_level=isolation_level,
    )
    try:
        yield conn
    finally:
        await conn.close()


async def check_db_health(conn: aiosqlite.Connection) -> bool:
    """Return True when `SELECT 1` succeeds on the given connection."""
    cursor = await conn.execute("SELECT 1")
    try:
        row = await cursor.fetchone()
        return row is not None and row[0] == 1
    finally:
        await cursor.close()


__all__ = [
    "REQUIRED_PRAGMAS",
    "check_db_health",
    "configure_connection",
    "get_connection",
    "open_connection",
    "resolve_db_path",
]
