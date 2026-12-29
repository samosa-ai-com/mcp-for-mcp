"""Client bearer token generation, hashing, CIDR checks, and verification."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
from datetime import UTC, datetime

from mcp_for_mcp.auth.models import (
    IssuedToken,
    Principal,
    TokenAuthStatus,
    TokenVerificationResult,
)
from mcp_for_mcp.db.repositories import (
    Agent,
    AgentRepository,
    ClientToken,
    ClientTokenRepository,
    Machine,
    MachineRepository,
)

CLIENT_TOKEN_PREFIX = "mfm_"
CLIENT_TOKEN_RE = re.compile(r"^mfm_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")
ADMIN_COOKIE_RE = re.compile(r"^mfms_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")
ADMIN_PAT_RE = re.compile(r"^mfm_adm_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$")

_ID8_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
_CLIENT_PREFIX_LEN = 12  # "mfm_" (4) + 8-char id8


def extract_bearer_token(
    authorization: str | None = None,
    x_api_key: str | None = None,
) -> str | None:
    """Extract a caller token from `Authorization: Bearer <token>` or `X-API-Key`."""
    if authorization:
        scheme, _, value = authorization.strip().partition(" ")
        if scheme.lower() == "bearer" and value.strip():
            return value.strip()
    if x_api_key and x_api_key.strip():
        return x_api_key.strip()
    return None


def hash_token(token: str) -> str:
    """Return the lowercase SHA-256 hex digest of a raw token."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def verify_token_hash(token: str, stored_hash: str) -> bool:
    """Verify a raw token against a stored SHA-256 hex digest in constant time."""
    if not token or not stored_hash:
        return False
    computed = hash_token(token)
    return hmac.compare_digest(computed, stored_hash.lower())


def generate_client_token() -> tuple[str, str, str]:
    """Generate `(plaintext_token, token_prefix, sha256_hex_hash)`."""
    id8 = "".join(secrets.choice(_ID8_ALPHABET) for _ in range(8))
    secret_bytes = secrets.token_bytes(32)
    secret43 = base64.urlsafe_b64encode(secret_bytes).decode("ascii").rstrip("=")
    plaintext = f"{CLIENT_TOKEN_PREFIX}{id8}_{secret43}"
    prefix = plaintext[:_CLIENT_PREFIX_LEN]
    return plaintext, prefix, hash_token(plaintext)


def _is_admin_plane_token(token: str) -> bool:
    return bool(ADMIN_COOKIE_RE.match(token) or ADMIN_PAT_RE.match(token))


def parse_allowed_cidrs(allowed_cidrs_json: str | None) -> tuple[str, ...]:
    """Parse `machines.allowed_cidrs_json` into a tuple of CIDR strings."""
    if allowed_cidrs_json is None or not allowed_cidrs_json.strip():
        return ()
    try:
        parsed = json.loads(allowed_cidrs_json)
    except json.JSONDecodeError:
        return ()
    if not isinstance(parsed, list):
        return ()
    return tuple(str(item).strip() for item in parsed if isinstance(item, str) and item.strip())


def _parse_pinned_tools(pinned_tools_json: str | None) -> tuple[str, ...]:
    if not pinned_tools_json or not pinned_tools_json.strip():
        return ()
    try:
        parsed = json.loads(pinned_tools_json)
    except json.JSONDecodeError:
        return ()
    if not isinstance(parsed, list):
        return ()
    return tuple(str(item) for item in parsed if isinstance(item, str) and item)


