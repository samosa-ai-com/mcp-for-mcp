"""Declarative export/import and online SQLite backup API (`/api/v1/backup/*`)."""

from __future__ import annotations

import asyncio
import os
import tempfile
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_discovery_middleware,
    get_env_config,
    get_event_bus,
    get_policy_engine,
    get_pool_health_adapter,
    get_redactor,
    get_registry,
    get_security_policy_ref,
    get_supervisor,
    get_vault_resolver,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.config import enforce_private_dir_mode
from mcp_for_mcp.db.repositories import AppSettingsRepository
from mcp_for_mcp.export_import import (
    ExportImportConflictError,
    ExportImportValidationError,
    create_sqlite_backup,
    export_config,
    import_config,
)
from mcp_for_mcp.http.security import SecurityPolicy

router = APIRouter(prefix="/backup", tags=["backup"])


class BackupImportRequest(BaseModel):
    """Request payload for `POST /api/v1/backup/import`."""

    format: Literal["yaml", "json"] = "yaml"
    content: str = Field(min_length=1)
    mode: Literal["merge", "replace"] = "merge"
    collision_policy: Literal["replace", "skip", "rename"] = "replace"
    dry_run: bool = False


class BackupImportResponse(BaseModel):
    """Response payload for `POST /api/v1/backup/import`."""

    dry_run: bool
    mode: str
    servers_added: int
    servers_updated: int
    machines_added: int
    machines_updated: int
    agents_added: int
    agents_updated: int
    rules_applied: int
    missing_secrets: list[str]


def _timestamp_slug() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def _unlink_quietly(path: Path) -> None:
    with suppress(OSError):
        path.unlink(missing_ok=True)


@router.get(
    "/export",
    operation_id="export_backup_config",
    responses={
        200: {
            "description": "Secret-free declarative configuration export",
            "content": {
                "application/yaml": {"schema": {"type": "string"}},
                "application/json": {"schema": {"type": "string"}},
            },
        }
    },
)
async def export_backup(
    request: Request,
    _principal: AdminAuthDep,
    format: Literal["yaml", "json"] = Query(default="yaml"),
) -> Response:
    """Export secret-free declarative gateway configuration as YAML or JSON."""
    conn = get_db_conn(request)
    try:
        rendered = await export_config(conn, format=format)
    except ExportImportValidationError as exc:
        raise ApiError(400, "VALIDATION_ERROR", str(exc), details=exc.details) from exc

    ts = _timestamp_slug()
    if format == "json":
        media_type = "application/json"
        filename = f"mcp-for-mcp-config-{ts}.json"
    else:
        media_type = "application/yaml; charset=utf-8"
        filename = f"mcp-for-mcp-config-{ts}.yaml"

    return Response(
        content=rendered,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post(
    "/import",
    operation_id="import_backup_config",
    response_model=BackupImportResponse,
)
async def import_backup(
    request: Request,
    body: BackupImportRequest,
    _principal: AdminAuthDep,
) -> BackupImportResponse:
    """Validate and atomically import a declarative YAML or JSON configuration."""
    conn = get_db_conn(request)

    vault_resolver = None
    with suppress(ApiError):
        vault_resolver = get_vault_resolver(request)

    policy_engine = None
    with suppress(ApiError):
        policy_engine = get_policy_engine(request)

    registry = None
    with suppress(ApiError):
        registry = get_registry(request)

    try:
        result = await import_config(
            conn,
            content=body.content,
            format=body.format,
            mode=body.mode,
            collision_policy=body.collision_policy,
            dry_run=body.dry_run,
            vault_resolver=vault_resolver,
            policy_engine=policy_engine,
            registry=registry,
            pool_health_adapter=get_pool_health_adapter(request),
            supervisor=get_supervisor(request),
            redactor=get_redactor(request),
            discovery_middleware=get_discovery_middleware(request),
            event_bus=get_event_bus(request),
        )
    except ExportImportValidationError as exc:
        raise ApiError(400, "VALIDATION_ERROR", str(exc), details=exc.details) from exc
    except ExportImportConflictError as exc:
        raise ApiError(409, "CONFLICT", str(exc), details=exc.details) from exc

    if not body.dry_run:
        sec_ref = get_security_policy_ref(request)
        if sec_ref is not None:
            updated_settings = await AppSettingsRepository(conn).get()
            sec_ref.policy = SecurityPolicy.from_settings(updated_settings)

    return BackupImportResponse(
        dry_run=result.dry_run,
        mode=result.mode,
        servers_added=result.servers_added,
        servers_updated=result.servers_updated,
        machines_added=result.machines_added,
        machines_updated=result.machines_updated,
        agents_added=result.agents_added,
        agents_updated=result.agents_updated,
        rules_applied=result.rules_applied,
        missing_secrets=result.missing_secrets,
    )


@router.get(
    "/sqlite",
    operation_id="download_sqlite_backup",
    responses={
        200: {
            "description": "Consistent online SQLite database backup",
            "content": {
                "application/x-sqlite3": {
                    "schema": {"type": "string", "format": "binary"}
                }
            },
        }
    },
)
async def download_sqlite_backup(
    request: Request,
    _principal: AdminAuthDep,
) -> FileResponse:
    """Create and stream a consistent online SQLite backup (`sqlite3.Connection.backup()`)."""
    env_config = get_env_config(request)
    backups_dir = env_config.data_dir / "backups"
    backups_dir.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(backups_dir)

    fd, raw_path = tempfile.mkstemp(prefix="backup-", suffix=".db", dir=str(backups_dir))
    os.close(fd)
    temp_path = Path(raw_path)
    os.chmod(temp_path, 0o600)

    try:
        await asyncio.to_thread(create_sqlite_backup, env_config.db_path, temp_path)
    except Exception as exc:
        _unlink_quietly(temp_path)
        raise ApiError(500, "INTERNAL_ERROR", "Failed to create SQLite backup") from exc

    filename = f"mcp-for-mcp-state-{_timestamp_slug()}.db"
    return FileResponse(
        path=temp_path,
        media_type="application/x-sqlite3",
        filename=filename,
        background=BackgroundTask(_unlink_quietly, temp_path),
    )


__all__ = ["BackupImportRequest", "BackupImportResponse", "router"]
