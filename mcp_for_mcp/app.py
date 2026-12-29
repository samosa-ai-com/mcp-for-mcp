"""Unified FastAPI + FastMCP ASGI gateway application."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from pathlib import Path
from typing import Any

import aiosqlite
from fastapi import FastAPI
from fastmcp import FastMCP
from starlette.routing import Route

from mcp_for_mcp import __version__
from mcp_for_mcp.api import create_api_v1_router
from mcp_for_mcp.api.deps import SecurityPolicyRef
from mcp_for_mcp.api.errors import ApiError, register_api_exception_handlers
from mcp_for_mcp.auth.admin import AdminAuthService
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.config import EnvConfig, ensure_data_dir
from mcp_for_mcp.db.connection import check_db_health, open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AdminAuthRepository,
    AdminSessionRepository,
    AgentRepository,
    AppSettingsRepository,
    AuditLogRepository,
    CatalogRepository,
    ClientTokenRepository,
    MachineRepository,
    ToolNameAliasRepository,
    UpstreamServerRepository,
)
from mcp_for_mcp.engine.audit_middleware import AuditMiddleware
from mcp_for_mcp.engine.auth_middleware import (
    GatewayAuthMiddleware,
    PolicyTokenVerifier,
    extract_client_token_from_headers,
)
from mcp_for_mcp.engine.discovery import DiscoveryMiddleware
from mcp_for_mcp.engine.event_bus import EventBus
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.http.health import (
    GatewayHealthState,
    ReadyzResponse,
    create_health_router,
)
from mcp_for_mcp.http.security import (
    DEFAULT_ALLOWED_HOSTS,
    AuthRateLimiter,
    DnsRebindingGuard,
    DnsRebindingMiddleware,
    SecurityPolicy,
    build_allowed_hosts,
    is_loopback_host,
    rate_limited_error_payload,
    validate_bind_config,
)
from mcp_for_mcp.http.spa import create_spa_app
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.supervisor.reconnector import UpstreamSupervisor
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor
from mcp_for_mcp.vault.resolver import VaultResolver, create_vault

DEFAULT_BIND_HOST = "127.0.0.1"
DEFAULT_BIND_PORT = 8765

_FORBIDDEN_AUTH_REASONS = frozenset(
    {"machine_disabled", "agent_disabled", "cidr_mismatch", "route_slug_mismatch"}
)


async def _send_json_error(
    send: Callable[[Mapping[str, Any]], Awaitable[None]],
    *,
    status_code: int,
    code: str,
    message: str,
    extra_headers: Sequence[tuple[bytes, bytes]] = (),
    body_override: dict[str, Any] | None = None,
) -> None:
    payload_dict = body_override or {
        "error": {
            "code": code,
            "message": message,
            "details": {},
        }
    }
    body = json.dumps(payload_dict).encode("utf-8")
    headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
        *extra_headers,
    ]
    await send(
        {
            "type": "http.response.start",
            "status": status_code,
            "headers": headers,
        }
    )
    await send({"type": "http.response.body", "body": body})


class PrincipalMcpEndpoint:
    """ASGI endpoint for `/p/{machine_slug}/{agent_slug}/mcp` validating principal slugs."""

    def __init__(
        self,
        *,
        policy_engine: PolicyEngine,
        mcp_http_app: Any,
        rate_limiter: AuthRateLimiter | None = None,
    ) -> None:
        self._policy_engine = policy_engine
        self._mcp_http_app = mcp_http_app
        self._rate_limiter = rate_limiter

    async def __call__(
        self,
        scope: Mapping[str, Any],
        receive: Callable[[], Awaitable[Mapping[str, Any]]],
        send: Callable[[Mapping[str, Any]], Awaitable[None]],
    ) -> None:
        path_params = scope.get("path_params", {})
        machine_slug = str(path_params.get("machine_slug", ""))
        agent_slug = str(path_params.get("agent_slug", ""))

        client = scope.get("client")
        client_ip = str(client[0]) if client and len(client) >= 1 and client[0] else None

        if self._rate_limiter is not None and client_ip is not None:
            rl = self._rate_limiter.check(client_ip)
            if not rl.allowed:
                await _send_json_error(
                    send,
                    status_code=429,
                    code="RATE_LIMITED",
                    message="Too many authentication failures",
                    extra_headers=[
                        (b"retry-after", str(rl.retry_after_s).encode("ascii"))
                    ],
                    body_override=rate_limited_error_payload(rl.retry_after_s),
                )
                return

        headers_dict: dict[str, str] = {}
        for raw_key, raw_val in scope.get("headers", ()):
            headers_dict[raw_key.decode("latin-1")] = raw_val.decode("latin-1")

        raw_token = extract_client_token_from_headers(headers_dict)
        if not raw_token:
            if self._rate_limiter is not None and client_ip is not None:
                self._rate_limiter.record_failure(client_ip)
            await _send_json_error(
                send,
                status_code=401,
                code="UNAUTHENTICATED",
                message="Missing bearer token",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        auth_result = self._policy_engine.authenticate_token(
            raw_token, client_ip=client_ip
        )
        principal = getattr(auth_result, "principal", None)
        if not getattr(auth_result, "authenticated", False) or principal is None:
            reason = str(getattr(auth_result, "reason", "invalid_token"))
            http_status = getattr(auth_result, "http_status", None)
            if reason in _FORBIDDEN_AUTH_REASONS or http_status == 403:
                await _send_json_error(
                    send,
                    status_code=403,
                    code="FORBIDDEN",
                    message=f"Access forbidden ({reason})",
                )
                return
            if self._rate_limiter is not None and client_ip is not None:
                self._rate_limiter.record_failure(client_ip)
            await _send_json_error(
                send,
                status_code=401,
                code="UNAUTHENTICATED",
                message="Invalid or expired bearer token",
                extra_headers=[(b"www-authenticate", b"Bearer")],
            )
            return

        if (
            getattr(principal, "machine_slug", None) != machine_slug
            or getattr(principal, "agent_slug", None) != agent_slug
        ):
            await _send_json_error(
                send,
                status_code=403,
                code="FORBIDDEN",
                message="Token principal does not match route slugs",
            )
            return

        if self._rate_limiter is not None and client_ip is not None:
            self._rate_limiter.record_success(client_ip)

        forwarded_scope = dict(scope)
        forwarded_scope["path"] = "/mcp"
        forwarded_scope["raw_path"] = b"/mcp"
        await self._mcp_http_app(forwarded_scope, receive, send)


def _snapshot_provider_from_supervisor(
    supervisor: UpstreamSupervisor | None,
) -> Callable[[], list[Any]]:
    def _collect() -> list[Any]:
        if supervisor is None:
            return []
        return list(supervisor.snapshots())

    return _collect


def create_gateway_app(
    *,
    config: EnvConfig | None = None,
    registry: UpstreamRegistry | None = None,
    policy_engine: PolicyEngine | None = None,
    db_conn: aiosqlite.Connection | None = None,
    audit_repo: AuditLogRepository | None = None,
    supervisor: UpstreamSupervisor | None = None,
    pool: StdioProcessPool | None = None,
    pool_health_adapter: PoolHealthAdapter | None = None,
    vault_resolver: VaultResolver | None = None,
    redactor: SecretRedactor | None = None,
    security_policy: SecurityPolicy | None = None,
    rate_limiter: AuthRateLimiter | None = None,
    health_state: GatewayHealthState | None = None,
    readiness_provider: (
        Callable[[], ReadyzResponse | Awaitable[ReadyzResponse]] | None
    ) = None,
    admin_password_set: bool | None = None,
    reload_policy_on_boot: bool = True,
    on_startup: Callable[[FastAPI], Awaitable[None]] | None = None,
    on_shutdown: Callable[[FastAPI], Awaitable[None]] | None = None,
    ui_dist_dir: Path | None = None,
    effective_scheme: str = "http",
    tls_cert_path: str | None = None,
    tls_key_path: str | None = None,
) -> FastAPI:
    """Create the unified FastAPI + FastMCP ASGI gateway application.

    Middleware execution order (outermost -> innermost):
    1. ``DnsRebindingMiddleware`` (ASGI layer, exempts ``/healthz`` and ``/readyz``)
    2. ``AuditMiddleware`` (FastMCP outermost — captures both allowed calls and
       ``AuthorizationError`` denials raised by ``GatewayAuthMiddleware``)
    3. ``DiscoveryMiddleware`` (must precede ``GatewayAuthMiddleware`` so
       ``BM25SearchTransform`` only indexes policy-filtered tools)
    4. ``GatewayAuthMiddleware`` (enforces ``PolicyEngine.is_allowed``)
    5. ``RegistryLifecycleMiddleware`` (FastMCP innermost — tracks active sessions
       and in-flight drain only for authorized calls)
    """
    resolved_config = config or EnvConfig.from_env()
    bind_host = resolved_config.host or DEFAULT_BIND_HOST
    bind_port = resolved_config.port or DEFAULT_BIND_PORT

    if admin_password_set is not None:
        validate_bind_config(
            bind_host=bind_host,
            lan_mode_enabled=not is_loopback_host(bind_host),
            admin_password_set=admin_password_set,
        )

    active_redactor = redactor or global_redactor
    active_policy = policy_engine or PolicyEngine()
    active_rate_limiter = rate_limiter or AuthRateLimiter()
    active_vault = vault_resolver or create_vault(resolved_config, redactor=active_redactor)

    owns_registry = registry is None
    if registry is not None:
        active_registry = registry
        adapter_from_reg = getattr(registry, "_pool_health_adapter", None)
        pool_from_reg = getattr(registry, "_process_pool", None)
        active_pool_adapter: PoolHealthAdapter | None = (
            pool_health_adapter
            if pool_health_adapter is not None
            else (adapter_from_reg if isinstance(adapter_from_reg, PoolHealthAdapter) else None)
        )
        active_pool: StdioProcessPool | None = (
            pool
            if pool is not None
            else (
                active_pool_adapter.pool
                if active_pool_adapter is not None
                else (pool_from_reg if isinstance(pool_from_reg, StdioProcessPool) else None)
            )
        )
    else:
        active_pool = pool or StdioProcessPool()
        active_pool_adapter = pool_health_adapter or PoolHealthAdapter(active_pool)
        active_registry = UpstreamRegistry(pool_health_adapter=active_pool_adapter)

    active_supervisor = supervisor or UpstreamSupervisor()
    active_audit_repo = audit_repo or (
        AuditLogRepository(db_conn) if db_conn is not None else None
    )

    audit_mw = AuditMiddleware(
        active_audit_repo,
        policy_engine=active_policy,
        alias_table=active_registry.alias_table,
        redactor=active_redactor,
    )
    discovery_mw = DiscoveryMiddleware(active_policy)
    auth_mw = GatewayAuthMiddleware(
        active_policy, alias_table=active_registry.alias_table
    )
    lifecycle_mw = active_registry.build_middleware()

    mcp = FastMCP(
        name="mcp-for-mcp",
        providers=[active_registry.aggregate],
        auth=PolicyTokenVerifier(active_policy),
        middleware=[
            audit_mw,
            discovery_mw,
            auth_mw,
            lifecycle_mw,
        ],
    )
    active_registry.attach_mcp_server(mcp)

    mcp_http_app = mcp.http_app(transport="streamable-http", path="/mcp")
    mcp_sse_app = mcp.http_app(transport="sse", path="/sse")

    gw_health = health_state or GatewayHealthState(initializing=True)
    if gw_health.snapshots_provider is None:
        gw_health.snapshots_provider = _snapshot_provider_from_supervisor(active_supervisor)

    initial_sec_policy = security_policy or SecurityPolicy(
        allowed_hosts=build_allowed_hosts(
            DEFAULT_ALLOWED_HOSTS,
            lan_mode_enabled=not is_loopback_host(bind_host),
        ),
        allowed_origins=(),
    )
    active_sec_policy_ref = SecurityPolicyRef(initial_sec_policy)

    @asynccontextmanager
    async def lifespan(fastapi_app: FastAPI):
        owns_db = False
        active_conn = db_conn
        gw_health.initializing = True
        gw_health.shutting_down = False

        async with AsyncExitStack() as stack:
            await stack.enter_async_context(mcp_http_app.lifespan(mcp_http_app))
            await stack.enter_async_context(mcp_sse_app.lifespan(mcp_sse_app))

            if active_conn is None:
                ensure_data_dir(resolved_config.data_dir)
                await run_migrations(resolved_config.db_path)
                active_conn = await open_connection(resolved_config.db_path)
                owns_db = True

            fastapi_app.state.db_conn = active_conn
            fastapi_app.state.admin_auth_service = AdminAuthService(
                AdminAuthRepository(active_conn),
                AdminSessionRepository(active_conn),
            )
            if owns_registry:
                if active_registry._catalog_repo is None:
                    active_registry._catalog_repo = CatalogRepository(active_conn)
                if active_registry._alias_repo is None:
                    active_registry._alias_repo = ToolNameAliasRepository(active_conn)

            if audit_repo is None:
                resolved_audit_repo = AuditLogRepository(active_conn)
                audit_mw.set_audit_repo(resolved_audit_repo)
                fastapi_app.state.audit_repo = resolved_audit_repo

            with suppress(Exception):
                for secret_name in active_vault.store.list_names():
                    with suppress(Exception):
                        active_vault.resolve_secret(secret_name)

            if gw_health.db_check is None:
                conn_for_health = active_conn

                async def _check_db() -> bool:
                    return await check_db_health(conn_for_health)

                gw_health.db_check = _check_db

            settings = await AppSettingsRepository(active_conn).get()
            if security_policy is None:
                active_sec_policy_ref.policy = SecurityPolicy.from_settings(settings)

            if admin_password_set is None:
                admin_auth = await AdminAuthRepository(active_conn).get()
                effective_lan = settings.lan_mode_enabled or (
                    not is_loopback_host(bind_host)
                )
                validate_bind_config(
                    bind_host=bind_host,
                    lan_mode_enabled=effective_lan,
                    admin_password_set=admin_auth.password_hash is not None,
                )

            if reload_policy_on_boot:
                await active_policy.reload(
                    server_repo=UpstreamServerRepository(active_conn),
                    machine_repo=MachineRepository(active_conn),
                    agent_repo=AgentRepository(active_conn),
                    token_repo=ClientTokenRepository(active_conn),
                    rule_repo=AccessRuleRepository(active_conn),
                )

            if on_startup is not None:
                await on_startup(fastapi_app)

            gw_health.initializing = False
            try:
                yield
            finally:
                gw_health.shutting_down = True
                if on_shutdown is not None:
                    await on_shutdown(fastapi_app)
                await active_registry.close()
                if active_pool_adapter is not None:
                    with suppress(Exception):
                        await active_pool_adapter.close_all()
                close_fn = getattr(active_supervisor, "close", None) or getattr(
                    active_supervisor, "shutdown", None
                )
                if callable(close_fn):
                    res = close_fn()
                    if isinstance(res, Awaitable):
                        await res
                if owns_db and active_conn is not None:
                    await active_conn.close()

    app = FastAPI(
        title="MCP for MCP Gateway",
        version=__version__,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    register_api_exception_handlers(app)

    app.add_middleware(
        DnsRebindingMiddleware,
        guard=DnsRebindingGuard(active_sec_policy_ref),
        exempt_paths=("/healthz", "/readyz"),
    )

    app.include_router(
        create_health_router(gw_health, readiness_provider=readiness_provider)
    )
    app.include_router(create_api_v1_router(), prefix="/api/v1")

    @app.api_route(
        "/api/v1/{rest:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
        include_in_schema=False,
        response_model=None,
    )
    async def _api_v1_not_found(rest: str) -> None:
        raise ApiError(404, "NOT_FOUND", f"Unknown API endpoint: /api/v1/{rest}")

    principal_endpoint = PrincipalMcpEndpoint(
        policy_engine=active_policy,
        mcp_http_app=mcp_http_app,
        rate_limiter=active_rate_limiter,
    )
    app.router.routes.append(
        Route(
            "/p/{machine_slug}/{agent_slug}/mcp",
            endpoint=principal_endpoint,
            methods=["GET", "POST", "DELETE"],
        )
    )
    app.router.routes.append(
        Route("/sse", endpoint=mcp_sse_app, methods=["GET", "HEAD"])
    )
    app.router.routes.append(
        Route("/messages", endpoint=mcp_sse_app, methods=["POST"])
    )
    app.router.routes.append(
        Route("/messages/{rest:path}", endpoint=mcp_sse_app, methods=["POST"])
    )
    app.router.routes.append(
        Route(
            "/mcp",
            endpoint=mcp_http_app,
            methods=["GET", "POST", "DELETE", "OPTIONS", "HEAD"],
        )
    )
    app.mount("/", create_spa_app(dist_dir=ui_dist_dir))

    app.state.config = resolved_config
    app.state.bind_host = bind_host
    app.state.bind_port = bind_port
    app.state.effective_scheme = "https" if effective_scheme == "https" else "http"
    app.state.effective_tls_cert_path = tls_cert_path
    app.state.effective_tls_key_path = tls_key_path
    app.state.registry = active_registry
    app.state.policy_engine = active_policy
    app.state.mcp = mcp
    app.state.mcp_http_app = mcp_http_app
    app.state.mcp_sse_app = mcp_sse_app
    app.state.audit_middleware = audit_mw
    app.state.audit_repo = active_audit_repo
    app.state.discovery_middleware = discovery_mw
    app.state.health_state = gw_health
    app.state.supervisor = active_supervisor
    app.state.event_bus = EventBus(redactor=active_redactor)
    app.state.pool = active_pool
    app.state.pool_health_adapter = active_pool_adapter
    app.state.vault_resolver = active_vault
    app.state.security_policy_ref = active_sec_policy_ref
    app.state.rate_limiter = active_rate_limiter
    app.state.admin_auth_service = (
        AdminAuthService(AdminAuthRepository(db_conn), AdminSessionRepository(db_conn))
        if db_conn is not None
        else None
    )
    app.state.db_conn = db_conn
    app.state.redactor = active_redactor

    return app


__all__ = [
    "DEFAULT_BIND_HOST",
    "DEFAULT_BIND_PORT",
    "PrincipalMcpEndpoint",
    "create_gateway_app",
]
