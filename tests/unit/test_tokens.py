"""Smoke tests for client bearer token issuance, hashing, CIDR pins, and verification."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from mcp_for_mcp.auth import (
    CLIENT_TOKEN_RE,
    TokenAuthStatus,
    extract_bearer_token,
    generate_client_token,
    hash_token,
    is_ip_allowed,
    issue_client_token,
    revoke_client_token,
    verify_client_token,
    verify_token_hash,
)
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db import (
    AgentRepository,
    ClientTokenRepository,
    MachineRepository,
    get_connection,
    run_migrations,
)


async def _setup_db(tmp_path: Path):
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")})
    await run_migrations(config=cfg)
    return cfg


def test_token_format_hash_and_extraction() -> None:
    plaintext, prefix, token_hash = generate_client_token()
    assert len(plaintext) == 56
    assert CLIENT_TOKEN_RE.match(plaintext)
    assert prefix == plaintext[:12]
    assert len(token_hash) == 64
    assert token_hash == hash_token(plaintext)
    assert verify_token_hash(plaintext, token_hash)
    altered = plaintext[:-1] + ("A" if plaintext[-1] != "A" else "B")
    assert not verify_token_hash(altered, token_hash)

    assert extract_bearer_token("Bearer " + plaintext, "ignored") == plaintext
    assert extract_bearer_token(None, plaintext) == plaintext
    assert extract_bearer_token("Basic abc", None) is None


def test_cidr_helper_semantics() -> None:
    assert is_ip_allowed("192.168.1.42", None) is True
    assert is_ip_allowed("192.168.1.42", "[]") is True
    assert is_ip_allowed("192.168.1.42", '["192.168.1.0/24"]') is True
    assert is_ip_allowed("10.0.0.5", '["192.168.1.0/24"]') is False
    assert is_ip_allowed(None, '["192.168.1.0/24"]') is False
    assert is_ip_allowed("not-an-ip", '["192.168.1.0/24"]') is False
    assert is_ip_allowed("192.168.1.42", "not-json") is False


@pytest.mark.asyncio
async def test_issue_verify_revoke_expiry_and_cidr_flow(tmp_path: Path) -> None:
    cfg = await _setup_db(tmp_path)
    async with get_connection(config=cfg) as conn:
        machines = MachineRepository(conn)
        agents = AgentRepository(conn)
        tokens = ClientTokenRepository(conn)

        machine = await machines.create(
            slug="laptop",
            display_name="Laptop",
            allowed_cidrs_json='["192.168.1.0/24"]',
        )
        agent = await agents.create(
            machine_id=machine.id,
            slug="cursor",
            display_name="Cursor",
        )

        issued = await issue_client_token(tokens, agent_id=agent.id, label="primary")
        assert "***REDACTED***" in repr(issued)
        assert issued.plaintext not in repr(issued)
        assert issued.record.token_prefix == issued.plaintext[:12]
        assert issued.record.token_hash == hash_token(issued.plaintext)
        assert issued.record.token_hash != issued.plaintext

        ok = await verify_client_token(
            issued.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
            expected_machine_slug="laptop",
            expected_agent_slug="cursor",
            touch_last_used=True,
        )
        assert ok.authenticated is True
        assert ok.status == TokenAuthStatus.OK
        assert ok.http_status == 200
        assert ok.principal is not None
        assert ok.principal.machine_id == machine.id
        assert ok.principal.agent_id == agent.id

        # CIDR mismatch -> 403
        bad_ip = await verify_client_token(
            issued.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="10.0.0.9",
        )
        assert bad_ip.authenticated is False
        assert bad_ip.status == TokenAuthStatus.CIDR_MISMATCH
        assert bad_ip.http_status == 403

        # Route-alias slug mismatch -> 403
        bad_route = await verify_client_token(
            issued.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
            expected_machine_slug="other-host",
        )
        assert bad_route.authenticated is False
        assert bad_route.status == TokenAuthStatus.ROUTE_SLUG_MISMATCH
        assert bad_route.http_status == 403

        # Hash mismatch (same prefix, altered secret) -> 401
        tampered = issued.plaintext[:-1] + ("a" if issued.plaintext[-1] != "a" else "b")
        bad_hash = await verify_client_token(
            tampered,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
        )
        assert bad_hash.authenticated is False
        assert bad_hash.status == TokenAuthStatus.HASH_MISMATCH
        assert bad_hash.http_status == 401

        # Admin tokens rejected on data plane -> 401
        admin_pat = "mfm_adm_abcd1234_" + ("A" * 43)
        bad_plane = await verify_client_token(
            admin_pat,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
        )
        assert bad_plane.authenticated is False
        assert bad_plane.status == TokenAuthStatus.ADMIN_TOKEN_ON_DATA_PLANE
        assert bad_plane.http_status == 401

        # Revoked token -> 401
        assert await revoke_client_token(tokens, issued.record.id) is True
        revoked = await verify_client_token(
            issued.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
        )
        assert revoked.authenticated is False
        assert revoked.status == TokenAuthStatus.TOKEN_REVOKED
        assert revoked.http_status == 401

        # Expired token -> 401
        past = (datetime.now(UTC) - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        expired_issued = await issue_client_token(
            tokens,
            agent_id=agent.id,
            label="expired",
            expires_at=past,
        )
        expired = await verify_client_token(
            expired_issued.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
        )
        assert expired.authenticated is False
        assert expired.status == TokenAuthStatus.TOKEN_EXPIRED
        assert expired.http_status == 401

        # Valid token with disabled agent/machine -> 403
        fresh = await issue_client_token(tokens, agent_id=agent.id, label="fresh")
        await agents.update(agent.id, enabled=False)
        agent_off = await verify_client_token(
            fresh.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
        )
        assert agent_off.status == TokenAuthStatus.AGENT_DISABLED
        assert agent_off.http_status == 403

        await agents.update(agent.id, enabled=True)
        await machines.update(machine.id, enabled=False)
        machine_off = await verify_client_token(
            fresh.plaintext,
            token_repo=tokens,
            agent_repo=agents,
            machine_repo=machines,
            client_ip="192.168.1.42",
        )
        assert machine_off.status == TokenAuthStatus.MACHINE_DISABLED
        assert machine_off.http_status == 403


def test_token_edge_cases_and_ipv4_mapped_cidrs() -> None:
    from datetime import UTC, datetime

    from mcp_for_mcp.auth import parse_allowed_cidrs, verify_token_record
    from mcp_for_mcp.db import Agent, ClientToken, Machine

    assert verify_token_hash("", "a" * 64) is False
    assert verify_token_hash("abc", "") is False

    assert parse_allowed_cidrs(None) == ()
    assert parse_allowed_cidrs("") == ()
    assert parse_allowed_cidrs("{not-json") == ()
    assert parse_allowed_cidrs('{"not": "list"}') == ()
    assert parse_allowed_cidrs('["10.0.0.0/8", "  "]') == ("10.0.0.0/8",)

    assert is_ip_allowed("192.168.1.10", '{"not": "list"}') is False
    assert is_ip_allowed("::ffff:192.168.1.10", '["192.168.1.0/24"]') is True
    assert is_ip_allowed("192.168.1.10", '["", "bad-cidr", "192.168.1.0/24"]') is True

    # Missing, malformed, unknown, invalid expiry, missing agent/machine
    assert (
        verify_token_record(None, record=None, agent=None, machine=None).status
        == TokenAuthStatus.MISSING_TOKEN
    )
    assert (
        verify_token_record("   ", record=None, agent=None, machine=None).status
        == TokenAuthStatus.MISSING_TOKEN
    )
    assert (
        verify_token_record("not-a-valid-token", record=None, agent=None, machine=None).status
        == TokenAuthStatus.MALFORMED_TOKEN
    )

    plaintext, prefix, token_hash = generate_client_token()
    assert (
        verify_token_record(plaintext, record=None, agent=None, machine=None).status
        == TokenAuthStatus.UNKNOWN_TOKEN
    )

    now_iso = "2026-12-16T21:00:00.000Z"
    tok = ClientToken(
        id="t1",
        agent_id="a1",
        label="lbl",
        token_prefix=prefix,
        token_hash=token_hash,
        expires_at="not-a-timestamp",
        created_at=now_iso,
    )
    bad_exp = verify_token_record(plaintext, record=tok, agent=None, machine=None)
    assert bad_exp.status == TokenAuthStatus.TOKEN_EXPIRED

    tok_ok = ClientToken(
        id="t2",
        agent_id="a1",
        label="lbl",
        token_prefix=prefix,
        token_hash=token_hash,
        expires_at="2026-12-17T00:00:00",  # naive ISO treated as UTC
        created_at=now_iso,
    )
    assert (
        verify_token_record(
            plaintext,
            record=tok_ok,
            agent=None,
            machine=None,
            now=datetime(2026, 12, 16, 21, 0, tzinfo=UTC),
        ).status
        == TokenAuthStatus.AGENT_DISABLED
    )

    ag = Agent(
        id="a1",
        machine_id="m1",
        slug="cursor",
        display_name="Cursor",
        enabled=True,
        created_at=now_iso,
        updated_at=now_iso,
    )
    assert (
        verify_token_record(
            plaintext,
            record=tok_ok,
            agent=ag,
            machine=None,
            now=datetime(2026, 12, 16, 21, 0, tzinfo=UTC),
        ).status
        == TokenAuthStatus.MACHINE_DISABLED
    )

    mach = Machine(
        id="m1",
        slug="laptop",
        display_name="Laptop",
        enabled=True,
        created_at=now_iso,
        updated_at=now_iso,
    )
    bad_agent_route = verify_token_record(
        plaintext,
        record=tok_ok,
        agent=ag,
        machine=mach,
        expected_machine_slug="laptop",
        expected_agent_slug="other-agent",
        now=datetime(2026, 12, 16, 21, 0, tzinfo=UTC),
    )
    assert bad_agent_route.status == TokenAuthStatus.ROUTE_SLUG_MISMATCH
