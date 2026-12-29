"""Clients API router: Machines, Agents & Client Tokens."""

from __future__ import annotations

import ipaddress
import json
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import aiosqlite
import structlog
from fastapi import APIRouter, Query, Request, status

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_discovery_middleware,
    get_policy_engine,
    get_registry,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.schemas import (
    AgentCreateRequest,
    AgentDeleteResponse,
    AgentDTO,
    AgentListResponse,
    AgentUpdateRequest,
    ClientTokenCreateRequest,
    ClientTokenCreateResponse,
    ClientTokenDeleteResponse,
    ClientTokenDTO,
    ClientTokenListResponse,
    ClientTokenRotateRequest,
    ClientTokenRotateResponse,
    MachineCreateRequest,
    MachineDeleteResponse,
    MachineDTO,
    MachineListResponse,
    MachineUpdateRequest,
)
from mcp_for_mcp.auth.models import Principal
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.auth.tokens import (
    generate_client_token,
    issue_client_token,
    revoke_client_token,
)
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    Agent,
    AgentRepository,
    ClientToken,
    ClientTokenRepository,
    ClientType,
    DiscoveryMode,
    Machine,
    MachineRepository,
    UpstreamServerRepository,
    new_uuid7,
    utc_now_iso,
)

logger = structlog.get_logger("mcp_for_mcp.api.clients")

router = APIRouter(tags=["clients"])


def _safe_json_loads(raw: str | None, default: Any) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _format_utc_iso(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_future_iso(raw: str) -> str:
    candidate = raw.strip()
    if candidate.endswith("Z"):
        candidate = candidate[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(candidate)
    except ValueError as exc:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"Invalid ISO-8601 timestamp: {raw!r}",
            details={"field": "expires_at"},
        ) from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    if dt <= datetime.now(UTC):
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "expires_at must be in the future",
            details={"field": "expires_at"},
        )
    return _format_utc_iso(dt)


def _resolve_expiry(expires_at: str | None, ttl_days: int | None) -> str | None:
    if expires_at is not None and ttl_days is not None:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "Provide either expires_at or ttl_days, not both",
        )
    if expires_at is not None:
        return _parse_future_iso(expires_at)
    if ttl_days is not None:
        return _format_utc_iso(datetime.now(UTC) + timedelta(days=ttl_days))
    return None


def _validate_cidrs(cidrs: list[str] | None) -> list[str] | None:
    if cidrs is None:
        return None
    cleaned: list[str] = []
    for entry in cidrs:
        stripped = entry.strip()
        if not stripped:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                "CIDR entry must not be empty",
                details={"field": "allowed_cidrs"},
            )
        try:
            ipaddress.ip_network(stripped, strict=False)
        except ValueError as exc:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"Invalid CIDR entry: {entry!r}",
                details={"field": "allowed_cidrs"},
            ) from exc
        cleaned.append(stripped)
    return cleaned


async def _reload_policy(conn: aiosqlite.Connection, policy_engine: PolicyEngine) -> None:
    await policy_engine.reload(
        server_repo=UpstreamServerRepository(conn),
        machine_repo=MachineRepository(conn),
        agent_repo=AgentRepository(conn),
        token_repo=ClientTokenRepository(conn),
        rule_repo=AccessRuleRepository(conn),
    )


def _token_status(token: ClientToken, now_iso: str) -> Literal["active", "expired", "revoked"]:
    if token.revoked_at is not None:
        return "revoked"
    if token.expires_at is not None and token.expires_at <= now_iso:
        return "expired"
    return "active"


def _to_token_dto(token: ClientToken, *, now_iso: str | None = None) -> ClientTokenDTO:
    now = now_iso or utc_now_iso()
    return ClientTokenDTO(
        id=token.id,
        agent_id=token.agent_id,
        label=token.label,
        token_prefix=token.token_prefix,
        expires_at=token.expires_at,
        revoked_at=token.revoked_at,
        last_used_at=token.last_used_at,
        last_ip=token.last_ip,
        created_at=token.created_at,
        status=_token_status(token, now),
    )


