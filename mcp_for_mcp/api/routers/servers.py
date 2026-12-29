"""Upstream Servers CRUD & lifecycle router (`/api/v1/servers*`)."""

from __future__ import annotations

import json
import math
import re
import time
from collections.abc import Mapping
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import aiosqlite
from fastapi import APIRouter, Query, Request, status

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_policy_engine,
    get_pool,
    get_pool_health_adapter,
    get_redactor,
    get_registry,
    get_supervisor,
    get_vault_resolver,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.schemas import (
    ServerTemplateDTO,
    ServerTemplateListResponse,
    TemplateRequiredSecretDTO,
    UpstreamRuntimeStatusDTO,
    UpstreamServerCreateRequest,
    UpstreamServerDeleteResponse,
    UpstreamServerDTO,
    UpstreamServerListResponse,
    UpstreamServerStderrResponse,
    UpstreamServerSyncResponse,
    UpstreamServerUpdateRequest,
)
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AgentRepository,
    ClientTokenRepository,
    MachineRepository,
    StartupMode,
    UpstreamHealthState,
    UpstreamServer,
    UpstreamServerRepository,
    UpstreamTransport,
)
from mcp_for_mcp.engine.registry import DrainableProvider, UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec, _validate_http_url
from mcp_for_mcp.supervisor.env_sanitizer import validate_argv
from mcp_for_mcp.supervisor.health import HealthSnapshot, HealthTracker, PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import ServerNotRegisteredError, StdioProcessPool
from mcp_for_mcp.supervisor.reconnector import (
    HttpSessionReconnector,
    UpstreamSupervisor,
    make_remote_ping_fn,
)
from mcp_for_mcp.vault.base import (
    InvalidSecretNameError,
    InvalidSecretRefError,
    validate_env_var_name,
    validate_secret_name,
)
from mcp_for_mcp.vault.redactor import SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver

router = APIRouter(prefix="/servers", tags=["servers"])

_PLACEHOLDER_RE = re.compile(r"\$\{([^}]*)\}")
_BARE_REF_RE = re.compile(r"^(secret|env):(.+)$")

_HOST_LOCALITY_NOTICE = (
    "Runs on the MCP for MCP host machine; filesystem and git paths refer to the host."
)

_CURATED_TEMPLATES: tuple[ServerTemplateDTO, ...] = (
    ServerTemplateDTO(
        id="filesystem",
        slug_suggestion="filesystem",
        display_name="Filesystem",
        description="Read and write files inside explicitly allowed host directories.",
        transport=UpstreamTransport.STDIO,
        command="npx",
        args=["-y", "@modelcontextprotocol/server-filesystem", "/path/to/dir"],
        host_locality_notice=_HOST_LOCALITY_NOTICE,
    ),
    ServerTemplateDTO(
        id="git",
        slug_suggestion="git",
        display_name="Git",
        description="Inspect and query local Git repositories on the gateway host.",
        transport=UpstreamTransport.STDIO,
        command="uvx",
        args=["mcp-server-git", "--repository", "/path/to/repo"],
        host_locality_notice=_HOST_LOCALITY_NOTICE,
    ),
    ServerTemplateDTO(
        id="fetch",
        slug_suggestion="fetch",
        display_name="Fetch",
        description="Fetch web pages and convert HTML to Markdown.",
        transport=UpstreamTransport.STDIO,
        command="uvx",
        args=["mcp-server-fetch"],
    ),
    ServerTemplateDTO(
        id="memory",
        slug_suggestion="memory",
        display_name="Memory",
        description="Persistent knowledge-graph memory server.",
        transport=UpstreamTransport.STDIO,
        command="npx",
        args=["-y", "@modelcontextprotocol/server-memory"],
    ),
    ServerTemplateDTO(
        id="github",
        slug_suggestion="github",
        display_name="GitHub",
        description="Interact with GitHub repositories, issues, and pull requests.",
        transport=UpstreamTransport.STDIO,
        command="npx",
        args=["-y", "@modelcontextprotocol/server-github"],
        env_refs={"GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:github_pat}"},
        required_secrets=[
            TemplateRequiredSecretDTO(
                name="github_pat",
                env_key="GITHUB_PERSONAL_ACCESS_TOKEN",
                description="GitHub Personal Access Token",
                placeholder="ghp_...",
            )
        ],
    ),
    ServerTemplateDTO(
        id="playwright",
        slug_suggestion="playwright",
        display_name="Playwright",
        description="Browser automation and inspection via Playwright MCP.",
        transport=UpstreamTransport.STDIO,
        command="npx",
        args=["-y", "@playwright/mcp@latest"],
    ),
    ServerTemplateDTO(
        id="custom_stdio",
        slug_suggestion="custom-stdio",
        display_name="Custom Stdio",
        description="Any local command-line MCP server speaking stdio.",
        transport=UpstreamTransport.STDIO,
        command="python",
        args=["-m", "my_mcp_server"],
    ),
    ServerTemplateDTO(
        id="custom_http",
        slug_suggestion="custom-http",
        display_name="Custom Streamable HTTP",
        description="Remote MCP server exposed over Streamable HTTP.",
        transport=UpstreamTransport.STREAMABLE_HTTP,
        url="https://example.com/mcp",
    ),
)


