"""Smoke tests for deny-by-default PolicyEngine truth tables and DB snapshot reloads."""

from __future__ import annotations

from pathlib import Path

import pytest

from mcp_for_mcp.auth import (
    PolicyEngine,
    Principal,
    TokenAuthStatus,
    build_policy_snapshot,
    issue_client_token,
)
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db import (
    AccessRule,
    AccessRuleRepository,
    Agent,
    AgentRepository,
    CapabilityType,
    ClientTokenRepository,
    Machine,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    UpstreamServer,
    UpstreamServerRepository,
    UpstreamTransport,
    get_connection,
    run_migrations,
    utc_now_iso,
)

_NOW = "2026-12-16T21:00:00.000Z"


def _make_fixtures() -> tuple[UpstreamServer, Machine, Agent, Principal]:
    server = UpstreamServer(
        id="srv-1",
        slug="github",
        display_name="GitHub",
        transport=UpstreamTransport.STDIO,
        enabled=True,
        command="npx",
        created_at=_NOW,
        updated_at=_NOW,
    )
    machine = Machine(
        id="mach-1",
        slug="laptop",
        display_name="Laptop",
        enabled=True,
        created_at=_NOW,
        updated_at=_NOW,
    )
    agent = Agent(
        id="agent-1",
        machine_id="mach-1",
        slug="cursor",
        display_name="Cursor",
        enabled=True,
        created_at=_NOW,
        updated_at=_NOW,
    )
    principal = Principal(
        machine_id=machine.id,
        machine_slug=machine.slug,
        agent_id=agent.id,
        agent_slug=agent.slug,
        token_id="tok-1",
        token_prefix="mfm_abcd1234",
    )
    return server, machine, agent, principal


def _rule(
    rule_id: str,
    scope: RuleScopeType,
    scope_id: str,
    server_id: str,
    cap: CapabilityType,
    target: str,
    effect: RuleEffect,
) -> AccessRule:
    return AccessRule(
        id=rule_id,
        scope_type=scope,
        scope_id=scope_id,
        server_id=server_id,
        capability_type=cap,
        target_pattern=target,
        effect=effect,
        created_at=_NOW,
    )


def test_policy_truth_table_core_cases() -> None:
    server, machine, agent, principal = _make_fixtures()

    # 1. Empty rules = deny
    empty_engine = PolicyEngine(
        build_policy_snapshot(version=1, servers=[server], machines=[machine], agents=[agent])
    )
    d_empty = empty_engine.is_allowed(principal, server.id, CapabilityType.TOOL, "list_issues")
    assert d_empty.allowed is False
    assert d_empty.reason == "no_allow_rule_machine_and_agent"

    # 2. One-side missing = deny
    machine_only = PolicyEngine(
        build_policy_snapshot(
            version=1,
            servers=[server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                )
            ],
        )
    )
    d_m_only = machine_only.is_allowed(principal, server.id, CapabilityType.TOOL, "list_issues")
    assert d_m_only.allowed is False
    assert d_m_only.machine_allowed is True
    assert d_m_only.agent_allowed is False
    assert d_m_only.reason == "no_allow_rule_agent"

    # 3. Allow both = allow
    both_allow = PolicyEngine(
        build_policy_snapshot(
            version=1,
            servers=[server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.TOOL,
                    "*",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r2",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.TOOL,
                    "list_issues",
                    RuleEffect.ALLOW,
                ),
            ],
        )
    )
    d_ok = both_allow.is_allowed(principal, server.id, CapabilityType.TOOL, "list_issues")
    assert d_ok.allowed is True
    assert d_ok.reason == "allowed"

    # 4. Explicit-grant new tool hidden vs wildcard new tool exposed
    d_new_hidden = both_allow.is_allowed(principal, server.id, CapabilityType.TOOL, "delete_repo")
    assert d_new_hidden.allowed is False
    assert d_new_hidden.reason == "no_allow_rule_agent"

    both_wildcard = PolicyEngine(
        build_policy_snapshot(
            version=1,
            servers=[server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r2",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.TOOL,
                    "*",
                    RuleEffect.ALLOW,
                ),
            ],
        )
    )
    d_new_exposed = both_wildcard.is_allowed(
        principal, server.id, CapabilityType.TOOL, "brand_new_tool"
    )
    assert d_new_exposed.allowed is True
    assert d_new_exposed.reason == "allowed"

    # 5. Deny overrides allow (agent or machine deny beats wildcard allow)
    deny_overrides = PolicyEngine(
        build_policy_snapshot(
            version=2,
            servers=[server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r2",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r3",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.TOOL,
                    "delete_repo",
                    RuleEffect.DENY,
                ),
            ],
        )
    )
    d_denied = deny_overrides.is_allowed(principal, server.id, CapabilityType.TOOL, "delete_repo")
    assert d_denied.allowed is False
    assert d_denied.reason == "denied_by_agent"
    assert d_denied.snapshot_version == 2

    # 6. Server disabled gate
    disabled_server = server.model_copy(update={"enabled": False})
    disabled_engine = PolicyEngine(
        build_policy_snapshot(
            version=3,
            servers=[disabled_server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r2",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.ALL,
                    "*",
                    RuleEffect.ALLOW,
                ),
            ],
        )
    )
    d_srv_off = disabled_engine.is_allowed(principal, server.id, CapabilityType.TOOL, "list_issues")
    assert d_srv_off.allowed is False
    assert d_srv_off.reason == "server_disabled"