async def _to_agent_dto(
    conn: aiosqlite.Connection,
    agent: Agent,
    machine: Machine,
    policy_engine: PolicyEngine,
) -> AgentDTO:
    now = utc_now_iso()
    tokens = await ClientTokenRepository(conn).list_by_agent(agent.id)
    active_token_count = sum(1 for t in tokens if _token_status(t, now) == "active")

    servers = await UpstreamServerRepository(conn).list_all(enabled_only=True)
    tools_rows = await (
        await conn.execute(
            "SELECT server_id, original_name FROM discovered_tools"
        )
    ).fetchall()
    tools_by_server: dict[str, list[str]] = {}
    for row in tools_rows:
        tools_by_server.setdefault(str(row["server_id"]), []).append(str(row["original_name"]))

    principal = Principal(
        machine_id=machine.id,
        machine_slug=machine.slug,
        agent_id=agent.id,
        agent_slug=agent.slug,
        token_id="preview",
        token_prefix="mfm_preview",
        discovery_mode=agent.discovery_mode,
        pinned_tools=tuple(_safe_json_loads(agent.pinned_tools_json, [])),
        allowed_cidrs=tuple(_safe_json_loads(machine.allowed_cidrs_json, []) or ()),
    )

    effective_server_count = 0
    effective_tool_count = 0
    for srv in servers:
        srv_tools = tools_by_server.get(srv.id, [])
        allowed_tools_for_srv = 0
        for tool_name in srv_tools:
            if policy_engine.is_allowed(
                principal,
                srv.id,
                "tool",
                tool_name,
            ).allowed:
                allowed_tools_for_srv += 1
        effective_tool_count += allowed_tools_for_srv
        if allowed_tools_for_srv > 0 or policy_engine.is_allowed(
            principal,
            srv.id,
            "tool",
            "*",
        ).allowed:
            effective_server_count += 1

    return AgentDTO(
        id=agent.id,
        machine_id=agent.machine_id,
        machine_slug=machine.slug,
        machine_display_name=machine.display_name,
        slug=agent.slug,
        display_name=agent.display_name,
        client_type=agent.client_type,
        discovery_mode=agent.discovery_mode,
        pinned_tools=_safe_json_loads(agent.pinned_tools_json, []),
        enabled=agent.enabled,
        last_seen_at=agent.last_seen_at,
        created_at=agent.created_at,
        updated_at=agent.updated_at,
        active_token_count=active_token_count,
        effective_server_count=effective_server_count,
        effective_tool_count=effective_tool_count,
    )


async def _to_machine_dto(
    conn: aiosqlite.Connection,
    machine: Machine,
    policy_engine: PolicyEngine,
    *,
    include_agents: bool = False,
) -> MachineDTO:
    agents = await AgentRepository(conn).list_by_machine(machine.id)
    rules = await AccessRuleRepository(conn).list_for_scope("machine", machine.id)
    servers = await UpstreamServerRepository(conn).list_all(enabled_only=True)
    enabled_ids = {s.id for s in servers}
    allowed_server_ids = {
        r.server_id
        for r in rules
        if r.server_id in enabled_ids and r.effect.value == "allow"
    }

    agent_dtos: list[AgentDTO] | None = None
    if include_agents:
        agent_dtos = [
            await _to_agent_dto(conn, ag, machine, policy_engine) for ag in agents
        ]

    return MachineDTO(
        id=machine.id,
        slug=machine.slug,
        display_name=machine.display_name,
        os_hint=machine.os_hint,
        allowed_cidrs=_safe_json_loads(machine.allowed_cidrs_json, None),
        enabled=machine.enabled,
        last_seen_at=machine.last_seen_at,
        created_at=machine.created_at,
        updated_at=machine.updated_at,
        agent_count=len(agents),
        allowed_server_count=len(allowed_server_ids),
        agents=agent_dtos,
    )


# ---------------------------------------------------------------------------
# Machines
# ---------------------------------------------------------------------------


@router.get(
    "/machines",
    operation_id="list_machines",
    response_model=MachineListResponse,
)
async def list_machines(
    request: Request,
    _principal: AdminAuthDep,
    include_agents: bool = Query(default=False),
    enabled: bool | None = Query(default=None),
    q: str | None = Query(default=None),
) -> MachineListResponse:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    machines = await MachineRepository(conn).list_all()
    q_lower = q.strip().lower() if q else None

    items: list[MachineDTO] = []
    for m in machines:
        if enabled is not None and m.enabled != enabled:
            continue
        if q_lower and q_lower not in f"{m.slug} {m.display_name}".lower():
            continue
        items.append(
            await _to_machine_dto(conn, m, policy_engine, include_agents=include_agents)
        )
    return MachineListResponse(items=items, total=len(items))


