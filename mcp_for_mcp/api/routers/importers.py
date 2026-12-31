"""Config Importers API router (`/api/v1/importers/*`)."""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import time
from contextlib import suppress
from pathlib import Path
from typing import Any, Literal

import anyio
from fastapi import APIRouter, Request
from fastmcp import Client
from pydantic import BaseModel, Field

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_policy_engine,
    get_pool_health_adapter,
    get_redactor,
    get_registry,
    get_supervisor,
    get_vault_resolver,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.routers.servers import (
    _add_to_registry_isolated,
    _reload_policy,
    _to_server_dto,
    _validate_transport_config,
)
from mcp_for_mcp.api.schemas import UpstreamServerDTO
from mcp_for_mcp.db.repositories import (
    SecretMetadata,
    SecretMetadataRepository,
    SessionMode,
    StartupMode,
    UpstreamServerRepository,
    UpstreamTransport,
    VaultBackend,
)
from mcp_for_mcp.engine.namespace import (
    RESERVED_META_TOOL_NAMES,
    RESERVED_META_TOOL_PREFIX,
    format_namespaced_tool_name,
    validate_server_slug,
)
from mcp_for_mcp.engine.transports import UpstreamSpec, build_upstream_transport
from mcp_for_mcp.importers.local_scan import (
    LocalConfigSource,
    ScanRootsConfig,
    ScanRootSpec,
    find_allowlisted_source,
    scan_local_configs,
)
from mcp_for_mcp.importers.parsers import (
    ConfigParseError,
    FormatHint,
    ImporterFormat,
    parse_config_content,
)
from mcp_for_mcp.importers.secret_detector import (
    SecretFieldKind,
    detect_and_rewrite_secrets,
)
from mcp_for_mcp.supervisor.env_sanitizer import sanitize_child_env
from mcp_for_mcp.vault.base import (
    SecretStore,
    VaultError,
    VaultHealth,
    validate_secret_name,
)
from mcp_for_mcp.vault.base import (
    VaultBackend as _VaultBackendEnum,
)
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

router = APIRouter(prefix="/importers", tags=["importers"])

# Explicit 1 MiB byte-size cap for inline or local-scan config parsing.
MAX_IMPORT_CONFIG_BYTES = 1_048_576

_SECRET_REF_RE = re.compile(r"\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}")

_TOKEN_SCRUB_RE = re.compile(
    r"(Bearer\s+[A-Za-z0-9._\-]+|mfm(?:_adm|s)?_[a-z0-9]{8}_[A-Za-z0-9_\-]{43})",
    re.IGNORECASE,
)


def _ensure_config_size_within_cap(
    size_bytes: int,
    *,
    max_bytes: int = MAX_IMPORT_CONFIG_BYTES,
) -> None:
    """Reject oversized importer payloads with HTTP 413."""
    if size_bytes > max_bytes:
        raise ApiError(
            413,
            "PAYLOAD_TOO_LARGE",
            f"Config payload exceeds maximum size of {max_bytes} bytes",
            details={"max_bytes": max_bytes, "size_bytes": size_bytes},
        )


def _read_bounded_config_text(
    path: Path,
    *,
    max_bytes: int = MAX_IMPORT_CONFIG_BYTES,
) -> str:
    """Read a UTF-8 config file enforcing `max_bytes` before parsing."""
    expanded = path.expanduser()
    with expanded.open("rb") as fh:
        raw_bytes = fh.read(max_bytes + 1)
    _ensure_config_size_within_cap(len(raw_bytes), max_bytes=max_bytes)
    try:
        return raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ApiError(400, "VALIDATION_ERROR", f"Config file is not valid UTF-8: {exc}") from exc


class _StagedSecretStore(SecretStore):
    """Read-only overlay SecretStore used during preflight before Vault commits."""

    def __init__(self, base: SecretStore, staged: dict[str, str]) -> None:
        self._base = base
        self._staged = staged

    @property
    def backend(self) -> _VaultBackendEnum:
        return self._base.backend

    def is_available(self) -> bool:
        return self._base.is_available()

    def get(self, name: str) -> str | None:
        if name in self._staged:
            return self._staged[name]
        return self._base.get(name)

    def set(self, name: str, value: str) -> None:
        self._base.set(name, value)

    def delete(self, name: str) -> bool:
        return self._base.delete(name)

    def list_names(self) -> list[str]:
        return sorted(set(self._base.list_names()) | set(self._staged.keys()))

    def health(self) -> VaultHealth:
        return self._base.health()


