"""Live multi-agent ACL isolation, audit redaction, and child env isolation tests."""

from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport
from fastmcp.exceptions import ToolError

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.repositories import (
    AuditLogRepository,
    AuditStatus,
    CapabilityType,
    RuleEffect,
    UpstreamTransport,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault
from mcp_for_mcp.vault.env_loader import EnvLoader
from mcp_for_mcp.vault.redactor import REDACTED, SecretRedactor
from mcp_for_mcp.vault.resolver import VaultResolver
from tests.fixtures.servers.remote_http import build_app as build_remote_http_app
from tests.integration.conftest import (
    ECHO_STDIO_SCRIPT,
    ENV_PROBE_STDIO_SCRIPT,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    make_test_config,
    run_uvicorn_app,
    seed_gateway_entities,
    wait_for_zero_fixture_children,
)


async def test_live_multi_agent_acl_header_stripping_and_audit_redaction(
    tmp_path: Path,
) -> None:
    """Two agents with distinct allowlists are isolated; audit rows are redacted."""
    cfg = make_test_config(tmp_path)
    redactor = SecretRedactor()
    dummy_vault_secret = "DUMMY_VAULT_SECRET_MARKER_999"
    dummy_arg_secret = "DUMMY_INLINE_API_KEY_XYZ"
    redactor.register(dummy_vault_secret)

    with run_uvicorn_app(build_remote_http_app()) as remote_url:
        machine_rules = (
            SeededRuleSpec("echo", CapabilityType.ALL, "*", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        )
        agent_a_rules = (
            SeededRuleSpec("echo", CapabilityType.TOOL, "echo", RuleEffect.ALLOW),
            SeededRuleSpec("echo", CapabilityType.TOOL, "add", RuleEffect.DENY),
            SeededRuleSpec("remote", CapabilityType.TOOL, "echo_headers", RuleEffect.ALLOW),
            SeededRuleSpec("remote", CapabilityType.TOOL, "add", RuleEffect.DENY),
        )
        agent_b_rules = (
            SeededRuleSpec("echo", CapabilityType.TOOL, "add", RuleEffect.ALLOW),
            SeededRuleSpec("echo", CapabilityType.TOOL, "echo", RuleEffect.DENY),
            SeededRuleSpec("remote", CapabilityType.TOOL, "add", RuleEffect.ALLOW),
        )
        _, tokens = await seed_gateway_entities(
            cfg,
            servers=[
                SeededServerSpec(
                    slug="echo",
                    display_name="Echo Stdio",
                    transport=UpstreamTransport.STDIO,
                    command=sys.executable,
                    args=(str(ECHO_STDIO_SCRIPT),),
                ),
                SeededServerSpec(
                    slug="remote",
                    display_name="Remote HTTP",
                    transport=UpstreamTransport.STREAMABLE_HTTP,
                    url=f"{remote_url}/mcp",
                ),
            ],
            machine_rules=machine_rules,
            agents=[
                SeededAgentSpec(
                    slug="agent-a",
                    display_name="Agent A",
                    rules=agent_a_rules,
                ),
                SeededAgentSpec(
                    slug="agent-b",
                    display_name="Agent B",
                    rules=agent_b_rules,
                ),
            ],
        )
        tok_a = tokens["agent-a"]
        tok_b = tokens["agent-b"]

        pool = StdioProcessPool()
        adapter = PoolHealthAdapter(pool)
        registry = UpstreamRegistry(pool_health_adapter=adapter)
        policy_engine = PolicyEngine()

        async def _on_startup(_app: Any) -> None:
            await registry.boot(
                [
                    UpstreamSpec(
                        slug="echo",
                        transport="stdio",
                        command=sys.executable,
                        args=(str(ECHO_STDIO_SCRIPT),),
                    ),
                    UpstreamSpec(
                        slug="remote",
                        transport="streamable_http",
                        url=f"{remote_url}/mcp",
                    ),
                ]
            )

        app = create_gateway_app(
            config=cfg,
            registry=registry,
            policy_engine=policy_engine,
            redactor=redactor,
            on_startup=_on_startup,
        )

        with run_uvicorn_app(app) as gw_url:
            # Agent A: sees echo__echo + remote__echo_headers; denied echo__add.
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=tok_a.raw_token)
            ) as client_a:
                tools_a = {t.name for t in await client_a.list_tools()}
                assert tools_a == {"echo__echo", "remote__echo_headers"}

                res_a = await client_a.call_tool(
                    "echo__echo",
                    {"text": f"hello-{dummy_vault_secret}"},
                )
                assert not res_a.is_error

                # Verify caller bearer token is stripped before upstream HTTP dispatch.
                hdr_res = await client_a.call_tool("remote__echo_headers", {})
                assert not hdr_res.is_error
                assert tok_a.raw_token not in str(hdr_res.content)

                with pytest.raises(ToolError):
                    await client_a.call_tool(
                        "echo__add",
                        {"a": 1, "b": 2, "api_key": dummy_arg_secret},
                    )

            # Agent B: sees echo__add + remote__add; denied echo__echo.
            async with Client(
                StreamableHttpTransport(f"{gw_url}/mcp", auth=tok_b.raw_token)
            ) as client_b:
                tools_b = {t.name for t in await client_b.list_tools()}
                assert tools_b == {"echo__add", "remote__add"}

                res_b = await client_b.call_tool("echo__add", {"a": 3, "b": 4})
                assert not res_b.is_error
                assert "7" in str(res_b.content)

                with pytest.raises(ToolError):
                    await client_b.call_tool("echo__echo", {"text": "forbidden"})

        assert pool.stats().total_processes == 0
        assert wait_for_zero_fixture_children(os.getpid()) == []

    # Inspect audit_logs in SQLite: allowed + denied present, redacted, zero bearer tokens.
    conn = await open_connection(cfg.db_path)
    try:
        audit_repo = AuditLogRepository(conn)
        rows = await audit_repo.list_recent(limit=50)
        assert len(rows) >= 5

        statuses = {r.status for r in rows}
        assert AuditStatus.OK in statuses
        assert AuditStatus.DENIED in statuses

        prefixes = {r.token_prefix for r in rows}
        assert tok_a.token_prefix in prefixes
        assert tok_b.token_prefix in prefixes

        assert any(
            r.token_prefix == tok_a.token_prefix
            and r.status == AuditStatus.DENIED
            and r.server_slug == "echo"
            and r.tool_name == "add"
            for r in rows
        )
        assert any(
            r.token_prefix == tok_b.token_prefix
            and r.status == AuditStatus.DENIED
            and r.server_slug == "echo"
            and r.tool_name == "echo"
            for r in rows
        )

        saw_redacted = False
        for row in rows:
            dumped = row.model_dump_json()
            assert tok_a.raw_token not in dumped
            assert tok_b.raw_token not in dumped
            assert dummy_vault_secret not in dumped
            assert dummy_arg_secret not in dumped
            if row.redacted_args and REDACTED in row.redacted_args:
                saw_redacted = True
        assert saw_redacted
    finally:
        await conn.close()