def _validate_ref_mapping(refs: Mapping[str, str], field_name: str) -> None:
    for key, template in refs.items():
        if not key or not key.strip():
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"{field_name} contains an empty key",
                details={"field": field_name},
            )
        if "${" not in template:
            continue
        for match in _PLACEHOLDER_RE.finditer(template):
            inner = match.group(1)
            parsed = _BARE_REF_RE.match(inner)
            if not parsed:
                raise ApiError(
                    400,
                    "INVALID_SECRET_REF",
                    f"Invalid placeholder '${{{inner}}}' in {field_name}[{key!r}]",
                    details={"field": field_name, "key": key},
                )
            kind, target = parsed.group(1), parsed.group(2)
            try:
                if kind == "secret":
                    validate_secret_name(target)
                else:
                    validate_env_var_name(target)
            except (InvalidSecretNameError, InvalidSecretRefError) as exc:
                raise ApiError(
                    400,
                    "INVALID_SECRET_REF",
                    str(exc),
                    details={"field": field_name, "key": key},
                ) from exc


def _validate_transport_config(
    *,
    transport: UpstreamTransport,
    command: str | None,
    args: list[str],
    cwd: str | None,
    env_refs: dict[str, str],
    url: str | None,
    headers_refs: dict[str, str],
) -> None:
    if transport == UpstreamTransport.STDIO:
        try:
            validate_argv(command, args)
        except ValueError as exc:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                str(exc),
                details={"field": "command"},
            ) from exc
        if url is not None:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                "stdio transport must not specify url",
                details={"field": "url"},
            )
        if headers_refs:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                "stdio transport must not specify headers_refs",
                details={"field": "headers_refs"},
            )
    else:
        try:
            _validate_http_url(url, transport.value)
        except ValueError as exc:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                str(exc),
                details={"field": "url"},
            ) from exc
        if command is not None or cwd is not None:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"{transport.value} transport must not specify command or cwd",
                details={"field": "command"},
            )
        if args:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"{transport.value} transport must not specify args",
                details={"field": "args"},
            )
        if env_refs:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"{transport.value} transport must not specify env_refs",
                details={"field": "env_refs"},
            )

    _validate_ref_mapping(env_refs, "env_refs")
    _validate_ref_mapping(headers_refs, "headers_refs")


def _mono_to_utc_iso(mono_ts: float | None) -> str | None:
    if mono_ts is None:
        return None
    delta_s = max(0.0, time.monotonic() - mono_ts)
    dt = datetime.now(UTC) - timedelta(seconds=delta_s)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _safe_json_loads(raw: str | None, default: Any) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


async def _reload_policy(conn: aiosqlite.Connection, policy_engine: PolicyEngine) -> None:
    await policy_engine.reload(
        server_repo=UpstreamServerRepository(conn),
        machine_repo=MachineRepository(conn),
        agent_repo=AgentRepository(conn),
        token_repo=ClientTokenRepository(conn),
        rule_repo=AccessRuleRepository(conn),
    )


def _resolve_upstream_spec(server: UpstreamServer, vault_resolver: VaultResolver) -> UpstreamSpec:
    env_refs: dict[str, str] = _safe_json_loads(server.env_refs_json, {})
    headers_refs: dict[str, str] = _safe_json_loads(server.headers_refs_json, {})
    resolved_env = vault_resolver.resolve_mapping(env_refs) if env_refs else {}
    resolved_headers = vault_resolver.resolve_mapping(headers_refs) if headers_refs else {}
    return UpstreamSpec.from_server(
        server,
        resolved_env=resolved_env,
        resolved_headers=resolved_headers,
    )


