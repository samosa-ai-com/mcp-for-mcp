"""Admin authentication: Argon2id passwords, hashed sessions/PATs, and cookie helpers.

Standalone module backed by `mcp_for_mcp.db.repositories` and `argon2-cffi`.
Intentionally does not import from sibling `mcp_for_mcp.auth` modules.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import string
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from mcp_for_mcp.db.repositories import (
    AdminAuth,
    AdminAuthRepository,
    AdminSession,
    AdminSessionRepository,
    AdminSessionType,
    utc_now_iso,
)

# ---------------------------------------------------------------------------
# Constants & Token Formats
# ---------------------------------------------------------------------------

ADMIN_SESSION_COOKIE_NAME = "mfm_session"
DEFAULT_SESSION_TTL_HOURS = 168

_ID8_ALPHABET = string.ascii_lowercase + string.digits
_TOKEN_ENTROPY_BYTES = 32  # 256 bits -> 43-char unpadded base64url

CLIENT_TOKEN_RE = re.compile(r"^mfm_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")
ADMIN_COOKIE_TOKEN_RE = re.compile(r"^mfms_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")
ADMIN_PAT_TOKEN_RE = re.compile(r"^mfm_adm_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")

# Argon2id defaults: memory_cost >= 65536, time_cost >= 3, parallelism >= 4
_ARGON2_HASHER = PasswordHasher(
    time_cost=3,
    memory_cost=65536,
    parallelism=4,
    hash_len=32,
    salt_len=16,
)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class AdminAuthError(Exception):
    """Base error for admin authentication failures."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "UNAUTHENTICATED",
        status_code: int = 401,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class InvalidCredentialsError(AdminAuthError):
    """Raised when an admin password or token is invalid."""

    def __init__(self, message: str = "Invalid admin credentials") -> None:
        super().__init__(message, code="INVALID_CREDENTIALS", status_code=401)


class SessionExpiredError(AdminAuthError):
    """Raised when an admin session or PAT is expired or revoked."""

    def __init__(self, message: str = "Admin session expired or revoked") -> None:
        super().__init__(message, code="SESSION_EXPIRED", status_code=401)


class ClientTokenForbiddenError(AdminAuthError):
    """Raised when a client data-plane token (`mfm_*`) is sent to the admin control plane."""

    def __init__(
        self,
        message: str = "Client bearer tokens cannot access the admin control plane",
    ) -> None:
        super().__init__(
            message,
            code="CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API",
            status_code=403,
        )


# ---------------------------------------------------------------------------
# Password Hashing & Verification (Argon2id)
# ---------------------------------------------------------------------------


def hash_admin_password(password: str) -> str:
    """Hash an admin password using Argon2id."""
    if not isinstance(password, str) or not password.strip():
        raise ValueError("Admin password must be a non-empty string")
    return _ARGON2_HASHER.hash(password)