def _tool_value(result: Any) -> Any:
    data = getattr(result, "data", None)
    if data is not None:
        return data
    content = getattr(result, "content", None) or []
    if content:
        text = getattr(content[0], "text", None)
        if isinstance(text, str):
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                return text
    return None


async def test_stdio_child_env_does_not_leak_gateway_master_key_marker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Gateway master key/secrets never leak to stdio child; allowed secret ref is resolved."""
    cfg = make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)

    master_key_marker = "MFM_MASTER_KEY_SENTINEL_DO_NOT_LEAK_12345"
    admin_pw_marker = "MFM_ADMIN_PW_SENTINEL_DO_NOT_LEAK_67890"
    gw_token_marker = "mfm_sentinel_00000000000000000000000000000000000"
    parent_secret_marker = "PARENT_SECRET_DO_NOT_LEAK_ABCDE"
    upstream_secret_value = "resolved-upstream-secret-ok-555"

    monkeypatch.setenv("MFM_MASTER_KEY", master_key_marker)
    monkeypatch.setenv("MFM_ADMIN_PASSWORD", admin_pw_marker)
    monkeypatch.setenv("MFM_TOKEN", gw_token_marker)
    monkeypatch.setenv("UNLISTED_PARENT_SECRET", parent_secret_marker)

    redactor = SecretRedactor()
    vault_store = EncryptedFileVault(cfg.secrets_enc_path, cfg.master_key_file)
    vault_store.set("UPSTREAM_API_TOKEN", upstream_secret_value)
    vault_resolver = VaultResolver(
        vault_store,
        EnvLoader(cfg.env_file),
        redactor=redactor,
    )

    _, tokens = await seed_gateway_entities(
        cfg,
        servers=[
            SeededServerSpec(
                slug="env-probe",
                display_name="Env Probe Stdio",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(ENV_PROBE_STDIO_SCRIPT),),
            ),
        ],
        machine_rules=(
            SeededRuleSpec("env-probe", CapabilityType.ALL, "*", RuleEffect.ALLOW),
        ),
        agents=[
            SeededAgentSpec(
                slug="probe-agent",
                display_name="Probe Agent",
                rules=(
                    SeededRuleSpec("env-probe", CapabilityType.ALL, "*", RuleEffect.ALLOW),
                ),
            ),
        ],
    )
    tok = tokens["probe-agent"]

    pool = StdioProcessPool(resolver=vault_resolver, redactor=redactor)
    adapter = PoolHealthAdapter(pool)
    registry = UpstreamRegistry(pool_health_adapter=adapter)
    policy_engine = PolicyEngine()

    async def _on_startup(_app: Any) -> None:
        await registry.boot(
            [
                UpstreamSpec(
                    slug="env-probe",
                    transport="stdio",
                    command=sys.executable,
                    args=(str(ENV_PROBE_STDIO_SCRIPT),),
                    env={
                        "ALLOWED_UPSTREAM_TOKEN": "${secret:UPSTREAM_API_TOKEN}",
                        "ALLOWED_PLAIN_FLAG": "enabled",
                    },
                )
            ]
        )

    app = create_gateway_app(
        config=cfg,
        registry=registry,
        policy_engine=policy_engine,
        vault_resolver=vault_resolver,
        redactor=redactor,
        on_startup=_on_startup,
    )

    expected_token_sha = hashlib.sha256(upstream_secret_value.encode("utf-8")).hexdigest()
    expected_flag_sha = hashlib.sha256(b"enabled").hexdigest()

    with run_uvicorn_app(app) as gw_url:
        async with Client(
            StreamableHttpTransport(f"{gw_url}/mcp", auth=tok.raw_token)
        ) as client:
            keys_res = await client.call_tool("env-probe__env_keys", {})
            child_keys = set(_tool_value(keys_res))

            assert "ALLOWED_UPSTREAM_TOKEN" in child_keys
            assert "ALLOWED_PLAIN_FLAG" in child_keys
            assert not any(k.upper().startswith("MFM_") for k in child_keys)
            assert "UNLISTED_PARENT_SECRET" not in child_keys

            for forbidden in (
                "MFM_MASTER_KEY",
                "MFM_ADMIN_PASSWORD",
                "MFM_TOKEN",
                "UNLISTED_PARENT_SECRET",
            ):
                has_res = await client.call_tool("env-probe__env_has", {"name": forbidden})
                assert _tool_value(has_res) is False, f"Child leaked {forbidden}"

            assert (
                _tool_value(
                    await client.call_tool(
                        "env-probe__env_has", {"name": "ALLOWED_UPSTREAM_TOKEN"}
                    )
                )
                is True
            )
            assert (
                _tool_value(
                    await client.call_tool(
                        "env-probe__env_value_matches_sha256",
                        {
                            "name": "ALLOWED_UPSTREAM_TOKEN",
                            "expected_sha256_hex": expected_token_sha,
                        },
                    )
                )
                is True
            )
            assert (
                _tool_value(
                    await client.call_tool(
                        "env-probe__env_value_matches_sha256",
                        {
                            "name": "ALLOWED_PLAIN_FLAG",
                            "expected_sha256_hex": expected_flag_sha,
                        },
                    )
                )
                is True
            )

    assert pool.stats().total_processes == 0
    assert wait_for_zero_fixture_children(os.getpid()) == []

    conn = await open_connection(cfg.db_path)
    try:
        rows = await AuditLogRepository(conn).list_recent(limit=50)
        assert len(rows) >= 7
        for row in rows:
            dumped = row.model_dump_json()
            assert master_key_marker not in dumped
            assert admin_pw_marker not in dumped
            assert gw_token_marker not in dumped
            assert parent_secret_marker not in dumped
            assert upstream_secret_value not in dumped
    finally:
        await conn.close()
