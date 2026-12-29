"""Access Rules & Visual Permission Matrix API router (`/api/v1/rules*`)."""

from __future__ import annotations

import json
import math
from typing import Any, Literal

from fastapi import APIRouter, Header, Request

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_db_conn,
    get_discovery_middleware,
    get_event_bus,
    get_policy_engine,
    get_policy_update_lock,
    get_registry,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.schemas import (
    AccessRuleBatchReplaceRequest,
    AccessRuleBatchReplaceResponse,
    AccessRuleDTO,
    AccessRuleListResponse,
    BroadcastReportDTO,
    MatrixCapabilityItemDTO,
    MatrixServerEntryDTO,
    PermissionMatrixResponseDTO,
    PolicyPreviewDecisionDTO,
    PolicyPreviewRequest,
    PolicyPreviewResponseDTO,
    PolicyPreviewSummaryDTO,
)
from mcp_for_mcp.auth.models import Principal
from mcp_for_mcp.auth.policy import PolicyEngine, _evaluate_scope, build_policy_snapshot
from mcp_for_mcp.db.repositories import (
    AccessRule,
    AccessRuleRepository,
    AgentRepository,
    CapabilityType,
    ClientTokenRepository,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    UpstreamHealthState,
    UpstreamServerRepository,
    new_uuid7,
    utc_now_iso,
)
from mcp_for_mcp.engine.namespace import format_namespaced_tool_name

router = APIRouter(prefix="/rules", tags=["rules"])


def _to_rule_dto(rule: AccessRule) -> AccessRuleDTO:
    return AccessRuleDTO(
        id=rule.id,
        scope_type=rule.scope_type,
        scope_id=rule.scope_id,
        server_id=rule.server_id,
        capability_type=rule.capability_type,
        target_pattern=rule.target_pattern,
        effect=rule.effect,
        created_at=rule.created_at,
    )


def _parse_if_match(if_match: str | None) -> int | None:
    if if_match is None:
        return None
    cleaned = if_match.strip().strip('"').strip("'")
    if not cleaned:
        return None
    if cleaned.startswith("W/"):
        cleaned = cleaned[2:].strip().strip('"')
    try:
        return int(cleaned)
    except ValueError as exc:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"Invalid If-Match policy version header: {if_match!r}",
        ) from exc


def _safe_json_loads(raw: str | None, default: Any) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _scope_mode(rules_for_server: list[AccessRule]) -> Literal["denied", "all_tools", "custom"]:
    allows = [r for r in rules_for_server if r.effect == RuleEffect.ALLOW]
    denies = [r for r in rules_for_server if r.effect == RuleEffect.DENY]
    if not allows:
        return "denied"
    has_wildcard_deny = any(
        r.target_pattern == "*" and r.capability_type in (CapabilityType.ALL, CapabilityType.TOOL)
        for r in denies
    )
    if has_wildcard_deny and len(allows) == 0:
        return "denied"
    has_wildcard_allow = any(
        r.target_pattern == "*" and r.capability_type in (CapabilityType.ALL, CapabilityType.TOOL)
        for r in allows
    )
    if has_wildcard_allow and not denies:
        return "all_tools"
    return "custom"


def _scope_effect_for_target(
    rules_for_server: list[AccessRule],
    capability_type: CapabilityType,
    target_name: str,
) -> Literal["allow", "deny", "inherit_wildcard", "none"]:
    exact_allows = [
        r
        for r in rules_for_server
        if r.effect == RuleEffect.ALLOW
        and r.capability_type == capability_type
        and r.target_pattern == target_name
    ]
    exact_denies = [
        r
        for r in rules_for_server
        if r.effect == RuleEffect.DENY
        and r.capability_type in (CapabilityType.ALL, capability_type)
        and r.target_pattern in ("*", target_name)
    ]
    if exact_denies:
        return "deny"
    if exact_allows:
        return "allow"
    wildcard_allows = [
        r
        for r in rules_for_server
        if r.effect == RuleEffect.ALLOW
        and r.capability_type in (CapabilityType.ALL, capability_type)
        and r.target_pattern == "*"
    ]
    if wildcard_allows:
        return "inherit_wildcard"
    return "none"


