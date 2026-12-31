"""Audit Log, Export & Overview Dashboard router."""

from __future__ import annotations

import csv
import io
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import structlog
from fastapi import APIRouter, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_policy_engine,
    get_pool,
    get_pool_health_adapter,
    get_redactor,
    get_registry,
    get_supervisor,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.session_counts import count_active_sessions
from mcp_for_mcp.auth.models import Principal
from mcp_for_mcp.db.repositories import (
    AgentRepository,
    AuditActorType,
    AuditLog,
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    CatalogRepository,
    DiscoveryMode,
    MachineRepository,
    UpstreamHealthState,
    UpstreamServerRepository,
)
from mcp_for_mcp.vault.redactor import SecretRedactor

logger = structlog.get_logger("mcp_for_mcp.api.audit")
router = APIRouter(tags=["audit"])

_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_CSV_COLUMNS = [
    "id",
    "ts",
    "actor_type",
    "machine_id",
    "machine_display_name",
    "agent_id",
    "agent_display_name",
    "token_prefix",
    "client_ip",
    "mcp_method",
    "server_slug",
    "tool_name",
    "status",
    "duration_ms",
    "error_code",
    "redacted_args",
]
_HOST_LOCALITY_NOTICE = (
    "Local stdio servers (such as filesystem or git) run on this gateway host "
    "and access files on this host, not client machines."
)


class AuditLogDTO(BaseModel):
    id: int
    ts: str
    machine_id: str | None = None
    machine_display_name: str | None = None
    agent_id: str | None = None
    agent_display_name: str | None = None
    actor_type: AuditActorType
    token_prefix: str | None = None
    client_ip: str | None = None
    mcp_method: str
    server_slug: str | None = None
    tool_name: str | None = None
    status: AuditStatus
    duration_ms: int
    error_code: str | None = None
    redacted_args: str | None = None


class AuditLogListResponse(BaseModel):
    items: list[AuditLogDTO]
    total: int
    limit: int
    offset: int
    has_more: bool


class OverviewKpisDTO(BaseModel):
    upstreams_healthy: int
    upstreams_enabled: int
    upstreams_total: int
    active_sessions: int
    machines_total: int
    agents_total: int
    calls_24h: int
    errors_24h: int
    denied_24h: int
    error_rate_24h: float


class SparklineBucketDTO(BaseModel):
    hour_utc: str
    total: int
    errors: int
    denied: int
    error_rate: float


class OverviewAgentDTO(BaseModel):
    id: str
    slug: str
    display_name: str
    client_type: str
    discovery_mode: str
    enabled: bool
    last_seen_at: str | None = None


class OverviewMachineDTO(BaseModel):
    id: str
    slug: str
    display_name: str
    enabled: bool
    agents: list[OverviewAgentDTO] = Field(default_factory=list)


class OverviewServerDTO(BaseModel):
    id: str
    slug: str
    display_name: str
    transport: str
    enabled: bool
    health_state: str
    tool_count: int


class OverviewEdgeDTO(BaseModel):
    agent_id: str
    server_id: str
    allowed_tool_count: int


class OverviewTopologyDTO(BaseModel):
    machines: list[OverviewMachineDTO] = Field(default_factory=list)
    servers: list[OverviewServerDTO] = Field(default_factory=list)
    edges: list[OverviewEdgeDTO] = Field(default_factory=list)


class AttentionItemDTO(BaseModel):
    severity: Literal["error", "warning", "info"]
    kind: str
    title: str
    message: str
    target_type: str
    target_id: str
    action_hint: str


class OverviewResponseDTO(BaseModel):
    kpis: OverviewKpisDTO
    sparkline_24h: list[SparklineBucketDTO]
    topology: OverviewTopologyDTO
    attention_queue: list[AttentionItemDTO]
    recent_calls: list[AuditLogDTO]
    host_locality_notice: str


def neutralize_csv_cell(value: Any) -> str:
    """Neutralize spreadsheet formula injection while preserving non-null strings."""
    if value is None:
        return ""
    text = str(value)
    if text and text[0] in _CSV_FORMULA_PREFIXES:
        return f"'{text}"
    return text