async def _register_supervisor_tracker(
    server: UpstreamServer,
    registry: UpstreamRegistry,
    supervisor: UpstreamSupervisor | None,
    pool_health_adapter: PoolHealthAdapter | None,
    spec: UpstreamSpec,
    *,
    existing_tracker: HealthTracker | None = None,
) -> HealthTracker | None:
    if spec.transport == "stdio":
        if supervisor is None or pool_health_adapter is None:
            return None
        try:
            tracker = pool_health_adapter.get_tracker(spec.slug)
        except Exception:
            return None

        async def _ping() -> bool:
            async with pool_health_adapter.acquire_shared(spec.slug) as client, client:
                return bool(await client.ping())

        ping_fn = (
            _ping
            if spec.session_mode == "shared_pool" and server.ping_interval_s > 0
            else None
        )
        with suppress(Exception):
            supervisor.register(
                tracker,
                ping_fn=ping_fn,
                ping_interval_s=float(server.ping_interval_s),
            )
        return tracker

    # Remote streamable_http / sse: attach uniform HealthTracker + periodic ping.
    if supervisor is not None:
        await supervisor.close_upstream(spec.slug)
    tracker = existing_tracker or HealthTracker(
        spec.slug,
        enabled=True,
        startup_mode=server.startup_mode.value,
        restart_policy=server.restart_policy.value,
    )
    if tracker.state == UpstreamHealthState.DISABLED:
        tracker.enable("re_enabled_via_api")
    reconnector = HttpSessionReconnector(spec, tracker)
    ping_fn = make_remote_ping_fn(reconnector) if server.ping_interval_s > 0 else None
    if supervisor is not None:
        supervisor.register(
            tracker,
            ping_fn=ping_fn,
            close_fn=reconnector.close,
            ping_interval_s=float(server.ping_interval_s),
        )
    registry.set_health_tracker(spec.slug, tracker)
    return tracker


async def _add_to_registry_isolated(
    *,
    server: UpstreamServer,
    registry: UpstreamRegistry,
    vault_resolver: VaultResolver,
    pool_health_adapter: PoolHealthAdapter | None,
    supervisor: UpstreamSupervisor | None,
    redactor: SecretRedactor,
    replace_if_exists: bool = False,
) -> None:
    existing_remote_tracker: HealthTracker | None = None
    if (
        server.transport != UpstreamTransport.STDIO
        and supervisor is not None
        and supervisor.has_upstream(server.slug)
    ):
        existing_remote_tracker = supervisor.get_tracker(server.slug)
        existing_remote_tracker.startup_mode = server.startup_mode.value
        existing_remote_tracker.restart_policy = server.restart_policy.value

    try:
        spec = _resolve_upstream_spec(server, vault_resolver)
        should_sync = server.startup_mode == StartupMode.EAGER
        is_remote = spec.transport != "stdio"
        await registry.add_upstream(
            spec,
            server_id=server.id,
            sync_catalog=(should_sync and not is_remote),
            broadcast=(not is_remote or not should_sync),
            replace_if_exists=replace_if_exists,
        )
        tracker = await _register_supervisor_tracker(
            server,
            registry,
            supervisor,
            pool_health_adapter,
            spec,
            existing_tracker=existing_remote_tracker if is_remote else None,
        )
        if is_remote and should_sync:
            sync_res = await registry.sync_server_catalog(spec.slug)
            if tracker is not None and tracker.state in (
                UpstreamHealthState.UNKNOWN,
                UpstreamHealthState.STARTING,
                UpstreamHealthState.RESTARTING,
            ):
                if sync_res.ok:
                    tracker.record_success("catalog_sync_ok")
                else:
                    tracker.record_transient_error(
                        redactor.scrub_str("; ".join(sync_res.errors))
                    )
            await registry.broadcast_tools_changed(reason=f"upstream_added:{spec.slug}")
    except Exception as exc:
        err_msg = redactor.scrub_str(str(exc))
        failed_tracker: HealthTracker | None = None
        if pool_health_adapter is not None and server.transport == UpstreamTransport.STDIO:
            with suppress(KeyError):
                failed_tracker = pool_health_adapter.get_tracker(server.slug)
        if (
            failed_tracker is None
            and supervisor is not None
            and supervisor.has_upstream(server.slug)
        ):
            failed_tracker = supervisor.get_tracker(server.slug)
        if failed_tracker is None:
            failed_tracker = HealthTracker(
                server.slug,
                enabled=True,
                startup_mode=server.startup_mode.value,
                restart_policy=server.restart_policy.value,
            )
        with suppress(Exception):
            failed_tracker.record_transient_error(
                f"startup_failed:{err_msg}",
                is_fatal=True,
            )
        if supervisor is not None:
            supervisor.register(
                failed_tracker,
                ping_interval_s=float(server.ping_interval_s),
            )
        registry.set_health_tracker(server.slug, failed_tracker)


