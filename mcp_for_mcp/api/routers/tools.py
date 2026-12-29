"""Tools Browser, Catalog & Interactive Playground router."""

from __future__ import annotations

import json
import math
import time
from typing import Any, Literal

import anyio
from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_event_bus,
    get_policy_engine,
    get_redactor,
    get_registry,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.auth.models import Principal
from mcp_for_mcp.db.repositories import (
    Agent,
    AgentRepository,
    AuditActorType,
    AuditLog,
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    CatalogRepository,
    DiscoveryMode,
    Machine,
    MachineRepository,
    ToolNameAliasRepository,
    UpstreamServer,
    UpstreamServerRepository,
)
from mcp_for_mcp.engine.audit_middleware import redact_and_truncate_args
from mcp_for_mcp.engine.namespace import parse_namespaced_name
from mcp_for_mcp.vault.redactor import SecretRedactor

router = APIRouter(tags=["tools"])

BM25_META_TOOLS_OVERHEAD_TOKENS = 220


class AgentVisibilityDTO(BaseModel):
    visible: bool
    machine_allowed: bool
    agent_allowed: bool
    locked_by_machine_ceiling: bool
    pinned: bool = False
    reason: str


class PreviewSummaryDTO(BaseModel):
    agent_id: str
    agent_display_name: str
    machine_id: str
    machine_display_name: str
    discovery_mode: str
    visible_tools_count: int
    total_tools_count: int
    estimated_schema_tokens: int
    direct_mode_estimated_tokens: int
    lazy_bm25_recommended: bool
    policy_version: int


class ToolCatalogItemDTO(BaseModel):
    server_id: str
    server_slug: str
    server_display_name: str
    server_enabled: bool
    original_name: str
    exposed_name: str
    full_namespaced_name: str
    is_aliased: bool
    description: str | None = None
    input_schema: dict[str, Any] = Field(default_factory=dict)
    output_schema: dict[str, Any] | None = None
    annotations: dict[str, Any] | None = None
    estimated_tokens: int
    last_seen_at: str
    preview: AgentVisibilityDTO | None = None


class ToolCatalogListResponse(BaseModel):
    items: list[ToolCatalogItemDTO]
    total: int
    limit: int
    offset: int
    has_more: bool
    preview_summary: PreviewSummaryDTO | None = None


class ResourceCatalogItemDTO(BaseModel):
    server_id: str
    server_slug: str
    server_display_name: str
    server_enabled: bool
    original_uri: str
    exposed_uri: str
    is_template: bool
    name: str
    title: str | None = None
    description: str | None = None
    mime_type: str | None = None
    annotations: dict[str, Any] | None = None
    last_seen_at: str
    preview: AgentVisibilityDTO | None = None


class ResourceCatalogListResponse(BaseModel):
    items: list[ResourceCatalogItemDTO]
    total: int
    limit: int
    offset: int
    has_more: bool
    preview_summary: PreviewSummaryDTO | None = None


class PromptArgumentDTO(BaseModel):
    name: str
    description: str | None = None
    required: bool = False


class PromptCatalogItemDTO(BaseModel):
    server_id: str
    server_slug: str
    server_display_name: str
    server_enabled: bool
    original_name: str
    exposed_name: str
    title: str | None = None
    description: str | None = None
    arguments: list[PromptArgumentDTO] = Field(default_factory=list)
    last_seen_at: str
    preview: AgentVisibilityDTO | None = None


class PromptCatalogListResponse(BaseModel):
    items: list[PromptCatalogItemDTO]
    total: int
    limit: int
    offset: int
    has_more: bool
    preview_summary: PreviewSummaryDTO | None = None


class ToolInvokeRequestDTO(BaseModel):
    exposed_name: str = Field(min_length=1)
    arguments: dict[str, Any] = Field(default_factory=dict)
    timeout_s: int | None = Field(default=None, ge=1, le=300)
    simulate_agent_id: str | None = None


class ToolInvokeResponseDTO(BaseModel):
    exposed_name: str
    server_slug: str
    original_name: str
    is_error: bool
    status: Literal["ok", "error", "timeout"]
    duration_ms: int
    content: list[dict[str, Any]] = Field(default_factory=list)
    structured_content: dict[str, Any] | None = None
    error_code: str | None = None
    error_message: str | None = None
    audit_id: int


