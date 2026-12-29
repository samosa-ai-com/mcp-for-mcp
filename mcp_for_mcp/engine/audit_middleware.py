"""Async redacted audit middleware and retention pruning."""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

import mcp.types as mt
import structlog
from fastmcp.exceptions import AuthorizationError
from fastmcp.server.auth import AccessToken
from fastmcp.server.dependencies import get_access_token, get_http_headers, get_http_request
from fastmcp.server.middleware import CallNext, Middleware, MiddlewareContext
from fastmcp.tools.base import ToolResult

from mcp_for_mcp.db.repositories import AuditActorType, AuditStatus
from mcp_for_mcp.engine.auth_middleware import extract_client_token_from_headers
from mcp_for_mcp.engine.namespace import (
    ToolNameAliasTable,
    parse_namespaced_name,
    parse_namespaced_uri,
)
from mcp_for_mcp.vault.redactor import REDACTED, SecretRedactor, global_redactor

MAX_AUDIT_ARG_CHARS = 4096
DEFAULT_AUDIT_RETENTION_DAYS = 30
DEFAULT_AUDIT_MAX_ROWS = 100_000

_TRUNCATION_SUFFIX = "...[truncated]"

_SENSITIVE_KEY_RE = re.compile(
    r"(secret|token|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key|access[_-]?key|credential|bearer)",
    re.IGNORECASE,
)
_TOKEN_VALUE_RE = re.compile(
    r"(?:Bearer\s+\S+|mfm(?:s|_adm)?_[A-Za-z0-9_-]{8,})",
    re.IGNORECASE,
)

_logger = structlog.get_logger(__name__)


class AuditRepoLike(Protocol):
    """Minimal async interface satisfied by `AuditLogRepository`."""

    async def append(
        self,
        *,
        mcp_method: str,
        status: AuditStatus | str,
        duration_ms: int,
        machine_id: str | None = ...,
        agent_id: str | None = ...,
        actor_type: AuditActorType | str = ...,
        token_prefix: str | None = ...,
        client_ip: str | None = ...,
        server_slug: str | None = ...,
        tool_name: str | None = ...,
        error_code: str | None = ...,
        redacted_args: str | None = ...,
        ts: str | None = ...,
    ) -> Any: ...

    async def prune(self, *, cutoff_ts: str, max_rows: int) -> int: ...


def _scrub_sensitive_patterns(value: Any, *, _seen: set[int] | None = None) -> Any:
    if _seen is None:
        _seen = set()

    if isinstance(value, str):
        return _TOKEN_VALUE_RE.sub(REDACTED, value)
    if isinstance(value, (int, float, bool)) or value is None:
        return value

    obj_id = id(value)
    if obj_id in _seen:
        return "<cycle>"

    if isinstance(value, Mapping):
        _seen.add(obj_id)
        try:
            out: dict[str, Any] = {}
            for k, v in value.items():
                key_str = str(k)
                if _SENSITIVE_KEY_RE.search(key_str):
                    out[key_str] = REDACTED
                else:
                    out[key_str] = _scrub_sensitive_patterns(v, _seen=_seen)
            return out
        finally:
            _seen.discard(obj_id)

    if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        _seen.add(obj_id)
        try:
            return [_scrub_sensitive_patterns(item, _seen=_seen) for item in value]
        finally:
            _seen.discard(obj_id)

    return _TOKEN_VALUE_RE.sub(REDACTED, str(value))