@router.post(
    "/machines",
    operation_id="create_machine",
    response_model=MachineDTO,
    status_code=status.HTTP_201_CREATED,
)
async def create_machine(
    request: Request,
    body: MachineCreateRequest,
    _principal: AdminAuthDep,
) -> MachineDTO:
    cleaned_cidrs = _validate_cidrs(body.allowed_cidrs)
    conn = get_db_conn(request)
    repo = MachineRepository(conn)
    if await repo.get_by_slug(body.slug) is not None:
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Machine slug {body.slug!r} already exists",
            details={"field": "slug"},
        )

    created = await repo.create(
        slug=body.slug,
        display_name=body.display_name.strip(),
        os_hint=body.os_hint,
        allowed_cidrs_json=(
            json.dumps(cleaned_cidrs) if cleaned_cidrs is not None else None
        ),
        enabled=body.enabled,
    )
    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)
    return await _to_machine_dto(conn, created, policy_engine, include_agents=True)


@router.get(
    "/machines/{machine_id}",
    operation_id="get_machine",
    response_model=MachineDTO,
)
async def get_machine(
    request: Request,
    machine_id: str,
    _principal: AdminAuthDep,
) -> MachineDTO:
    conn = get_db_conn(request)
    machine = await MachineRepository(conn).get_by_id(machine_id)
    if machine is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {machine_id!r} not found")
    return await _to_machine_dto(
        conn, machine, get_policy_engine(request), include_agents=True
    )


@router.patch(
    "/machines/{machine_id}",
    operation_id="update_machine",
    response_model=MachineDTO,
)
async def update_machine(
    request: Request,
    machine_id: str,
    body: MachineUpdateRequest,
    _principal: AdminAuthDep,
) -> MachineDTO:
    conn = get_db_conn(request)
    repo = MachineRepository(conn)
    existing = await repo.get_by_id(machine_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {machine_id!r} not found")

    raw_updates = body.model_dump(exclude_unset=True)
    if (
        "slug" in raw_updates
        and raw_updates["slug"] != existing.slug
        and await repo.get_by_slug(raw_updates["slug"]) is not None
    ):
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Machine slug {raw_updates['slug']!r} already exists",
            details={"field": "slug"},
        )

    db_updates: dict[str, Any] = {}
    for key, val in raw_updates.items():
        if key == "allowed_cidrs":
            cleaned = _validate_cidrs(val)
            db_updates["allowed_cidrs_json"] = (
                json.dumps(cleaned) if cleaned is not None else None
            )
        elif key == "display_name" and isinstance(val, str):
            db_updates[key] = val.strip()
        else:
            db_updates[key] = val

    updated = await repo.update(machine_id, **db_updates) if db_updates else existing
    assert updated is not None

    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)
    if "enabled" in raw_updates or "allowed_cidrs" in raw_updates or "slug" in raw_updates:
        await get_registry(request).notify_policy_changed()

    return await _to_machine_dto(conn, updated, policy_engine, include_agents=True)