def _extract_item_secret_refs(item: ImportCommitItemDTO) -> set[str]:
    """Collect `${secret:NAME}` names referenced by an `ImportCommitItemDTO`."""
    refs: set[str] = set()
    candidates: list[str] = []
    candidates.extend(item.env_refs.values())
    candidates.extend(item.headers_refs.values())
    if item.command:
        candidates.append(item.command)
    candidates.extend(item.args)
    if item.url:
        candidates.append(item.url)
    for text in candidates:
        refs.update(_SECRET_REF_RE.findall(text))
    return refs


# ---------------------------------------------------------------------------
# Request and response DTOs for config importers.
# ---------------------------------------------------------------------------


class LocalScanSourceDTO(BaseModel):
    source_id: str
    client_type: str
    display_name: str
    path: str
    exists: bool
    readable: bool
    server_count: int
    error: str | None = None


class LocalScanResponseDTO(BaseModel):
    sources: list[LocalScanSourceDTO]


class ImportParseRequestDTO(BaseModel):
    source_id: str | None = None
    source_path: str | None = None
    format: FormatHint = "auto"
    content: str | None = None


class DetectedSecretDTO(BaseModel):
    secret_name: str
    field: SecretFieldKind
    key: str
    masked_preview: str
    already_in_vault: bool
    reason: str


# Each connected app needs its own process, so the usual limit of 3 would shut some apps out.
PER_SESSION_IMPORT_LIMIT = 16


class ImportCandidateDTO(BaseModel):
    source_key: str
    slug: str
    suggested_rename_slug: str | None = None
    display_name: str
    collision_status: Literal["new", "collision"]
    default_action: Literal["create", "rename", "skip"]
    transport: UpstreamTransport
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    env_refs: dict[str, str] = Field(default_factory=dict)
    url: str | None = None
    headers_refs: dict[str, str] = Field(default_factory=dict)
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    detected_secrets: list[DetectedSecretDTO] = Field(default_factory=list)


class ImportParseResponseDTO(BaseModel):
    detected_format: ImporterFormat
    warnings: list[str] = Field(default_factory=list)
    candidates: list[ImportCandidateDTO] = Field(default_factory=list)


class ImportCreateSecretDTO(BaseModel):
    name: str
    value: str
    description: str | None = None


class PromoteLocalSecretDTO(BaseModel):
    source_id: str
    source_key: str
    field: SecretFieldKind
    key: str
    secret_name: str
    description: str | None = None


class ImportCommitItemDTO(BaseModel):
    action: Literal["create", "rename", "skip"] = "create"
    slug: str
    display_name: str | None = None
    transport: UpstreamTransport
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    env_refs: dict[str, str] = Field(default_factory=dict)
    url: str | None = None
    headers_refs: dict[str, str] = Field(default_factory=dict)
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    enabled: bool = True


class ImportCommitRequestDTO(BaseModel):
    items: list[ImportCommitItemDTO]
    create_secrets: list[ImportCreateSecretDTO] = Field(default_factory=list)
    promote_local_secrets: list[PromoteLocalSecretDTO] = Field(default_factory=list)
    test_before_import: bool = False
    commit_on_test_failure: bool = False


class ImporterTestStageDTO(BaseModel):
    stage: Literal["resolve", "connect", "initialize", "discover"]
    status: Literal["passed", "failed", "skipped"]
    duration_ms: int
    summary: str
    detail: dict[str, Any] = Field(default_factory=dict)
    error: str | None = None
    diagnostics: list[str] = Field(default_factory=list)


class ImporterServerTestResponseDTO(BaseModel):
    ok: bool
    total_duration_ms: int
    transport_tested: UpstreamTransport
    stages: list[ImporterTestStageDTO]
    discovered: dict[str, Any] | None = None
    warnings: list[str] = Field(default_factory=list)