def estimate_tool_schema_tokens(
    exposed_name: str,
    description: str | None,
    input_schema: dict[str, Any],
) -> int:
    """Deterministic schema token-count estimate."""
    compact = json.dumps(
        {
            "name": exposed_name,
            "description": description or "",
            "inputSchema": input_schema,
        },
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return math.ceil(len(compact.encode("utf-8")) / 4)


def _safe_json_dict(
    raw: str | None, default: dict[str, Any] | None = None
) -> dict[str, Any] | None:
    if raw is None:
        return default
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else default
    except json.JSONDecodeError:
        return default


def _safe_json_list(raw: str | None) -> list[Any]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except json.JSONDecodeError:
        return []


async def _resolve_preview_context(
    request: Request,
    preview_agent_id: str | None,
) -> tuple[Agent, Machine, Principal, set[str]] | None:
    if preview_agent_id is None:
        return None
    conn = get_db_conn(request)
    agent = await AgentRepository(conn).get_by_id(preview_agent_id)
    if agent is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {preview_agent_id!r} not found")
    machine = await MachineRepository(conn).get_by_id(agent.machine_id)
    if machine is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {agent.machine_id!r} not found")
    principal = Principal(
        machine_id=machine.id,
        machine_slug=machine.slug,
        agent_id=agent.id,
        agent_slug=agent.slug,
        token_id="preview",
        token_prefix="preview",
    )
    pinned = {str(x) for x in _safe_json_list(agent.pinned_tools_json)}
    return agent, machine, principal, pinned


def _publish_audit_event(
    request: Request,
    row: AuditLog,
    *,
    machine_display_name: str | None = None,
    agent_display_name: str | None = None,
) -> None:
    event_bus = get_event_bus(request)
    if event_bus is None or not hasattr(event_bus, "publish"):
        return
    event_bus.publish(
        "audit.entry",
        {
            "id": row.id,
            "ts": row.ts,
            "machine_id": row.machine_id,
            "machine_display_name": machine_display_name,
            "agent_id": row.agent_id,
            "agent_display_name": agent_display_name,
            "actor_type": row.actor_type.value,
            "token_prefix": row.token_prefix,
            "client_ip": row.client_ip,
            "mcp_method": row.mcp_method,
            "server_slug": row.server_slug,
            "tool_name": row.tool_name,
            "status": row.status.value,
            "duration_ms": row.duration_ms,
            "error_code": row.error_code,
            "redacted_args": row.redacted_args,
        },
    )


def _serialize_content_blocks(blocks: Any, redactor: SecretRedactor) -> list[dict[str, Any]]:
    if not blocks:
        return []
    out: list[dict[str, Any]] = []
    for block in blocks:
        if isinstance(block, dict):
            item = block
        elif hasattr(block, "model_dump"):
            item = block.model_dump(mode="json", exclude_none=True)
        else:
            item = {"type": "text", "text": str(block)}
        scrubbed = redactor.scrub_value(item)
        out.append(scrubbed if isinstance(scrubbed, dict) else {"value": scrubbed})
    return out


@router.get(
    "/tools",
    operation_id="list_tools_catalog",
    response_model=ToolCatalogListResponse,
)
async def list_tools_catalog(
    request: Request,
    _admin: AdminAuthDep,
    server_id: str | None = None,
    server_slug: str | None = None,
    q: str | None = None,
    enabled_only: bool = True,
    aliased_only: bool = False,
    preview_agent_id: str | None = None,
    visibility: Literal["all", "visible", "hidden"] = "all",
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    sort_by: Literal["exposed_name", "server_slug", "last_seen_at"] = "exposed_name",
    sort_dir: Literal["asc", "desc"] = "asc",
) -> ToolCatalogListResponse:
    """List discovered tools with optional agent visibility preview and token estimate."""
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    preview_ctx = await _resolve_preview_context(request, preview_agent_id)

    servers = await UpstreamServerRepository(conn).list_all()
    servers_by_id: dict[str, UpstreamServer] = {s.id: s for s in servers}

    tools = await CatalogRepository(conn).list_tools(server_id=server_id)
    alias_repo = ToolNameAliasRepository(conn)

    # Preload aliases by (server_id, original_name)
    alias_map: dict[tuple[str, str], str] = {}
    for s in servers:
        if server_id is not None and s.id != server_id:
            continue
        for alias in await alias_repo.list_for_server(s.id):
            alias_map[(alias.server_id, alias.original_name)] = alias.full_namespaced_name

    q_lower = q.strip().lower() if q and q.strip() else None

    # Build full candidate list (also needed for preview_summary across all tools for agent)
    all_items: list[ToolCatalogItemDTO] = []
    all_visible_tools_for_agent: list[ToolCatalogItemDTO] = []
    total_tools_count = 0

    for tool in tools:
        srv = servers_by_id.get(tool.server_id)
        if srv is None:
            continue
        if server_slug is not None and srv.slug != server_slug:
            continue
        if enabled_only and not srv.enabled:
            continue
        if aliased_only and not tool.is_aliased:
            continue

        input_schema = _safe_json_dict(tool.input_schema_json, {}) or {}
        output_schema = _safe_json_dict(tool.output_schema_json, None)
        annotations = _safe_json_dict(tool.annotations_json, None)
        est_tokens = estimate_tool_schema_tokens(
            tool.exposed_name,
            tool.description,
            input_schema,
        )
        full_name = (
            alias_map.get((tool.server_id, tool.original_name))
            or f"{srv.slug}__{tool.original_name}"
        )

        preview_dto: AgentVisibilityDTO | None = None
        if preview_ctx is not None:
            _agent, _machine, principal, pinned_set = preview_ctx
            decision = policy_engine.is_allowed(
                principal,
                srv.id,
                CapabilityType.TOOL,
                tool.original_name,
            )
            preview_dto = AgentVisibilityDTO(
                visible=decision.allowed,
                machine_allowed=decision.machine_allowed,
                agent_allowed=decision.agent_allowed,
                locked_by_machine_ceiling=not decision.machine_allowed,
                pinned=tool.exposed_name in pinned_set,
                reason=decision.reason,
            )

        dto = ToolCatalogItemDTO(
            server_id=tool.server_id,
            server_slug=srv.slug,
            server_display_name=srv.display_name,
            server_enabled=srv.enabled,
            original_name=tool.original_name,
            exposed_name=tool.exposed_name,
            full_namespaced_name=full_name,
            is_aliased=tool.is_aliased,
            description=tool.description,
            input_schema=input_schema,
            output_schema=output_schema,
            annotations=annotations,
            estimated_tokens=est_tokens,
            last_seen_at=tool.last_seen_at,
            preview=preview_dto,
        )

        total_tools_count += 1
        if preview_dto is not None and preview_dto.visible:
            all_visible_tools_for_agent.append(dto)

        if q_lower is not None:
            haystack = " ".join(
                [
                    dto.exposed_name.lower(),
                    dto.original_name.lower(),
                    (dto.description or "").lower(),
                ]
            )
            if q_lower not in haystack:
                continue

        if preview_dto is not None:
            if visibility == "visible" and not preview_dto.visible:
                continue
            if visibility == "hidden" and preview_dto.visible:
                continue

        all_items.append(dto)

    reverse = sort_dir == "desc"
    if sort_by == "server_slug":
        all_items.sort(key=lambda x: (x.server_slug, x.exposed_name), reverse=reverse)
    elif sort_by == "last_seen_at":
        all_items.sort(key=lambda x: (x.last_seen_at, x.exposed_name), reverse=reverse)
    else:
        all_items.sort(key=lambda x: x.exposed_name, reverse=reverse)

    total = len(all_items)
    page = all_items[offset : offset + limit]

    preview_summary: PreviewSummaryDTO | None = None
    if preview_ctx is not None:
        agent, machine, _principal, pinned_set = preview_ctx
        direct_tokens = sum(t.estimated_tokens for t in all_visible_tools_for_agent)
        if agent.discovery_mode == DiscoveryMode.LAZY_BM25:
            est_schema_tokens = BM25_META_TOOLS_OVERHEAD_TOKENS + sum(
                t.estimated_tokens
                for t in all_visible_tools_for_agent
                if t.exposed_name in pinned_set
            )
        else:
            est_schema_tokens = direct_tokens

        visible_count = len(all_visible_tools_for_agent)
        preview_summary = PreviewSummaryDTO(
            agent_id=agent.id,
            agent_display_name=agent.display_name,
            machine_id=machine.id,
            machine_display_name=machine.display_name,
            discovery_mode=agent.discovery_mode.value,
            visible_tools_count=visible_count,
            total_tools_count=total_tools_count,
            estimated_schema_tokens=est_schema_tokens,
            direct_mode_estimated_tokens=direct_tokens,
            lazy_bm25_recommended=(visible_count > 40)
            and (agent.discovery_mode == DiscoveryMode.DIRECT),
            policy_version=policy_engine.version,
        )

    return ToolCatalogListResponse(
        items=page,
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(page)) < total,
        preview_summary=preview_summary,
    )