async def _build_runtime_status(
    *,
    conn: aiosqlite.Connection,
    server: UpstreamServer,
    registry: UpstreamRegistry,
    pool: StdioProcessPool | None,
    pool_health_adapter: PoolHealthAdapter | None,
    supervisor: UpstreamSupervisor | None,
    redactor: SecretRedactor,
) -> UpstreamRuntimeStatusDTO:
    snapshot: HealthSnapshot | None = None
    if server.enabled:
        tracker: Any = None
        if pool_health_adapter is not None:
            with suppress(Exception):
                tracker = pool_health_adapter.get_tracker(server.slug)
        if tracker is None and supervisor is not None:
            with suppress(Exception):
                tracker = supervisor.get_tracker(server.slug)
        if tracker is None:
            tracker = registry.get_health_tracker(server.slug)
        if tracker is not None and hasattr(tracker, "snapshot"):
            snapshot = tracker.snapshot()
        elif tracker is not None and hasattr(tracker, "state"):
            snapshot = None

    if not server.enabled:
        health_state = UpstreamHealthState.DISABLED
    elif snapshot is not None:
        health_state = snapshot.state
    elif registry.get_spec(server.slug) is not None:
        health_state = UpstreamHealthState.HEALTHY
    else:
        health_state = UpstreamHealthState.UNKNOWN

    active_sessions = 0
    if server.enabled:
        if pool is not None and server.transport == UpstreamTransport.STDIO:
            active_sessions = pool.stats().per_server_counts.get(server.slug, 0)
        elif registry.get_spec(server.slug) is not None:
            active_sessions = 1

    provider = registry.aggregate.get_upstream(server.slug)
    in_flight_calls = provider.in_flight if isinstance(provider, DrainableProvider) else 0

    tool_row = await (
        await conn.execute(
            "SELECT COUNT(*) AS cnt, "
            "COALESCE(SUM(CASE WHEN is_aliased = 1 THEN 1 ELSE 0 END), 0) AS aliased "
            "FROM discovered_tools WHERE server_id = ?",
            (server.id,),
        )
    ).fetchone()
    res_row = await (
        await conn.execute(
            "SELECT COUNT(*) AS cnt FROM discovered_resources WHERE server_id = ?",
            (server.id,),
        )
    ).fetchone()
    prompt_row = await (
        await conn.execute(
            "SELECT COUNT(*) AS cnt FROM discovered_prompts WHERE server_id = ?",
            (server.id,),
        )
    ).fetchone()

    cutoff_24h = (
        (datetime.now(UTC) - timedelta(hours=24))
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    lat_rows = list(
        await (
            await conn.execute(
                "SELECT duration_ms FROM audit_logs "
                "WHERE server_slug = ? AND ts >= ? ORDER BY duration_ms ASC",
                (server.slug, cutoff_24h),
            )
        ).fetchall()
    )
    p95_latency_ms: int | None = None
    if lat_rows:
        idx = max(0, math.ceil(0.95 * len(lat_rows)) - 1)
        p95_latency_ms = int(lat_rows[idx]["duration_ms"])

    breaker_val: Literal["closed", "open", "half_open"] = "closed"
    if snapshot is not None:
        raw_b = snapshot.breaker_state.value
        if raw_b in ("closed", "open", "half_open"):
            breaker_val = raw_b  # type: ignore[assignment]

    last_err = (
        redactor.scrub_str(snapshot.last_error)
        if snapshot and snapshot.last_error
        else None
    )
    return UpstreamRuntimeStatusDTO(
        health_state=health_state,
        breaker_state=breaker_val,
        crashes_in_window=snapshot.crashes_in_window if snapshot else 0,
        consecutive_failures=snapshot.consecutive_failures if snapshot else 0,
        restart_attempts=snapshot.restart_attempts if snapshot else 0,
        last_error=last_err,
        last_transition_at=_mono_to_utc_iso(snapshot.last_transition_at) if snapshot else None,
        last_success_at=_mono_to_utc_iso(snapshot.last_success_at) if snapshot else None,
        last_failure_at=_mono_to_utc_iso(snapshot.last_failure_at) if snapshot else None,
        has_started=snapshot.has_started if snapshot else False,
        session_dead=snapshot.session_dead if snapshot else False,
        active_sessions=active_sessions,
        in_flight_calls=in_flight_calls,
        tool_count=int(tool_row["cnt"]) if tool_row else 0,
        resource_count=int(res_row["cnt"]) if res_row else 0,
        prompt_count=int(prompt_row["cnt"]) if prompt_row else 0,
        aliased_tool_count=int(tool_row["aliased"]) if tool_row else 0,
        p95_latency_ms=p95_latency_ms,
    )


def _read_stderr_lines(
    pool: StdioProcessPool | None,
    slug: str,
    limit: int,
) -> tuple[list[str], int, int]:
    if pool is None:
        return [], 1000, 0
    try:
        buf = pool.get_stderr_buffer(slug)
    except ServerNotRegisteredError:
        return [], 1000, 0
    return buf.lines(limit=limit), buf.max_lines, len(buf)


async def _to_server_dto(
    request: Request,
    server: UpstreamServer,
    *,
    include_stderr: bool = False,
) -> UpstreamServerDTO:
    conn = get_db_conn(request)
    registry = get_registry(request)
    pool = get_pool(request)
    pool_health_adapter = get_pool_health_adapter(request)
    supervisor = get_supervisor(request)
    redactor = get_redactor(request)

    runtime = await _build_runtime_status(
        conn=conn,
        server=server,
        registry=registry,
        pool=pool,
        pool_health_adapter=pool_health_adapter,
        supervisor=supervisor,
        redactor=redactor,
    )
    stderr_tail: list[str] | None = None
    if include_stderr:
        stderr_tail, _, _ = _read_stderr_lines(pool, server.slug, 50)

    return UpstreamServerDTO(
        id=server.id,
        slug=server.slug,
        namespace_prefix=f"{server.slug}__",
        display_name=server.display_name,
        transport=server.transport,
        enabled=server.enabled,
        command=server.command,
        args=_safe_json_loads(server.args_json, []),
        cwd=server.cwd,
        env_refs=_safe_json_loads(server.env_refs_json, {}),
        url=server.url,
        headers_refs=_safe_json_loads(server.headers_refs_json, {}),
        accept_encoding_identity=server.accept_encoding_identity,
        oauth_config=_safe_json_loads(server.oauth_config_json, None),
        session_mode=server.session_mode,
        startup_mode=server.startup_mode,
        request_timeout_s=server.request_timeout_s,
        ping_interval_s=server.ping_interval_s,
        max_sessions=server.max_sessions,
        restart_policy=server.restart_policy,
        tags=_safe_json_loads(server.tags_json, []),
        created_at=server.created_at,
        updated_at=server.updated_at,
        runtime=runtime,
        stderr_tail=stderr_tail,
    )


@router.get(
    "",
    operation_id="list_servers",
    response_model=UpstreamServerListResponse,
)
async def list_servers(
    request: Request,
    _principal: AdminAuthDep,
    enabled: bool | None = None,
    transport: UpstreamTransport | None = None,
    health: UpstreamHealthState | None = None,
    tag: str | None = None,
    q: str | None = None,
    sort_by: Literal["slug", "display_name", "created_at", "updated_at"] = Query(default="slug"),
    sort_dir: Literal["asc", "desc"] = Query(default="asc"),
) -> UpstreamServerListResponse:
    conn = get_db_conn(request)
    servers = await UpstreamServerRepository(conn).list_all()
    dtos: list[UpstreamServerDTO] = []
    q_lower = q.strip().lower() if q else None

    for srv in servers:
        if enabled is not None and srv.enabled != enabled:
            continue
        if transport is not None and srv.transport != transport:
            continue
        if q_lower:
            haystack = " ".join(
                p for p in (srv.slug, srv.display_name, srv.command or "", srv.url or "") if p
            ).lower()
            if q_lower not in haystack:
                continue
        dto = await _to_server_dto(request, srv, include_stderr=False)
        if health is not None and dto.runtime.health_state != health:
            continue
        if tag is not None and tag not in dto.tags:
            continue
        dtos.append(dto)

    dtos.sort(key=lambda d: getattr(d, sort_by), reverse=(sort_dir == "desc"))
    return UpstreamServerListResponse(items=dtos, total=len(dtos))


@router.get(
    "/templates",
    operation_id="list_server_templates",
    response_model=ServerTemplateListResponse,
)
async def list_server_templates(
    _principal: AdminAuthDep,
) -> ServerTemplateListResponse:
    items = list(_CURATED_TEMPLATES)
    return ServerTemplateListResponse(items=items, total=len(items))


@router.post(
    "",
    operation_id="create_server",
    response_model=UpstreamServerDTO,
    status_code=status.HTTP_201_CREATED,
)
async def create_server(
    request: Request,
    body: UpstreamServerCreateRequest,
    _principal: AdminAuthDep,
) -> UpstreamServerDTO:
    _validate_transport_config(
        transport=body.transport,
        command=body.command,
        args=body.args,
        cwd=body.cwd,
        env_refs=body.env_refs,
        url=body.url,
        headers_refs=body.headers_refs,
    )

    conn = get_db_conn(request)
    repo = UpstreamServerRepository(conn)
    if await repo.get_by_slug(body.slug) is not None:
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Upstream server slug {body.slug!r} already exists",
            details={"field": "slug"},
        )

    created = await repo.create(
        slug=body.slug,
        display_name=body.display_name.strip(),
        transport=body.transport,
        enabled=body.enabled,
        command=body.command,
        args_json=json.dumps(body.args),
        cwd=body.cwd,
        env_refs_json=json.dumps(body.env_refs),
        url=body.url,
        headers_refs_json=json.dumps(body.headers_refs),
        accept_encoding_identity=body.accept_encoding_identity,
        oauth_config_json=(
            json.dumps(body.oauth_config) if body.oauth_config is not None else None
        ),
        session_mode=body.session_mode,
        startup_mode=body.startup_mode,
        request_timeout_s=body.request_timeout_s,
        ping_interval_s=body.ping_interval_s,
        max_sessions=body.max_sessions,
        restart_policy=body.restart_policy,
        tags_json=json.dumps(body.tags),
    )

    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)

    if created.enabled:
        await _add_to_registry_isolated(
            server=created,
            registry=get_registry(request),
            vault_resolver=get_vault_resolver(request),
            pool_health_adapter=get_pool_health_adapter(request),
            supervisor=get_supervisor(request),
            redactor=get_redactor(request),
        )
    else:
        supervisor = get_supervisor(request)
        if supervisor is not None:
            supervisor.register(
                HealthTracker(
                    created.slug,
                    enabled=False,
                    startup_mode=created.startup_mode.value,
                    restart_policy=created.restart_policy.value,
                )
            )

    return await _to_server_dto(request, created, include_stderr=False)