def _to_audit_dto(
    row: AuditLog,
    *,
    machine_names: dict[str, str],
    agent_names: dict[str, str],
    redactor: SecretRedactor,
) -> AuditLogDTO:
    redacted_args = redactor.scrub_str(row.redacted_args) if row.redacted_args is not None else None
    return AuditLogDTO(
        id=row.id,
        ts=row.ts,
        machine_id=row.machine_id,
        machine_display_name=machine_names.get(row.machine_id) if row.machine_id else None,
        agent_id=row.agent_id,
        agent_display_name=agent_names.get(row.agent_id) if row.agent_id else None,
        actor_type=row.actor_type,
        token_prefix=row.token_prefix,
        client_ip=row.client_ip,
        mcp_method=row.mcp_method,
        server_slug=row.server_slug,
        tool_name=row.tool_name,
        status=row.status,
        duration_ms=row.duration_ms,
        error_code=row.error_code,
        redacted_args=redacted_args,
    )


async def _load_display_name_maps(request: Request) -> tuple[dict[str, str], dict[str, str]]:
    conn = get_db_conn(request)
    machines = await MachineRepository(conn).list_all()
    agents = await AgentRepository(conn).list_all()
    return (
        {m.id: m.display_name for m in machines},
        {a.id: a.display_name for a in agents},
    )


@router.get(
    "/audit",
    operation_id="list_audit_logs",
    response_model=AuditLogListResponse,
)
async def list_audit_logs(
    request: Request,
    _admin: AdminAuthDep,
    since: str | None = None,
    until: str | None = None,
    machine_id: str | None = None,
    agent_id: str | None = None,
    actor_type: AuditActorType | None = None,
    server_slug: str | None = None,
    tool_name: str | None = None,
    mcp_method: str | None = None,
    status: AuditStatus | None = None,
    q: str | None = None,
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    sort_dir: Literal["desc", "asc"] = "desc",
) -> AuditLogListResponse:
    """List paginated, filterable audit log entries."""
    conn = get_db_conn(request)
    redactor = get_redactor(request)
    repo = AuditLogRepository(conn)

    rows = await repo.query(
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
        limit=limit,
        offset=offset,
        sort_dir=sort_dir,
    )
    total = await repo.count(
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
    machine_names, agent_names = await _load_display_name_maps(request)
    items = [
        _to_audit_dto(
            r,
            machine_names=machine_names,
            agent_names=agent_names,
            redactor=redactor,
        )
        for r in rows
    ]
    return AuditLogListResponse(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(items)) < total,
    )