@router.get(
    "/resources",
    operation_id="list_resources_catalog",
    response_model=ResourceCatalogListResponse,
)
async def list_resources_catalog(
    request: Request,
    _admin: AdminAuthDep,
    server_id: str | None = None,
    server_slug: str | None = None,
    q: str | None = None,
    enabled_only: bool = True,
    is_template: bool | None = None,
    preview_agent_id: str | None = None,
    visibility: Literal["all", "visible", "hidden"] = "all",
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> ResourceCatalogListResponse:
    """List discovered resources and resource templates with optional agent visibility preview."""
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    preview_ctx = await _resolve_preview_context(request, preview_agent_id)

    servers = await UpstreamServerRepository(conn).list_all()
    servers_by_id: dict[str, UpstreamServer] = {s.id: s for s in servers}
    resources = await CatalogRepository(conn).list_resources(server_id=server_id)
    q_lower = q.strip().lower() if q and q.strip() else None

    all_items: list[ResourceCatalogItemDTO] = []
    visible_count = 0
    total_count = 0

    for res in resources:
        srv = servers_by_id.get(res.server_id)
        if srv is None:
            continue
        if server_slug is not None and srv.slug != server_slug:
            continue
        if enabled_only and not srv.enabled:
            continue
        if is_template is not None and res.is_template != is_template:
            continue

        preview_dto: AgentVisibilityDTO | None = None
        if preview_ctx is not None:
            _agent, _machine, principal, _pinned_set = preview_ctx
            decision = policy_engine.is_allowed(
                principal,
                srv.id,
                CapabilityType.RESOURCE,
                res.original_uri,
                uri_template=res.original_uri if res.is_template else None,
            )
            preview_dto = AgentVisibilityDTO(
                visible=decision.allowed,
                machine_allowed=decision.machine_allowed,
                agent_allowed=decision.agent_allowed,
                locked_by_machine_ceiling=not decision.machine_allowed,
                pinned=False,
                reason=decision.reason,
            )

        dto = ResourceCatalogItemDTO(
            server_id=res.server_id,
            server_slug=srv.slug,
            server_display_name=srv.display_name,
            server_enabled=srv.enabled,
            original_uri=res.original_uri,
            exposed_uri=res.exposed_uri,
            is_template=res.is_template,
            name=res.name,
            title=res.title,
            description=res.description,
            mime_type=res.mime_type,
            annotations=_safe_json_dict(res.annotations_json, None),
            last_seen_at=res.last_seen_at,
            preview=preview_dto,
        )

        total_count += 1
        if preview_dto is not None and preview_dto.visible:
            visible_count += 1

        if q_lower is not None:
            haystack = " ".join(
                [
                    dto.exposed_uri.lower(),
                    dto.original_uri.lower(),
                    dto.name.lower(),
                    (dto.description or "").lower(),
                ]
            )
            if q_lower not in haystack:
                continue

        if preview_dto is not None:
            if visibility == "visible" and not preview_dto.visible:
                continue
            if visibility == "hidden" and preview_dto.visible:
                continue

        all_items.append(dto)

    total = len(all_items)
    page = all_items[offset : offset + limit]

    preview_summary: PreviewSummaryDTO | None = None
    if preview_ctx is not None:
        agent, machine, _principal, _pinned = preview_ctx
        preview_summary = PreviewSummaryDTO(
            agent_id=agent.id,
            agent_display_name=agent.display_name,
            machine_id=machine.id,
            machine_display_name=machine.display_name,
            discovery_mode=agent.discovery_mode.value,
            visible_tools_count=visible_count,
            total_tools_count=total_count,
            estimated_schema_tokens=0,
            direct_mode_estimated_tokens=0,
            lazy_bm25_recommended=False,
            policy_version=policy_engine.version,
        )

    return ResourceCatalogListResponse(
        items=page,
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(page)) < total,
        preview_summary=preview_summary,
    )