def test_resource_template_and_capability_scoping() -> None:
    server, machine, agent, principal = _make_fixtures()
    engine = PolicyEngine(
        build_policy_snapshot(
            version=1,
            servers=[server],
            machines=[machine],
            agents=[agent],
            rules=[
                _rule(
                    "r1",
                    RuleScopeType.MACHINE,
                    machine.id,
                    server.id,
                    CapabilityType.RESOURCE,
                    "echo://items/{item_id}",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r2",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.RESOURCE,
                    "echo://items/{item_id}",
                    RuleEffect.ALLOW,
                ),
                _rule(
                    "r3",
                    RuleScopeType.AGENT,
                    agent.id,
                    server.id,
                    CapabilityType.RESOURCE,
                    "echo://items/secret",
                    RuleEffect.DENY,
                ),
            ],
        )
    )

    # Concrete URI matching allowed template -> allowed_by_template
    d_tpl = engine.is_allowed(
        principal,
        server.id,
        CapabilityType.RESOURCE,
        "echo://items/42",
        uri_template="echo://items/{item_id}",
    )
    assert d_tpl.allowed is True
    assert d_tpl.reason == "allowed_by_template"
    assert d_tpl.matched_via_template == "echo://items/{item_id}"

    # Concrete URI explicitly denied -> template fallback must NOT override concrete deny
    d_concrete_deny = engine.is_allowed(
        principal,
        server.id,
        CapabilityType.RESOURCE,
        "echo://items/secret",
        uri_template="echo://items/{item_id}",
    )
    assert d_concrete_deny.allowed is False
    assert d_concrete_deny.reason == "denied_by_agent"

    # Prompt capability is not granted by resource rules
    d_prompt = engine.is_allowed(principal, server.id, CapabilityType.PROMPT, "greet_prompt")
    assert d_prompt.allowed is False


@pytest.mark.asyncio
async def test_policy_engine_reload_from_repositories(tmp_path: Path) -> None:
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")})
    await run_migrations(config=cfg)

    async with get_connection(config=cfg) as conn:
        servers = UpstreamServerRepository(conn)
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)
        rules = AccessRuleRepository(conn)

        srv = await servers.create(
            slug="echo",
            display_name="Echo",
            transport=UpstreamTransport.STDIO,
            command="python",
        )
        mach = await machines.create(slug="workstation", display_name="Workstation")
        ag = await agents.create(machine_id=mach.id, slug="codex", display_name="Codex")
        issued = await issue_client_token(tokens, agent_id=ag.id)

        engine = PolicyEngine()
        assert engine.version == 0

        snap1 = await engine.reload(
            server_repo=servers,
            machine_repo=machines,
            agent_repo=agents,
            token_repo=tokens,
            rule_repo=rules,
        )
        assert snap1.version == 1
        assert snap1.built_at <= utc_now_iso()

        auth = engine.authenticate_token(issued.plaintext)
        assert auth.authenticated is True
        assert auth.status == TokenAuthStatus.OK
        assert auth.principal is not None

        # New server with 0 rules is hidden
        d_hidden = engine.is_allowed(auth.principal, srv.id, CapabilityType.TOOL, "echo")
        assert d_hidden.allowed is False

        # Grant wildcard on both Machine & Agent and reload
        await rules.create(
            scope_type=RuleScopeType.MACHINE,
            scope_id=mach.id,
            server_id=srv.id,
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )
        await rules.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=ag.id,
            server_id=srv.id,
            capability_type=CapabilityType.TOOL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )

        snap2 = await engine.reload(
            server_repo=servers,
            machine_repo=machines,
            agent_repo=agents,
            token_repo=tokens,
            rule_repo=rules,
        )
        assert snap2.version == 2
        d_allowed = engine.is_allowed(auth.principal, srv.id, CapabilityType.TOOL, "echo")
        assert d_allowed.allowed is True