def is_ip_allowed(client_ip: str | None, allowed_cidrs_json: str | None) -> bool:
    """Check whether `client_ip` matches any CIDR in `allowed_cidrs_json`.

    Returns `True` when `allowed_cidrs_json` is null/empty (no CIDR pin configured).
    Fails closed (`False`) when a CIDR pin is configured and `client_ip` is missing,
    unparseable, or not contained in any configured CIDR, or if the CIDR JSON is invalid.
    """
    if allowed_cidrs_json is None or not allowed_cidrs_json.strip():
        return True
    try:
        raw_list = json.loads(allowed_cidrs_json)
    except json.JSONDecodeError:
        return False
    if not isinstance(raw_list, list):
        return False
    if len(raw_list) == 0:
        return True
    if not client_ip or not client_ip.strip():
        return False
    try:
        addr = ipaddress.ip_address(client_ip.strip())
    except ValueError:
        return False

    ipv4_mapped = addr.ipv4_mapped if isinstance(addr, ipaddress.IPv6Address) else None
    for entry in raw_list:
        if not isinstance(entry, str) or not entry.strip():
            continue
        try:
            network = ipaddress.ip_network(entry.strip(), strict=False)
        except ValueError:
            continue
        if addr in network or (ipv4_mapped is not None and ipv4_mapped in network):
            return True
    return False


def _parse_utc_iso(ts: str) -> datetime:
    normalized = ts[:-1] + "+00:00" if ts.endswith("Z") else ts
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _fail(
    status: TokenAuthStatus,
    http_status: int,
    reason: str,
    *,
    token_prefix: str | None = None,
    machine_id: str | None = None,
    agent_id: str | None = None,
) -> TokenVerificationResult:
    return TokenVerificationResult(
        authenticated=False,
        status=status,
        http_status=http_status,
        reason=reason,
        principal=None,
        token_prefix=token_prefix,
        machine_id=machine_id,
        agent_id=agent_id,
    )


def verify_token_record(
    token: str | None,
    *,
    record: ClientToken | None,
    agent: Agent | None,
    machine: Machine | None,
    client_ip: str | None = None,
    expected_machine_slug: str | None = None,
    expected_agent_slug: str | None = None,
    now: datetime | None = None,
) -> TokenVerificationResult:
    """Verify a token against pre-fetched `ClientToken`, `Agent`, and `Machine` records.

    Enforces the canonical token, principal, CIDR, and expiry check order.
    """
    if token is None or not token.strip():
        return _fail(TokenAuthStatus.MISSING_TOKEN, 401, "missing_token")

    candidate = token.strip()
    if _is_admin_plane_token(candidate):
        return _fail(
            TokenAuthStatus.ADMIN_TOKEN_ON_DATA_PLANE,
            401,
            "admin_token_forbidden_on_data_plane",
        )

    if not CLIENT_TOKEN_RE.match(candidate):
        return _fail(TokenAuthStatus.MALFORMED_TOKEN, 401, "malformed_token")

    prefix = candidate[:_CLIENT_PREFIX_LEN]
    if record is None:
        return _fail(TokenAuthStatus.UNKNOWN_TOKEN, 401, "unknown_token", token_prefix=prefix)

    if not verify_token_hash(candidate, record.token_hash):
        return _fail(TokenAuthStatus.HASH_MISMATCH, 401, "hash_mismatch", token_prefix=prefix)

    if record.revoked_at is not None:
        return _fail(
            TokenAuthStatus.TOKEN_REVOKED,
            401,
            "token_revoked",
            token_prefix=prefix,
            agent_id=record.agent_id,
        )

    current_time = now.astimezone(UTC) if now is not None else datetime.now(UTC)
    if record.expires_at is not None:
        try:
            expires_dt = _parse_utc_iso(record.expires_at)
        except ValueError:
            return _fail(
                TokenAuthStatus.TOKEN_EXPIRED,
                401,
                "invalid_token_expiry",
                token_prefix=prefix,
                agent_id=record.agent_id,
            )
        if expires_dt <= current_time:
            return _fail(
                TokenAuthStatus.TOKEN_EXPIRED,
                401,
                "token_expired",
                token_prefix=prefix,
                agent_id=record.agent_id,
            )

    if agent is None or not agent.enabled:
        return _fail(
            TokenAuthStatus.AGENT_DISABLED,
            403,
            "agent_disabled",
            token_prefix=prefix,
            agent_id=record.agent_id,
        )

    if machine is None or not machine.enabled:
        return _fail(
            TokenAuthStatus.MACHINE_DISABLED,
            403,
            "machine_disabled",
            token_prefix=prefix,
            machine_id=agent.machine_id,
            agent_id=agent.id,
        )

    if not is_ip_allowed(client_ip, machine.allowed_cidrs_json):
        return _fail(
            TokenAuthStatus.CIDR_MISMATCH,
            403,
            "cidr_mismatch",
            token_prefix=prefix,
            machine_id=machine.id,
            agent_id=agent.id,
        )

    if (expected_machine_slug is not None and machine.slug != expected_machine_slug) or (
        expected_agent_slug is not None and agent.slug != expected_agent_slug
    ):
        return _fail(
            TokenAuthStatus.ROUTE_SLUG_MISMATCH,
            403,
            "route_slug_mismatch",
            token_prefix=prefix,
            machine_id=machine.id,
            agent_id=agent.id,
        )

    principal = Principal(
        machine_id=machine.id,
        machine_slug=machine.slug,
        agent_id=agent.id,
        agent_slug=agent.slug,
        token_id=record.id,
        token_prefix=record.token_prefix,
        discovery_mode=agent.discovery_mode,
        pinned_tools=_parse_pinned_tools(agent.pinned_tools_json),
        allowed_cidrs=parse_allowed_cidrs(machine.allowed_cidrs_json),
    )
    return TokenVerificationResult(
        authenticated=True,
        status=TokenAuthStatus.OK,
        http_status=200,
        reason="ok",
        principal=principal,
        token_prefix=record.token_prefix,
        machine_id=machine.id,
        agent_id=agent.id,
    )


