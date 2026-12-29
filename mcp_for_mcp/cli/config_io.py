"""CLI `export` and `import` command handlers."""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path
from typing import Literal

from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.config import EnvConfig, ensure_data_dir
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.export_import import (
    ExportImportConflictError,
    ExportImportValidationError,
    export_config,
    import_config,
)


def _infer_format(path: Path, explicit_format: str | None) -> Literal["yaml", "json"]:
    if explicit_format in ("yaml", "json"):
        return explicit_format  # type: ignore[return-value]
    if path.suffix.lower() == ".json":
        return "json"
    return "yaml"


def run_export(args: argparse.Namespace) -> int:
    """Execute `mcp-for-mcp export --out <path> [--format yaml|json]`."""
    try:
        env_cfg = EnvConfig.from_env()
    except ValueError as exc:
        print(f"mcp-for-mcp export: configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR

    if not env_cfg.db_path.exists():
        print(
            f"mcp-for-mcp export: database not found at {env_cfg.db_path}",
            file=sys.stderr,
        )
        return EXIT_CONFIG_ERROR

    out_path = Path(args.out).expanduser()
    fmt = _infer_format(out_path, getattr(args, "format", None))

    async def _do_export() -> str:
        conn = await open_connection(env_cfg.db_path)
        try:
            return await export_config(conn, format=fmt)
        finally:
            await conn.close()

    try:
        rendered = asyncio.run(_do_export())
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered, encoding="utf-8")
    except ExportImportValidationError as exc:
        print(f"mcp-for-mcp export: validation error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR
    except Exception as exc:
        print(f"mcp-for-mcp export: failed: {exc}", file=sys.stderr)
        return EXIT_ERROR

    print(f"Exported secret-free {fmt} config to {out_path}")
    return EXIT_OK


def run_import(args: argparse.Namespace) -> int:
    """Execute `mcp-for-mcp import --in <path> [--dry-run]`."""
    try:
        env_cfg = EnvConfig.from_env()
    except ValueError as exc:
        print(f"mcp-for-mcp import: configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR

    in_path = Path(args.in_path).expanduser()
    if not in_path.is_file():
        print(f"mcp-for-mcp import: input file not found: {in_path}", file=sys.stderr)
        return EXIT_CONFIG_ERROR

    try:
        content = in_path.read_text(encoding="utf-8")
    except OSError as exc:
        print(f"mcp-for-mcp import: failed to read {in_path}: {exc}", file=sys.stderr)
        return EXIT_ERROR

    fmt = _infer_format(in_path, getattr(args, "format", None))
    mode: Literal["merge", "replace"] = getattr(args, "mode", "merge")
    collision: Literal["replace", "skip", "rename"] = getattr(args, "collision", "replace")
    dry_run = bool(getattr(args, "dry_run", False))

    async def _do_import() -> object:
        ensure_data_dir(env_cfg.data_dir)
        await run_migrations(env_cfg.db_path)
        conn = await open_connection(env_cfg.db_path)
        try:
            return await import_config(
                conn,
                content=content,
                format=fmt,
                mode=mode,
                collision_policy=collision,
                dry_run=dry_run,
            )
        finally:
            await conn.close()

    try:
        result = asyncio.run(_do_import())
    except ExportImportValidationError as exc:
        print(f"mcp-for-mcp import: validation error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR
    except ExportImportConflictError as exc:
        print(f"mcp-for-mcp import: conflict: {exc}", file=sys.stderr)
        return EXIT_ERROR
    except Exception as exc:
        print(f"mcp-for-mcp import: failed: {exc}", file=sys.stderr)
        return EXIT_ERROR

    # Print summary only — never print secrets
    prefix = "Dry-run" if dry_run else "Imported"
    print(
        f"{prefix} ({result.mode}): "  # type: ignore[attr-defined]
        f"servers +{result.servers_added}/~{result.servers_updated}, "  # type: ignore[attr-defined]
        f"machines +{result.machines_added}/~{result.machines_updated}, "  # type: ignore[attr-defined]
        f"agents +{result.agents_added}/~{result.agents_updated}, "  # type: ignore[attr-defined]
        f"rules={result.rules_applied}"  # type: ignore[attr-defined]
    )
    return EXIT_OK


__all__ = ["run_export", "run_import"]