@router.delete(
    "/machines/{machine_id}",
    operation_id="delete_machine",
    response_model=MachineDeleteResponse,
)
async def delete_machine(
    request: Request,
    machine_id: str,
    _principal: AdminAuthDep,
) -> MachineDeleteResponse:
    conn = get_db_conn(request)
    repo = MachineRepository(conn)
    existing = await repo.get_by_id(machine_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {machine_id!r} not found")

    agents = await AgentRepository(conn).list_by_machine(machine_id)
    discovery_mw = get_discovery_middleware(request)
    if discovery_mw is not None:
        for ag in agents:
            discovery_mw.manager.invalidate_agent(ag.id)

    await repo.delete(machine_id)
    await _reload_policy(conn, get_policy_engine(request))
    await get_registry(request).notify_policy_changed()
    return MachineDeleteResponse(id=existing.id, slug=existing.slug, deleted=True)


# ---------------------------------------------------------------------------
# Agents
# ---------------------------------------------------------------------------


@router.get(
    "/agents",
    operation_id="list_agents",
    response_model=AgentListResponse,
)
async def list_agents(
    request: Request,
    _principal: AdminAuthDep,
    machine_id: str | None = Query(default=None),
    enabled: bool | None = Query(default=None),
    client_type: ClientType | None = None,
    discovery_mode: DiscoveryMode | None = None,
    q: str | None = None,
) -> AgentListResponse:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    machines_by_id = {m.id: m for m in await MachineRepository(conn).list_all()}
    agents = (
        await AgentRepository(conn).list_by_machine(machine_id)
        if machine_id is not None
        else await AgentRepository(conn).list_all()
    )
    q_lower = q.strip().lower() if q else None

    items: list[AgentDTO] = []
    for ag in agents:
        if enabled is not None and ag.enabled != enabled:
            continue
        if client_type is not None and ag.client_type != client_type:
            continue
        if discovery_mode is not None and ag.discovery_mode != discovery_mode:
            continue
        machine = machines_by_id.get(ag.machine_id)
        if machine is None:
            continue
        if q_lower and q_lower not in f"{ag.slug} {ag.display_name} {machine.slug}".lower():
            continue
        items.append(await _to_agent_dto(conn, ag, machine, policy_engine))
    return AgentListResponse(items=items, total=len(items))


@router.post(
    "/machines/{machine_id}/agents",
    operation_id="create_agent",
    response_model=AgentDTO,
    status_code=status.HTTP_201_CREATED,
)
async def create_agent(
    request: Request,
    machine_id: str,
    body: AgentCreateRequest,
    _principal: AdminAuthDep,
) -> AgentDTO:
    conn = get_db_conn(request)
    machine = await MachineRepository(conn).get_by_id(machine_id)
    if machine is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {machine_id!r} not found")

    agent_repo = AgentRepository(conn)
    if await agent_repo.get_by_machine_and_slug(machine_id, body.slug) is not None:
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Agent slug {body.slug!r} already exists on machine {machine.slug!r}",
            details={"field": "slug"},
        )

    created = await agent_repo.create(
        machine_id=machine_id,
        slug=body.slug,
        display_name=body.display_name.strip(),
        client_type=body.client_type,
        discovery_mode=body.discovery_mode,
        pinned_tools_json=json.dumps(body.pinned_tools),
        enabled=body.enabled,
    )
    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)
    return await _to_agent_dto(conn, created, machine, policy_engine)


@router.get(
    "/agents/{agent_id}",
    operation_id="get_agent",
    response_model=AgentDTO,
)
async def get_agent(
    request: Request,
    agent_id: str,
    _principal: AdminAuthDep,
) -> AgentDTO:
    conn = get_db_conn(request)
    agent = await AgentRepository(conn).get_by_id(agent_id)
    if agent is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")
    machine = await MachineRepository(conn).get_by_id(agent.machine_id)
    assert machine is not None
    return await _to_agent_dto(conn, agent, machine, get_policy_engine(request))


