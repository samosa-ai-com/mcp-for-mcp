"""Admin Auth & Sessions API router (`/api/v1/auth/*`)."""

from __future__ import annotations

from typing import Literal

import structlog
from fastapi import APIRouter, Query, Request, Response, status

from mcp_for_mcp.api.deps import (
    AdminAuthDep,
    get_admin_auth_service,
    get_client_ip,
    get_db_conn,
    get_rate_limiter,
    reject_client_token_if_present,
    resolve_optional_admin_auth,
)
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.api.schemas import (
    AdminLoginRequest,
    AdminLoginResponse,
    AdminLogoutResponse,
    AdminPasswordClearRequest,
    AdminPasswordClearResponse,
    AdminPasswordSetRequest,
    AdminPasswordSetResponse,
    AdminPasswordVerifyRequest,
    AdminPasswordVerifyResponse,
    AdminPatCreateRequest,
    AdminPatCreateResponse,
    AdminPatListResponse,
    AdminPatRevokeResponse,
    AdminSessionListResponse,
    AdminSessionRevokeResponse,
    AdminSessionSummaryDTO,
    AuthStatusResponse,
)
from mcp_for_mcp.auth.admin import (
    ADMIN_SESSION_COOKIE_NAME,
    InvalidCredentialsError,
    clear_admin_session_cookie,
    set_admin_session_cookie,
)
from mcp_for_mcp.db.repositories import (
    AdminSession,
    AdminSessionRepository,
    AdminSessionType,
    AppSettingsRepository,
    utc_now_iso,
)
from mcp_for_mcp.http.security import (
    LanPasswordRequiredError,
    is_loopback_host,
)

logger = structlog.get_logger("mcp_for_mcp.api.auth")

router = APIRouter(prefix="/auth", tags=["auth"])


def _session_status(session: AdminSession, now_iso: str) -> Literal["active", "expired", "revoked"]:
    if session.revoked_at is not None:
        return "revoked"
    if session.expires_at is not None and session.expires_at <= now_iso:
        return "expired"
    return "active"


def _to_session_dto(
    session: AdminSession,
    *,
    is_current: bool = False,
    now_iso: str | None = None,
) -> AdminSessionSummaryDTO:
    now = now_iso or utc_now_iso()
    return AdminSessionSummaryDTO(
        id=session.id,
        session_type=session.session_type,
        label=session.label,
        token_prefix=session.token_prefix,
        expires_at=session.expires_at,
        revoked_at=session.revoked_at,
        last_used_at=session.last_used_at,
        last_ip=session.last_ip,
        user_agent=session.user_agent,
        created_at=session.created_at,
        status=_session_status(session, now),
        is_current=is_current,
    )


def _raise_rate_limited(retry_after_s: int) -> None:
    raise ApiError(
        429,
        "RATE_LIMITED",
        "Too many authentication failures; please retry later",
        details={"retry_after_s": retry_after_s},
        headers={"Retry-After": str(retry_after_s)},
    )


@router.get(
    "/status",
    operation_id="get_auth_status",
    response_model=AuthStatusResponse,
)
async def get_auth_status(request: Request) -> AuthStatusResponse:
    auth_mode, session, _ = await resolve_optional_admin_auth(request)
    conn = get_db_conn(request)
    settings = await AppSettingsRepository(conn).get()
    admin_auth = await get_admin_auth_service(request).get_admin_auth()
    return AuthStatusResponse(
        setup_completed=settings.setup_completed,
        password_set=admin_auth.password_hash is not None,
        password_updated_at=admin_auth.password_updated_at,
        authenticated=auth_mode != "unauthenticated",
        auth_mode=auth_mode,
        lan_mode_enabled=settings.lan_mode_enabled,
        session=_to_session_dto(session, is_current=True) if session is not None else None,
    )


@router.post(
    "/login",
    operation_id="admin_login",
    response_model=AdminLoginResponse,
)
async def login(
    request: Request,
    response: Response,
    body: AdminLoginRequest,
) -> AdminLoginResponse:
    reject_client_token_if_present(request)
    limiter = get_rate_limiter(request)
    client_ip = get_client_ip(request) or "unknown"

    rl = limiter.check(client_ip)
    if not rl.allowed:
        _raise_rate_limited(rl.retry_after_s)

    auth_service = get_admin_auth_service(request)
    admin_auth = await auth_service.get_admin_auth()
    if admin_auth.password_hash is None:
        raise ApiError(400, "BAD_REQUEST", "Admin password is not configured")

    if not await auth_service.verify_password(body.password):
        fail_rl = limiter.record_failure(client_ip)
        if not fail_rl.allowed:
            _raise_rate_limited(fail_rl.retry_after_s)
        raise InvalidCredentialsError("Invalid admin password")

    limiter.record_success(client_ip)
    conn = get_db_conn(request)
    settings = await AppSettingsRepository(conn).get()

    issued = await auth_service.issue_session_cookie(
        label=body.label.strip() or "browser",
        ttl_hours=settings.admin_session_ttl_hours,
        last_ip=client_ip,
        user_agent=request.headers.get("user-agent"),
    )
    set_admin_session_cookie(
        response,
        issued.token,
        max_age_s=settings.admin_session_ttl_hours * 3600,
        tls_enabled=settings.tls_enabled,
        request_scheme=request.url.scheme,
    )
    return AdminLoginResponse(
        authenticated=True,
        session=_to_session_dto(issued.session, is_current=True),
    )