@router.get(
    "/prompts",
    operation_id="list_prompts_catalog",
    response_model=PromptCatalogListResponse,
)
async def list_prompts_catalog(
    request: Request,
    _admin: AdminAuthDep,
    server_id: str | None = None,
    server_slug: str | None = None,
    q: str | None = None,
    enabled_only: bool = True,
    preview_agent_id: str | None = None,
    visibility: Literal["all", "visible", "hidden"] = "all",
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> PromptCatalogListResponse:
    """List discovered prompts with optional agent visibility preview."""
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    preview_ctx = await _resolve_preview_context(request, preview_agent_id)

    servers = await UpstreamServerRepository(conn).list_all()
    servers_by_id: dict[str, UpstreamServer] = {s.id: s for s in servers}
    prompts = await CatalogRepository(conn).list_prompts(server_id=server_id)
    q_lower = q.strip().lower() if q and q.strip() else None

    all_items: list[PromptCatalogItemDTO] = []
    visible_count = 0
    total_count = 0

    for pr in prompts:
        srv = servers_by_id.get(pr.server_id)
        if srv is None:
            continue
        if server_slug is not None and srv.slug != server_slug:
            continue
        if enabled_only and not srv.enabled:
            continue

        raw_args = _safe_json_list(pr.arguments_json)
        parsed_args: list[PromptArgumentDTO] = []
        for item in raw_args:
            if isinstance(item, dict) and "name" in item:
                parsed_args.append(
                    PromptArgumentDTO(
                        name=str(item["name"]),
                        description=item.get("description"),
                        required=bool(item.get("required", False)),
                    )
                )

        preview_dto: AgentVisibilityDTO | None = None
        if preview_ctx is not None:
            _agent, _machine, principal, _pinned_set = preview_ctx
            decision = policy_engine.is_allowed(
                principal,
                srv.id,
                CapabilityType.PROMPT,
                pr.original_name,
            )
            preview_dto = AgentVisibilityDTO(
                visible=decision.allowed,
                machine_allowed=decision.machine_allowed,
                agent_allowed=decision.agent_allowed,
                locked_by_machine_ceiling=not decision.machine_allowed,
                pinned=False,
                reason=decision.reason,
            )

        dto = PromptCatalogItemDTO(
            server_id=pr.server_id,
            server_slug=srv.slug,
            server_display_name=srv.display_name,
            server_enabled=srv.enabled,
            original_name=pr.original_name,
            exposed_name=pr.exposed_name,
            title=pr.title,
            description=pr.description,
            arguments=parsed_args,
            last_seen_at=pr.last_seen_at,
            preview=preview_dto,
        )

        total_count += 1
        if preview_dto is not None and preview_dto.visible:
            visible_count += 1

        if q_lower is not None:
            haystack = " ".join(
                [
                    dto.exposed_name.lower(),
                    dto.original_name.lower(),
                    (dto.description or "").lower(),
                ]
            )
            if q_lower not in haystack:
                continue

        if preview_dto is not None:
            if visibility == "visible" and not preview_dto.visible:
                continue
            if visibility == "hidden" and preview_dto.visible:
                continue

        all_items.append(dto)

    total = len(all_items)
    page = all_items[offset : offset + limit]

    preview_summary: PreviewSummaryDTO | None = None
    if preview_ctx is not None:
        agent, machine, _principal, _pinned = preview_ctx
        preview_summary = PreviewSummaryDTO(
            agent_id=agent.id,
            agent_display_name=agent.display_name,
            machine_id=machine.id,
            machine_display_name=machine.display_name,
            discovery_mode=agent.discovery_mode.value,
            visible_tools_count=visible_count,
            total_tools_count=total_count,
            estimated_schema_tokens=0,
            direct_mode_estimated_tokens=0,
            lazy_bm25_recommended=False,
            policy_version=policy_engine.version,
        )

    return PromptCatalogListResponse(
        items=page,
        total=total,
        limit=limit,
        offset=offset,
        has_more=(offset + len(page)) < total,
        preview_summary=preview_summary,
    )


@router.post(
    "/tools/invoke",
    operation_id="invoke_tool_playground",
    response_model=ToolInvokeResponseDTO,
)
async def invoke_tool_playground(
    request: Request,
    body: ToolInvokeRequestDTO,
    admin: AdminAuthDep,
) -> ToolInvokeResponseDTO:
    """Execute a tool via UpstreamRegistry from the admin Playground and log an audit entry."""
    conn = get_db_conn(request)
    registry = get_registry(request)
    policy_engine = get_policy_engine(request)
    redactor = get_redactor(request)
    audit_repo = AuditLogRepository(conn)

    parsed = parse_namespaced_name(body.exposed_name, alias_table=registry.alias_table)
    if parsed is None:
        alias_row = await ToolNameAliasRepository(conn).get_by_exposed_name(body.exposed_name)
        if alias_row is not None:
            srv_by_id = await UpstreamServerRepository(conn).get_by_id(alias_row.server_id)
            if srv_by_id is not None:
                parsed = (srv_by_id.slug, alias_row.original_name)
    if parsed is None:
        raise ApiError(404, "NOT_FOUND", f"Tool {body.exposed_name!r} not found")

    server_slug, original_name = parsed
    server = await UpstreamServerRepository(conn).get_by_slug(server_slug)
    if server is None:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {server_slug!r} not found")
    if not server.enabled:
        raise ApiError(
            409,
            "SERVER_DISABLED",
            f"Upstream server {server_slug!r} is disabled",
        )

    token_prefix = admin.session.token_prefix if admin.session is not None else "loopback"
    sim_machine_id: str | None = None
    sim_machine_name: str | None = None
    sim_agent_id: str | None = None
    sim_agent_name: str | None = None

    redacted_args = redact_and_truncate_args(body.arguments, redactor=redactor)

    if body.simulate_agent_id is not None:
        sim_agent = await AgentRepository(conn).get_by_id(body.simulate_agent_id)
        if sim_agent is None:
            raise ApiError(404, "NOT_FOUND", f"Agent {body.simulate_agent_id!r} not found")
        sim_machine = await MachineRepository(conn).get_by_id(sim_agent.machine_id)
        if sim_machine is None:
            raise ApiError(404, "NOT_FOUND", f"Machine {sim_agent.machine_id!r} not found")
        sim_machine_id = sim_machine.id
        sim_machine_name = sim_machine.display_name
        sim_agent_id = sim_agent.id
        sim_agent_name = sim_agent.display_name

        principal = Principal(
            machine_id=sim_machine.id,
            machine_slug=sim_machine.slug,
            agent_id=sim_agent.id,
            agent_slug=sim_agent.slug,
            token_id="playground",
            token_prefix=token_prefix,
        )
        decision = policy_engine.is_allowed(
            principal,
            server.id,
            CapabilityType.TOOL,
            original_name,
        )
        if not decision.allowed:
            denied_row = await audit_repo.append(
                mcp_method="tools/call",
                status=AuditStatus.DENIED,
                duration_ms=0,
                machine_id=sim_machine_id,
                agent_id=sim_agent_id,
                actor_type=AuditActorType.ADMIN_PLAYGROUND,
                token_prefix=token_prefix,
                client_ip=admin.client_ip,
                server_slug=server_slug,
                tool_name=original_name,
                error_code="ACCESS_DENIED",
                redacted_args=redacted_args,
            )
            _publish_audit_event(
                request,
                denied_row,
                machine_display_name=sim_machine_name,
                agent_display_name=sim_agent_name,
            )
            raise ApiError(
                403,
                "ACCESS_DENIED",
                f"Simulated agent denied: {decision.reason}",
                details={"reason": decision.reason},
            )

    provider = registry.aggregate.get_upstream(server_slug)
    if provider is None:
        raise ApiError(
            503,
            "UPSTREAM_UNAVAILABLE",
            f"Upstream server {server_slug!r} is not active in registry",
        )

    tool = await provider.get_tool(body.exposed_name)
    if tool is None and body.exposed_name != f"{server_slug}__{original_name}":
        tool = await provider.get_tool(f"{server_slug}__{original_name}")
    if tool is None:
        raise ApiError(404, "NOT_FOUND", f"Tool {body.exposed_name!r} not found on upstream")

    effective_timeout = float(
        body.timeout_s if body.timeout_s is not None else server.request_timeout_s
    )
    start_ns = time.monotonic_ns()
    mcp_server = getattr(registry, "_mcp_server", None)

    try:
        async with registry.track_in_flight(server_slug):
            with anyio.fail_after(effective_timeout):
                if mcp_server is not None:
                    result = await mcp_server.call_tool(
                        body.exposed_name,
                        body.arguments,
                        run_middleware=False,
                    )
                else:
                    result = await tool.run(body.arguments)
        duration_ms = max(0, int((time.monotonic_ns() - start_ns) / 1_000_000))
        is_err = bool(getattr(result, "is_error", False))
        audit_status = AuditStatus.ERROR if is_err else AuditStatus.OK
        resp_status: Literal["ok", "error", "timeout"] = "error" if is_err else "ok"
        error_code = "TOOL_ERROR" if is_err else None
        content_blocks = _serialize_content_blocks(getattr(result, "content", None), redactor)
        structured = getattr(result, "structured_content", None)
        if structured is not None:
            scrubbed_struct = redactor.scrub_value(structured)
            structured = scrubbed_struct if isinstance(scrubbed_struct, dict) else None

        audit_row = await audit_repo.append(
            mcp_method="tools/call",
            status=audit_status,
            duration_ms=duration_ms,
            machine_id=sim_machine_id,
            agent_id=sim_agent_id,
            actor_type=AuditActorType.ADMIN_PLAYGROUND,
            token_prefix=token_prefix,
            client_ip=admin.client_ip,
            server_slug=server_slug,
            tool_name=original_name,
            error_code=error_code,
            redacted_args=redacted_args,
        )
        _publish_audit_event(
            request,
            audit_row,
            machine_display_name=sim_machine_name,
            agent_display_name=sim_agent_name,
        )
        return ToolInvokeResponseDTO(
            exposed_name=body.exposed_name,
            server_slug=server_slug,
            original_name=original_name,
            is_error=is_err,
            status=resp_status,
            duration_ms=duration_ms,
            content=content_blocks,
            structured_content=structured,
            error_code=error_code,
            error_message=None,
            audit_id=audit_row.id,
        )
    except TimeoutError:
        duration_ms = max(0, int((time.monotonic_ns() - start_ns) / 1_000_000))
        audit_row = await audit_repo.append(
            mcp_method="tools/call",
            status=AuditStatus.TIMEOUT,
            duration_ms=duration_ms,
            machine_id=sim_machine_id,
            agent_id=sim_agent_id,
            actor_type=AuditActorType.ADMIN_PLAYGROUND,
            token_prefix=token_prefix,
            client_ip=admin.client_ip,
            server_slug=server_slug,
            tool_name=original_name,
            error_code="UPSTREAM_TIMEOUT",
            redacted_args=redacted_args,
        )
        _publish_audit_event(
            request,
            audit_row,
            machine_display_name=sim_machine_name,
            agent_display_name=sim_agent_name,
        )
        return ToolInvokeResponseDTO(
            exposed_name=body.exposed_name,
            server_slug=server_slug,
            original_name=original_name,
            is_error=True,
            status="timeout",
            duration_ms=duration_ms,
            content=[],
            structured_content=None,
            error_code="UPSTREAM_TIMEOUT",
            error_message=f"Tool call timed out after {int(effective_timeout)}s",
            audit_id=audit_row.id,
        )
    except Exception as exc:
        duration_ms = max(0, int((time.monotonic_ns() - start_ns) / 1_000_000))
        err_code = type(exc).__name__
        err_msg = redactor.scrub_str(str(exc) or err_code)
        audit_row = await audit_repo.append(
            mcp_method="tools/call",
            status=AuditStatus.ERROR,
            duration_ms=duration_ms,
            machine_id=sim_machine_id,
            agent_id=sim_agent_id,
            actor_type=AuditActorType.ADMIN_PLAYGROUND,
            token_prefix=token_prefix,
            client_ip=admin.client_ip,
            server_slug=server_slug,
            tool_name=original_name,
            error_code=err_code,
            redacted_args=redacted_args,
        )
        _publish_audit_event(
            request,
            audit_row,
            machine_display_name=sim_machine_name,
            agent_display_name=sim_agent_name,
        )
        return ToolInvokeResponseDTO(
            exposed_name=body.exposed_name,
            server_slug=server_slug,
            original_name=original_name,
            is_error=True,
            status="error",
            duration_ms=duration_ms,
            content=[],
            structured_content=None,
            error_code=err_code,
            error_message=err_msg,
            audit_id=audit_row.id,
        )
