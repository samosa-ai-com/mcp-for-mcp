"""Write-Only Secrets Vault API router (`/api/v1/secrets*`)."""

from __future__ import annotations

import json
import re
from typing import Any, Literal

import aiosqlite
from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_pool_health_adapter,
    get_redactor,
    get_registry,
    get_supervisor,
    get_vault_resolver,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.routers.servers import _add_to_registry_isolated
from mcp_for_mcp.api.schemas import (
    SecretBulkEnvErrorDTO,
    SecretBulkEnvRequest,
    SecretBulkEnvResponse,
    SecretDeleteResponse,
    SecretListResponseDTO,
    SecretPutRequest,
    SecretPutResponse,
    SecretReferenceDTO,
    SecretSummaryDTO,
    VaultHealthDTO,
)
from mcp_for_mcp.db.repositories import (
    SecretMetadata,
    SecretMetadataRepository,
    UpstreamServer,
    UpstreamServerRepository,
    VaultBackend,
)
from mcp_for_mcp.vault.base import InvalidSecretNameError, validate_secret_name
from mcp_for_mcp.vault.env_loader import parse_dotenv
from mcp_for_mcp.vault.resolver import VaultResolver

router = APIRouter(prefix="/secrets", tags=["secrets"])

_SECRET_REF_FINDER_RE = re.compile(r"\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}")


def _safe_json_loads(raw: str | None, default: Any) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _build_vault_health_dto(vault: VaultResolver) -> VaultHealthDTO:
    health_map = vault.health()
    store_health = health_map["secret_store"]
    env_health = health_map["env_loader"]

    backend = VaultBackend(store_health.backend.value)
    if backend == VaultBackend.KEYCHAIN:
        banner_title = f"Vault: OS Keychain ({store_health.detail})"
    else:
        banner_title = f"Vault: {store_health.detail}"

    return VaultHealthDTO(
        active_backend=backend,
        available=store_health.available,
        banner_title=banner_title,
        detail=store_health.detail,
        env_file_available=env_health.available,
        env_file_detail=env_health.detail,
    )


def _find_references(
    servers: list[UpstreamServer],
) -> dict[str, list[SecretReferenceDTO]]:
    refs_by_name: dict[str, list[SecretReferenceDTO]] = {}
    for srv in servers:
        for field_name, raw_json in (
            ("env_refs", srv.env_refs_json),
            ("headers_refs", srv.headers_refs_json),
        ):
            mapping = _safe_json_loads(raw_json, {})
            if not isinstance(mapping, dict):
                continue
            typed_field: Literal["env_refs", "headers_refs"] = (
                "env_refs" if field_name == "env_refs" else "headers_refs"
            )
            for key, val in mapping.items():
                if not isinstance(val, str):
                    continue
                for match in _SECRET_REF_FINDER_RE.finditer(val):
                    secret_name = match.group(1)
                    refs_by_name.setdefault(secret_name, []).append(
                        SecretReferenceDTO(
                            server_id=srv.id,
                            server_slug=srv.slug,
                            server_display_name=srv.display_name,
                            field=typed_field,
                            key=str(key),
                        )
                    )
    return refs_by_name


def _to_secret_summary(
    meta: SecretMetadata,
    refs_by_name: dict[str, list[SecretReferenceDTO]],
) -> SecretSummaryDTO:
    return SecretSummaryDTO(
        name=meta.name,
        description=meta.description,
        backend=meta.backend,
        masked_indicator="••••••••",
        referenced_by=refs_by_name.get(meta.name, []),
        created_at=meta.created_at,
        updated_at=meta.updated_at,
    )


async def _reload_referencing_servers(
    request: Request,
    conn: aiosqlite.Connection,
    secret_names: set[str],
) -> list[str]:
    if not secret_names:
        return []
    servers = await UpstreamServerRepository(conn).list_all(enabled_only=True)
    refs_by_name = _find_references(servers)
    target_server_ids: set[str] = set()
    for sname in secret_names:
        for ref in refs_by_name.get(sname, []):
            target_server_ids.add(ref.server_id)

    reloaded_slugs: list[str] = []
    if not target_server_ids:
        return reloaded_slugs

    registry = get_registry(request)
    vault_resolver = get_vault_resolver(request)
    pool_health_adapter = get_pool_health_adapter(request)
    supervisor = get_supervisor(request)
    redactor = get_redactor(request)

    for srv in servers:
        if srv.id in target_server_ids:
            await _add_to_registry_isolated(
                server=srv,
                registry=registry,
                vault_resolver=vault_resolver,
                pool_health_adapter=pool_health_adapter,
                supervisor=supervisor,
                redactor=redactor,
                replace_if_exists=True,
            )
            reloaded_slugs.append(srv.slug)

    return reloaded_slugs