class ImportCommitResultDTO(BaseModel):
    slug: str
    action: Literal["create", "rename", "skip"]
    status: Literal["imported", "skipped", "failed"]
    server: UpstreamServerDTO | None = None
    test_result: ImporterServerTestResponseDTO | None = None
    error: str | None = None


class ImportCommitResponseDTO(BaseModel):
    secrets_created: list[str] = Field(default_factory=list)
    imported_count: int = 0
    skipped_count: int = 0
    failed_count: int = 0
    results: list[ImportCommitResultDTO] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _scan_sources_for_request(request: Request) -> list[LocalConfigSource]:
    """Run read-only local scan, honoring optional test root overrides on `app.state`."""
    override_roots = getattr(request.app.state, "importer_scan_roots", None)
    if isinstance(override_roots, ScanRootsConfig):
        return scan_local_configs(config=override_roots)
    if isinstance(override_roots, list):
        typed_roots = [r for r in override_roots if isinstance(r, ScanRootSpec)]
        return scan_local_configs(roots=typed_roots)
    return scan_local_configs()


def _suggest_rename_slug(base_slug: str, existing_slugs: set[str]) -> str:
    idx = 2
    while True:
        suffix = f"-{idx}"
        candidate = f"{base_slug[: 32 - len(suffix)].rstrip('-')}{suffix}"
        if candidate not in existing_slugs:
            return candidate
        idx += 1


def _scrub_text(text: str, redactor: SecretRedactor) -> str:
    scrubbed = redactor.scrub_str(text)
    return _TOKEN_SCRUB_RE.sub("[REDACTED]", scrubbed)


def _failure_text(exc: BaseException, redactor: SecretRedactor, *, timeout_s: int) -> str:
    """Say why a test stage failed, also for exceptions that carry no text of their own."""
    text = _scrub_text(str(exc), redactor).strip()
    if text:
        return text
    if isinstance(exc, TimeoutError):
        return (
            f"No answer within {timeout_s} seconds. "
            "It may still be downloading or starting, so try again"
        )
    return f"Stopped with {type(exc).__name__} and no further details"