def verify_admin_password(password: str, password_hash: str | None) -> bool:
    """Verify an admin password against a stored Argon2id PHC hash."""
    if not password or not password_hash:
        return False
    try:
        return _ARGON2_HASHER.verify(password_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def password_needs_rehash(password_hash: str) -> bool:
    """Return True if an existing Argon2id hash should be upgraded to current parameters."""
    try:
        return _ARGON2_HASHER.check_needs_rehash(password_hash)
    except InvalidHashError:
        return True


# ---------------------------------------------------------------------------
# Token Generation, Hashing & Parsing
# ---------------------------------------------------------------------------


def _generate_id8() -> str:
    return "".join(secrets.choice(_ID8_ALPHABET) for _ in range(8))


def _generate_secret43() -> str:
    raw = base64.urlsafe_b64encode(secrets.token_bytes(_TOKEN_ENTROPY_BYTES)).decode("ascii")
    return raw.rstrip("=")


def generate_admin_session_token() -> tuple[str, str, str]:
    """Generate a new browser cookie session token (`mfms_<8>_<43>`).

    Returns:
        `(plaintext_token, token_prefix, sha256_hex)`
    """
    id8 = _generate_id8()
    secret43 = _generate_secret43()
    token = f"mfms_{id8}_{secret43}"
    return token, token[:13], hash_admin_token(token)


def generate_admin_pat_token() -> tuple[str, str, str]:
    """Generate a new Admin CLI PAT (`mfm_adm_<8>_<43>`).

    Returns:
        `(plaintext_token, token_prefix, sha256_hex)`
    """
    id8 = _generate_id8()
    secret43 = _generate_secret43()
    token = f"mfm_adm_{id8}_{secret43}"
    return token, token[:16], hash_admin_token(token)


def hash_admin_token(token: str) -> str:
    """Return lowercase SHA-256 hex digest of an admin token."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def is_client_token(token: str) -> bool:
    """Return True if `token` matches the data-plane client token format (`mfm_<8>_<43>`)."""
    return bool(CLIENT_TOKEN_RE.match(token))


def parse_admin_token(token: str) -> tuple[AdminSessionType, str] | None:
    """Validate admin token syntax and return `(session_type, token_prefix)` or `None`."""
    if ADMIN_COOKIE_TOKEN_RE.match(token):
        return AdminSessionType.COOKIE, token[:13]
    if ADMIN_PAT_TOKEN_RE.match(token):
        return AdminSessionType.PAT, token[:16]
    return None


def _future_utc_iso(hours: int) -> str:
    dt = datetime.now(UTC) + timedelta(hours=hours)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _is_expired(expires_at: str | None, now_iso: str) -> bool:
    if expires_at is None:
        return False
    return expires_at <= now_iso


# ---------------------------------------------------------------------------
# Cookie Helpers
# ---------------------------------------------------------------------------


class CookieResponseProtocol(Protocol):
    """Minimal structural protocol matching FastAPI/Starlette `Response` cookie methods."""

    def set_cookie(
        self,
        key: str,
        value: str = ...,
        max_age: int | None = ...,
        expires: Any = ...,
        path: str | None = ...,
        domain: str | None = ...,
        secure: bool = ...,
        httponly: bool = ...,
        samesite: Any = ...,
    ) -> None: ...

    def delete_cookie(
        self,
        key: str,
        path: str = ...,
        domain: str | None = ...,
        secure: bool = ...,
        httponly: bool = ...,
        samesite: Any = ...,
    ) -> None: ...


def should_use_secure_cookie(*, tls_enabled: bool = False, request_scheme: str = "http") -> bool:
    """Return True when cookies must set the `Secure` attribute."""
    return tls_enabled or request_scheme.lower() == "https"


def build_admin_session_cookie_kwargs(
    *,
    token: str,
    max_age_s: int | None = None,
    tls_enabled: bool = False,
    request_scheme: str = "http",
) -> dict[str, Any]:
    """Build keyword arguments for `Response.set_cookie`."""
    kwargs: dict[str, Any] = {
        "key": ADMIN_SESSION_COOKIE_NAME,
        "value": token,
        "path": "/",
        "httponly": True,
        "samesite": "strict",
        "secure": should_use_secure_cookie(
            tls_enabled=tls_enabled,
            request_scheme=request_scheme,
        ),
    }
    if max_age_s is not None:
        kwargs["max_age"] = max_age_s
    return kwargs


def set_admin_session_cookie(
    response: CookieResponseProtocol,
    token: str,
    *,
    max_age_s: int | None = None,
    tls_enabled: bool = False,
    request_scheme: str = "http",
) -> None:
    """Attach the `HttpOnly`, `SameSite=Strict` admin session cookie to a response."""
    kwargs = build_admin_session_cookie_kwargs(
        token=token,
        max_age_s=max_age_s,
        tls_enabled=tls_enabled,
        request_scheme=request_scheme,
    )
    response.set_cookie(**kwargs)


def clear_admin_session_cookie(
    response: CookieResponseProtocol,
    *,
    tls_enabled: bool = False,
    request_scheme: str = "http",
) -> None:
    """Clear the admin session cookie with matching security flags."""
    response.delete_cookie(
        key=ADMIN_SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="strict",
        secure=should_use_secure_cookie(
            tls_enabled=tls_enabled,
            request_scheme=request_scheme,
        ),
    )


# ---------------------------------------------------------------------------
# Repository-Backed Admin Auth Service
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class IssuedAdminToken:
    """Result of issuing an admin cookie session or PAT (plaintext returned once)."""

    session: AdminSession
    token: str = field(repr=False)

    def __repr__(self) -> str:
        return (
            f"IssuedAdminToken(id={self.session.id!r}, "
            f"session_type={self.session.session_type!r}, "
            f"token_prefix={self.session.token_prefix!r}, "
            f"token='***REDACTED***')"
        )


class AdminAuthService:
    """Manages the `admin_auth` singleton and hashed `admin_sessions`."""

    def __init__(
        self,
        auth_repo: AdminAuthRepository,
        session_repo: AdminSessionRepository,
    ) -> None:
        self._auth_repo = auth_repo
        self._session_repo = session_repo

    async def get_admin_auth(self) -> AdminAuth:
        return await self._auth_repo.get()

    async def has_password(self) -> bool:
        record = await self._auth_repo.get()
        return record.password_hash is not None

    async def set_password(self, password: str) -> AdminAuth:
        hashed = hash_admin_password(password)
        return await self._auth_repo.set_password_hash(hashed)

    async def clear_password(self) -> AdminAuth:
        return await self._auth_repo.set_password_hash(None)

    async def verify_password(self, password: str) -> bool:
        record = await self._auth_repo.get()
        if not verify_admin_password(password, record.password_hash):
            return False
        if record.password_hash is not None and password_needs_rehash(record.password_hash):
            await self._auth_repo.set_password_hash(hash_admin_password(password))
        return True

    async def change_password(self, current_password: str | None, new_password: str) -> AdminAuth:
        record = await self._auth_repo.get()
        if record.password_hash is not None and (
            not current_password
            or not verify_admin_password(current_password, record.password_hash)
        ):
            raise InvalidCredentialsError("Current admin password is incorrect")
        return await self.set_password(new_password)

    async def issue_session_cookie(
        self,
        *,
        label: str = "browser",
        ttl_hours: int = DEFAULT_SESSION_TTL_HOURS,
        last_ip: str | None = None,
        user_agent: str | None = None,
    ) -> IssuedAdminToken:
        if ttl_hours < 1:
            raise ValueError("ttl_hours must be >= 1")
        token, prefix, token_hash = generate_admin_session_token()
        expires_at = _future_utc_iso(ttl_hours)
        session = await self._session_repo.create(
            session_type=AdminSessionType.COOKIE,
            label=label,
            token_prefix=prefix,
            token_hash=token_hash,
            expires_at=expires_at,
            last_ip=last_ip,
            user_agent=user_agent,
        )
        return IssuedAdminToken(session=session, token=token)

    async def issue_pat(
        self,
        *,
        label: str,
        ttl_hours: int | None = None,
        last_ip: str | None = None,
        user_agent: str | None = None,
    ) -> IssuedAdminToken:
        if not label.strip():
            raise ValueError("PAT label must not be empty")
        if ttl_hours is not None and ttl_hours < 1:
            raise ValueError("ttl_hours must be >= 1 when provided")
        token, prefix, token_hash = generate_admin_pat_token()
        expires_at = _future_utc_iso(ttl_hours) if ttl_hours is not None else None
        session = await self._session_repo.create(
            session_type=AdminSessionType.PAT,
            label=label,
            token_prefix=prefix,
            token_hash=token_hash,
            expires_at=expires_at,
            last_ip=last_ip,
            user_agent=user_agent,
        )
        return IssuedAdminToken(session=session, token=token)

    async def verify_token(
        self,
        token: str,
        *,
        expected_type: AdminSessionType | None = None,
        touch: bool = True,
        last_ip: str | None = None,
        user_agent: str | None = None,
        now_iso: str | None = None,
    ) -> AdminSession:
        """Verify an admin cookie or PAT in constant time and enforce revocation/expiry."""
        if is_client_token(token):
            raise ClientTokenForbiddenError()

        parsed = parse_admin_token(token)
        if parsed is None:
            raise InvalidCredentialsError("Malformed or unrecognized admin token")

        session_type, prefix = parsed
        if expected_type is not None and session_type != expected_type:
            raise InvalidCredentialsError("Admin token type does not match endpoint expectation")

        session = await self._session_repo.get_by_prefix(prefix)
        if session is None or session.session_type != session_type:
            raise InvalidCredentialsError("Unknown admin token")

        if not hmac.compare_digest(hash_admin_token(token), session.token_hash):
            raise InvalidCredentialsError("Invalid admin token")

        if session.revoked_at is not None:
            raise SessionExpiredError("Admin session has been revoked")

        current_ts = now_iso or utc_now_iso()
        if _is_expired(session.expires_at, current_ts):
            raise SessionExpiredError("Admin session has expired")

        if touch:
            await self._session_repo.touch(session.id, last_ip=last_ip, user_agent=user_agent)
            refreshed = await self._session_repo.get_by_id(session.id)
            if refreshed is not None:
                return refreshed

        return session

    async def revoke_session(self, session_id: str) -> bool:
        return await self._session_repo.revoke(session_id)

    async def revoke_by_token(self, token: str) -> bool:
        parsed = parse_admin_token(token)
        if parsed is None:
            return False
        session_type, prefix = parsed
        session = await self._session_repo.get_by_prefix(prefix)
        if session is None or session.session_type != session_type:
            return False
        if not hmac.compare_digest(hash_admin_token(token), session.token_hash):
            return False
        return await self._session_repo.revoke(session.id)

    async def list_active_sessions(
        self,
        *,
        session_type: AdminSessionType | None = None,
        now_iso: str | None = None,
    ) -> list[AdminSession]:
        return await self._session_repo.list_active(session_type=session_type, now_iso=now_iso)


__all__ = [
    "ADMIN_COOKIE_TOKEN_RE",
    "ADMIN_PAT_TOKEN_RE",
    "ADMIN_SESSION_COOKIE_NAME",
    "CLIENT_TOKEN_RE",
    "DEFAULT_SESSION_TTL_HOURS",
    "AdminAuthError",
    "AdminAuthService",
    "ClientTokenForbiddenError",
    "CookieResponseProtocol",
    "InvalidCredentialsError",
    "IssuedAdminToken",
    "SessionExpiredError",
    "build_admin_session_cookie_kwargs",
    "clear_admin_session_cookie",
    "generate_admin_pat_token",
    "generate_admin_session_token",
    "hash_admin_password",
    "hash_admin_token",
    "is_client_token",
    "parse_admin_token",
    "password_needs_rehash",
    "set_admin_session_cookie",
    "should_use_secure_cookie",
    "verify_admin_password",
]