def redact_and_truncate_args(
    args: Any,
    *,
    redactor: SecretRedactor | None = None,
    max_chars: int = MAX_AUDIT_ARG_CHARS,
) -> str | None:
    """Redact secrets/sensitive keys in `args`, serialize to JSON, and cap to `max_chars`."""
    if args is None:
        return None
    if max_chars < 1:
        raise ValueError(f"max_chars must be >= 1, got {max_chars}")

    active_redactor = redactor or global_redactor
    pattern_scrubbed = _scrub_sensitive_patterns(args)
    vault_scrubbed = active_redactor.scrub_value(pattern_scrubbed)
    serialized = json.dumps(
        vault_scrubbed,
        default=str,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    # Run string-level redaction once more on serialized JSON for boundary safety.
    serialized = active_redactor.scrub_str(_TOKEN_VALUE_RE.sub(REDACTED, serialized))

    if len(serialized) <= max_chars:
        return serialized
    if max_chars <= len(_TRUNCATION_SUFFIX):
        return serialized[:max_chars]
    keep = max_chars - len(_TRUNCATION_SUFFIX)
    return f"{serialized[:keep]}{_TRUNCATION_SUFFIX}"


def _current_client_ip() -> str | None:
    try:
        request = get_http_request()
    except RuntimeError:
        return None
    client = getattr(request, "client", None)
    if client is None:
        return None
    host = getattr(client, "host", None)
    return str(host) if host else None


def _classify_error_code(exc: BaseException) -> str:
    if isinstance(exc, AuthorizationError):
        return "ACCESS_DENIED"
    if isinstance(exc, TimeoutError):
        return "UPSTREAM_TIMEOUT"
    name = type(exc).__name__
    msg = str(exc)
    if "Authorization failed" in msg or "ACCESS_DENIED" in msg:
        return "ACCESS_DENIED"
    if "UPSTREAM_TIMEOUT" in msg:
        return "UPSTREAM_TIMEOUT"
    if "UPSTREAM_SESSION_EXPIRED" in msg:
        return "UPSTREAM_SESSION_EXPIRED"
    if "UPSTREAM_UNAVAILABLE" in msg:
        return "UPSTREAM_UNAVAILABLE"
    return name


def _is_denied_exception(exc: BaseException) -> bool:
    if isinstance(exc, AuthorizationError):
        return True
    msg = str(exc)
    return "Authorization failed" in msg or "ACCESS_DENIED" in msg


class AuditMiddleware(Middleware):
    """FastMCP middleware recording redacted audit rows into `AuditLogRepository`.

    Must be registered **before** ``GatewayAuthMiddleware`` in ``FastMCP(middleware=[...])``
    so that authorization denials (``AuthorizationError``) raised by ``GatewayAuthMiddleware``
    are captured and persisted as ``status="denied"`` audit entries.
    Write failures are logged (redacted) and never interrupt the MCP response.
    """

    def __init__(
        self,
        audit_repo: AuditRepoLike | None,
        *,
        policy_engine: Any = None,
        alias_table: ToolNameAliasTable | None = None,
        redactor: SecretRedactor | None = None,
        max_arg_chars: int = MAX_AUDIT_ARG_CHARS,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._audit_repo = audit_repo
        self._policy_engine = policy_engine
        self._alias_table = alias_table
        self._redactor = redactor or global_redactor
        self._max_arg_chars = max_arg_chars
        self._clock: Callable[[], float] = time.monotonic if clock is None else clock

    def set_audit_repo(self, audit_repo: AuditRepoLike | None) -> None:
        """Attach or replace the `AuditLogRepository` (e.g., after DB init in lifespan)."""
        self._audit_repo = audit_repo

    def _resolve_principal(self) -> Any | None:
        token: AccessToken | None = get_access_token()
        if token is not None:
            principal = token.claims.get("principal")
            if principal is not None:
                return principal

        if self._policy_engine is None:
            return None
        headers = get_http_headers(include_all=True)
        if not headers:
            return None
        raw_token = extract_client_token_from_headers(headers)
        if not raw_token:
            return None
        result = self._policy_engine.authenticate_token(
            raw_token,
            client_ip=_current_client_ip(),
        )
        if not getattr(result, "authenticated", False):
            return None
        return getattr(result, "principal", None)

    async def _record_safely(
        self,
        *,
        mcp_method: str,
        status: AuditStatus,
        duration_ms: int,
        principal: Any | None,
        server_slug: str | None,
        tool_name: str | None,
        error_code: str | None,
        raw_args: Any,
    ) -> None:
        if self._audit_repo is None:
            return
        try:
            redacted_args = redact_and_truncate_args(
                raw_args,
                redactor=self._redactor,
                max_chars=self._max_arg_chars,
            )
            machine_id = getattr(principal, "machine_id", None)
            agent_id = getattr(principal, "agent_id", None)
            token_prefix = getattr(principal, "token_prefix", None)
            await self._audit_repo.append(
                mcp_method=mcp_method,
                status=status,
                duration_ms=max(0, duration_ms),
                machine_id=machine_id,
                agent_id=agent_id,
                actor_type=AuditActorType.AGENT,
                token_prefix=token_prefix,
                client_ip=_current_client_ip(),
                server_slug=server_slug,
                tool_name=tool_name,
                error_code=error_code,
                redacted_args=redacted_args,
            )
        except Exception as exc:
            _logger.warning(
                "audit_write_failed",
                mcp_method=mcp_method,
                error=self._redactor.scrub_str(str(exc)),
            )

    async def on_call_tool(
        self,
        context: MiddlewareContext[mt.CallToolRequestParams],
        call_next: CallNext[mt.CallToolRequestParams, ToolResult],
    ) -> ToolResult:
        started = self._clock()
        principal = self._resolve_principal()
        parsed = parse_namespaced_name(
            context.message.name, alias_table=self._alias_table
        )
        server_slug = parsed[0] if parsed is not None else None
        tool_name = parsed[1] if parsed is not None else context.message.name
        raw_args = dict(context.message.arguments or {})

        status = AuditStatus.OK
        error_code: str | None = None
        try:
            result = await call_next(context)
            if getattr(result, "isError", False) or getattr(result, "is_error", False):
                status = AuditStatus.ERROR
                error_code = "UPSTREAM_TOOL_ERROR"
            return result
        except BaseException as exc:
            if _is_denied_exception(exc):
                status = AuditStatus.DENIED
                error_code = "ACCESS_DENIED"
            else:
                status = AuditStatus.ERROR
                error_code = _classify_error_code(exc)
            raise
        finally:
            duration_ms = int((self._clock() - started) * 1000)
            await self._record_safely(
                mcp_method="tools/call",
                status=status,
                duration_ms=duration_ms,
                principal=principal,
                server_slug=server_slug,
                tool_name=tool_name,
                error_code=error_code,
                raw_args=raw_args,
            )

    async def on_read_resource(
        self,
        context: MiddlewareContext[mt.ReadResourceRequestParams],
        call_next: CallNext[mt.ReadResourceRequestParams, Any],
    ) -> Any:
        started = self._clock()
        principal = self._resolve_principal()
        uri_str = str(context.message.uri)
        parsed = parse_namespaced_uri(uri_str)
        server_slug = parsed[0] if parsed is not None else None
        target_uri = parsed[1] if parsed is not None else uri_str

        status = AuditStatus.OK
        error_code: str | None = None
        try:
            return await call_next(context)
        except BaseException as exc:
            if _is_denied_exception(exc):
                status = AuditStatus.DENIED
                error_code = "ACCESS_DENIED"
            else:
                status = AuditStatus.ERROR
                error_code = _classify_error_code(exc)
            raise
        finally:
            duration_ms = int((self._clock() - started) * 1000)
            await self._record_safely(
                mcp_method="resources/read",
                status=status,
                duration_ms=duration_ms,
                principal=principal,
                server_slug=server_slug,
                tool_name=target_uri,
                error_code=error_code,
                raw_args={"uri": uri_str},
            )

    async def on_get_prompt(
        self,
        context: MiddlewareContext[mt.GetPromptRequestParams],
        call_next: CallNext[mt.GetPromptRequestParams, Any],
    ) -> Any:
        started = self._clock()
        principal = self._resolve_principal()
        parsed = parse_namespaced_name(context.message.name)
        server_slug = parsed[0] if parsed is not None else None
        prompt_name = parsed[1] if parsed is not None else context.message.name
        raw_args = dict(context.message.arguments or {})

        status = AuditStatus.OK
        error_code: str | None = None
        try:
            return await call_next(context)
        except BaseException as exc:
            if _is_denied_exception(exc):
                status = AuditStatus.DENIED
                error_code = "ACCESS_DENIED"
            else:
                status = AuditStatus.ERROR
                error_code = _classify_error_code(exc)
            raise
        finally:
            duration_ms = int((self._clock() - started) * 1000)
            await self._record_safely(
                mcp_method="prompts/get",
                status=status,
                duration_ms=duration_ms,
                principal=principal,
                server_slug=server_slug,
                tool_name=prompt_name,
                error_code=error_code,
                raw_args=raw_args,
            )


async def prune_audit_logs(
    audit_repo: AuditRepoLike,
    *,
    retention_days: int = DEFAULT_AUDIT_RETENTION_DAYS,
    max_rows: int = DEFAULT_AUDIT_MAX_ROWS,
    now: datetime | None = None,
) -> int:
    """Prune `audit_logs` rows older than `retention_days` or exceeding `max_rows`."""
    if retention_days < 0:
        raise ValueError(f"retention_days must be >= 0, got {retention_days}")
    if max_rows < 0:
        raise ValueError(f"max_rows must be >= 0, got {max_rows}")

    current = now if now is not None else datetime.now(UTC)
    if current.tzinfo is None:
        current = current.replace(tzinfo=UTC)
    cutoff = current.astimezone(UTC) - timedelta(days=retention_days)
    cutoff_ts = cutoff.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return await audit_repo.prune(cutoff_ts=cutoff_ts, max_rows=max_rows)


__all__ = [
    "DEFAULT_AUDIT_MAX_ROWS",
    "DEFAULT_AUDIT_RETENTION_DAYS",
    "MAX_AUDIT_ARG_CHARS",
    "AuditMiddleware",
    "AuditRepoLike",
    "prune_audit_logs",
    "redact_and_truncate_args",
]