@router.get(
    "",
    operation_id="list_access_rules",
    response_model=AccessRuleListResponse,
)
async def list_rules(
    request: Request,
    _principal: AdminAuthDep,
    scope_type: RuleScopeType | None = None,
    scope_id: str | None = None,
    server_id: str | None = None,
    capability_type: CapabilityType | None = None,
) -> AccessRuleListResponse:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    rules = await AccessRuleRepository(conn).list_all()
    filtered = [
        _to_rule_dto(r)
        for r in rules
        if (scope_type is None or r.scope_type == scope_type)
        and (scope_id is None or r.scope_id == scope_id)
        and (server_id is None or r.server_id == server_id)
        and (capability_type is None or r.capability_type == capability_type)
    ]
    return AccessRuleListResponse(
        items=filtered,
        total=len(filtered),
        policy_version=policy_engine.version,
    )


@router.get(
    "/matrix",
    operation_id="get_permission_matrix",
    response_model=PermissionMatrixResponseDTO,
)
async def get_permission_matrix(
    request: Request,
    _principal: AdminAuthDep,
    scope_type: RuleScopeType,
    scope_id: str,
) -> PermissionMatrixResponseDTO:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)
    registry = get_registry(request)

    machine_repo = MachineRepository(conn)
    agent_repo = AgentRepository(conn)

    if scope_type == RuleScopeType.MACHINE:
        machine = await machine_repo.get_by_id(scope_id)
        if machine is None:
            raise ApiError(404, "NOT_FOUND", f"Machine {scope_id!r} not found")
        machine_id = machine.id
        agent = None
    else:
        agent = await agent_repo.get_by_id(scope_id)
        if agent is None:
            raise ApiError(404, "NOT_FOUND", f"Agent {scope_id!r} not found")
        machine_id = agent.machine_id
        machine = await machine_repo.get_by_id(machine_id)
        assert machine is not None

    servers = await UpstreamServerRepository(conn).list_all()
    all_rules = await AccessRuleRepository(conn).list_all()

    machine_rules_by_srv: dict[str, list[AccessRule]] = {}
    agent_rules_by_srv: dict[str, list[AccessRule]] = {}
    for r in all_rules:
        if r.scope_type == RuleScopeType.MACHINE and r.scope_id == machine_id:
            machine_rules_by_srv.setdefault(r.server_id, []).append(r)
        elif agent is not None and r.scope_type == RuleScopeType.AGENT and r.scope_id == agent.id:
            agent_rules_by_srv.setdefault(r.server_id, []).append(r)

    tools_rows = await (
        await conn.execute("SELECT * FROM discovered_tools ORDER BY original_name ASC")
    ).fetchall()
    res_rows = await (
        await conn.execute("SELECT * FROM discovered_resources ORDER BY original_uri ASC")
    ).fetchall()
    prompt_rows = await (
        await conn.execute("SELECT * FROM discovered_prompts ORDER BY original_name ASC")
    ).fetchall()

    tools_by_srv: dict[str, list[Any]] = {}
    for row in tools_rows:
        tools_by_srv.setdefault(str(row["server_id"]), []).append(row)
    res_by_srv: dict[str, list[Any]] = {}
    for row in res_rows:
        res_by_srv.setdefault(str(row["server_id"]), []).append(row)
    prompts_by_srv: dict[str, list[Any]] = {}
    for row in prompt_rows:
        prompts_by_srv.setdefault(str(row["server_id"]), []).append(row)

    server_entries: list[MatrixServerEntryDTO] = []
    for srv in servers:
        m_rules = machine_rules_by_srv.get(srv.id, [])
        a_rules = agent_rules_by_srv.get(srv.id, [])
        scope_rules = m_rules if scope_type == RuleScopeType.MACHINE else a_rules

        machine_ceiling_blocked = (
            scope_type == RuleScopeType.AGENT
            and not any(r.effect == RuleEffect.ALLOW for r in m_rules)
        )

        health_state = (
            UpstreamHealthState.DISABLED
            if not srv.enabled
            else UpstreamHealthState.UNKNOWN
        )
        tracker = registry.get_health_tracker(srv.slug)
        if srv.enabled and tracker is not None:
            tracker_state = getattr(tracker, "state", None)
            if isinstance(tracker_state, UpstreamHealthState):
                health_state = tracker_state

        tool_items: list[MatrixCapabilityItemDTO] = []
        allowed_tool_count = 0
        for row in tools_by_srv.get(srv.id, []):
            orig = str(row["original_name"])
            m_eval = _evaluate_scope(m_rules, srv.id, CapabilityType.TOOL, orig)
            if scope_type == RuleScopeType.MACHINE:
                a_eval_allowed = True
                eff_allowed = srv.enabled and m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else ("server_disabled" if not srv.enabled else "denied_by_machine")
                )
                locked = False
            else:
                a_eval = _evaluate_scope(a_rules, srv.id, CapabilityType.TOOL, orig)
                a_eval_allowed = a_eval.allowed
                eff_allowed = srv.enabled and m_eval.allowed and a_eval.allowed
                locked = not m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else (
                        "server_disabled"
                        if not srv.enabled
                        else ("locked_by_machine_ceiling" if locked else "denied_by_agent")
                    )
                )
            if eff_allowed:
                allowed_tool_count += 1
            ann = _safe_json_loads(row["annotations_json"], {}) or {}
            tool_items.append(
                MatrixCapabilityItemDTO(
                    original_name=orig,
                    exposed_name=str(row["exposed_name"]),
                    is_aliased=bool(row["is_aliased"]),
                    description=row["description"],
                    destructive_hint=bool(ann.get("destructiveHint", False)),
                    read_only_hint=bool(ann.get("readOnlyHint", False)),
                    scope_effect=_scope_effect_for_target(scope_rules, CapabilityType.TOOL, orig),
                    machine_allowed=m_eval.allowed,
                    agent_allowed=a_eval_allowed,
                    effective_allowed=eff_allowed,
                    locked_by_machine_ceiling=locked,
                    reason=reason,
                )
            )

        res_items: list[MatrixCapabilityItemDTO] = []
        allowed_res_count = 0
        for row in res_by_srv.get(srv.id, []):
            orig_uri = str(row["original_uri"])
            m_eval = _evaluate_scope(m_rules, srv.id, CapabilityType.RESOURCE, orig_uri)
            if scope_type == RuleScopeType.MACHINE:
                a_eval_allowed = True
                eff_allowed = srv.enabled and m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else ("server_disabled" if not srv.enabled else "denied_by_machine")
                )
                locked = False
            else:
                a_eval = _evaluate_scope(a_rules, srv.id, CapabilityType.RESOURCE, orig_uri)
                a_eval_allowed = a_eval.allowed
                eff_allowed = srv.enabled and m_eval.allowed and a_eval.allowed
                locked = not m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else (
                        "server_disabled"
                        if not srv.enabled
                        else ("locked_by_machine_ceiling" if locked else "denied_by_agent")
                    )
                )
            if eff_allowed:
                allowed_res_count += 1
            res_items.append(
                MatrixCapabilityItemDTO(
                    original_uri=orig_uri,
                    exposed_uri=str(row["exposed_uri"]),
                    is_template=bool(row["is_template"]),
                    description=row["description"],
                    scope_effect=_scope_effect_for_target(
                        scope_rules, CapabilityType.RESOURCE, orig_uri
                    ),
                    machine_allowed=m_eval.allowed,
                    agent_allowed=a_eval_allowed,
                    effective_allowed=eff_allowed,
                    locked_by_machine_ceiling=locked,
                    reason=reason,
                )
            )

        prompt_items: list[MatrixCapabilityItemDTO] = []
        allowed_prompt_count = 0
        for row in prompts_by_srv.get(srv.id, []):
            orig = str(row["original_name"])
            m_eval = _evaluate_scope(m_rules, srv.id, CapabilityType.PROMPT, orig)
            if scope_type == RuleScopeType.MACHINE:
                a_eval_allowed = True
                eff_allowed = srv.enabled and m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else ("server_disabled" if not srv.enabled else "denied_by_machine")
                )
                locked = False
            else:
                a_eval = _evaluate_scope(a_rules, srv.id, CapabilityType.PROMPT, orig)
                a_eval_allowed = a_eval.allowed
                eff_allowed = srv.enabled and m_eval.allowed and a_eval.allowed
                locked = not m_eval.allowed
                reason = (
                    "allowed"
                    if eff_allowed
                    else (
                        "server_disabled"
                        if not srv.enabled
                        else ("locked_by_machine_ceiling" if locked else "denied_by_agent")
                    )
                )
            if eff_allowed:
                allowed_prompt_count += 1
            prompt_items.append(
                MatrixCapabilityItemDTO(
                    original_name=orig,
                    exposed_name=str(row["exposed_name"]),
                    description=row["description"],
                    scope_effect=_scope_effect_for_target(scope_rules, CapabilityType.PROMPT, orig),
                    machine_allowed=m_eval.allowed,
                    agent_allowed=a_eval_allowed,
                    effective_allowed=eff_allowed,
                    locked_by_machine_ceiling=locked,
                    reason=reason,
                )
            )

        server_entries.append(
            MatrixServerEntryDTO(
                server_id=srv.id,
                server_slug=srv.slug,
                server_display_name=srv.display_name,
                server_enabled=srv.enabled,
                health_state=health_state,
                mode=_scope_mode(scope_rules),
                allowed_tool_count=allowed_tool_count,
                total_tool_count=len(tool_items),
                allowed_resource_count=allowed_res_count,
                total_resource_count=len(res_items),
                allowed_prompt_count=allowed_prompt_count,
                total_prompt_count=len(prompt_items),
                machine_ceiling_blocked=machine_ceiling_blocked,
                tools=tool_items,
                resources=res_items,
                prompts=prompt_items,
            )
        )

    return PermissionMatrixResponseDTO(
        scope_type=scope_type,
        scope_id=scope_id,
        machine_id=machine_id,
        policy_version=policy_engine.version,
        servers=server_entries,
    )