@router.patch(
    "/agents/{agent_id}",
    operation_id="update_agent",
    response_model=AgentDTO,
)
async def update_agent(
    request: Request,
    agent_id: str,
    body: AgentUpdateRequest,
    _principal: AdminAuthDep,
) -> AgentDTO:
    conn = get_db_conn(request)
    agent_repo = AgentRepository(conn)
    existing = await agent_repo.get_by_id(agent_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")

    raw_updates = body.model_dump(exclude_unset=True)
    if (
        "slug" in raw_updates
        and raw_updates["slug"] != existing.slug
        and await agent_repo.get_by_machine_and_slug(
            existing.machine_id, raw_updates["slug"]
        )
        is not None
    ):
        raise ApiError(
            409,
            "SLUG_ALREADY_EXISTS",
            f"Agent slug {raw_updates['slug']!r} already exists on this machine",
            details={"field": "slug"},
        )

    db_updates: dict[str, Any] = {}
    for key, val in raw_updates.items():
        if key == "pinned_tools":
            db_updates["pinned_tools_json"] = json.dumps(val)
        elif key == "display_name" and isinstance(val, str):
            db_updates[key] = val.strip()
        else:
            db_updates[key] = val

    updated = await agent_repo.update(agent_id, **db_updates) if db_updates else existing
    assert updated is not None

    policy_engine = get_policy_engine(request)
    await _reload_policy(conn, policy_engine)

    if any(k in raw_updates for k in ("discovery_mode", "pinned_tools", "enabled")):
        discovery_mw = get_discovery_middleware(request)
        if discovery_mw is not None:
            discovery_mw.manager.invalidate_agent(agent_id)
        await get_registry(request).notify_policy_changed()

    machine = await MachineRepository(conn).get_by_id(updated.machine_id)
    assert machine is not None
    return await _to_agent_dto(conn, updated, machine, policy_engine)


@router.delete(
    "/agents/{agent_id}",
    operation_id="delete_agent",
    response_model=AgentDeleteResponse,
)
async def delete_agent(
    request: Request,
    agent_id: str,
    _principal: AdminAuthDep,
) -> AgentDeleteResponse:
    conn = get_db_conn(request)
    agent_repo = AgentRepository(conn)
    existing = await agent_repo.get_by_id(agent_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")

    discovery_mw = get_discovery_middleware(request)
    if discovery_mw is not None:
        discovery_mw.manager.invalidate_agent(agent_id)

    await agent_repo.delete(agent_id)
    await _reload_policy(conn, get_policy_engine(request))
    await get_registry(request).notify_policy_changed()
    return AgentDeleteResponse(id=existing.id, slug=existing.slug, deleted=True)


# ---------------------------------------------------------------------------
# Client Tokens
# ---------------------------------------------------------------------------


@router.get(
    "/agents/{agent_id}/tokens",
    operation_id="list_agent_tokens",
    response_model=ClientTokenListResponse,
)
async def list_agent_tokens(
    request: Request,
    agent_id: str,
    _principal: AdminAuthDep,
    include_revoked: bool = Query(default=False),
) -> ClientTokenListResponse:
    conn = get_db_conn(request)
    if await AgentRepository(conn).get_by_id(agent_id) is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")

    now = utc_now_iso()
    tokens = await ClientTokenRepository(conn).list_by_agent(agent_id)
    items = [
        _to_token_dto(t, now_iso=now)
        for t in tokens
        if include_revoked or t.revoked_at is None
    ]
    return ClientTokenListResponse(items=items, total=len(items))


@router.post(
    "/agents/{agent_id}/tokens",
    operation_id="create_agent_token",
    response_model=ClientTokenCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_agent_token(
    request: Request,
    agent_id: str,
    body: ClientTokenCreateRequest,
    _principal: AdminAuthDep,
) -> ClientTokenCreateResponse:
    conn = get_db_conn(request)
    agent = await AgentRepository(conn).get_by_id(agent_id)
    if agent is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")

    label = body.label.strip()
    if not label:
        raise ApiError(400, "VALIDATION_ERROR", "Token label must not be empty")

    expires_at = _resolve_expiry(body.expires_at, body.ttl_days)
    issued = await issue_client_token(
        ClientTokenRepository(conn),
        agent_id=agent_id,
        label=label,
        expires_at=expires_at,
    )
    await _reload_policy(conn, get_policy_engine(request))
    logger.warning(
        "client_token.issued_once",
        token_id=issued.record.id,
        token_prefix=issued.record.token_prefix,
        agent_id=agent.id,
        machine_id=agent.machine_id,
        label=issued.record.label,
    )
    return ClientTokenCreateResponse(
        token_record=_to_token_dto(issued.record),
        token=issued.plaintext,
    )


@router.post(
    "/tokens/{token_id}/rotate",
    operation_id="rotate_client_token",
    response_model=ClientTokenRotateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def rotate_token(
    request: Request,
    token_id: str,
    body: ClientTokenRotateRequest,
    _principal: AdminAuthDep,
) -> ClientTokenRotateResponse:
    conn = get_db_conn(request)
    token_repo = ClientTokenRepository(conn)
    old = await token_repo.get_by_id(token_id)
    if old is None:
        raise ApiError(404, "NOT_FOUND", f"Client token {token_id!r} not found")
    if old.revoked_at is not None:
        raise ApiError(409, "CONFLICT", "Cannot rotate an already revoked token")

    new_expires_at = _resolve_expiry(body.expires_at, body.ttl_days)
    new_label = (body.label.strip() if body.label is not None else f"{old.label} (rotated)")[:64]
    if not new_label:
        raise ApiError(400, "VALIDATION_ERROR", "Token label must not be empty")

    plaintext, prefix, token_hash = generate_client_token()
    new_id = new_uuid7()
    now_dt = datetime.now(UTC)
    now_iso = _format_utc_iso(now_dt)

    previous_valid_until: str | None = None
    if body.overlap_minutes > 0:
        overlap_deadline_dt = now_dt + timedelta(minutes=body.overlap_minutes)
        if old.expires_at is not None:
            old_exp_str = (
                old.expires_at[:-1] + "+00:00"
                if old.expires_at.endswith("Z")
                else old.expires_at
            )
            try:
                old_exp_dt = datetime.fromisoformat(old_exp_str)
                if old_exp_dt.tzinfo is None:
                    old_exp_dt = old_exp_dt.replace(tzinfo=UTC)
                effective_dt = min(old_exp_dt, overlap_deadline_dt)
            except ValueError:
                effective_dt = overlap_deadline_dt
        else:
            effective_dt = overlap_deadline_dt
        previous_valid_until = _format_utc_iso(effective_dt)

    await conn.execute("BEGIN IMMEDIATE")
    try:
        await conn.execute(
            """
            INSERT INTO client_tokens (
                id, agent_id, label, token_prefix, token_hash,
                expires_at, revoked_at, last_used_at, last_ip, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
            """,
            (new_id, old.agent_id, new_label, prefix, token_hash, new_expires_at, now_iso),
        )
        if body.overlap_minutes == 0:
            await conn.execute(
                "UPDATE client_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
                (now_iso, old.id),
            )
        else:
            await conn.execute(
                "UPDATE client_tokens SET expires_at = ? WHERE id = ?",
                (previous_valid_until, old.id),
            )
        await conn.commit()
    except Exception:
        await conn.rollback()
        raise

    new_record = await token_repo.get_by_id(new_id)
    updated_old = await token_repo.get_by_id(old.id)
    assert new_record is not None and updated_old is not None

    await _reload_policy(conn, get_policy_engine(request))
    logger.warning(
        "client_token.rotated",
        old_token_prefix=old.token_prefix,
        new_token_prefix=new_record.token_prefix,
        overlap_minutes=body.overlap_minutes,
        previous_token_valid_until=previous_valid_until,
    )
    return ClientTokenRotateResponse(
        new_token_record=_to_token_dto(new_record, now_iso=now_iso),
        token=plaintext,
        previous_token=_to_token_dto(updated_old, now_iso=now_iso),
        overlap_minutes=body.overlap_minutes,
        previous_token_valid_until=previous_valid_until,
    )


@router.post(
    "/tokens/{token_id}/revoke",
    operation_id="revoke_client_token",
    response_model=ClientTokenDTO,
)
async def revoke_token(
    request: Request,
    token_id: str,
    _principal: AdminAuthDep,
) -> ClientTokenDTO:
    conn = get_db_conn(request)
    token_repo = ClientTokenRepository(conn)
    existing = await token_repo.get_by_id(token_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Client token {token_id!r} not found")

    await revoke_client_token(token_repo, token_id)
    updated = await token_repo.get_by_id(token_id)
    assert updated is not None
    await _reload_policy(conn, get_policy_engine(request))
    logger.info("client_token.revoked", token_id=token_id, token_prefix=updated.token_prefix)
    return _to_token_dto(updated)


@router.delete(
    "/tokens/{token_id}",
    operation_id="delete_client_token",
    response_model=ClientTokenDeleteResponse,
)
async def delete_token(
    request: Request,
    token_id: str,
    _principal: AdminAuthDep,
) -> ClientTokenDeleteResponse:
    conn = get_db_conn(request)
    token_repo = ClientTokenRepository(conn)
    existing = await token_repo.get_by_id(token_id)
    if existing is None:
        raise ApiError(404, "NOT_FOUND", f"Client token {token_id!r} not found")

    await token_repo.delete(token_id)
    await _reload_policy(conn, get_policy_engine(request))
    logger.info("client_token.deleted", token_id=token_id, token_prefix=existing.token_prefix)
    return ClientTokenDeleteResponse(id=token_id, deleted=True)