@router.post(
    "/logout",
    operation_id="admin_logout",
    response_model=AdminLogoutResponse,
)
async def logout(request: Request, response: Response) -> AdminLogoutResponse:
    reject_client_token_if_present(request)
    conn = get_db_conn(request)
    settings = await AppSettingsRepository(conn).get()
    auth_service = get_admin_auth_service(request)

    cookie_val = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)
    if cookie_val:
        await auth_service.revoke_by_token(cookie_val.strip())

    clear_admin_session_cookie(
        response,
        tls_enabled=settings.tls_enabled,
        request_scheme=request.url.scheme,
    )
    return AdminLogoutResponse(ok=True)


@router.post(
    "/password",
    operation_id="set_or_change_admin_password",
    response_model=AdminPasswordSetResponse,
)
async def set_or_change_password(
    request: Request,
    response: Response,
    body: AdminPasswordSetRequest,
    principal: AdminAuthDep,
) -> AdminPasswordSetResponse:
    if not body.new_password.strip():
        raise ApiError(422, "UNPROCESSABLE_ENTITY", "New password must not be blank")

    auth_service = get_admin_auth_service(request)
    admin_auth = await auth_service.get_admin_auth()
    has_existing_password = admin_auth.password_hash is not None
    limiter = get_rate_limiter(request)
    client_ip = get_client_ip(request) or "unknown"

    if has_existing_password:
        rl = limiter.check(client_ip)
        if not rl.allowed:
            _raise_rate_limited(rl.retry_after_s)

    try:
        updated_auth = await auth_service.change_password(
            body.current_password,
            body.new_password,
        )
    except InvalidCredentialsError:
        if has_existing_password:
            fail_rl = limiter.record_failure(client_ip)
            if not fail_rl.allowed:
                _raise_rate_limited(fail_rl.retry_after_s)
        raise

    if has_existing_password:
        limiter.record_success(client_ip)

    if body.revoke_other_sessions:
        current_id = principal.session.id if principal.session is not None else None
        active_cookies = await auth_service.list_active_sessions(
            session_type=AdminSessionType.COOKIE
        )
        for sess in active_cookies:
            if sess.id != current_id:
                await auth_service.revoke_session(sess.id)

    issued_dto: AdminSessionSummaryDTO | None = None
    session_issued = False
    if principal.session is None:
        conn = get_db_conn(request)
        settings = await AppSettingsRepository(conn).get()
        issued = await auth_service.issue_session_cookie(
            label="browser",
            ttl_hours=settings.admin_session_ttl_hours,
            last_ip=principal.client_ip,
            user_agent=request.headers.get("user-agent"),
        )
        set_admin_session_cookie(
            response,
            issued.token,
            max_age_s=settings.admin_session_ttl_hours * 3600,
            tls_enabled=settings.tls_enabled,
            request_scheme=request.url.scheme,
        )
        session_issued = True
        issued_dto = _to_session_dto(issued.session, is_current=True)

    return AdminPasswordSetResponse(
        password_set=True,
        password_updated_at=updated_auth.password_updated_at,
        session_issued=session_issued,
        session=issued_dto,
    )


@router.post(
    "/password/verify",
    operation_id="verify_admin_password",
    response_model=AdminPasswordVerifyResponse,
)
async def verify_password(
    request: Request,
    body: AdminPasswordVerifyRequest,
    _principal: AdminAuthDep,
) -> AdminPasswordVerifyResponse:
    limiter = get_rate_limiter(request)
    client_ip = get_client_ip(request) or "unknown"

    rl = limiter.check(client_ip)
    if not rl.allowed:
        _raise_rate_limited(rl.retry_after_s)

    auth_service = get_admin_auth_service(request)
    admin_auth = await auth_service.get_admin_auth()
    if admin_auth.password_hash is None:
        raise ApiError(400, "BAD_REQUEST", "Admin password is not configured")

    if not await auth_service.verify_password(body.password):
        fail_rl = limiter.record_failure(client_ip)
        if not fail_rl.allowed:
            _raise_rate_limited(fail_rl.retry_after_s)
        raise InvalidCredentialsError("Invalid admin password")

    limiter.record_success(client_ip)
    return AdminPasswordVerifyResponse(valid=True)


