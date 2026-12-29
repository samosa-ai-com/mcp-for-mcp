"""FastAPI dependencies and admin auth enforcement."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Annotated, Any, Literal

import aiosqlite
from fastapi import Depends, Request

from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.auth.admin import (
    ADMIN_SESSION_COOKIE_NAME,
    AdminAuthError,
    AdminAuthService,
    ClientTokenForbiddenError,
    is_client_token,
)
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.repositories import (
    AdminAuthRepository,
    AdminSession,
    AdminSessionRepository,
    AdminSessionType,
    AppSettingsRepository,
)
from mcp_for_mcp.engine.discovery import DiscoveryMiddleware
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.http.security import (
    AuthRateLimiter,
    LanPasswordRequiredError,
    SecurityPolicy,
    is_loopback_host,
)
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.supervisor.reconnector import UpstreamSupervisor
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor
from mcp_for_mcp.vault.resolver import VaultResolver


class SecurityPolicyRef:
    """Mutable holder for live `SecurityPolicy` updates read by `DnsRebindingGuard`."""

    def __init__(self, policy: SecurityPolicy) -> None:
        self.policy = policy

    def __call__(self) -> SecurityPolicy:
        return self.policy


@dataclass(frozen=True, slots=True)
class AdminPrincipal:
    """Authenticated control-plane caller."""

    mode: Literal["cookie", "pat", "loopback_unlocked"]
    session: AdminSession | None = None
    client_ip: str | None = None


def get_db_conn(request: Request) -> aiosqlite.Connection:
    conn = getattr(request.app.state, "db_conn", None)
    if conn is None:
        raise ApiError(503, "SERVICE_UNAVAILABLE", "Database connection is not initialized")
    return conn


def get_env_config(request: Request) -> EnvConfig:
    cfg = getattr(request.app.state, "config", None)
    if cfg is None:
        raise ApiError(503, "SERVICE_UNAVAILABLE", "Gateway configuration is not initialized")
    return cfg


def get_admin_auth_service(request: Request) -> AdminAuthService:
    svc = getattr(request.app.state, "admin_auth_service", None)
    if isinstance(svc, AdminAuthService):
        return svc
    conn = get_db_conn(request)
    return AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))


def get_policy_engine(request: Request) -> PolicyEngine:
    engine = getattr(request.app.state, "policy_engine", None)
    if engine is None:
        raise ApiError(503, "SERVICE_UNAVAILABLE", "PolicyEngine is not initialized")
    return engine


def get_registry(request: Request) -> UpstreamRegistry:
    registry = getattr(request.app.state, "registry", None)
    if registry is None:
        raise ApiError(503, "SERVICE_UNAVAILABLE", "UpstreamRegistry is not initialized")
    return registry


def get_supervisor(request: Request) -> UpstreamSupervisor | None:
    return getattr(request.app.state, "supervisor", None)


def get_pool(request: Request) -> StdioProcessPool | None:
    return getattr(request.app.state, "pool", None)


def get_pool_health_adapter(request: Request) -> PoolHealthAdapter | None:
    return getattr(request.app.state, "pool_health_adapter", None)


def get_vault_resolver(request: Request) -> VaultResolver:
    resolver = getattr(request.app.state, "vault_resolver", None)
    if resolver is None:
        raise ApiError(503, "VAULT_UNAVAILABLE", "VaultResolver is not initialized")
    return resolver


def get_rate_limiter(request: Request) -> AuthRateLimiter:
    limiter = getattr(request.app.state, "rate_limiter", None)
    if isinstance(limiter, AuthRateLimiter):
        return limiter
    limiter = AuthRateLimiter()
    request.app.state.rate_limiter = limiter
    return limiter


def get_discovery_middleware(request: Request) -> DiscoveryMiddleware | None:
    return getattr(request.app.state, "discovery_middleware", None)


def get_event_bus(request: Request) -> Any | None:
    return getattr(request.app.state, "event_bus", None)


def get_redactor(request: Request) -> SecretRedactor:
    redactor = getattr(request.app.state, "redactor", None)
    if isinstance(redactor, SecretRedactor):
        return redactor
    return global_redactor


def get_security_policy_ref(request: Request) -> SecurityPolicyRef | None:
    ref = getattr(request.app.state, "security_policy_ref", None)
    if isinstance(ref, SecurityPolicyRef):
        return ref
    return None


def get_policy_update_lock(request: Request) -> asyncio.Lock:
    lock = getattr(request.app.state, "policy_update_lock", None)
    if isinstance(lock, asyncio.Lock):
        return lock
    lock = asyncio.Lock()
    request.app.state.policy_update_lock = lock
    return lock


def get_client_ip(request: Request) -> str | None:
    if request.client and request.client.host:
        return request.client.host
    return None


def _extract_bearer_token(request: Request) -> str | None:
    auth_header = request.headers.get("authorization")
    if not auth_header:
        return None
    scheme, _, token = auth_header.strip().partition(" ")
    if scheme.lower() != "bearer":
        return None
    stripped = token.strip()
    return stripped or None


def reject_client_token_if_present(request: Request) -> None:
    """Reject any `mfm_*` client token on `/api/v1/*` with 403."""
    bearer = _extract_bearer_token(request)
    if bearer and is_client_token(bearer):
        raise ClientTokenForbiddenError()

    api_key = request.headers.get("x-api-key")
    if api_key and is_client_token(api_key.strip()):
        raise ClientTokenForbiddenError()

    cookie_val = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)
    if cookie_val and is_client_token(cookie_val.strip()):
        raise ClientTokenForbiddenError()


async def resolve_optional_admin_auth(
    request: Request,
) -> tuple[
    Literal["cookie", "pat", "loopback_unlocked", "unauthenticated"],
    AdminSession | None,
    str | None,
]:
    """Resolve current admin auth state without raising 401 (used by `GET /api/v1/auth/status`)."""
    reject_client_token_if_present(request)

    conn = get_db_conn(request)
    auth_service = get_admin_auth_service(request)
    client_ip = get_client_ip(request)
    user_agent = request.headers.get("user-agent")

    bearer = _extract_bearer_token(request)
    if bearer is not None:
        try:
            session = await auth_service.verify_token(
                bearer,
                expected_type=AdminSessionType.PAT,
                touch=False,
                last_ip=client_ip,
                user_agent=user_agent,
            )
            return "pat", session, client_ip
        except ClientTokenForbiddenError:
            raise
        except AdminAuthError:
            return "unauthenticated", None, client_ip

    cookie_val = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)
    if cookie_val is not None:
        try:
            session = await auth_service.verify_token(
                cookie_val.strip(),
                expected_type=AdminSessionType.COOKIE,
                touch=False,
                last_ip=client_ip,
                user_agent=user_agent,
            )
            return "cookie", session, client_ip
        except ClientTokenForbiddenError:
            raise
        except AdminAuthError:
            pass

    admin_auth = await auth_service.get_admin_auth()
    if admin_auth.password_hash is None:
        settings = await AppSettingsRepository(conn).get()
        bind_host = getattr(request.app.state, "bind_host", "127.0.0.1")
        if (
            not settings.lan_mode_enabled
            and is_loopback_host(bind_host)
            and client_ip is not None
            and is_loopback_host(client_ip)
        ):
            return "loopback_unlocked", None, client_ip

    return "unauthenticated", None, client_ip


async def require_admin_auth(request: Request) -> AdminPrincipal:
    """Enforce admin-only authentication on `/api/v1/*`."""
    reject_client_token_if_present(request)

    conn = get_db_conn(request)
    auth_service = get_admin_auth_service(request)
    client_ip = get_client_ip(request)
    user_agent = request.headers.get("user-agent")

    bearer = _extract_bearer_token(request)
    if bearer is not None:
        session = await auth_service.verify_token(
            bearer,
            expected_type=AdminSessionType.PAT,
            touch=True,
            last_ip=client_ip,
            user_agent=user_agent,
        )
        return AdminPrincipal(mode="pat", session=session, client_ip=client_ip)

    api_key = request.headers.get("x-api-key")
    if api_key is not None:
        session = await auth_service.verify_token(
            api_key.strip(),
            expected_type=AdminSessionType.PAT,
            touch=True,
            last_ip=client_ip,
            user_agent=user_agent,
        )
        return AdminPrincipal(mode="pat", session=session, client_ip=client_ip)

    cookie_val = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)
    if cookie_val is not None:
        session = await auth_service.verify_token(
            cookie_val.strip(),
            expected_type=AdminSessionType.COOKIE,
            touch=True,
            last_ip=client_ip,
            user_agent=user_agent,
        )
        return AdminPrincipal(mode="cookie", session=session, client_ip=client_ip)

    admin_auth = await auth_service.get_admin_auth()
    if admin_auth.password_hash is not None:
        raise ApiError(401, "UNAUTHENTICATED", "Admin authentication required")

    settings = await AppSettingsRepository(conn).get()
    bind_host = getattr(request.app.state, "bind_host", "127.0.0.1")
    if (
        not settings.lan_mode_enabled
        and is_loopback_host(bind_host)
        and client_ip is not None
        and is_loopback_host(client_ip)
    ):
        return AdminPrincipal(mode="loopback_unlocked", session=None, client_ip=client_ip)

    raise LanPasswordRequiredError(
        "Admin password is required when LAN mode is enabled or peer is non-loopback"
    )


AdminAuthDep = Annotated[AdminPrincipal, Depends(require_admin_auth)]


__all__ = [
    "AdminAuthDep",
    "AdminPrincipal",
    "SecurityPolicyRef",
    "get_admin_auth_service",
    "get_client_ip",
    "get_db_conn",
    "get_discovery_middleware",
    "get_env_config",
    "get_event_bus",
    "get_policy_engine",
    "get_policy_update_lock",
    "get_pool",
    "get_pool_health_adapter",
    "get_rate_limiter",
    "get_redactor",
    "get_registry",
    "get_security_policy_ref",
    "get_supervisor",
    "get_vault_resolver",
    "reject_client_token_if_present",
    "require_admin_auth",
    "resolve_optional_admin_auth",
]