@router.get(
    "/{server_id}",
    operation_id="get_server",
    response_model=UpstreamServerDTO,
)
async def get_server(
    request: Request,
    server_id: str,
    _principal: AdminAuthDep,
) -> UpstreamServerDTO:
    conn = get_db_conn(request)
    srv = await UpstreamServerRepository(conn).get_by_id(server_id)
    if srv is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")
    return await _to_server_dto(request, srv, include_stderr=True)


@router.patch(
    "/{server_id}",
    operation_id="update_server",
    response_model=UpstreamServerDTO,
)
async def update_server(
    request: Request,
    server_id: str,
    body: UpstreamServerUpdateRequest,
    _principal: AdminAuthDep,
) -> UpstreamServerDTO:
    conn = get_db_conn(request)
    repo = UpstreamServerRepository(conn)
    existing = await repo.get_by_id(server_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")

    raw_updates = body.model_dump(exclude_unset=True)
    if (
        "slug" in raw_updates
        and raw_updates["slug"] != existing.slug
        and await repo.get_by_slug(raw_updates["slug"]) is not None
    ):
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Upstream server slug {raw_updates['slug']!r} already exists",
            details={"field": "slug"},
        )

    next_transport = raw_updates.get("transport", existing.transport)
    next_command = raw_updates.get("command", existing.command)
    next_args = raw_updates.get("args", _safe_json_loads(existing.args_json, []))
    next_cwd = raw_updates.get("cwd", existing.cwd)
    next_env_refs = raw_updates.get("env_refs", _safe_json_loads(existing.env_refs_json, {}))
    next_url = raw_updates.get("url", existing.url)
    next_headers_refs = raw_updates.get(
        "headers_refs", _safe_json_loads(existing.headers_refs_json, {})
    )

    _validate_transport_config(
        transport=next_transport,
        command=next_command,
        args=next_args,
        cwd=next_cwd,
        env_refs=next_env_refs,
        url=next_url,
        headers_refs=next_headers_refs,
    )

    db_updates: dict[str, Any] = {}
    json_field_map = {
        "args": "args_json",
        "env_refs": "env_refs_json",
        "headers_refs": "headers_refs_json",
        "oauth_config": "oauth_config_json",
        "tags": "tags_json",
    }
    for key, val in raw_updates.items():
        if key == "display_name" and isinstance(val, str):
            db_updates[key] = val.strip()
        elif key in json_field_map:
            db_updates[json_field_map[key]] = (
                json.dumps(val) if val is not None else None
            )
        else:
            db_updates[key] = val

    updated = await repo.update(server_id, **db_updates) if db_updates else existing
    assert updated is not None

    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)

    registry = get_registry(request)
    pool_health_adapter = get_pool_health_adapter(request)
    supervisor = get_supervisor(request)
    vault_resolver = get_vault_resolver(request)
    redactor = get_redactor(request)

    if existing.enabled and not updated.enabled:
        await registry.remove_upstream(existing.slug, broadcast=True, wait_for_drain=False)
        if pool_health_adapter is not None:
            with suppress(Exception):
                pool_health_adapter.get_tracker(existing.slug).disable("disabled_via_api")
        if supervisor is not None:
            if supervisor.has_upstream(existing.slug):
                disabled_tracker = supervisor.get_tracker(existing.slug)
                await supervisor.close_upstream(existing.slug)
                disabled_tracker.disable("disabled_via_api")
            else:
                disabled_tracker = HealthTracker(
                    updated.slug,
                    enabled=False,
                    startup_mode=updated.startup_mode.value,
                    restart_policy=updated.restart_policy.value,
                )
            disabled_tracker.server_slug = updated.slug
            disabled_tracker.startup_mode = updated.startup_mode.value
            disabled_tracker.restart_policy = updated.restart_policy.value
            supervisor.register(disabled_tracker)
    elif not existing.enabled and not updated.enabled and existing.slug != updated.slug:
        if supervisor is not None:
            await supervisor.close_upstream(existing.slug)
            supervisor.register(
                HealthTracker(
                    updated.slug,
                    enabled=False,
                    startup_mode=updated.startup_mode.value,
                    restart_policy=updated.restart_policy.value,
                )
            )
    elif not existing.enabled and updated.enabled:
        await _add_to_registry_isolated(
            server=updated,
            registry=registry,
            vault_resolver=vault_resolver,
            pool_health_adapter=pool_health_adapter,
            supervisor=supervisor,
            redactor=redactor,
        )
    elif existing.enabled and updated.enabled:
        if existing.slug != updated.slug:
            await registry.remove_upstream(existing.slug, broadcast=False, wait_for_drain=False)
            if supervisor is not None:
                await supervisor.close_upstream(existing.slug)
            await _add_to_registry_isolated(
                server=updated,
                registry=registry,
                vault_resolver=vault_resolver,
                pool_health_adapter=pool_health_adapter,
                supervisor=supervisor,
                redactor=redactor,
            )
        else:
            await _add_to_registry_isolated(
                server=updated,
                registry=registry,
                vault_resolver=vault_resolver,
                pool_health_adapter=pool_health_adapter,
                supervisor=supervisor,
                redactor=redactor,
                replace_if_exists=True,
            )

    return await _to_server_dto(request, updated, include_stderr=False)


