"""Unit and ASGI-roundtrip tests for `mcp_for_mcp.engine`."""

from __future__ import annotations

import hashlib
import socket
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass

import httpx
import pytest
import uvicorn
from fastmcp import Client, FastMCP
from fastmcp.client.transports import (
    SSETransport,
    StdioTransport,
    StreamableHttpTransport,
)
from fastmcp.exceptions import McpError, ToolError
from fastmcp.server.dependencies import get_http_headers
from fastmcp.server.providers.aggregate import AggregateProvider
from mcp.types import ResourceLink

from mcp_for_mcp.auth.models import PolicyDecision, Principal
from mcp_for_mcp.auth.policy import PolicyEngine, build_policy_snapshot
from mcp_for_mcp.auth.tokens import generate_client_token
from mcp_for_mcp.db.repositories import (
    AccessRule,
    Agent,
    CapabilityType,
    ClientToken,
    Machine,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    UpstreamServer,
    UpstreamTransport,
    utc_now_iso,
)
from mcp_for_mcp.engine import (
    MAX_EXPOSED_TOOL_NAME_LENGTH,
    RESERVED_META_TOOL_NAMES,
    GatewayAuthMiddleware,
    GatewayNamespaceTransform,
    InvalidSlugError,
    PolicyTokenVerifier,
    ReservedToolNameError,
    ToolNameAliasTable,
    UpstreamSpec,
    build_upstream_provider,
    build_upstream_transport,
    extract_client_token_from_headers,
    format_namespaced_tool_name,
    parse_namespaced_name,
    parse_namespaced_uri,
    strip_caller_auth_headers,
    validate_exposed_tool_name,
    validate_server_slug,
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@contextmanager
def _run_uvicorn_app(app: object) -> Generator[str, None, None]:
    port = _free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10.0
    while not server.started:
        if time.monotonic() > deadline:
            server.should_exit = True
            raise RuntimeError("Timed out waiting for uvicorn test server")
        time.sleep(0.02)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


def _make_sample_upstream(long_tool_name: str | None = None) -> FastMCP:
    upstream = FastMCP("sample-upstream")

    @upstream.tool
    def ping() -> str:
        return "pong"

    @upstream.tool
    def secret() -> str:
        return "top-secret"

    @upstream.tool
    def get_link() -> list[ResourceLink]:
        return [
            ResourceLink(
                type="resource_link",
                uri="file://linked.txt",  # type: ignore[arg-type]
                name="linked.txt",
            )
        ]

    if long_tool_name is not None:

        @upstream.tool(name=long_tool_name)
        def long_tool(value: str = "ok") -> str:
            return f"long:{value}"

    @upstream.resource("resource://docs/public.txt")
    def public_res() -> str:
        return "public-data"

    @upstream.resource("resource://docs/secret.txt")
    def secret_res() -> str:
        return "secret-data"

    @upstream.resource("file://items/{item_id}")
    def item_template(item_id: str) -> str:
        return f"item:{item_id}"

    @upstream.prompt
    def greet(name: str = "world") -> str:
        return f"hello {name}"

    @upstream.prompt
    def admin_prompt() -> str:
        return "admin-only"

    return upstream


# ---------------------------------------------------------------------------
# 1. Slug validation & reserved meta-tool guards
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("slug", ["a", "echo", "my-server-1", "a" * 32])
def test_validate_server_slug_accepts_valid(slug: str) -> None:
    assert validate_server_slug(slug) == slug


@pytest.mark.parametrize(
    "bad_slug",
    [
        "",
        "-leading",
        "Upper",
        "under_score",
        "double__under",
        "slash/bad",
        "a" * 33,
        "has space",
    ],
)
def test_validate_server_slug_rejects_invalid(bad_slug: str) -> None:
    with pytest.raises(InvalidSlugError):
        validate_server_slug(bad_slug)


@pytest.mark.parametrize(
    "reserved",
    [*sorted(RESERVED_META_TOOL_NAMES), "mfm__status", "mfm__search_tools"],
)
def test_reserved_meta_tool_names_rejected(reserved: str) -> None:
    with pytest.raises(ReservedToolNameError):
        validate_exposed_tool_name(reserved)
    with pytest.raises(ReservedToolNameError):
        format_namespaced_tool_name("echo", reserved)


def test_mfm_slug_producing_reserved_prefix_rejected() -> None:
    with pytest.raises(ReservedToolNameError):
        format_namespaced_tool_name("mfm", "ping")


async def test_transform_rejects_reserved_upstream_tool_name() -> None:
    bad_upstream = FastMCP("bad-upstream")

    @bad_upstream.tool(name="search_tools")
    def _shadow() -> str:
        return "hijacked"

    transform = GatewayNamespaceTransform("srv")
    raw_tools = await bad_upstream.local_provider.list_tools()
    with pytest.raises(ReservedToolNameError):
        await transform.list_tools(raw_tools)

    gateway = FastMCP("gw")
    gateway.add_provider(bad_upstream.local_provider.wrap_transform(transform))

    async with Client(gateway) as client:
        assert await client.list_tools() == []


# ---------------------------------------------------------------------------
# 2. Deterministic >64-char shortening & bidirectional lookup
# ---------------------------------------------------------------------------


def test_shortening_under_and_over_64_chars_is_deterministic() -> None:
    short = format_namespaced_tool_name("echo", "ping")
    assert short.exposed_name == "echo__ping"
    assert short.is_aliased is False

    slug = "very-long-server-slug-123"
    tool = "extremely_verbose_upstream_tool_name_exceeding_sixty_four_characters"
    full = f"{slug}__{tool}"
    assert len(full) > MAX_EXPOSED_TOOL_NAME_LENGTH

    first = format_namespaced_tool_name(slug, tool)
    second = format_namespaced_tool_name(slug, tool)
    expected_sha6 = hashlib.sha256(full.encode("utf-8")).hexdigest()[:6]
    expected_exposed = f"{slug[:18]}__{tool[:37]}_{expected_sha6}"

    assert first == second
    assert first.is_aliased is True
    assert first.exposed_name == expected_exposed
    assert len(first.exposed_name) <= MAX_EXPOSED_TOOL_NAME_LENGTH


def test_alias_table_bidirectional_lookup_and_persistence_hydration() -> None:
    table = ToolNameAliasTable()
    slug = "analytics-warehouse-prod"
    long_tool = "run_multi_tenant_sql_query_with_extended_diagnostics_and_explain"
    entry = table.register(slug, long_tool)

    assert table.resolve_to_original(entry.exposed_name) == (slug, long_tool)
    assert table.resolve_to_exposed(slug, long_tool) == entry.exposed_name
    assert table.get_entry(entry.exposed_name) == entry
    assert parse_namespaced_name(entry.exposed_name, alias_table=table) == (slug, long_tool)

    # Hydration into a fresh table
    hydrated = ToolNameAliasTable()
    hydrated.load_entries([(slug, long_tool, entry.exposed_name)])
    assert hydrated.resolve_to_original(entry.exposed_name) == (slug, long_tool)

    # Corrupt persisted row raises
    with pytest.raises(ValueError, match="Persisted alias mismatch"):
        hydrated.load_entries([(slug, long_tool, "wrong__alias")])

    # Removal
    assert table.remove_server(slug) == 1
    assert table.resolve_to_original(entry.exposed_name) is None


# ---------------------------------------------------------------------------
# 3. Namespacing transform (tools, prompts, resources, templates, ResourceLink)
# ---------------------------------------------------------------------------


async def test_gateway_namespace_transform_clean_uris_and_double_underscore() -> None:
    long_tool = "very_long_tool_name_that_definitely_crosses_the_64_character_boundary"
    alias_table = ToolNameAliasTable()
    upstream = _make_sample_upstream(long_tool_name=long_tool)

    aggregate = AggregateProvider(provider_error_strategy="warn")
    aggregate.add_provider(
        upstream.local_provider.wrap_transform(
            GatewayNamespaceTransform("echo", alias_table=alias_table)
        ),
        namespace="",
    )
    gateway = FastMCP("gw", providers=[aggregate])

    expected_short = format_namespaced_tool_name("echo", long_tool).exposed_name

    async with Client(gateway) as client:
        tools = {t.name for t in await client.list_tools()}
        assert "echo__ping" in tools
        assert "echo__secret" in tools
        assert expected_short in tools
        assert all(len(t) <= MAX_EXPOSED_TOOL_NAME_LENGTH for t in tools)

        # Call normal tool & shortened tool
        res_ping = await client.call_tool("echo__ping", {})
        assert res_ping.data == "pong"

        res_long = await client.call_tool(expected_short, {"value": "abc"})
        assert res_long.data == "long:abc"

        # ResourceLink inside tool result has clean URI (no trailing underscore)
        res_link = await client.call_tool("echo__get_link", {})
        link_block = res_link.content[0]
        assert isinstance(link_block, ResourceLink)
        assert str(link_block.uri) == "file://echo/linked.txt"

        # Resources & Templates: scheme://slug/path (NO trailing underscore!)
        resources = {str(r.uri) for r in await client.list_resources()}
        assert "resource://echo/docs/public.txt" in resources
        assert "resource://echo_/docs/public.txt" not in resources

        templates = {t.uri_template for t in await client.list_resource_templates()}
        assert "file://echo/items/{item_id}" in templates
        assert "file://echo_/items/{item_id}" not in templates

        read_public = await client.read_resource("resource://echo/docs/public.txt")
        assert read_public[0].text == "public-data"  # type: ignore[union-attr]

        read_item = await client.read_resource("file://echo/items/42")
        assert read_item[0].text == "item:42"  # type: ignore[union-attr]

        # Prompts: slug__prompt
        prompts = {p.name for p in await client.list_prompts()}
        assert {"echo__greet", "echo__admin_prompt"} <= prompts

        prompt_res = await client.get_prompt("echo__greet", {"name": "alice"})
        assert "hello alice" in str(prompt_res.messages[0].content)


def test_parse_namespaced_uri() -> None:
    assert parse_namespaced_uri("file://echo/data/a.txt") == ("echo", "file://data/a.txt")
    assert parse_namespaced_uri("https://api-1/v1/users") == ("api-1", "https://v1/users")
    assert parse_namespaced_uri("not-a-uri") is None
    assert parse_namespaced_uri("file://Bad_Slug/x") is None


# ---------------------------------------------------------------------------
# 4. GatewayAuthMiddleware & PolicyTokenVerifier (list filtering & call deny)
# ---------------------------------------------------------------------------


def _build_policy_fixture() -> tuple[PolicyEngine, str, str, str]:
    now = utc_now_iso()
    srv = UpstreamServer(
        id="srv-echo",
        slug="echo",
        display_name="Echo",
        transport=UpstreamTransport.STDIO,
        command="python",
        enabled=True,
        created_at=now,
        updated_at=now,
    )
    machine = Machine(
        id="mach-1",
        slug="laptop",
        display_name="Laptop",
        enabled=True,
        created_at=now,
        updated_at=now,
    )
    agent = Agent(
        id="agent-1",
        machine_id="mach-1",
        slug="cursor",
        display_name="Cursor",
        enabled=True,
        created_at=now,
        updated_at=now,
    )
    plaintext_token, token_prefix, token_hash = generate_client_token()
    token_record = ClientToken(
        id="tok-1",
        agent_id="agent-1",
        token_prefix=token_prefix,
        token_hash=token_hash,
        label="test",
        created_at=now,
    )

    long_tool = "very_long_tool_name_that_definitely_crosses_the_64_character_boundary"
    rules = [
        # Machine allows everything on echo except secret tool
        AccessRule(
            id="r-m-all",
            scope_type=RuleScopeType.MACHINE,
            scope_id="mach-1",
            server_id="srv-echo",
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
        # Agent allows only ping, long_tool, public.txt, items/{item_id}, greet
        AccessRule(
            id="r-a-ping",
            scope_type=RuleScopeType.AGENT,
            scope_id="agent-1",
            server_id="srv-echo",
            capability_type=CapabilityType.TOOL,
            target_pattern="ping",
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
        AccessRule(
            id="r-a-long",
            scope_type=RuleScopeType.AGENT,
            scope_id="agent-1",
            server_id="srv-echo",
            capability_type=CapabilityType.TOOL,
            target_pattern=long_tool,
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
        AccessRule(
            id="r-a-pub",
            scope_type=RuleScopeType.AGENT,
            scope_id="agent-1",
            server_id="srv-echo",
            capability_type=CapabilityType.RESOURCE,
            target_pattern="resource://docs/public.txt",
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
        AccessRule(
            id="r-a-tmpl",
            scope_type=RuleScopeType.AGENT,
            scope_id="agent-1",
            server_id="srv-echo",
            capability_type=CapabilityType.RESOURCE,
            target_pattern="file://items/{item_id}",
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
        AccessRule(
            id="r-a-greet",
            scope_type=RuleScopeType.AGENT,
            scope_id="agent-1",
            server_id="srv-echo",
            capability_type=CapabilityType.PROMPT,
            target_pattern="greet",
            effect=RuleEffect.ALLOW,
            created_at=now,
            updated_at=now,
        ),
    ]

    snap = build_policy_snapshot(
        version=1,
        servers=[srv],
        machines=[machine],
        agents=[agent],
        tokens=[token_record],
        rules=rules,
    )
    return PolicyEngine(snap), plaintext_token, long_tool, srv.id


async def test_auth_middleware_filters_lists_and_rejects_denied_calls() -> None:
    policy_engine, token, long_tool, _ = _build_policy_fixture()
    alias_table = ToolNameAliasTable()
    upstream = _make_sample_upstream(long_tool_name=long_tool)

    aggregate = AggregateProvider(provider_error_strategy="warn")
    aggregate.add_provider(
        upstream.local_provider.wrap_transform(
            GatewayNamespaceTransform("echo", alias_table=alias_table)
        ),
        namespace="",
    )

    gateway = FastMCP(
        "gw-auth",
        providers=[aggregate],
        auth=PolicyTokenVerifier(policy_engine),
        middleware=[GatewayAuthMiddleware(policy_engine, alias_table=alias_table)],
    )
    mcp_app = gateway.http_app(transport="streamable-http", path="/mcp")

    expected_short = format_namespaced_tool_name("echo", long_tool).exposed_name

    with _run_uvicorn_app(mcp_app) as base_url:
        # 1. Missing or invalid token -> HTTP 401
        async with httpx.AsyncClient() as raw_http:
            r_missing = await raw_http.post(
                f"{base_url}/mcp",
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            )
            assert r_missing.status_code == 401

            r_invalid = await raw_http.post(
                f"{base_url}/mcp",
                headers={"Authorization": "Bearer mfm_invalid0_wrongsecret"},
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            )
            assert r_invalid.status_code == 401

        # 2. Valid token -> filtered lists & allowed/denied calls
        transport = StreamableHttpTransport(
            url=f"{base_url}/mcp",
            headers={"Authorization": f"Bearer {token}"},
        )
        async with Client(transport) as client:
            tools = {t.name for t in await client.list_tools()}
            assert tools == {"echo__ping", expected_short}
            assert "echo__secret" not in tools

            resources = {str(r.uri) for r in await client.list_resources()}
            assert resources == {"resource://echo/docs/public.txt"}
            assert "resource://echo/docs/secret.txt" not in resources

            templates = {t.uri_template for t in await client.list_resource_templates()}
            assert templates == {"file://echo/items/{item_id}"}

            prompts = {p.name for p in await client.list_prompts()}
            assert prompts == {"echo__greet"}
            assert "echo__admin_prompt" not in prompts

            # Allowed calls succeed
            assert (await client.call_tool("echo__ping", {})).data == "pong"
            assert (await client.call_tool(expected_short, {"value": "ok"})).data == "long:ok"
            assert (await client.read_resource("file://echo/items/99"))[0].text == "item:99"  # type: ignore[union-attr]
            prompt_result = await client.get_prompt("echo__greet", {"name": "bob"})
            assert "hello bob" in str(prompt_result.messages[0].content)

            # Denied calls fail with MCP errors
            with pytest.raises(ToolError, match="Authorization failed"):
                await client.call_tool("echo__secret", {})

            with pytest.raises(McpError, match="Authorization failed"):
                await client.read_resource("resource://echo/docs/secret.txt")

            with pytest.raises(McpError, match="Authorization failed"):
                await client.get_prompt("echo__admin_prompt")


async def test_auth_middleware_denies_without_token_fail_closed() -> None:
    policy_engine, _, _, _ = _build_policy_fixture()
    upstream = _make_sample_upstream()
    aggregate = AggregateProvider(provider_error_strategy="warn")
    aggregate.add_provider(
        upstream.local_provider.wrap_transform(GatewayNamespaceTransform("echo")),
        namespace="",
    )
    gateway = FastMCP(
        "gw-no-token",
        providers=[aggregate],
        middleware=[GatewayAuthMiddleware(policy_engine)],
    )

    async with Client(gateway) as client:
        assert await client.list_tools() == []
        assert await client.list_resources() == []
        assert await client.list_prompts() == []
        with pytest.raises(ToolError):
            await client.call_tool("echo__ping", {})


# ---------------------------------------------------------------------------
# 5. Caller Authorization / X-API-Key header stripping before upstream dispatch
# ---------------------------------------------------------------------------


@dataclass
class _DuckPolicyEngine:
    """Minimal duck-typed PolicyEngine proving loose interface compatibility."""

    valid_token: str
    principal: Principal

    def authenticate_token(self, token: str | None, **_: object) -> object:
        @dataclass
        class _Res:
            authenticated: bool
            principal: Principal | None

        if token == self.valid_token:
            return _Res(authenticated=True, principal=self.principal)
        return _Res(authenticated=False, principal=None)

    def is_allowed(
        self,
        principal: Principal,
        server_id: str,
        capability_type: str,
        target_name: str,
        *,
        uri_template: str | None = None,
    ) -> PolicyDecision:
        allowed = (
            server_id == "remote"
            and capability_type == "tool"
            and target_name == "echo_headers"
        )
        return PolicyDecision(
            allowed=allowed,
            reason="allowed" if allowed else "denied",
            server_id=server_id,
            capability_type=CapabilityType.TOOL,
            target_name=target_name,
            machine_allowed=allowed,
            agent_allowed=allowed,
        )


async def test_caller_auth_headers_stripped_before_upstream_dispatch() -> None:
    upstream = FastMCP("header-echo-upstream")

    @upstream.tool
    def echo_headers() -> dict[str, str]:
        return get_http_headers(include_all=True)

    upstream_app = upstream.http_app(transport="streamable-http", path="/mcp")

    caller_token = "mfm_ducktest_0123456789abcdef0123456789abcdef"
    duck_engine = _DuckPolicyEngine(
        valid_token=caller_token,
        principal=Principal(
            machine_id="m1",
            machine_slug="box",
            agent_id="a1",
            agent_slug="cli",
            token_id="t1",
            token_prefix="mfm_ducktest",
        ),
    )

    with _run_uvicorn_app(upstream_app) as upstream_url:
        provider = build_upstream_provider(
            UpstreamSpec(
                slug="remote",
                transport="streamable_http",
                url=f"{upstream_url}/mcp",
                headers={"X-Upstream-Secret": "upstream-only-secret"},
                accept_encoding_identity=True,
            )
        )
        gateway = FastMCP(
            "gw-header-strip",
            providers=[provider],
            auth=PolicyTokenVerifier(duck_engine),
            middleware=[GatewayAuthMiddleware(duck_engine)],
        )
        gateway_app = gateway.http_app(transport="streamable-http", path="/mcp")

        with _run_uvicorn_app(gateway_app) as gw_url:
            transport = StreamableHttpTransport(
                url=f"{gw_url}/mcp",
                headers={
                    "Authorization": f"Bearer {caller_token}",
                    "X-API-Key": caller_token,
                },
            )
            async with Client(transport) as client:
                result = await client.call_tool("remote__echo_headers", {})
                received = result.data
                assert isinstance(received, dict)
                lowered = {k.lower(): v for k, v in received.items()}
                # Upstream's own configured headers arrive intact
                assert lowered.get("x-upstream-secret") == "upstream-only-secret"
                assert lowered.get("accept-encoding") == "identity"
                # Caller credentials are completely stripped
                assert "authorization" not in lowered
                assert "x-api-key" not in lowered
                assert caller_token not in str(received)


def test_header_helpers() -> None:
    cleaned = strip_caller_auth_headers(
        {
            "Authorization": "Bearer mfm_abc",
            "X-API-Key": "mfm_abc",
            "Cookie": "session=123",
            "X-Custom": "keep",
        }
    )
    assert cleaned == {"X-Custom": "keep"}
    assert extract_client_token_from_headers({"Authorization": "Bearer tok1"}) == "tok1"
    assert extract_client_token_from_headers({"x-api-key": "tok2"}) == "tok2"
    assert extract_client_token_from_headers({"X-Other": "nope"}) is None


# ---------------------------------------------------------------------------
# 6. Transport factory helpers (`transports.py`)
# ---------------------------------------------------------------------------


def test_build_upstream_transport_shapes_and_validation() -> None:
    stdio = build_upstream_transport(
        UpstreamSpec(
            slug="fs",
            transport="stdio",
            command="npx",
            args=("-y", "@modelcontextprotocol/server-filesystem"),
            env={"ROOT": "/tmp"},
            keep_alive=True,
        )
    )
    assert isinstance(stdio, StdioTransport)

    http = build_upstream_transport(
        UpstreamSpec(
            slug="remote-http",
            transport="streamable_http",
            url="https://example.com/mcp",
            accept_encoding_identity=True,
        )
    )
    assert isinstance(http, StreamableHttpTransport)
    assert http.headers.get("Accept-Encoding") == "identity"

    sse = build_upstream_transport(
        UpstreamSpec(
            slug="legacy-sse",
            transport="sse",
            url="http://127.0.0.1:9000/sse",
            request_timeout_s=45,
        )
    )
    assert isinstance(sse, SSETransport)

    with pytest.raises(ValueError, match="command"):
        build_upstream_transport(UpstreamSpec(slug="bad", transport="stdio", command=""))

    with pytest.raises(ValueError, match="url"):
        build_upstream_transport(
            UpstreamSpec(slug="bad", transport="streamable_http", url="ftp://bad")
        )


def test_upstream_spec_from_server_model() -> None:
    now = utc_now_iso()
    srv = UpstreamServer(
        id="id-1",
        slug="echo-srv",
        display_name="Echo",
        transport=UpstreamTransport.STDIO,
        command="python",
        args_json='["-m", "echo"]',
        session_mode=SessionMode.PER_SESSION,
        request_timeout_s=30,
        created_at=now,
        updated_at=now,
    )
    spec = UpstreamSpec.from_server(srv, resolved_env={"API_KEY": "secret"})
    assert spec.slug == "echo-srv"
    assert spec.args == ("-m", "echo")
    assert spec.env == {"API_KEY": "secret"}
    assert spec.session_mode == "per_session"
    assert spec.request_timeout_s == 30