async def _run_preflight_test(
    *,
    item: ImportCommitItemDTO,
    vault_resolver: VaultResolver,
    redactor: SecretRedactor,
    timeout_s: int = 15,
) -> ImporterServerTestResponseDTO:
    """4-stage isolated preflight check (`resolve` -> `connect` -> `initialize` -> `discover`).

    Optionally share runner logic with `mcp_for_mcp.api.routers.tester`.
    """
    t0 = time.monotonic()
    stages: list[ImporterTestStageDTO] = []
    warnings: list[str] = []

    # Stage 1: resolve
    s1_t0 = time.monotonic()
    try:
        _validate_transport_config(
            transport=item.transport,
            command=item.command,
            args=item.args,
            cwd=item.cwd,
            env_refs=item.env_refs,
            url=item.url,
            headers_refs=item.headers_refs,
        )
        resolved_env = vault_resolver.resolve_mapping(item.env_refs) if item.env_refs else {}
        resolved_headers = (
            vault_resolver.resolve_mapping(item.headers_refs) if item.headers_refs else {}
        )
        for val in (*resolved_env.values(), *resolved_headers.values()):
            if val:
                redactor.register(val)

        resolved_binary: str | None = None
        cwd_verified: bool | None = None
        if item.transport == UpstreamTransport.STDIO:
            assert item.command is not None
            resolved_binary = shutil.which(item.command)
            if resolved_binary is None:
                raise FileNotFoundError(f"Executable {item.command!r} not found in PATH")
            if item.cwd is not None:
                cwd_verified = Path(item.cwd).is_dir()
                if not cwd_verified:
                    raise FileNotFoundError(f"Working directory {item.cwd!r} does not exist")
            resolved_env = sanitize_child_env(resolved_env)

        spec = UpstreamSpec(
            slug=item.slug,
            transport=item.transport.value,  # type: ignore[arg-type]
            command=item.command,
            args=tuple(item.args),
            cwd=item.cwd,
            env=resolved_env,
            url=item.url,
            headers=resolved_headers,
            keep_alive=False,
        )
        stages.append(
            ImporterTestStageDTO(
                stage="resolve",
                status="passed",
                duration_ms=int((time.monotonic() - s1_t0) * 1000),
                summary="Resolved transport configuration and references",
                detail={
                    "resolved_binary": resolved_binary,
                    "secrets_resolved_count": len(item.env_refs) + len(item.headers_refs),
                    "cwd_verified": cwd_verified,
                },
            )
        )
    except (ApiError, VaultError, OSError, ValueError) as exc:
        msg = _scrub_text(str(exc), redactor)
        stages.append(
            ImporterTestStageDTO(
                stage="resolve",
                status="failed",
                duration_ms=int((time.monotonic() - s1_t0) * 1000),
                summary="Configuration or secret resolution failed",
                error=msg,
            )
        )
        for skipped in ("connect", "initialize", "discover"):
            stages.append(
                ImporterTestStageDTO(
                    stage=skipped,
                    status="skipped",
                    duration_ms=0,
                    summary="Skipped due to earlier failure",
                )
            )
        return ImporterServerTestResponseDTO(
            ok=False,
            total_duration_ms=int((time.monotonic() - t0) * 1000),
            transport_tested=item.transport,
            stages=stages,
        )

    # Stages 2-4: connect -> initialize -> discover with shielded teardown
    client: Client[Any] | None = None
    try:
        s2_t0 = time.monotonic()
        try:
            transport = build_upstream_transport(spec)
            client = Client(transport)
            stages.append(
                ImporterTestStageDTO(
                    stage="connect",
                    status="passed",
                    duration_ms=int((time.monotonic() - s2_t0) * 1000),
                    summary=f"Constructed {item.transport.value} transport",
                    detail={"transport": item.transport.value},
                )
            )
        except Exception as exc:
            stages.append(
                ImporterTestStageDTO(
                    stage="connect",
                    status="failed",
                    duration_ms=int((time.monotonic() - s2_t0) * 1000),
                    summary="Transport construction failed",
                    error=_failure_text(exc, redactor, timeout_s=timeout_s),
                )
            )
            for skipped in ("initialize", "discover"):
                stages.append(
                    ImporterTestStageDTO(
                        stage=skipped,
                        status="skipped",
                        duration_ms=0,
                        summary="Skipped due to earlier failure",
                    )
                )
            return ImporterServerTestResponseDTO(
                ok=False,
                total_duration_ms=int((time.monotonic() - t0) * 1000),
                transport_tested=item.transport,
                stages=stages,
            )

        s3_t0 = time.monotonic()
        try:
            with anyio.fail_after(timeout_s):
                await client.__aenter__()
            init_res = getattr(client, "initialize_result", None)
            proto_ver = getattr(init_res, "protocolVersion", None)
            srv_info = getattr(init_res, "serverInfo", None)
            stages.append(
                ImporterTestStageDTO(
                    stage="initialize",
                    status="passed",
                    duration_ms=int((time.monotonic() - s3_t0) * 1000),
                    summary="MCP initialize handshake succeeded",
                    detail={
                        "protocol_version": proto_ver,
                        "server_info": {
                            "name": getattr(srv_info, "name", None),
                            "version": getattr(srv_info, "version", None),
                        },
                    },
                )
            )
        except Exception as exc:
            stages.append(
                ImporterTestStageDTO(
                    stage="initialize",
                    status="failed",
                    duration_ms=int((time.monotonic() - s3_t0) * 1000),
                    summary="MCP initialize handshake failed",
                    error=_failure_text(exc, redactor, timeout_s=timeout_s),
                )
            )
            stages.append(
                ImporterTestStageDTO(
                    stage="discover",
                    status="skipped",
                    duration_ms=0,
                    summary="Skipped due to earlier failure",
                )
            )
            return ImporterServerTestResponseDTO(
                ok=False,
                total_duration_ms=int((time.monotonic() - t0) * 1000),
                transport_tested=item.transport,
                stages=stages,
            )

        s4_t0 = time.monotonic()
        try:
            with anyio.fail_after(timeout_s):
                tools = await client.list_tools()
            aliased_count = 0
            conflicts: list[str] = []
            for tool in tools:
                ns = format_namespaced_tool_name(item.slug, tool.name)
                if ns.is_aliased:
                    aliased_count += 1
                if ns.exposed_name in RESERVED_META_TOOL_NAMES or ns.exposed_name.startswith(
                    RESERVED_META_TOOL_PREFIX
                ):
                    conflicts.append(ns.exposed_name)
            stages.append(
                ImporterTestStageDTO(
                    stage="discover",
                    status="passed",
                    duration_ms=int((time.monotonic() - s4_t0) * 1000),
                    summary=f"Discovered {len(tools)} tools",
                    detail={
                        "tools_count": len(tools),
                        "aliased_tools_count": aliased_count,
                        "reserved_name_conflicts": conflicts,
                    },
                )
            )
            return ImporterServerTestResponseDTO(
                ok=True,
                total_duration_ms=int((time.monotonic() - t0) * 1000),
                transport_tested=item.transport,
                stages=stages,
                discovered={"tools_count": len(tools)},
                warnings=warnings,
            )
        except Exception as exc:
            stages.append(
                ImporterTestStageDTO(
                    stage="discover",
                    status="failed",
                    duration_ms=int((time.monotonic() - s4_t0) * 1000),
                    summary="Capability discovery failed",
                    error=_failure_text(exc, redactor, timeout_s=timeout_s),
                )
            )
            return ImporterServerTestResponseDTO(
                ok=False,
                total_duration_ms=int((time.monotonic() - t0) * 1000),
                transport_tested=item.transport,
                stages=stages,
            )
    finally:
        if client is not None:
            with anyio.CancelScope(shield=True):
                with suppress(Exception):
                    await client.__aexit__(None, None, None)


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.get(
    "/local-scan",
    response_model=LocalScanResponseDTO,
    operation_id="local_scan_importers",
)
async def local_scan_importers(
    request: Request,
    _principal: AdminAuthDep,
) -> LocalScanResponseDTO:
    """Strictly read-only scan of known local MCP client config paths."""
    sources = _scan_sources_for_request(request)
    return LocalScanResponseDTO(
        sources=[
            LocalScanSourceDTO(
                source_id=s.source_id,
                client_type=s.client_type,
                display_name=s.display_name,
                path=s.path,
                exists=s.exists,
                readable=s.readable,
                server_count=s.server_count,
                error=s.error,
            )
            for s in sources
        ]
    )