def test_policy_additional_branches() -> None:
    server, machine, agent, principal = _make_fixtures()
    other_server = server.model_copy(update={"id": "srv-other", "slug": "other"})

    # Machine deny, both deny, agent-only allow, machine disabled, agent disabled, template deny
    snap = build_policy_snapshot(
        version=5,
        servers=[server, other_server],
        machines=[machine],
        agents=[agent],
        rules=[
            # Rule for other_server should not grant access to server
            _rule(
                "r0",
                RuleScopeType.MACHINE,
                machine.id,
                other_server.id,
                CapabilityType.ALL,
                "*",
                RuleEffect.ALLOW,
            ),
            _rule(
                "r1",
                RuleScopeType.MACHINE,
                machine.id,
                server.id,
                CapabilityType.TOOL,
                "t_mdeny",
                RuleEffect.DENY,
            ),
            _rule(
                "r2",
                RuleScopeType.AGENT,
                agent.id,
                server.id,
                CapabilityType.TOOL,
                "t_mdeny",
                RuleEffect.ALLOW,
            ),
            _rule(
                "r3",
                RuleScopeType.MACHINE,
                machine.id,
                server.id,
                CapabilityType.TOOL,
                "t_both_deny",
                RuleEffect.DENY,
            ),
            _rule(
                "r4",
                RuleScopeType.AGENT,
                agent.id,
                server.id,
                CapabilityType.TOOL,
                "t_both_deny",
                RuleEffect.DENY,
            ),
            _rule(
                "r5",
                RuleScopeType.AGENT,
                agent.id,
                server.id,
                CapabilityType.TOOL,
                "t_aonly",
                RuleEffect.ALLOW,
            ),
        ],
    )
    engine = PolicyEngine()
    engine.replace_snapshot(snap)
    assert engine.snapshot.version == 5

    assert (
        engine.is_allowed(principal, server.id, CapabilityType.TOOL, "t_mdeny").reason
        == "denied_by_machine"
    )
    assert (
        engine.is_allowed(principal, server.id, CapabilityType.TOOL, "t_both_deny").reason
        == "denied_by_machine_and_agent"
    )
    assert (
        engine.is_allowed(principal, server.id, CapabilityType.TOOL, "t_aonly").reason
        == "no_allow_rule_machine"
    )

    # Resource template without matching rule falls back to denied reason
    d_tpl_missing = engine.is_allowed(
        principal, server.id, CapabilityType.RESOURCE, "echo://x/1", uri_template="echo://x/{id}"
    )
    assert d_tpl_missing.allowed is False
    assert d_tpl_missing.reason == "no_allow_rule_machine_and_agent"

    # Machine disabled & Agent disabled in snapshot
    m_off_engine = PolicyEngine(
        build_policy_snapshot(
            version=6,
            servers=[server],
            machines=[machine.model_copy(update={"enabled": False})],
            agents=[agent],
        )
    )
    assert (
        m_off_engine.is_allowed(principal, server.id, CapabilityType.TOOL, "x").reason
        == "machine_disabled"
    )

    a_off_engine = PolicyEngine(
        build_policy_snapshot(
            version=7,
            servers=[server],
            machines=[machine],
            agents=[agent.model_copy(update={"enabled": False})],
        )
    )
    assert (
        a_off_engine.is_allowed(principal, server.id, CapabilityType.TOOL, "x").reason
        == "agent_disabled"
    )

    # F-03: Missing machine or agent in snapshot must fail closed even if rules exist
    allow_rules = [
        _rule(
            "r-m",
            RuleScopeType.MACHINE,
            machine.id,
            server.id,
            CapabilityType.ALL,
            "*",
            RuleEffect.ALLOW,
        ),
        _rule(
            "r-a",
            RuleScopeType.AGENT,
            agent.id,
            server.id,
            CapabilityType.ALL,
            "*",
            RuleEffect.ALLOW,
        ),
    ]
    missing_machine_engine = PolicyEngine(
        build_policy_snapshot(
            version=8,
            servers=[server],
            machines=[],
            agents=[agent],
            rules=allow_rules,
        )
    )
    d_missing_machine = missing_machine_engine.is_allowed(
        principal, server.id, CapabilityType.TOOL, "x"
    )
    assert d_missing_machine.allowed is False
    assert d_missing_machine.reason == "machine_disabled"
    assert d_missing_machine.machine_allowed is False
    assert d_missing_machine.agent_allowed is False

    missing_agent_engine = PolicyEngine(
        build_policy_snapshot(
            version=9,
            servers=[server],
            machines=[machine],
            agents=[],
            rules=allow_rules,
        )
    )
    d_missing_agent = missing_agent_engine.is_allowed(
        principal, server.id, CapabilityType.TOOL, "x"
    )
    assert d_missing_agent.allowed is False
    assert d_missing_agent.reason == "agent_disabled"
    assert d_missing_agent.machine_allowed is False
    assert d_missing_agent.agent_allowed is False