async def issue_client_token(
    token_repo: ClientTokenRepository,
    *,
    agent_id: str,
    label: str = "default",
    expires_at: str | None = None,
    token_id: str | None = None,
) -> IssuedToken:
    """Create and persist a hashed client token, returning the plaintext once."""
    plaintext, prefix, token_hash = generate_client_token()
    record = await token_repo.create(
        agent_id=agent_id,
        token_prefix=prefix,
        token_hash=token_hash,
        label=label,
        expires_at=expires_at,
        token_id=token_id,
    )
    return IssuedToken(record=record, plaintext=plaintext)


async def revoke_client_token(token_repo: ClientTokenRepository, token_id: str) -> bool:
    """Revoke a client token by ID."""
    return await token_repo.revoke(token_id)


async def verify_client_token(
    token: str | None,
    *,
    token_repo: ClientTokenRepository,
    agent_repo: AgentRepository,
    machine_repo: MachineRepository,
    client_ip: str | None = None,
    expected_machine_slug: str | None = None,
    expected_agent_slug: str | None = None,
    touch_last_used: bool = False,
    now: datetime | None = None,
) -> TokenVerificationResult:
    """Verify a raw client bearer token against SQLite repositories."""
    if token is None or not token.strip():
        return _fail(TokenAuthStatus.MISSING_TOKEN, 401, "missing_token")

    candidate = token.strip()
    if _is_admin_plane_token(candidate):
        return _fail(
            TokenAuthStatus.ADMIN_TOKEN_ON_DATA_PLANE,
            401,
            "admin_token_forbidden_on_data_plane",
        )

    if not CLIENT_TOKEN_RE.match(candidate):
        return _fail(TokenAuthStatus.MALFORMED_TOKEN, 401, "malformed_token")

    prefix = candidate[:_CLIENT_PREFIX_LEN]
    record = await token_repo.get_by_prefix(prefix)
    agent = await agent_repo.get_by_id(record.agent_id) if record is not None else None
    machine = await machine_repo.get_by_id(agent.machine_id) if agent is not None else None

    result = verify_token_record(
        candidate,
        record=record,
        agent=agent,
        machine=machine,
        client_ip=client_ip,
        expected_machine_slug=expected_machine_slug,
        expected_agent_slug=expected_agent_slug,
        now=now,
    )
    if result.authenticated and touch_last_used and record is not None:
        await token_repo.touch(record.id, last_ip=client_ip)
    return result
