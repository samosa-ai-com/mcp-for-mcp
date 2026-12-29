"""Authentication and policy data models for MCP for MCP."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum

from mcp_for_mcp.db.repositories import CapabilityType, ClientToken, DiscoveryMode


class TokenAuthStatus(StrEnum):
    """Deterministic outcomes for client bearer token verification."""

    OK = "ok"
    MISSING_TOKEN = "missing_token"
    MALFORMED_TOKEN = "malformed_token"
    ADMIN_TOKEN_ON_DATA_PLANE = "admin_token_on_data_plane"
    UNKNOWN_TOKEN = "unknown_token"
    HASH_MISMATCH = "hash_mismatch"
    TOKEN_REVOKED = "token_revoked"
    TOKEN_EXPIRED = "token_expired"
    MACHINE_DISABLED = "machine_disabled"
    AGENT_DISABLED = "agent_disabled"
    CIDR_MISMATCH = "cidr_mismatch"
    ROUTE_SLUG_MISMATCH = "route_slug_mismatch"


@dataclass(frozen=True, slots=True)
class Principal:
    """Authenticated (machine, agent) identity resolved from a client bearer token."""

    machine_id: str
    machine_slug: str
    agent_id: str
    agent_slug: str
    token_id: str
    token_prefix: str
    discovery_mode: DiscoveryMode = DiscoveryMode.DIRECT
    pinned_tools: tuple[str, ...] = ()
    allowed_cidrs: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class IssuedToken:
    """Newly created client token; `plaintext` is returned once and redacted in repr."""

    record: ClientToken
    plaintext: str = field(repr=False)

    def __repr__(self) -> str:
        return (
            f"IssuedToken(id={self.record.id!r}, "
            f"token_prefix={self.record.token_prefix!r}, "
            f"plaintext='***REDACTED***')"
        )


@dataclass(frozen=True, slots=True)
class TokenVerificationResult:
    """Result of verifying a client bearer token against lifecycle, entity, and CIDR checks."""

    authenticated: bool
    status: TokenAuthStatus
    http_status: int
    reason: str
    principal: Principal | None = None
    token_prefix: str | None = None
    machine_id: str | None = None
    agent_id: str | None = None


@dataclass(frozen=True, slots=True)
class PolicyDecision:
    """Deterministic allow/deny decision with audit/UI reason metadata."""

    allowed: bool
    reason: str
    server_id: str
    capability_type: CapabilityType
    target_name: str
    machine_allowed: bool
    agent_allowed: bool
    matched_via_template: str | None = None
    snapshot_version: int = 0