@router.delete(
    "/{server_id}",
    operation_id="delete_server",
    response_model=UpstreamServerDeleteResponse,
)
async def delete_server(
    request: Request,
    server_id: str,
    _principal: AdminAuthDep,
) -> UpstreamServerDeleteResponse:
    conn = get_db_conn(request)
    repo = UpstreamServerRepository(conn)
    existing = await repo.get_by_id(server_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")

    registry = get_registry(request)
    await registry.remove_upstream(existing.slug, broadcast=True, wait_for_drain=False)
    supervisor = get_supervisor(request)
    if supervisor is not None:
        await supervisor.close_upstream(existing.slug)

    await repo.delete(server_id)
    await _reload_policy(conn, get_policy_engine(request))

    return UpstreamServerDeleteResponse(
        id=existing.id,
        slug=existing.slug,
        deleted=True,
        draining=True,
    )


@router.post(
    "/{server_id}/restart",
    operation_id="restart_server",
    response_model=UpstreamServerDTO,
)
async def restart_server(
    request: Request,
    server_id: str,
    _principal: AdminAuthDep,
) -> UpstreamServerDTO:
    conn = get_db_conn(request)
    srv = await UpstreamServerRepository(conn).get_by_id(server_id)
    if srv is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")
    if not srv.enabled:
        raise ApiError(
            409,
            "SERVER_DISABLED",
            f"Upstream server {srv.slug!r} is disabled",
        )

    registry = get_registry(request)
    pool_health_adapter = get_pool_health_adapter(request)
    supervisor = get_supervisor(request)
    vault_resolver = get_vault_resolver(request)
    redactor = get_redactor(request)

    if supervisor is not None and supervisor.has_upstream(srv.slug):
        await supervisor.reset_and_restart(srv.slug)

    await _add_to_registry_isolated(
        server=srv,
        registry=registry,
        vault_resolver=vault_resolver,
        pool_health_adapter=pool_health_adapter,
        supervisor=supervisor,
        redactor=redactor,
        replace_if_exists=True,
    )
    return await _to_server_dto(request, srv, include_stderr=True)


@router.post(
    "/{server_id}/sync",
    operation_id="sync_server",
    response_model=UpstreamServerSyncResponse,
)
async def sync_server(
    request: Request,
    server_id: str,
    _principal: AdminAuthDep,
) -> UpstreamServerSyncResponse:
    conn = get_db_conn(request)
    srv = await UpstreamServerRepository(conn).get_by_id(server_id)
    if srv is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")
    if not srv.enabled:
        raise ApiError(
            409,
            "SERVER_DISABLED",
            f"Upstream server {srv.slug!r} is disabled",
        )

    registry = get_registry(request)
    if registry.get_spec(srv.slug) is None:
        spec = _resolve_upstream_spec(srv, get_vault_resolver(request))
        await registry.add_upstream(
            spec,
            server_id=srv.id,
            sync_catalog=False,
            broadcast=False,
            replace_if_exists=True,
        )

    result = await registry.sync_server_catalog(srv.slug)
    supervisor = get_supervisor(request)
    tracker: Any = (
        supervisor.get_tracker(srv.slug)
        if supervisor is not None and supervisor.has_upstream(srv.slug)
        else registry.get_health_tracker(srv.slug)
    )
    if isinstance(tracker, HealthTracker) and tracker.state in (
        UpstreamHealthState.UNKNOWN,
        UpstreamHealthState.STARTING,
    ):
        if result.ok:
            tracker.record_success("catalog_sync_ok")
        else:
            tracker.record_transient_error(
                get_redactor(request).scrub_str("; ".join(result.errors))
            )
    return UpstreamServerSyncResponse(
        server_id=result.server_id,
        slug=result.slug,
        generation=result.generation,
        tools_count=result.tools_count,
        resources_count=result.resources_count,
        prompts_count=result.prompts_count,
        aliased_tools_count=result.aliased_tools_count,
        errors=list(result.errors),
        stale=result.stale,
        ok=result.ok,
    )


@router.get(
    "/{server_id}/stderr",
    operation_id="get_server_stderr",
    response_model=UpstreamServerStderrResponse,
)
async def get_server_stderr(
    request: Request,
    server_id: str,
    _principal: AdminAuthDep,
    limit: int = Query(default=200, ge=1, le=1000),
) -> UpstreamServerStderrResponse:
    conn = get_db_conn(request)
    srv = await UpstreamServerRepository(conn).get_by_id(server_id)
    if srv is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_id!r} not found")

    pool = get_pool(request)
    lines, capacity, total_buffered = _read_stderr_lines(pool, srv.slug, limit)
    return UpstreamServerStderrResponse(
        server_id=srv.id,
        slug=srv.slug,
        lines=lines,
        buffer_capacity=capacity,
        total_buffered=total_buffered,
    )