@router.post(
    "/password/clear",
    operation_id="clear_admin_password",
    response_model=AdminPasswordClearResponse,
)
async def clear_password(
    request: Request,
    body: AdminPasswordClearRequest,
    _principal: AdminAuthDep,
) -> AdminPasswordClearResponse:
    limiter = get_rate_limiter(request)
    client_ip = get_client_ip(request) or "unknown"

    rl = limiter.check(client_ip)
    if not rl.allowed:
        _raise_rate_limited(rl.retry_after_s)

    conn = get_db_conn(request)
    settings = await AppSettingsRepository(conn).get()
    bind_host = getattr(request.app.state, "bind_host", "127.0.0.1")
    if settings.lan_mode_enabled or not is_loopback_host(bind_host):
        raise LanPasswordRequiredError(
            "Cannot clear admin password while LAN mode is enabled or bound to a non-loopback host"
        )

    auth_service = get_admin_auth_service(request)
    if not await auth_service.verify_password(body.current_password):
        fail_rl = limiter.record_failure(client_ip)
        if not fail_rl.allowed:
            _raise_rate_limited(fail_rl.retry_after_s)
        raise InvalidCredentialsError("Current admin password is incorrect")

    limiter.record_success(client_ip)
    await auth_service.clear_password()
    return AdminPasswordClearResponse(password_set=False)


@router.get(
    "/pats",
    operation_id="list_admin_pats",
    response_model=AdminPatListResponse,
)
async def list_pats(
    request: Request,
    principal: AdminAuthDep,
    include_revoked: bool = Query(default=False),
) -> AdminPatListResponse:
    conn = get_db_conn(request)
    now = utc_now_iso()
    current_id = principal.session.id if principal.session is not None else None
    if include_revoked:
        cursor = await conn.execute(
            "SELECT * FROM admin_sessions WHERE session_type = 'pat' ORDER BY created_at DESC"
        )
        rows = await cursor.fetchall()
        await cursor.close()
        sessions = [AdminSession.from_row(r) for r in rows]
    else:
        sessions = await AdminSessionRepository(conn).list_active(
            session_type=AdminSessionType.PAT,
            now_iso=now,
        )
    items = [
        _to_session_dto(s, is_current=(s.id == current_id), now_iso=now)
        for s in sessions
    ]
    return AdminPatListResponse(items=items, total=len(items))


@router.post(
    "/pats",
    operation_id="create_admin_pat",
    response_model=AdminPatCreateResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_pat(
    request: Request,
    body: AdminPatCreateRequest,
    principal: AdminAuthDep,
) -> AdminPatCreateResponse:
    label = body.label.strip()
    if not label:
        raise ApiError(400, "VALIDATION_ERROR", "PAT label must not be empty")

    auth_service = get_admin_auth_service(request)
    issued = await auth_service.issue_pat(
        label=label,
        ttl_hours=body.ttl_hours,
        last_ip=principal.client_ip,
        user_agent=request.headers.get("user-agent"),
    )
    logger.info(
        "admin_pat.created",
        pat_id=issued.session.id,
        token_prefix=issued.session.token_prefix,
        label=issued.session.label,
    )
    return AdminPatCreateResponse(
        pat=_to_session_dto(issued.session, is_current=False),
        token=issued.token,
    )


@router.delete(
    "/pats/{pat_id}",
    operation_id="revoke_admin_pat",
    response_model=AdminPatRevokeResponse,
)
async def revoke_pat(
    request: Request,
    pat_id: str,
    _principal: AdminAuthDep,
) -> AdminPatRevokeResponse:
    conn = get_db_conn(request)
    repo = AdminSessionRepository(conn)
    existing = await repo.get_by_id(pat_id)
    if existing is None or existing.session_type != AdminSessionType.PAT:
        raise ApiError(404, "NOT_FOUND", f"Admin PAT {pat_id!r} not found")

    await repo.revoke(pat_id)
    updated = await repo.get_by_id(pat_id)
    return AdminPatRevokeResponse(
        id=pat_id,
        revoked=True,
        revoked_at=updated.revoked_at if updated is not None else existing.revoked_at,
    )


@router.get(
    "/sessions",
    operation_id="list_admin_sessions",
    response_model=AdminSessionListResponse,
)
async def list_sessions(
    request: Request,
    principal: AdminAuthDep,
) -> AdminSessionListResponse:
    conn = get_db_conn(request)
    now = utc_now_iso()
    current_id = principal.session.id if principal.session is not None else None
    sessions = await AdminSessionRepository(conn).list_active(
        session_type=AdminSessionType.COOKIE,
        now_iso=now,
    )
    items = [
        _to_session_dto(s, is_current=(s.id == current_id), now_iso=now)
        for s in sessions
    ]
    return AdminSessionListResponse(items=items, total=len(items))


@router.delete(
    "/sessions/{session_id}",
    operation_id="revoke_admin_session",
    response_model=AdminSessionRevokeResponse,
)
async def revoke_session(
    request: Request,
    session_id: str,
    _principal: AdminAuthDep,
) -> AdminSessionRevokeResponse:
    conn = get_db_conn(request)
    repo = AdminSessionRepository(conn)
    existing = await repo.get_by_id(session_id)
    if existing is None or existing.session_type != AdminSessionType.COOKIE:
        raise ApiError(404, "NOT_FOUND", f"Admin session {session_id!r} not found")

    await repo.revoke(session_id)
    updated = await repo.get_by_id(session_id)
    return AdminSessionRevokeResponse(
        id=session_id,
        revoked=True,
        revoked_at=updated.revoked_at if updated is not None else existing.revoked_at,
    )