@router.post(
    "/parse",
    response_model=ImportParseResponseDTO,
    operation_id="parse_importer_config",
)
async def parse_importer_config(
    request: Request,
    body: ImportParseRequestDTO,
    _principal: AdminAuthDep,
) -> ImportParseResponseDTO:
    """Parse inline text or an allowlisted local-scan source; never returns raw secrets."""
    has_source = body.source_id is not None or body.source_path is not None
    has_content = body.content is not None

    if has_source and has_content:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "Provide either 'content' or 'source_id'/'source_path', not both",
        )
    if not has_source and not has_content:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "Either 'content' or 'source_id'/'source_path' is required",
        )

    effective_format: FormatHint = body.format
    if has_source:
        sources = _scan_sources_for_request(request)
        matched = find_allowlisted_source(
            sources,
            source_id=body.source_id,
            source_path=body.source_path,
        )
        if matched is None:
            if body.source_path is not None:
                raise ApiError(
                    403,
                    "FORBIDDEN",
                    "Requested source_path is not in the allowlisted local-scan paths",
                )
            raise ApiError(
                404,
                "NOT_FOUND",
                f"Unknown local-scan source_id {body.source_id!r}",
            )
        if not matched.exists:
            raise ApiError(404, "NOT_FOUND", f"Config file does not exist: {matched.path}")
        if not matched.readable:
            raise ApiError(403, "FORBIDDEN", f"Config file is not readable: {matched.path}")
        try:
            raw_text = _read_bounded_config_text(Path(matched.path))
        except OSError as exc:
            raise ApiError(403, "FORBIDDEN", f"Cannot read config file: {exc}") from exc
        if effective_format == "auto":
            effective_format = matched.format_hint
    else:
        assert body.content is not None
        _ensure_config_size_within_cap(len(body.content.encode("utf-8")))
        raw_text = body.content

    try:
        parsed = parse_config_content(raw_text, format_hint=effective_format)
    except ConfigParseError as exc:
        raise ApiError(400, "VALIDATION_ERROR", str(exc)) from exc

    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    existing_servers = await UpstreamServerRepository(conn).list_all()
    existing_slugs = {s.slug for s in existing_servers}
    existing_secret_names = {m.name for m in await SecretMetadataRepository(conn).list_all()}

    used_secret_names: set[str] = set()
    candidates: list[ImportCandidateDTO] = []
    for draft in parsed.candidates:
        detection = detect_and_rewrite_secrets(draft, used_names=used_secret_names)
        rewritten = detection.draft
        is_collision = rewritten.slug in existing_slugs
        suggested_rename = (
            _suggest_rename_slug(rewritten.slug, existing_slugs) if is_collision else None
        )

        secret_dtos: list[DetectedSecretDTO] = []
        for det in detection.detected:
            in_vault = (det.secret_name in existing_secret_names) or (
                vault.store.get(det.secret_name) is not None
            )
            secret_dtos.append(
                DetectedSecretDTO(
                    secret_name=det.secret_name,
                    field=det.field,
                    key=det.key,
                    masked_preview=det.masked_preview,
                    already_in_vault=in_vault,
                    reason=det.reason,
                )
            )

        candidates.append(
            ImportCandidateDTO(
                source_key=rewritten.source_key,
                slug=rewritten.slug,
                suggested_rename_slug=suggested_rename,
                display_name=rewritten.display_name,
                collision_status="collision" if is_collision else "new",
                default_action="skip" if is_collision else "create",
                transport=rewritten.transport,
                command=rewritten.command,
                args=rewritten.args,
                cwd=rewritten.cwd,
                env_refs=rewritten.env_refs,
                url=rewritten.url,
                headers_refs=rewritten.headers_refs,
                session_mode=rewritten.session_mode,
                startup_mode=rewritten.startup_mode,
                detected_secrets=secret_dtos,
            )
        )

    return ImportParseResponseDTO(
        detected_format=parsed.detected_format,
        warnings=parsed.warnings,
        candidates=candidates,
    )