@router.put(
    "/{scope_type}/{scope_id}",
    operation_id="replace_access_rules",
    response_model=AccessRuleBatchReplaceResponse,
)
async def batch_replace_rules(
    request: Request,
    scope_type: RuleScopeType,
    scope_id: str,
    body: AccessRuleBatchReplaceRequest,
    _principal: AdminAuthDep,
    if_match: str | None = Header(default=None, alias="If-Match"),
) -> AccessRuleBatchReplaceResponse:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)

    expected_version = body.expected_policy_version
    if expected_version is None:
        expected_version = _parse_if_match(if_match)

    if scope_type == RuleScopeType.MACHINE:
        if await MachineRepository(conn).get_by_id(scope_id) is None:
            raise ApiError(404, "NOT_FOUND", f"Machine {scope_id!r} not found")
        affected_agent_ids = [a.id for a in await AgentRepository(conn).list_by_machine(scope_id)]
    else:
        if await AgentRepository(conn).get_by_id(scope_id) is None:
            raise ApiError(404, "NOT_FOUND", f"Agent {scope_id!r} not found")
        affected_agent_ids = [scope_id]

    server_repo = UpstreamServerRepository(conn)
    known_server_ids = {s.id for s in await server_repo.list_all()}
    if body.server_id is not None and body.server_id not in known_server_ids:
        raise ApiError(404, "NOT_FOUND", f"Upstream server {body.server_id!r} not found")

    normalized_rules: list[tuple[str, CapabilityType, str, RuleEffect]] = []
    seen_keys: set[tuple[str, CapabilityType, str]] = set()
    for item in body.rules:
        eff_server_id = item.server_id if item.server_id is not None else body.server_id
        if eff_server_id is None:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                "Each rule must specify server_id when top-level server_id is null",
            )
        if body.server_id is not None and eff_server_id != body.server_id:
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                f"Rule server_id {eff_server_id!r} does not match "
                f"top-level server_id {body.server_id!r}",
            )
        if eff_server_id not in known_server_ids:
            raise ApiError(404, "NOT_FOUND", f"Upstream server {eff_server_id!r} not found")

        pattern = item.target_pattern.strip()
        if not pattern:
            raise ApiError(400, "VALIDATION_ERROR", "target_pattern must not be empty")
        if item.capability_type == CapabilityType.ALL and pattern != "*":
            raise ApiError(
                400,
                "VALIDATION_ERROR",
                "capability_type '*' requires target_pattern '*'",
            )

        dedup_key = (eff_server_id, item.capability_type, pattern)
        if dedup_key in seen_keys:
            raise ApiError(
                409,
                "DUPLICATE_RULE",
                f"Duplicate rule for ({eff_server_id}, {item.capability_type.value}, {pattern})",
            )
        seen_keys.add(dedup_key)
        normalized_rules.append((eff_server_id, item.capability_type, pattern, item.effect))

    update_lock = get_policy_update_lock(request)
    async with update_lock:
        if expected_version is not None and expected_version != policy_engine.version:
            raise ApiError(
                409,
                "POLICY_VERSION_CONFLICT",
                "Policy version conflict",
                details={"expected": expected_version, "current": policy_engine.version},
            )

        now = utc_now_iso()
        await conn.execute("BEGIN IMMEDIATE")
        try:
            if body.server_id is not None:
                await conn.execute(
                    "DELETE FROM access_rules "
                    "WHERE scope_type = ? AND scope_id = ? AND server_id = ?",
                    (scope_type.value, scope_id, body.server_id),
                )
            else:
                await conn.execute(
                    "DELETE FROM access_rules WHERE scope_type = ? AND scope_id = ?",
                    (scope_type.value, scope_id),
                )

            for srv_id, cap_type, pattern, effect in normalized_rules:
                await conn.execute(
                    """
                    INSERT INTO access_rules (
                        id, scope_type, scope_id, server_id, capability_type,
                        target_pattern, effect, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        new_uuid7(),
                        scope_type.value,
                        scope_id,
                        srv_id,
                        cap_type.value,
                        pattern,
                        effect.value,
                        now,
                    ),
                )
            await conn.commit()
        except Exception:
            await conn.rollback()
            raise

        snapshot = await policy_engine.reload(
            server_repo=server_repo,
            machine_repo=MachineRepository(conn),
            agent_repo=AgentRepository(conn),
            token_repo=ClientTokenRepository(conn),
            rule_repo=AccessRuleRepository(conn),
        )

    discovery_mw = get_discovery_middleware(request)
    if discovery_mw is not None:
        for ag_id in affected_agent_ids:
            discovery_mw.manager.invalidate_agent(ag_id)

    broadcast = await get_registry(request).notify_policy_changed()
    event_bus = get_event_bus(request)
    if event_bus is not None and hasattr(event_bus, "publish"):
        event_bus.publish(
            "policy.changed",
            {
                "scope_type": scope_type.value,
                "scope_id": scope_id,
                "policy_version": snapshot.version,
            },
        )

    persisted_rules = await AccessRuleRepository(conn).list_for_scope(scope_type, scope_id)
    if body.server_id is not None:
        persisted_rules = [r for r in persisted_rules if r.server_id == body.server_id]

    return AccessRuleBatchReplaceResponse(
        scope_type=scope_type,
        scope_id=scope_id,
        server_id=body.server_id,
        policy_version=snapshot.version,
        rules=[_to_rule_dto(r) for r in persisted_rules],
        broadcast=BroadcastReportDTO(
            generation=broadcast.generation,
            subscriptions_listen_notified=broadcast.subscriptions_listen_notified,
            handshake_sessions_notified=broadcast.handshake_sessions_notified,
            handshake_sessions_failed=broadcast.handshake_sessions_failed,
        ),
    )


@router.post(
    "/preview",
    operation_id="preview_policy",
    response_model=PolicyPreviewResponseDTO,
)
async def preview_policy(
    request: Request,
    body: PolicyPreviewRequest,
    _principal: AdminAuthDep,
) -> PolicyPreviewResponseDTO:
    conn = get_db_conn(request)
    policy_engine = get_policy_engine(request)

    agent = await AgentRepository(conn).get_by_id(body.agent_id)
    if agent is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {body.agent_id!r} not found")
    machine = await MachineRepository(conn).get_by_id(agent.machine_id)
    assert machine is not None

    servers = await UpstreamServerRepository(conn).list_all()
    if body.override_rules is not None:
        all_rules = await AccessRuleRepository(conn).list_all()
        overridden_scopes = {
            (r.scope_type, r.scope_id, r.server_id) for r in body.override_rules
        }
        merged_rules: list[AccessRule] = [
            r
            for r in all_rules
            if (r.scope_type, r.scope_id, r.server_id) not in overridden_scopes
        ]
        now = utc_now_iso()
        for ov in body.override_rules:
            merged_rules.append(
                AccessRule(
                    id=new_uuid7(),
                    scope_type=ov.scope_type,
                    scope_id=ov.scope_id,
                    server_id=ov.server_id,
                    capability_type=ov.capability_type,
                    target_pattern=ov.target_pattern,
                    effect=ov.effect,
                    created_at=now,
                )
            )
        eval_engine = PolicyEngine(
            build_policy_snapshot(
                version=policy_engine.version,
                servers=servers,
                machines=await MachineRepository(conn).list_all(),
                agents=await AgentRepository(conn).list_all(),
                tokens=await ClientTokenRepository(conn).list_all(),
                rules=merged_rules,
            )
        )
    else:
        eval_engine = policy_engine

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

    decisions: list[PolicyPreviewDecisionDTO] = []
    allowed_tools = 0
    total_tools = 0
    allowed_resources = 0
    total_resources = 0
    allowed_prompts = 0
    total_prompts = 0
    schema_bytes = 0

    servers_by_id = {s.id: s for s in servers}

    if body.capability_type in (None, CapabilityType.TOOL):
        tool_rows = await (
            await conn.execute("SELECT * FROM discovered_tools ORDER BY exposed_name ASC")
        ).fetchall()
        for row in tool_rows:
            srv = servers_by_id.get(str(row["server_id"]))
            if srv is None:
                continue
            if body.server_id is not None and srv.id != body.server_id:
                continue
            orig = str(row["original_name"])
            if body.target_name is not None and orig != body.target_name:
                continue
            total_tools += 1
            dec = eval_engine.is_allowed(principal, srv.id, CapabilityType.TOOL, orig)
            if dec.allowed:
                allowed_tools += 1
                schema_bytes += len(str(row["input_schema_json"]).encode("utf-8")) + len(
                    (row["description"] or "").encode("utf-8")
                )
            decisions.append(
                PolicyPreviewDecisionDTO(
                    server_id=srv.id,
                    server_slug=srv.slug,
                    capability_type=CapabilityType.TOOL,
                    target_name=orig,
                    exposed_name=str(row["exposed_name"]),
                    allowed=dec.allowed,
                    machine_allowed=dec.machine_allowed,
                    agent_allowed=dec.agent_allowed,
                    reason=dec.reason,
                )
            )

    if body.capability_type in (None, CapabilityType.RESOURCE):
        res_rows = await (
            await conn.execute("SELECT * FROM discovered_resources ORDER BY exposed_uri ASC")
        ).fetchall()
        for row in res_rows:
            srv = servers_by_id.get(str(row["server_id"]))
            if srv is None:
                continue
            if body.server_id is not None and srv.id != body.server_id:
                continue
            orig = str(row["original_uri"])
            if body.target_name is not None and orig != body.target_name:
                continue
            total_resources += 1
            dec = eval_engine.is_allowed(principal, srv.id, CapabilityType.RESOURCE, orig)
            if dec.allowed:
                allowed_resources += 1
            decisions.append(
                PolicyPreviewDecisionDTO(
                    server_id=srv.id,
                    server_slug=srv.slug,
                    capability_type=CapabilityType.RESOURCE,
                    target_name=orig,
                    exposed_name=str(row["exposed_uri"]),
                    allowed=dec.allowed,
                    machine_allowed=dec.machine_allowed,
                    agent_allowed=dec.agent_allowed,
                    reason=dec.reason,
                )
            )

    if body.capability_type in (None, CapabilityType.PROMPT):
        prompt_rows = await (
            await conn.execute("SELECT * FROM discovered_prompts ORDER BY exposed_name ASC")
        ).fetchall()
        for row in prompt_rows:
            srv = servers_by_id.get(str(row["server_id"]))
            if srv is None:
                continue
            if body.server_id is not None and srv.id != body.server_id:
                continue
            orig = str(row["original_name"])
            if body.target_name is not None and orig != body.target_name:
                continue
            total_prompts += 1
            dec = eval_engine.is_allowed(principal, srv.id, CapabilityType.PROMPT, orig)
            if dec.allowed:
                allowed_prompts += 1
            decisions.append(
                PolicyPreviewDecisionDTO(
                    server_id=srv.id,
                    server_slug=srv.slug,
                    capability_type=CapabilityType.PROMPT,
                    target_name=orig,
                    exposed_name=str(row["exposed_name"]),
                    allowed=dec.allowed,
                    machine_allowed=dec.machine_allowed,
                    agent_allowed=dec.agent_allowed,
                    reason=dec.reason,
                )
            )

    # Also support ad-hoc target_name when not in discovered catalog
    if body.target_name is not None and body.server_id is not None and not decisions:
        srv = servers_by_id.get(body.server_id)
        if srv is None:
            raise ApiError(404, "NOT_FOUND", f"Upstream server {body.server_id!r} not found")
        cap = body.capability_type or CapabilityType.TOOL
        dec = eval_engine.is_allowed(principal, srv.id, cap, body.target_name)
        exposed = (
            format_namespaced_tool_name(srv.slug, body.target_name).exposed_name
            if cap == CapabilityType.TOOL
            else body.target_name
        )
        decisions.append(
            PolicyPreviewDecisionDTO(
                server_id=srv.id,
                server_slug=srv.slug,
                capability_type=cap,
                target_name=body.target_name,
                exposed_name=exposed,
                allowed=dec.allowed,
                machine_allowed=dec.machine_allowed,
                agent_allowed=dec.agent_allowed,
                reason=dec.reason,
            )
        )

    est_tokens = math.ceil(schema_bytes / 4) if schema_bytes > 0 else 0
    return PolicyPreviewResponseDTO(
        agent_id=agent.id,
        machine_id=machine.id,
        policy_version=eval_engine.version,
        decisions=decisions,
        summary=PolicyPreviewSummaryDTO(
            allowed_tools=allowed_tools,
            total_tools=total_tools,
            allowed_resources=allowed_resources,
            total_resources=total_resources,
            allowed_prompts=allowed_prompts,
            total_prompts=total_prompts,
            estimated_schema_tokens=est_tokens,
            direct_mode_estimated_tokens=est_tokens,
            lazy_bm25_recommended=allowed_tools > 40,
        ),
    )
