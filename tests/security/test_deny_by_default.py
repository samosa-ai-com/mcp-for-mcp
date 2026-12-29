"""Security suite proving deny-by-default across PolicyEngine, Tokens, and HTTP planes."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from mcp_for_mcp.auth import (
    PolicyEngine,
    Principal,
    TokenAuthStatus,
    build_policy_snapshot,
    issue_client_token,
    revoke_client_token,
)
from mcp_for_mcp.auth.admin import (
    AdminAuthRepository,
    AdminAuthService,
    AdminSessionRepository,
    ClientTokenForbiddenError,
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
)
from mcp_for_mcp.http.security import (
    AuthRateLimiter,
    DnsRebindingGuard,
    DnsRebindingMiddleware,
    LanPasswordRequiredError,
    SecurityPolicy,
    validate_bind_config,
)

_NOW = "2026-12-16T21:00:00.000Z"


def _entities() -> tuple[UpstreamServer, Machine, Agent, Principal]:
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
    rid: str,
    scope: RuleScopeType,
    scope_id: str,
    server_id: str,
    cap: CapabilityType,
    target: str,
    effect: RuleEffect,
) -> AccessRule:
    return AccessRule(
        id=rid,
        scope_type=scope,
        scope_id=scope_id,
        server_id=server_id,
        capability_type=cap,
        target_pattern=target,
        effect=effect,
        created_at=_NOW,
    )


@pytest.mark.parametrize(
    ("machine_effect", "agent_effect", "expected_allowed"),
    [
        (None, None, False),
        (RuleEffect.ALLOW, None, False),
        (None, RuleEffect.ALLOW, False),
        (RuleEffect.DENY, None, False),
        (None, RuleEffect.DENY, False),
        (RuleEffect.DENY, RuleEffect.ALLOW, False),
        (RuleEffect.ALLOW, RuleEffect.DENY, False),
        (RuleEffect.DENY, RuleEffect.DENY, False),
        (RuleEffect.ALLOW, RuleEffect.ALLOW, True),
    ],
)
@pytest.mark.parametrize(
    "capability",
    [CapabilityType.TOOL, CapabilityType.RESOURCE, CapabilityType.PROMPT],
)
def test_full_machine_agent_truth_table(
    machine_effect: RuleEffect | None,
    agent_effect: RuleEffect | None,
    expected_allowed: bool,
    capability: CapabilityType,
) -> None:
    server, machine, agent, principal = _entities()
    rules: list[AccessRule] = []
    if machine_effect is not None:
        rules.append(
            _rule(
                "rm",
                RuleScopeType.MACHINE,
                machine.id,
                server.id,
                capability,
                "target_x",
                machine_effect,
            )
        )
    if agent_effect is not None:
        rules.append(
            _rule(
                "ra", RuleScopeType.AGENT, agent.id, server.id, capability, "target_x", agent_effect
            )
        )

    engine = PolicyEngine(
        build_policy_snapshot(
            version=1, servers=[server], machines=[machine], agents=[agent], rules=rules
        )
    )
    decision = engine.is_allowed(principal, server.id, capability, "target_x")
    assert decision.allowed is expected_allowed


async def test_new_server_hidden_and_wildcard_vs_explicit_new_tool(tmp_path: Path) -> None:
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")})
    await run_migrations(config=cfg)

    async with get_connection(config=cfg) as conn:
        servers = UpstreamServerRepository(conn)
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)
        rules = AccessRuleRepository(conn)

        srv_a = await servers.create(
            slug="srv-a", display_name="A", transport=UpstreamTransport.STDIO, command="python"
        )
        mach = await machines.create(
            slug="host1", display_name="Host1", allowed_cidrs_json='["192.168.1.0/24"]'
        )
        ag_explicit = await agents.create(
            machine_id=mach.id, slug="explicit", display_name="Explicit"
        )
        ag_wildcard = await agents.create(
            machine_id=mach.id, slug="wildcard", display_name="Wildcard"
        )

        tok_exp = await issue_client_token(tokens, agent_id=ag_explicit.id)
        tok_wild = await issue_client_token(tokens, agent_id=ag_wildcard.id)

        # Machine allows all on srv_a; explicit agent allows only tool_1; wildcard allows *
        await rules.create(
            scope_type=RuleScopeType.MACHINE,
            scope_id=mach.id,
            server_id=srv_a.id,
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )
        await rules.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=ag_explicit.id,
            server_id=srv_a.id,
            capability_type=CapabilityType.TOOL,
            target_pattern="tool_1",
            effect=RuleEffect.ALLOW,
        )
        await rules.create(
            scope_type=RuleScopeType.AGENT,
            scope_id=ag_wildcard.id,
            server_id=srv_a.id,
            capability_type=CapabilityType.TOOL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
        )

        # Add a brand new server srv_b with ZERO rules
        srv_b = await servers.create(
            slug="srv-b", display_name="B", transport=UpstreamTransport.STDIO, command="python"
        )

        engine = PolicyEngine()
        await engine.reload(
            server_repo=servers,
            machine_repo=machines,
            agent_repo=agents,
            token_repo=tokens,
            rule_repo=rules,
        )

        p_exp = engine.authenticate_token(tok_exp.plaintext, client_ip="192.168.1.10").principal
        p_wild = engine.authenticate_token(tok_wild.plaintext, client_ip="192.168.1.10").principal
        assert p_exp is not None and p_wild is not None

        # New server srv_b is hidden from BOTH agents
        assert engine.is_allowed(p_exp, srv_b.id, CapabilityType.TOOL, "any").allowed is False
        assert engine.is_allowed(p_wild, srv_b.id, CapabilityType.TOOL, "any").allowed is False

        # New tool on srv_a: explicit agent denies it, wildcard agent exposes it
        assert engine.is_allowed(p_exp, srv_a.id, CapabilityType.TOOL, "new_tool").allowed is False
        assert engine.is_allowed(p_wild, srv_a.id, CapabilityType.TOOL, "new_tool").allowed is True

        # Cross-plane and CIDR / revocation fail-closed checks
        cidr_fail = engine.authenticate_token(tok_exp.plaintext, client_ip="10.9.9.9")
        assert cidr_fail.authenticated is False
        assert cidr_fail.status == TokenAuthStatus.CIDR_MISMATCH
        assert cidr_fail.http_status == 403

        await revoke_client_token(tokens, tok_exp.record.id)
        await engine.reload(
            server_repo=servers,
            machine_repo=machines,
            agent_repo=agents,
            token_repo=tokens,
            rule_repo=rules,
        )
        revoked = engine.authenticate_token(tok_exp.plaintext, client_ip="192.168.1.10")
        assert revoked.authenticated is False
        assert revoked.status == TokenAuthStatus.TOKEN_REVOKED
        assert revoked.http_status == 401

        # Expired token fails closed
        past = (datetime.now(UTC) - timedelta(seconds=10)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        tok_past = await issue_client_token(tokens, agent_id=ag_wildcard.id, expires_at=past)
        await engine.reload(
            server_repo=servers,
            machine_repo=machines,
            agent_repo=agents,
            token_repo=tokens,
            rule_repo=rules,
        )
        exp_res = engine.authenticate_token(tok_past.plaintext, client_ip="192.168.1.10")
        assert exp_res.authenticated is False
        assert exp_res.status == TokenAuthStatus.TOKEN_EXPIRED

        # Client token rejected on AdminAuthService
        admin_svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))
        with pytest.raises(ClientTokenForbiddenError):
            await admin_svc.verify_token(tok_wild.plaintext)


async def test_http_plane_deny_by_default_guards() -> None:
    # LAN bind guard refuses 0.0.0.0 without password
    with pytest.raises(LanPasswordRequiredError):
        validate_bind_config(bind_host="0.0.0.0", lan_mode_enabled=True, admin_password_set=False)

    # DNS rebinding middleware denies spoofed Host/Origin with 403
    app = FastAPI()

    @app.get("/api/v1/status")
    async def status() -> dict[str, bool]:
        return {"ok": True}

    app.add_middleware(
        DnsRebindingMiddleware,
        guard=DnsRebindingGuard(
            SecurityPolicy(allowed_hosts=frozenset({"127.0.0.1", "localhost"}), allowed_origins=())
        ),
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as client:
        assert (
            await client.get("/api/v1/status", headers={"Host": "evil.local:8765"})
        ).status_code == 403
        assert (
            await client.get("/api/v1/status", headers={"Origin": "http://evil.local"})
        ).status_code == 403

    # Rate limiter blocks after 5 failures with injected clock
    t = 500.0
    limiter = AuthRateLimiter(
        max_failures=5, window_seconds=60.0, block_seconds=30.0, clock=lambda: t
    )
    for _ in range(4):
        assert limiter.record_failure("10.0.0.5").allowed is True
    assert limiter.record_failure("10.0.0.5").allowed is False
    assert limiter.check("10.0.0.5").retry_after_s == 30
