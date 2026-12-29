"""Synchronous versioned in-memory PolicyEngine (strict deny-by-default)."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType

from mcp_for_mcp.auth.models import PolicyDecision, Principal, TokenVerificationResult
from mcp_for_mcp.auth.tokens import CLIENT_TOKEN_RE, verify_token_record
from mcp_for_mcp.db.repositories import (
    AccessRule,
    AccessRuleRepository,
    Agent,
    AgentRepository,
    CapabilityType,
    ClientToken,
    ClientTokenRepository,
    Machine,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    UpstreamServer,
    UpstreamServerRepository,
    utc_now_iso,
)


@dataclass(frozen=True, slots=True)
class _ScopeEval:
    allowed: bool
    explicit_deny: bool


@dataclass(frozen=True, slots=True)
class PolicySnapshot:
    """Immutable, monotonically versioned in-memory policy state."""

    version: int
    built_at: str
    servers: Mapping[str, UpstreamServer]
    servers_by_slug: Mapping[str, UpstreamServer]
    machines: Mapping[str, Machine]
    agents: Mapping[str, Agent]
    tokens_by_prefix: Mapping[str, ClientToken]
    machine_rules: Mapping[str, tuple[AccessRule, ...]]
    agent_rules: Mapping[str, tuple[AccessRule, ...]]


def build_policy_snapshot(
    *,
    version: int,
    servers: Sequence[UpstreamServer] = (),
    machines: Sequence[Machine] = (),
    agents: Sequence[Agent] = (),
    tokens: Sequence[ClientToken] = (),
    rules: Sequence[AccessRule] = (),
    built_at: str | None = None,
) -> PolicySnapshot:
    """Build an immutable `PolicySnapshot` from repository rows."""
    machine_rules_acc: dict[str, list[AccessRule]] = defaultdict(list)
    agent_rules_acc: dict[str, list[AccessRule]] = defaultdict(list)
    for rule in rules:
        if rule.scope_type == RuleScopeType.MACHINE:
            machine_rules_acc[rule.scope_id].append(rule)
        elif rule.scope_type == RuleScopeType.AGENT:
            agent_rules_acc[rule.scope_id].append(rule)

    return PolicySnapshot(
        version=version,
        built_at=built_at or utc_now_iso(),
        servers=MappingProxyType({s.id: s for s in servers}),
        servers_by_slug=MappingProxyType({s.slug: s for s in servers}),
        machines=MappingProxyType({m.id: m for m in machines}),
        agents=MappingProxyType({a.id: a for a in agents}),
        tokens_by_prefix=MappingProxyType({t.token_prefix: t for t in tokens}),
        machine_rules=MappingProxyType(
            {scope_id: tuple(items) for scope_id, items in machine_rules_acc.items()}
        ),
        agent_rules=MappingProxyType(
            {scope_id: tuple(items) for scope_id, items in agent_rules_acc.items()}
        ),
    )


def _evaluate_scope(
    rules: Sequence[AccessRule],
    server_id: str,
    capability_type: CapabilityType,
    target_name: str,
) -> _ScopeEval:
    """Evaluate a single scope (Machine or Agent) for `(server_id, capability_type, target_name)`.

    Deny overrides allow; zero matching rules = deny.
    """
    has_allow = False
    for rule in rules:
        if rule.server_id != server_id:
            continue
        if rule.capability_type not in (CapabilityType.ALL, capability_type):
            continue
        if rule.target_pattern not in ("*", target_name):
            continue
        if rule.effect == RuleEffect.DENY:
            return _ScopeEval(allowed=False, explicit_deny=True)
        if rule.effect == RuleEffect.ALLOW:
            has_allow = True
    return _ScopeEval(allowed=has_allow, explicit_deny=False)


def _deny_reason(machine_eval: _ScopeEval, agent_eval: _ScopeEval) -> str:
    if machine_eval.explicit_deny and agent_eval.explicit_deny:
        return "denied_by_machine_and_agent"
    if machine_eval.explicit_deny:
        return "denied_by_machine"
    if agent_eval.explicit_deny:
        return "denied_by_agent"
    if not machine_eval.allowed and not agent_eval.allowed:
        return "no_allow_rule_machine_and_agent"
    if not machine_eval.allowed:
        return "no_allow_rule_machine"
    return "no_allow_rule_agent"


class PolicyEngine:
    """Thread/async-safe deny-by-default policy evaluator backed by an atomic `PolicySnapshot`."""

    def __init__(self, initial_snapshot: PolicySnapshot | None = None) -> None:
        self._snapshot: PolicySnapshot = initial_snapshot or build_policy_snapshot(version=0)
        self._reload_lock = asyncio.Lock()

    @property
    def snapshot(self) -> PolicySnapshot:
        """Return the current immutable `PolicySnapshot`."""
        return self._snapshot

    @property
    def version(self) -> int:
        """Return the current monotonic snapshot version."""
        return self._snapshot.version

    def replace_snapshot(self, snapshot: PolicySnapshot) -> PolicySnapshot:
        """Atomically replace the active in-memory snapshot."""
        self._snapshot = snapshot
        return snapshot

    async def reload(
        self,
        *,
        server_repo: UpstreamServerRepository,
        machine_repo: MachineRepository,
        agent_repo: AgentRepository,
        token_repo: ClientTokenRepository,
        rule_repo: AccessRuleRepository,
    ) -> PolicySnapshot:
        """Synchronously rebuild the in-memory `PolicySnapshot` from SQLite repositories."""
        async with self._reload_lock:
            servers = await server_repo.list_all()
            machines = await machine_repo.list_all()
            agents = await agent_repo.list_all()
            tokens = await token_repo.list_all()
            rules = await rule_repo.list_all()
            next_snapshot = build_policy_snapshot(
                version=self._snapshot.version + 1,
                servers=servers,
                machines=machines,
                agents=agents,
                tokens=tokens,
                rules=rules,
            )
            self._snapshot = next_snapshot
            return next_snapshot

    def authenticate_token(
        self,
        token: str | None,
        *,
        client_ip: str | None = None,
        expected_machine_slug: str | None = None,
        expected_agent_slug: str | None = None,
        now: datetime | None = None,
    ) -> TokenVerificationResult:
        """Authenticate a client bearer token against the active `PolicySnapshot`."""
        snap = self._snapshot
        record: ClientToken | None = None
        agent: Agent | None = None
        machine: Machine | None = None
        if token is not None:
            candidate = token.strip()
            if CLIENT_TOKEN_RE.match(candidate):
                record = snap.tokens_by_prefix.get(candidate[:12])
                if record is not None:
                    agent = snap.agents.get(record.agent_id)
                    if agent is not None:
                        machine = snap.machines.get(agent.machine_id)
        return verify_token_record(
            token,
            record=record,
            agent=agent,
            machine=machine,
            client_ip=client_ip,
            expected_machine_slug=expected_machine_slug,
            expected_agent_slug=expected_agent_slug,
            now=now,
        )

    def is_allowed(
        self,
        principal: Principal,
        server_id: str,
        capability_type: CapabilityType | str,
        target_name: str,
        *,
        uri_template: str | None = None,
    ) -> PolicyDecision:
        """Evaluate `server.enabled AND machine_allows AND agent_allows` (deny-by-default)."""
        snap = self._snapshot
        cap = (
            capability_type
            if isinstance(capability_type, CapabilityType)
            else CapabilityType(capability_type)
        )

        server = snap.servers.get(server_id)
        if server is None or not server.enabled:
            return PolicyDecision(
                allowed=False,
                reason="server_disabled",
                server_id=server_id,
                capability_type=cap,
                target_name=target_name,
                machine_allowed=False,
                agent_allowed=False,
                snapshot_version=snap.version,
            )

        machine = snap.machines.get(principal.machine_id)
        if machine is None or not machine.enabled:
            return PolicyDecision(
                allowed=False,
                reason="machine_disabled",
                server_id=server_id,
                capability_type=cap,
                target_name=target_name,
                machine_allowed=False,
                agent_allowed=False,
                snapshot_version=snap.version,
            )

        agent = snap.agents.get(principal.agent_id)
        if agent is None or not agent.enabled:
            return PolicyDecision(
                allowed=False,
                reason="agent_disabled",
                server_id=server_id,
                capability_type=cap,
                target_name=target_name,
                machine_allowed=False,
                agent_allowed=False,
                snapshot_version=snap.version,
            )

        m_rules = snap.machine_rules.get(principal.machine_id, ())
        a_rules = snap.agent_rules.get(principal.agent_id, ())

        m_eval = _evaluate_scope(m_rules, server_id, cap, target_name)
        a_eval = _evaluate_scope(a_rules, server_id, cap, target_name)

        if m_eval.allowed and a_eval.allowed:
            return PolicyDecision(
                allowed=True,
                reason="allowed",
                server_id=server_id,
                capability_type=cap,
                target_name=target_name,
                machine_allowed=True,
                agent_allowed=True,
                snapshot_version=snap.version,
            )

        if (
            cap == CapabilityType.RESOURCE
            and uri_template is not None
            and not m_eval.explicit_deny
            and not a_eval.explicit_deny
        ):
            tm_eval = _evaluate_scope(m_rules, server_id, cap, uri_template)
            ta_eval = _evaluate_scope(a_rules, server_id, cap, uri_template)
            if tm_eval.allowed and ta_eval.allowed:
                return PolicyDecision(
                    allowed=True,
                    reason="allowed_by_template",
                    server_id=server_id,
                    capability_type=cap,
                    target_name=target_name,
                    machine_allowed=True,
                    agent_allowed=True,
                    matched_via_template=uri_template,
                    snapshot_version=snap.version,
                )
            return PolicyDecision(
                allowed=False,
                reason=_deny_reason(tm_eval, ta_eval),
                server_id=server_id,
                capability_type=cap,
                target_name=target_name,
                machine_allowed=tm_eval.allowed,
                agent_allowed=ta_eval.allowed,
                snapshot_version=snap.version,
            )

        return PolicyDecision(
            allowed=False,
            reason=_deny_reason(m_eval, a_eval),
            server_id=server_id,
            capability_type=cap,
            target_name=target_name,
            machine_allowed=m_eval.allowed,
            agent_allowed=a_eval.allowed,
            snapshot_version=snap.version,
        )