@router.get(
    "",
    operation_id="list_secrets",
    response_model=SecretListResponseDTO,
)
async def list_secrets(
    request: Request,
    _principal: AdminAuthDep,
) -> SecretListResponseDTO:
    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    vault_health = _build_vault_health_dto(vault)
    metas = await SecretMetadataRepository(conn).list_all()
    servers = await UpstreamServerRepository(conn).list_all()
    refs_by_name = _find_references(servers)
    items = [_to_secret_summary(m, refs_by_name) for m in metas]
    return SecretListResponseDTO(
        vault_health=vault_health,
        items=items,
        total=len(items),
    )


@router.put(
    "/{name}",
    operation_id="put_secret",
    response_model=SecretPutResponse,
)
async def put_secret(
    request: Request,
    name: str,
    body: SecretPutRequest,
    _principal: AdminAuthDep,
) -> JSONResponse:
    validate_secret_name(name)
    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    redactor = get_redactor(request)
    meta_repo = SecretMetadataRepository(conn)

    existing_meta = await meta_repo.get(name)
    existing_val = vault.store.get(name)
    is_new = existing_meta is None and existing_val is None

    vault.store.set(name, body.value)
    redactor.register(body.value)
    meta = await meta_repo.upsert(
        name=name,
        backend=VaultBackend(vault.active_backend.value),
        description=body.description,
    )

    reloaded_slugs = await _reload_referencing_servers(request, conn, {name})
    servers = await UpstreamServerRepository(conn).list_all()
    refs_by_name = _find_references(servers)
    payload = SecretPutResponse(
        secret=_to_secret_summary(meta, refs_by_name),
        reloaded_servers=reloaded_slugs,
    )
    return JSONResponse(
        status_code=201 if is_new else 200,
        content=payload.model_dump(mode="json"),
    )


@router.post(
    "/bulk-env",
    operation_id="bulk_import_env_secrets",
    response_model=SecretBulkEnvResponse,
)
async def bulk_import_env_secrets(
    request: Request,
    body: SecretBulkEnvRequest,
    _principal: AdminAuthDep,
) -> SecretBulkEnvResponse:
    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    redactor = get_redactor(request)
    meta_repo = SecretMetadataRepository(conn)

    parsed = parse_dotenv(body.dotenv_text)
    created: list[str] = []
    updated: list[str] = []
    skipped: list[str] = []
    errors: list[SecretBulkEnvErrorDTO] = []
    touched_names: set[str] = set()

    for key, value in parsed.items():
        try:
            validate_secret_name(key)
        except InvalidSecretNameError as exc:
            errors.append(SecretBulkEnvErrorDTO(key=key, message=str(exc)))
            continue

        if not value:
            skipped.append(key)
            continue

        existing_meta = await meta_repo.get(key)
        existing_val = vault.store.get(key)
        exists = existing_meta is not None or existing_val is not None

        if exists and not body.overwrite_existing:
            skipped.append(key)
            continue

        vault.store.set(key, value)
        redactor.register(value)
        await meta_repo.upsert(
            name=key,
            backend=VaultBackend(vault.active_backend.value),
            description=body.description,
        )
        touched_names.add(key)
        if exists:
            updated.append(key)
        else:
            created.append(key)

    reloaded_slugs = await _reload_referencing_servers(request, conn, touched_names)
    return SecretBulkEnvResponse(
        created=created,
        updated=updated,
        skipped=skipped,
        reloaded_servers=reloaded_slugs,
        errors=errors,
    )


@router.delete(
    "/{name}",
    operation_id="delete_secret",
    response_model=SecretDeleteResponse,
)
async def delete_secret(
    request: Request,
    name: str,
    _principal: AdminAuthDep,
    force: bool = Query(default=False),
) -> SecretDeleteResponse:
    validate_secret_name(name)
    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    meta_repo = SecretMetadataRepository(conn)

    servers = await UpstreamServerRepository(conn).list_all()
    refs_by_name = _find_references(servers)
    refs = refs_by_name.get(name, [])
    if refs and not force:
        raise ApiError(
            409,
            "SECRET_IN_USE",
            f"Secret {name!r} is referenced by {len(refs)} upstream server(s)",
            details={"referenced_by": [r.model_dump(mode="json") for r in refs]},
        )

    deleted_store = vault.store.delete(name)
    deleted_meta = await meta_repo.delete(name)
    if not deleted_store and not deleted_meta:
        raise ApiError(404, "NOT_FOUND", f"Secret {name!r} not found")

    return SecretDeleteResponse(name=name, deleted=True)