@router.get("/audit/export", operation_id="export_audit_logs")
async def export_audit_logs(
    request: Request,
    _admin: AdminAuthDep,
    since: str | None = None,
    until: str | None = None,
    machine_id: str | None = None,
    agent_id: str | None = None,
    actor_type: AuditActorType | None = None,
    server_slug: str | None = None,
    tool_name: str | None = None,
    mcp_method: str | None = None,
    status: AuditStatus | None = None,
    q: str | None = None,
    sort_dir: Literal["desc", "asc"] = "desc",
    format: Literal["jsonl", "csv"] = "jsonl",
    max_rows: int = Query(default=10000, ge=1, le=100000),
) -> StreamingResponse:
    """Stream filtered audit log rows as JSONL or RFC 4180 CSV."""
    conn = get_db_conn(request)
    redactor = get_redactor(request)
    repo = AuditLogRepository(conn)

    rows = await repo.query(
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
        limit=max_rows,
        offset=0,
        sort_dir=sort_dir,
    )
    machine_names, agent_names = await _load_display_name_maps(request)
    dtos = [
        _to_audit_dto(
            r,
            machine_names=machine_names,
            agent_names=agent_names,
            redactor=redactor,
        )
        for r in rows
    ]
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")

    if format == "jsonl":

        async def _iter_jsonl() -> AsyncIterator[bytes]:
            for dto in dtos:
                line = json.dumps(
                    dto.model_dump(mode="json"),
                    separators=(",", ":"),
                    ensure_ascii=False,
                )
                yield (line + "\n").encode("utf-8")

        return StreamingResponse(
            _iter_jsonl(),
            media_type="application/x-ndjson; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="mcp-for-mcp-audit-{stamp}.jsonl"'
            },
        )

    async def _iter_csv() -> AsyncIterator[bytes]:
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL)
        writer.writerow(_CSV_COLUMNS)
        yield buf.getvalue().encode("utf-8")
        buf.seek(0)
        buf.truncate(0)

        for dto in dtos:
            row_values = [
                dto.id,
                neutralize_csv_cell(dto.ts),
                neutralize_csv_cell(dto.actor_type.value),
                neutralize_csv_cell(dto.machine_id),
                neutralize_csv_cell(dto.machine_display_name),
                neutralize_csv_cell(dto.agent_id),
                neutralize_csv_cell(dto.agent_display_name),
                neutralize_csv_cell(dto.token_prefix),
                neutralize_csv_cell(dto.client_ip),
                neutralize_csv_cell(dto.mcp_method),
                neutralize_csv_cell(dto.server_slug),
                neutralize_csv_cell(dto.tool_name),
                neutralize_csv_cell(dto.status.value),
                dto.duration_ms,
                neutralize_csv_cell(dto.error_code),
                neutralize_csv_cell(dto.redacted_args),
            ]
            writer.writerow(row_values)
            yield buf.getvalue().encode("utf-8")
            buf.seek(0)
            buf.truncate(0)

    return StreamingResponse(
        _iter_csv(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="mcp-for-mcp-audit-{stamp}.csv"'},
    )


@router.get(
    "/audit/{audit_id}",
    operation_id="get_audit_log_detail",
    response_model=AuditLogDTO,
)
async def get_audit_log_detail(
    request: Request,
    audit_id: int,
    _admin: AdminAuthDep,
) -> AuditLogDTO:
    """Return a single audit log entry by ID."""
    conn = get_db_conn(request)
    redactor = get_redactor(request)
    cursor = await conn.execute("SELECT * FROM audit_logs WHERE id = ?", (audit_id,))
    row = await cursor.fetchone()
    await cursor.close()
    if row is None:
        raise ApiError(404, "NOT_FOUND", f"Audit log entry {audit_id} not found")
    machine_names, agent_names = await _load_display_name_maps(request)
    return _to_audit_dto(
        AuditLog.from_row(row),
        machine_names=machine_names,
        agent_names=agent_names,
        redactor=redactor,
    )


def _resolve_server_health_state(
    request: Request,
    slug: str,
    enabled: bool,
) -> str:
    if not enabled:
        return UpstreamHealthState.DISABLED.value
    redactor = get_redactor(request)
    supervisor = get_supervisor(request)
    if supervisor is not None:
        try:
            return supervisor.get_tracker(slug).state.value
        except KeyError:
            pass
        except Exception as exc:
            logger.warning(
                "overview.health_lookup_failed",
                source="supervisor",
                server_slug=slug,
                error=redactor.scrub_str(f"{type(exc).__name__}: {exc}"),
            )
        try:
            for snap in supervisor.snapshots():
                if snap.server_slug == slug:
                    return snap.state.value
        except Exception as exc:
            logger.warning(
                "overview.health_lookup_failed",
                source="supervisor_snapshots",
                server_slug=slug,
                error=redactor.scrub_str(f"{type(exc).__name__}: {exc}"),
            )
    adapter = get_pool_health_adapter(request)
    if adapter is not None:
        try:
            return adapter.get_tracker(slug).state.value
        except KeyError:
            pass
        except Exception as exc:
            logger.warning(
                "overview.health_lookup_failed",
                source="pool_health_adapter",
                server_slug=slug,
                error=redactor.scrub_str(f"{type(exc).__name__}: {exc}"),
            )
    registry = getattr(request.app.state, "registry", None)
    if registry is not None:
        try:
            tracker = registry.get_health_tracker(slug)
            if tracker is not None:
                state = getattr(tracker, "state", None)
                if isinstance(state, UpstreamHealthState):
                    return state.value
        except KeyError:
            pass
        except Exception as exc:
            logger.warning(
                "overview.health_lookup_failed",
                source="registry",
                server_slug=slug,
                error=redactor.scrub_str(f"{type(exc).__name__}: {exc}"),
            )
    return UpstreamHealthState.UNKNOWN.value


@router.get(
    "/overview",
    operation_id="get_overview_dashboard",
    response_model=OverviewResponseDTO,
)
async def get_overview_dashboard(
    request: Request,
    _admin: AdminAuthDep,
) -> OverviewResponseDTO:
    """Single-request Live Overview Dashboard payload."""
    conn = get_db_conn(request)
    redactor = get_redactor(request)
    policy_engine = get_policy_engine(request)
    registry = get_registry(request)
    pool = get_pool(request)

    servers = await UpstreamServerRepository(conn).list_all()
    machines = await MachineRepository(conn).list_all()
    agents = await AgentRepository(conn).list_all()
    all_tools = await CatalogRepository(conn).list_tools()

    tools_by_server: dict[str, list[Any]] = {}
    for t in all_tools:
        tools_by_server.setdefault(t.server_id, []).append(t)

    upstreams_total = len(servers)
    upstreams_enabled = sum(1 for s in servers if s.enabled)
    upstreams_healthy = 0

    server_dtos: list[OverviewServerDTO] = []
    attention_queue: list[AttentionItemDTO] = []

    for s in servers:
        state_str = _resolve_server_health_state(request, s.slug, s.enabled)
        if s.enabled and state_str == UpstreamHealthState.HEALTHY.value:
            upstreams_healthy += 1

        if s.enabled and state_str == UpstreamHealthState.FAILED.value:
            attention_queue.append(
                AttentionItemDTO(
                    severity="error",
                    kind="server_failed",
                    title=f"{s.display_name} is not working",
                    message="Check its log, then restart it.",
                    target_type="server",
                    target_id=s.id,
                    action_hint="restart_server",
                )
            )
        elif s.enabled and state_str in (
            UpstreamHealthState.DEGRADED.value,
            UpstreamHealthState.RESTARTING.value,
        ):
            attention_queue.append(
                AttentionItemDTO(
                    severity="warning",
                    kind=f"server_{state_str}",
                    title=f"{s.display_name} is {state_str}",
                    message=(
                        "The gateway is starting it again. Check its log if this continues."
                        if state_str == UpstreamHealthState.RESTARTING.value
                        else "It does not answer reliably. Check its log."
                    ),
                    target_type="server",
                    target_id=s.id,
                    action_hint="inspect_server",
                )
            )

        server_dtos.append(
            OverviewServerDTO(
                id=s.id,
                slug=s.slug,
                display_name=s.display_name,
                transport=s.transport.value,
                enabled=s.enabled,
                health_state=state_str,
                tool_count=len(tools_by_server.get(s.id, [])),
            )
        )

    agents_by_machine: dict[str, list[OverviewAgentDTO]] = {}
    machines_by_id = {m.id: m for m in machines}
    edges: list[OverviewEdgeDTO] = []

    for ag in agents:
        agents_by_machine.setdefault(ag.machine_id, []).append(
            OverviewAgentDTO(
                id=ag.id,
                slug=ag.slug,
                display_name=ag.display_name,
                client_type=ag.client_type.value,
                discovery_mode=ag.discovery_mode.value,
                enabled=ag.enabled,
                last_seen_at=ag.last_seen_at,
            )
        )
        m = machines_by_id.get(ag.machine_id)
        if m is not None and ag.enabled and m.enabled:
            principal = Principal(
                machine_id=m.id,
                machine_slug=m.slug,
                agent_id=ag.id,
                agent_slug=ag.slug,
                token_id="overview",
                token_prefix="overview",
            )
            total_visible = 0
            for s in servers:
                if not s.enabled:
                    continue
                srv_tools = tools_by_server.get(s.id, [])
                allowed_count = sum(
                    1
                    for t in srv_tools
                    if policy_engine.is_allowed(
                        principal, s.id, CapabilityType.TOOL, t.original_name
                    ).allowed
                )
                if allowed_count > 0:
                    edges.append(
                        OverviewEdgeDTO(
                            agent_id=ag.id,
                            server_id=s.id,
                            allowed_tool_count=allowed_count,
                        )
                    )
                    total_visible += allowed_count
            if total_visible > 40 and ag.discovery_mode == DiscoveryMode.DIRECT:
                attention_queue.append(
                    AttentionItemDTO(
                        severity="warning",
                        kind="lazy_discovery_recommended",
                        title=(
                            f"{ag.display_name} sees {total_visible} tools, "
                            "consider search on demand"
                        ),
                        message=(
                            f"Search on demand sends {ag.display_name} on {m.display_name} "
                            "fewer tool descriptions."
                        ),
                        target_type="agent",
                        target_id=ag.id,
                        action_hint="enable_lazy_bm25",
                    )
                )

    machine_dtos = [
        OverviewMachineDTO(
            id=m.id,
            slug=m.slug,
            display_name=m.display_name,
            enabled=m.enabled,
            agents=agents_by_machine.get(m.id, []),
        )
        for m in machines
    ]

    # 24h KPIs and sparkline buckets
    now_utc = datetime.now(UTC)
    current_hour = now_utc.replace(minute=0, second=0, microsecond=0)
    bucket_starts = [current_hour - timedelta(hours=i) for i in range(23, -1, -1)]
    since_24h = (
        (now_utc - timedelta(hours=24)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )

    audit_repo = AuditLogRepository(conn)
    recent_24h = await audit_repo.query(since=since_24h, limit=50000, offset=0, sort_dir="desc")
    calls_24h = len(recent_24h)
    errors_24h = sum(1 for r in recent_24h if r.status in (AuditStatus.ERROR, AuditStatus.TIMEOUT))
    denied_24h = sum(1 for r in recent_24h if r.status == AuditStatus.DENIED)
    error_rate_24h = round(errors_24h / calls_24h, 4) if calls_24h > 0 else 0.0

    bucket_counts: dict[str, dict[str, int]] = {
        b.isoformat(timespec="milliseconds").replace("+00:00", "Z"): {
            "total": 0,
            "errors": 0,
            "denied": 0,
        }
        for b in bucket_starts
    }
    for r in recent_24h:
        try:
            dt = datetime.fromisoformat(r.ts.replace("Z", "+00:00")).astimezone(UTC)
            key = (
                dt.replace(minute=0, second=0, microsecond=0)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )
            if key in bucket_counts:
                bucket_counts[key]["total"] += 1
                if r.status in (AuditStatus.ERROR, AuditStatus.TIMEOUT):
                    bucket_counts[key]["errors"] += 1
                elif r.status == AuditStatus.DENIED:
                    bucket_counts[key]["denied"] += 1
        except ValueError:
            continue

    sparkline = []
    for key, counts in bucket_counts.items():
        tot = counts["total"]
        errs = counts["errors"]
        sparkline.append(
            SparklineBucketDTO(
                hour_utc=key,
                total=tot,
                errors=errs,
                denied=counts["denied"],
                error_rate=round(errs / tot, 4) if tot > 0 else 0.0,
            )
        )

    active_sessions = sum(
        count_active_sessions(server, registry=registry, pool=pool) for server in servers
    )

    machine_names = {m.id: m.display_name for m in machines}
    agent_names = {a.id: a.display_name for a in agents}
    recent_rows = await audit_repo.query(limit=10, offset=0, sort_dir="desc")
    recent_calls = [
        _to_audit_dto(
            r,
            machine_names=machine_names,
            agent_names=agent_names,
            redactor=redactor,
        )
        for r in recent_rows
    ]

    return OverviewResponseDTO(
        kpis=OverviewKpisDTO(
            upstreams_healthy=upstreams_healthy,
            upstreams_enabled=upstreams_enabled,
            upstreams_total=upstreams_total,
            active_sessions=active_sessions,
            machines_total=len(machines),
            agents_total=len(agents),
            calls_24h=calls_24h,
            errors_24h=errors_24h,
            denied_24h=denied_24h,
            error_rate_24h=error_rate_24h,
        ),
        sparkline_24h=sparkline,
        topology=OverviewTopologyDTO(
            machines=machine_dtos,
            servers=server_dtos,
            edges=edges,
        ),
        attention_queue=attention_queue,
        recent_calls=recent_calls,
        host_locality_notice=_HOST_LOCALITY_NOTICE,
    )