@router.post(
    "/commit",
    response_model=ImportCommitResponseDTO,
    operation_id="commit_importer_configs",
)
async def commit_importer_configs(
    request: Request,
    body: ImportCommitRequestDTO,
    _principal: AdminAuthDep,
) -> ImportCommitResponseDTO:
    """Promote approved secrets to Vault, optionally preflight-test, and persist servers."""
    conn = get_db_conn(request)
    vault = get_vault_resolver(request)
    redactor = get_redactor(request)
    registry = get_registry(request)
    policy_engine = get_policy_engine(request)
    pool_health_adapter = get_pool_health_adapter(request)
    supervisor = get_supervisor(request)

    meta_repo = SecretMetadataRepository(conn)
    server_repo = UpstreamServerRepository(conn)

    # 1. Stage inline & local-scan secrets in memory (zero Vault/DB writes until valid)
    staged_secrets: dict[str, tuple[str, str | None]] = {}

    for sec in body.create_secrets:
        validate_secret_name(sec.name)
        redactor.register(sec.value)
        staged_secrets[sec.name] = (sec.value, sec.description)

    if body.promote_local_secrets:
        sources = _scan_sources_for_request(request)
        parsed_cache: dict[
            str,
            dict[str, tuple[Any, dict[tuple[SecretFieldKind, str], tuple[str, str]]]],
        ] = {}

        for promo in body.promote_local_secrets:
            validate_secret_name(promo.secret_name)
            matched = find_allowlisted_source(sources, source_id=promo.source_id)
            if matched is None:
                raise ApiError(
                    403,
                    "FORBIDDEN",
                    f"Source {promo.source_id!r} is not in the allowlisted local-scan paths",
                )
            if not matched.exists:
                raise ApiError(404, "NOT_FOUND", f"Config file does not exist: {matched.path}")
            if not matched.readable:
                raise ApiError(403, "FORBIDDEN", f"Config file is not readable: {matched.path}")

            if promo.source_id not in parsed_cache:
                try:
                    raw_text = _read_bounded_config_text(Path(matched.path))
                except OSError as exc:
                    raise ApiError(403, "FORBIDDEN", f"Cannot read config file: {exc}") from exc
                parsed = parse_config_content(raw_text, format_hint=matched.format_hint)
                by_key: dict[
                    str,
                    tuple[Any, dict[tuple[SecretFieldKind, str], tuple[str, str]]],
                ] = {}
                for draft in parsed.candidates:
                    det = detect_and_rewrite_secrets(draft)
                    by_key[draft.source_key] = (draft, det.extracted_values)
                parsed_cache[promo.source_id] = by_key

            entry = parsed_cache[promo.source_id].get(promo.source_key)
            if entry is None:
                raise ApiError(
                    404,
                    "NOT_FOUND",
                    f"Server {promo.source_key!r} not found in source {promo.source_id!r}",
                )
            orig_draft, extracted = entry
            if (promo.field, promo.key) in extracted:
                _, raw_val = extracted[(promo.field, promo.key)]
            else:
                mapping = (
                    orig_draft.env_refs
                    if promo.field == "env_refs"
                    else orig_draft.headers_refs
                )
                if promo.key not in mapping:
                    raise ApiError(
                        404,
                        "NOT_FOUND",
                        f"Key {promo.key!r} not found in {promo.field} for {promo.source_key!r}",
                    )
                raw_val = mapping[promo.key]

            redactor.register(raw_val)
            staged_secrets[promo.secret_name] = (raw_val, promo.description)

    # 2. Optional parallel 4-stage preflight tests using read-only staged overlay
    preflight_vault = (
        VaultResolver(
            _StagedSecretStore(vault.store, {k: v[0] for k, v in staged_secrets.items()}),
            vault.env_loader,
            redactor=redactor,
        )
        if staged_secrets
        else vault
    )
    test_results: dict[int, ImporterServerTestResponseDTO] = {}
    if body.test_before_import:
        sem = asyncio.Semaphore(4)

        async def _guarded_test(idx: int, item: ImportCommitItemDTO) -> None:
            async with sem:
                test_results[idx] = await _run_preflight_test(
                    item=item,
                    vault_resolver=preflight_vault,
                    redactor=redactor,
                )

        await asyncio.gather(
            *(
                _guarded_test(idx, item)
                for idx, item in enumerate(body.items)
                if item.action != "skip"
            )
        )

    # 3. Validate all items before writing secrets to Vault/DB
    results_by_idx: dict[int, ImportCommitResultDTO] = {}
    valid_items: list[tuple[int, ImportCommitItemDTO, ImporterServerTestResponseDTO | None]] = []
    skipped_count = 0
    failed_count = 0
    has_non_skipped = False
    referenced_by_any_item: set[str] = set()
    referenced_by_valid_items: set[str] = set()
    seen_slugs: set[str] = set()

    for idx, item in enumerate(body.items):
        if item.action == "skip":
            skipped_count += 1
            results_by_idx[idx] = ImportCommitResultDTO(
                slug=item.slug,
                action=item.action,
                status="skipped",
            )
            continue

        has_non_skipped = True
        item_refs = _extract_item_secret_refs(item)
        referenced_by_any_item.update(item_refs)

        preflight = test_results.get(idx)
        if preflight is not None and not preflight.ok and not body.commit_on_test_failure:
            failed_count += 1
            failed_stage = next((s for s in preflight.stages if s.status == "failed"), None)
            results_by_idx[idx] = ImportCommitResultDTO(
                slug=item.slug,
                action=item.action,
                status="failed",
                test_result=preflight,
                error=(failed_stage.error if failed_stage else "Preflight test failed"),
            )
            continue

        try:
            validate_server_slug(item.slug)
            _validate_transport_config(
                transport=item.transport,
                command=item.command,
                args=item.args,
                cwd=item.cwd,
                env_refs=item.env_refs,
                url=item.url,
                headers_refs=item.headers_refs,
            )
        except (ApiError, ValueError) as exc:
            failed_count += 1
            results_by_idx[idx] = ImportCommitResultDTO(
                slug=item.slug,
                action=item.action,
                status="failed",
                test_result=preflight,
                error=_scrub_text(str(exc), redactor),
            )
            continue

        existing = await server_repo.get_by_slug(item.slug)
        if existing is not None or item.slug in seen_slugs:
            failed_count += 1
            results_by_idx[idx] = ImportCommitResultDTO(
                slug=item.slug,
                action=item.action,
                status="failed",
                test_result=preflight,
                error=f"Upstream server slug {item.slug!r} already exists",
            )
            continue

        seen_slugs.add(item.slug)
        referenced_by_valid_items.update(item_refs)
        valid_items.append((idx, item, preflight))

    # 4. Promote only secrets needed by valid items (or all staged if no non-skipped items)
    secrets_to_commit: dict[str, tuple[str, str | None]] = {}
    if valid_items:
        for name, sec_tuple in staged_secrets.items():
            if name in referenced_by_valid_items or name not in referenced_by_any_item:
                secrets_to_commit[name] = sec_tuple
    elif not has_non_skipped:
        secrets_to_commit = dict(staged_secrets)

    secrets_created: list[str] = []
    secret_snapshots: list[tuple[str, str | None, SecretMetadata | None]] = []
    imported_count = 0
    any_imported = False

    try:
        for name, (raw_val, description) in secrets_to_commit.items():
            prev_val = vault.store.get(name)
            prev_meta = await meta_repo.get(name)
            secret_snapshots.append((name, prev_val, prev_meta))
            vault.store.set(name, raw_val)
            await meta_repo.upsert(
                name=name,
                backend=VaultBackend(vault.active_backend.value),
                description=description,
            )
            secrets_created.append(name)

        # 5. Persist valid items & hot-reload
        for idx, item, preflight in valid_items:
            created = await server_repo.create(
                slug=item.slug,
                display_name=(item.display_name or item.slug).strip() or item.slug,
                transport=item.transport,
                enabled=item.enabled,
                command=item.command,
                args_json=json.dumps(item.args),
                cwd=item.cwd,
                env_refs_json=json.dumps(item.env_refs),
                url=item.url,
                headers_refs_json=json.dumps(item.headers_refs),
                session_mode=item.session_mode,
                startup_mode=item.startup_mode,
                max_sessions=(
                    PER_SESSION_IMPORT_LIMIT if item.session_mode is SessionMode.PER_SESSION else 3
                ),
            )
            if created.enabled:
                await _add_to_registry_isolated(
                    server=created,
                    registry=registry,
                    vault_resolver=vault,
                    pool_health_adapter=pool_health_adapter,
                    supervisor=supervisor,
                    redactor=redactor,
                    replace_if_exists=False,
                )
            any_imported = True
            imported_count += 1
            server_dto = await _to_server_dto(request, created, include_stderr=False)
            results_by_idx[idx] = ImportCommitResultDTO(
                slug=created.slug,
                action=item.action,
                status="imported",
                server=server_dto,
                test_result=preflight,
            )
    except Exception:
        # Roll back promoted secrets on unexpected persistence/reload failure
        for name, prev_val, prev_meta in reversed(secret_snapshots):
            with suppress(Exception):
                if prev_val is None:
                    vault.store.delete(name)
                else:
                    vault.store.set(name, prev_val)
            with suppress(Exception):
                if prev_meta is None:
                    await meta_repo.delete(name)
                else:
                    await meta_repo.upsert(
                        name=name,
                        backend=prev_meta.backend,
                        description=prev_meta.description,
                    )
        raise

    if any_imported:
        await _reload_policy(conn, policy_engine)

    results = [results_by_idx[idx] for idx in range(len(body.items))]

    return ImportCommitResponseDTO(
        secrets_created=secrets_created,
        imported_count=imported_count,
        skipped_count=skipped_count,
        failed_count=failed_count,
        results=results,
    )
