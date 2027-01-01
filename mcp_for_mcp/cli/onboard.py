"""CLI command ``mcp-for-mcp onboard`` (and ``mfm onboard``).

Configures coding-agent CLIs to connect to an MCP for MCP gateway, optionally
provisioning a machine, per-client agents, client bearer tokens, and wildcard
allow rules via the admin API, and verifying connectivity via MCP Streamable HTTP.

Exit codes:
    0: Success (including ``--list-clients`` and ``--dry-run``).
    1: Provisioning, authentication, config merge/write, or verification failure.
    2: Invalid CLI arguments or usage error.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import socket
import sys
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, TextIO
from urllib.parse import urlsplit

import httpx
from fastmcp import Client
from fastmcp.client.transports import StreamableHttpTransport

from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.onboard_clients import (
    ALL_CLIENT_IDS,
    CLIENT_SPECS_BY_ID,
    MASKED_TOKEN_PLACEHOLDER,
    ClientRoots,
    ConfigMergeError,
    DetectedClient,
    detect_clients,
    gateway_entry_key,
    read_existing_config,
    read_server_entries,
    render_merged_config,
    validate_existing_config,
    write_client_config,
)

DEFAULT_ONBOARD_BASE_URL = "http://127.0.0.1:8765"
DEFAULT_SERVER_NAME = "mcp-for-mcp"
DEFAULT_HTTP_TIMEOUT_S = 20.0
DEFAULT_VERIFY_TIMEOUT_S = 15.0

_SERVER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
_NON_SLUG_CHARS_RE = re.compile(r"[^a-z0-9-]+")
_MULTI_HYPHEN_RE = re.compile(r"-{2,}")
_MFM_TOKEN_PATTERN_RE = re.compile(r"mfm(?:s|_adm)?_[a-z0-9]{8}_[A-Za-z0-9_-]{43}")
_REDACTED = "***REDACTED***"

OnboardMode = Literal["connect", "provision", "list_clients"]
VerificationStatus = Literal["ok", "error", "skipped"]


class OnboardUsageError(ValueError):
    """Invalid CLI flags or arguments (maps to exit code 2)."""


class OnboardApiError(RuntimeError):
    """Admin API request failure (maps to exit code 1)."""

    def __init__(self, status_code: int, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def scrub_secrets(text: str, secrets: Iterable[str | None] = ()) -> str:
    """Scrub exact secret values and known `mfm_*` token shapes from diagnostic text."""
    cleaned = text
    for secret in secrets:
        if secret:
            cleaned = cleaned.replace(secret, _REDACTED)
    return _MFM_TOKEN_PATTERN_RE.sub(_REDACTED, cleaned)


def resolve_base_url(
    cli_url: str | None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Resolve and validate the gateway base URL from ``--url`` or ``MFM_GATEWAY_URL``."""
    environ = os.environ if env is None else env
    raw = cli_url if cli_url is not None else environ.get("MFM_GATEWAY_URL")
    cleaned = (raw.strip() if raw is not None else "") or DEFAULT_ONBOARD_BASE_URL
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise OnboardUsageError(
            f"Invalid --url {cleaned!r}: must start with http:// or https://"
        )
    parts = urlsplit(cleaned)
    if not parts.netloc:
        raise OnboardUsageError(f"Invalid --url {cleaned!r}: must include a host")
    if parts.query or parts.fragment:
        raise OnboardUsageError(
            f"Invalid --url {cleaned!r}: must not contain query parameters or fragments"
        )
    base = cleaned.rstrip("/")
    path_stripped = parts.path.rstrip("/")
    if path_stripped == "/mcp" or path_stripped.endswith("/mcp"):
        base = base[:-4].rstrip("/")
    return base


def _resolve_env_value(
    cli_value: str | None,
    env_var: str,
    env: Mapping[str, str] | None = None,
) -> str | None:
    if cli_value is not None:
        stripped = cli_value.strip()
        if stripped:
            return stripped
    environ = os.environ if env is None else env
    raw = environ.get(env_var, "").strip()
    return raw or None


def sanitize_machine_slug(raw_hostname: str) -> str:
    """Sanitize a hostname into a valid `^[a-z0-9][a-z0-9-]{0,31}$` machine slug."""
    cleaned = _NON_SLUG_CHARS_RE.sub("-", raw_hostname.strip().lower())
    cleaned = _MULTI_HYPHEN_RE.sub("-", cleaned).strip("-")
    truncated = cleaned[:32].rstrip("-")
    if not truncated or not _SLUG_RE.match(truncated):
        return "local-machine"
    return truncated


def _detect_os_hint(platform_name: str | None = None) -> str:
    plat = (platform_name if platform_name is not None else sys.platform).lower()
    if plat == "darwin":
        return "macos"
    if plat.startswith("win"):
        return "windows"
    if plat.startswith("linux"):
        return "linux"
    return "other"


def _resolve_machine_identity(
    cli_slug: str | None,
) -> tuple[str, str, str]:
    """Return ``(machine_slug, display_name, os_hint)``."""
    try:
        hostname = socket.gethostname().strip()
    except OSError:
        hostname = ""
    if cli_slug is not None:
        slug = cli_slug.strip()
        if not _SLUG_RE.match(slug):
            raise OnboardUsageError(
                f"Invalid --machine-slug {cli_slug!r}: "
                "must match ^[a-z0-9][a-z0-9-]{0,31}$"
            )
    else:
        slug = sanitize_machine_slug(hostname)
    display_name = (hostname or slug)[:128]
    return slug, display_name, _detect_os_hint()


def _validate_client_ids(raw_clients: Sequence[str] | None) -> list[str] | None:
    if not raw_clients:
        return None
    deduped: list[str] = []
    seen: set[str] = set()
    unknown: list[str] = []
    for item in raw_clients:
        cid = item.strip().lower()
        if cid not in CLIENT_SPECS_BY_ID:
            unknown.append(item)
            continue
        if cid not in seen:
            seen.add(cid)
            deduped.append(cid)
    if unknown:
        valid = ", ".join(ALL_CLIENT_IDS)
        raise OnboardUsageError(
            f"Unknown --client value(s): {', '.join(unknown)}. Valid IDs: {valid}"
        )
    return deduped


def _format_api_error_message(
    status_code: int,
    raw_body: str,
    *,
    secrets: Iterable[str | None],
) -> tuple[str, str | None]:
    code: str | None = None
    msg = ""
    try:
        parsed = json.loads(raw_body)
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, Mapping):
        err = parsed.get("error")
        if isinstance(err, Mapping):
            raw_code = err.get("code")
            raw_msg = err.get("message")
            code = str(raw_code) if raw_code is not None else None
            msg = str(raw_msg) if raw_msg is not None else ""
    if not msg:
        msg = raw_body.strip()[:300] or f"HTTP {status_code}"
    return scrub_secrets(msg, secrets), code


def _auth_failure_hint(status_code: int, code: str | None, *, has_admin_pat: bool) -> str:
    if code == "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API":
        return (
            "A client bearer token (mfm_*) cannot access the admin API. "
            "Pass an admin PAT via MFM_ADMIN_PAT (or --admin-pat) "
            "(create one in the gateway UI under Settings), "
            "or pass MFM_TOKEN (or --token) for connect-only mode."
        )
    if has_admin_pat:
        return (
            f"Admin API rejected the supplied admin PAT (HTTP {status_code}). "
            "Verify MFM_ADMIN_PAT (or --admin-pat) or create a new admin PAT in Settings."
        )
    return (
        f"Admin API requires authentication (HTTP {status_code}). "
        "Pass an admin PAT via MFM_ADMIN_PAT (or --admin-pat) "
        "(create one in the gateway UI under Settings), "
        "or pass a client token via MFM_TOKEN (or --token) for connect-only mode."
    )


class _AdminApiClient:
    """Thin async httpx client for `/api/v1/*` with strict secret scrubbing."""

    def __init__(
        self,
        *,
        base_url: str,
        admin_pat: str | None,
        timeout_s: float = DEFAULT_HTTP_TIMEOUT_S,
        secrets_to_scrub: list[str],
    ) -> None:
        self._base_url = base_url
        self._admin_pat = admin_pat
        self._secrets = secrets_to_scrub
        headers: dict[str, str] = {"Accept": "application/json"}
        if admin_pat is not None:
            headers["Authorization"] = f"Bearer {admin_pat}"
        self._client = httpx.AsyncClient(
            base_url=base_url,
            headers=headers,
            timeout=httpx.Timeout(timeout_s, connect=min(10.0, timeout_s)),
        )

    async def __aenter__(self) -> _AdminApiClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self._client.aclose()

    async def request_json(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, str] | None = None,
        json_body: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        try:
            resp = await self._client.request(method, path, params=params, json=json_body)
        except httpx.HTTPError as exc:
            detail = scrub_secrets(str(exc), self._secrets)
            raise OnboardApiError(
                0,
                f"Failed to reach gateway admin API at {self._base_url}{path}: {detail}",
            ) from exc

        if 200 <= resp.status_code < 300:
            try:
                data = resp.json()
            except json.JSONDecodeError as exc:
                raise OnboardApiError(
                    resp.status_code,
                    f"Gateway returned invalid JSON for {method} {path}",
                ) from exc
            if not isinstance(data, dict):
                raise OnboardApiError(
                    resp.status_code,
                    f"Gateway returned unexpected JSON type for {method} {path}",
                )
            return data

        msg, code = _format_api_error_message(
            resp.status_code,
            resp.text,
            secrets=self._secrets,
        )
        if resp.status_code in (401, 403):
            hint = _auth_failure_hint(
                resp.status_code,
                code,
                has_admin_pat=(self._admin_pat is not None),
            )
            raise OnboardApiError(resp.status_code, f"{hint} Detail: {msg}", code=code)
        raise OnboardApiError(
            resp.status_code,
            f"Admin API {method} {path} failed (HTTP {resp.status_code}): {msg}",
            code=code,
        )

    async def ensure_machine(
        self,
        *,
        slug: str,
        display_name: str,
        os_hint: str,
    ) -> tuple[dict[str, Any], bool]:
        listing = await self.request_json(
            "GET",
            "/api/v1/machines",
            params={"include_agents": "true"},
        )
        for item in listing.get("items", []):
            if isinstance(item, dict) and item.get("slug") == slug:
                return item, False
        created = await self.request_json(
            "POST",
            "/api/v1/machines",
            json_body={
                "slug": slug,
                "display_name": display_name,
                "os_hint": os_hint,
                "enabled": True,
            },
        )
        return created, True

    async def ensure_agent(
        self,
        *,
        machine: dict[str, Any],
        agent_slug: str,
        display_name: str,
        client_type: str,
    ) -> tuple[dict[str, Any], bool]:
        machine_id = str(machine["id"])
        existing_agents = machine.get("agents")
        if isinstance(existing_agents, list):
            for ag in existing_agents:
                if isinstance(ag, dict) and ag.get("slug") == agent_slug:
                    return ag, False
        else:
            listing = await self.request_json(
                "GET",
                "/api/v1/agents",
                params={"machine_id": machine_id},
            )
            for ag in listing.get("items", []):
                if isinstance(ag, dict) and ag.get("slug") == agent_slug:
                    return ag, False

        created = await self.request_json(
            "POST",
            f"/api/v1/machines/{machine_id}/agents",
            json_body={
                "slug": agent_slug,
                "display_name": display_name,
                "client_type": client_type,
                "enabled": True,
            },
        )
        return created, True

    async def issue_client_token(
        self,
        *,
        agent_id: str,
        label: str,
    ) -> tuple[str, str | None]:
        data = await self.request_json(
            "POST",
            f"/api/v1/agents/{agent_id}/tokens",
            json_body={"label": label[:64]},
        )
        raw_token = data.get("token")
        if not isinstance(raw_token, str) or not raw_token:
            raise OnboardApiError(
                500,
                f"Gateway did not return a client token for agent {agent_id}",
            )
        self._secrets.append(raw_token)
        token_record = data.get("token_record")
        prefix: str | None = None
        if isinstance(token_record, dict):
            raw_prefix = token_record.get("token_prefix")
            if isinstance(raw_prefix, str) and raw_prefix:
                prefix = raw_prefix
        return raw_token, prefix

    async def list_servers(self) -> list[dict[str, Any]]:
        data = await self.request_json("GET", "/api/v1/servers")
        items = data.get("items", [])
        return [item for item in items if isinstance(item, dict)]

    async def ensure_wildcard_allow_rule(
        self,
        *,
        scope_type: Literal["machine", "agent"],
        scope_id: str,
        server_id: str,
    ) -> bool:
        """Create wildcard allow rule only when no rules exist yet for ``(scope, server)``.

        Returns ``True`` if a rule was created, ``False`` if skipped because rules already exist.
        """
        existing = await self.request_json(
            "GET",
            "/api/v1/rules",
            params={
                "scope_type": scope_type,
                "scope_id": scope_id,
                "server_id": server_id,
            },
        )
        if existing.get("items"):
            return False

        await self.request_json(
            "PUT",
            f"/api/v1/rules/{scope_type}/{scope_id}",
            json_body={
                "server_id": server_id,
                "rules": [
                    {
                        "server_id": server_id,
                        "capability_type": "*",
                        "target_pattern": "*",
                        "effect": "allow",
                    }
                ],
            },
        )
        return True


async def verify_mcp_endpoint(
    *,
    endpoint_url: str,
    token: str,
    timeout_s: float = DEFAULT_VERIFY_TIMEOUT_S,
    secrets_to_scrub: Iterable[str | None] = (),
    tool_names: list[str] | None = None,
) -> tuple[bool, int | None, str | None]:
    """Verify MCP `initialize` + `tools/list` using Streamable HTTP transport.

    When ``tool_names`` is given, the names of the visible tools are added to it.
    """
    scrub_list = [token, *secrets_to_scrub]
    transport = StreamableHttpTransport(
        endpoint_url,
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        async with asyncio.timeout(timeout_s):
            async with Client(transport, timeout=timeout_s) as client:
                tools = await client.list_tools()
                if tool_names is not None:
                    tool_names.extend(tool.name for tool in tools)
                return True, len(tools), None
    except TimeoutError:
        return False, None, f"no answer within {timeout_s:.0f} seconds"
    except Exception as exc:
        detail = scrub_secrets(f"{type(exc).__name__}: {exc}", scrub_list)
        return False, None, detail


@dataclass(slots=True)
class ClientResult:
    id: str
    display_name: str
    detected: bool
    detection_reasons: list[str]
    config_path: str
    format: str
    status: str
    changed: bool = False
    backup_path: str | None = None
    agent_id: str | None = None
    agent_slug: str | None = None
    agent_created: bool | None = None
    endpoint_url: str | None = None
    token_issued: bool = False
    token_prefix: str | None = None
    verification_status: VerificationStatus = "skipped"
    verification_tool_count: int | None = None
    tool_names: list[str] = field(default_factory=list)
    verification_error: str | None = None
    config_preview: str | None = None
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "display_name": self.display_name,
            "detected": self.detected,
            "detection_reasons": list(self.detection_reasons),
            "config_path": self.config_path,
            "format": self.format,
            "status": self.status,
            "changed": self.changed,
            "backup_path": self.backup_path,
            "agent_id": self.agent_id,
            "agent_slug": self.agent_slug,
            "agent_created": self.agent_created,
            "endpoint_url": self.endpoint_url,
            "token_issued": self.token_issued,
            "token_prefix": self.token_prefix,
            "verification": {
                "status": self.verification_status,
                "tool_count": self.verification_tool_count,
                "error": self.verification_error,
            },
            "config_preview": self.config_preview,
            "error": self.error,
        }


@dataclass(slots=True)
class RuleActionRecord:
    scope_type: Literal["machine", "agent"]
    scope_id: str
    scope_slug: str
    server_id: str
    server_slug: str
    reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "scope_type": self.scope_type,
            "scope_id": self.scope_id,
            "scope_slug": self.scope_slug,
            "server_id": self.server_id,
            "server_slug": self.server_slug,
        }
        if self.reason is not None:
            payload["reason"] = self.reason
        return payload


@dataclass(slots=True)
class OnboardReport:
    mode: OnboardMode
    dry_run: bool
    gateway_url: str
    server_name: str
    machine: dict[str, Any] | None = None
    clients: list[ClientResult] = field(default_factory=list)
    grant_all: bool = False
    rules_added: list[RuleActionRecord] = field(default_factory=list)
    rules_skipped: list[RuleActionRecord] = field(default_factory=list)
    error: str | None = None
    exit_code: int = EXIT_OK

    def to_dict(self) -> dict[str, Any]:
        detected_ids = [c.id for c in self.clients if c.detected]
        configured = sum(1 for c in self.clients if c.status == "configured")
        skipped = sum(1 for c in self.clients if c.status == "skipped")
        errors = sum(1 for c in self.clients if c.status == "error")
        verified_ok = sum(1 for c in self.clients if c.verification_status == "ok")
        verified_failed = sum(1 for c in self.clients if c.verification_status == "error")
        return {
            "mode": self.mode,
            "dry_run": self.dry_run,
            "gateway_url": self.gateway_url,
            "server_name": self.server_name,
            "machine": self.machine,
            "detected_clients": detected_ids,
            "clients": [c.to_dict() for c in self.clients],
            "rules": {
                "grant_all": self.grant_all,
                "added": [r.to_dict() for r in self.rules_added],
                "skipped": [r.to_dict() for r in self.rules_skipped],
            },
            "summary": {
                "detected": len(detected_ids),
                "configured": configured,
                "skipped": skipped,
                "errors": errors,
                "verified_ok": verified_ok,
                "verified_failed": verified_failed,
                "rules_added": len(self.rules_added),
                "rules_skipped": len(self.rules_skipped),
            },
            "error": self.error,
            "exit_code": self.exit_code,
        }


def _select_target_clients(
    roots: ClientRoots,
    *,
    requested_ids: list[str] | None,
    include_undetected_requested: bool,
) -> list[DetectedClient]:
    if requested_ids is not None:
        all_requested = detect_clients(roots, only_ids=requested_ids)
        if include_undetected_requested:
            return all_requested
        return [c for c in all_requested if c.detected]
    return [c for c in detect_clients(roots) if c.detected]


def _make_base_client_result(client: DetectedClient, *, status: str) -> ClientResult:
    return ClientResult(
        id=client.spec.id,
        display_name=client.spec.display_name,
        detected=client.detected,
        detection_reasons=list(client.detection_reasons),
        config_path=str(client.config_path),
        format=client.spec.config_format,
        status=status,
    )


def _validate_agent_slug(cli_slug: str | None) -> str | None:
    if cli_slug is None:
        return None
    slug = cli_slug.strip()
    if not _SLUG_RE.match(slug):
        raise OnboardUsageError(
            f"Invalid --agent-slug {cli_slug!r}: "
            "must match ^[a-z0-9][a-z0-9-]{0,31}$"
        )
    return slug


def _run_dry_run(
    *,
    mode: OnboardMode,
    base_url: str,
    server_name: str,
    machine_slug: str,
    machine_display_name: str,
    grant_all: bool,
    targets: list[DetectedClient],
    secrets_to_scrub: list[str],
    agent_slug_override: str | None = None,
    explicit_machine_slug: bool = False,
) -> OnboardReport:
    report = OnboardReport(
        mode=mode,
        dry_run=True,
        gateway_url=base_url,
        server_name=server_name,
        grant_all=grant_all,
    )
    if mode == "provision":
        report.machine = {
            "id": None,
            "slug": machine_slug,
            "display_name": machine_display_name,
            "created": None,
        }

    has_error = False
    for client in targets:
        res = _make_base_client_result(client, status="dry_run")
        if mode == "provision":
            effective_agent_slug = agent_slug_override or client.spec.agent_slug
            endpoint_url = f"{base_url}/p/{machine_slug}/{effective_agent_slug}/mcp"
            res.agent_slug = effective_agent_slug
            res.token_issued = False
        elif explicit_machine_slug and agent_slug_override:
            endpoint_url = f"{base_url}/p/{machine_slug}/{agent_slug_override}/mcp"
            res.agent_slug = agent_slug_override
        else:
            endpoint_url = f"{base_url}/mcp"
        res.endpoint_url = endpoint_url
        try:
            existing_text = read_existing_config(client.config_path)
            preview = render_merged_config(
                client,
                existing_text=existing_text,
                server_name=server_name,
                endpoint_url=endpoint_url,
                token=MASKED_TOKEN_PLACEHOLDER,
            )
            res.config_preview = scrub_secrets(preview, secrets_to_scrub)
            res.changed = existing_text is None or preview != existing_text
        except ConfigMergeError as exc:
            res.status = "error"
            res.error = scrub_secrets(str(exc), secrets_to_scrub)
            has_error = True
        report.clients.append(res)

    report.exit_code = EXIT_ERROR if has_error else EXIT_OK
    return report


async def _run_connect_async(
    *,
    base_url: str,
    server_name: str,
    token: str,
    targets: list[DetectedClient],
    secrets_to_scrub: list[str],
    machine_slug: str | None = None,
    agent_slug: str | None = None,
) -> OnboardReport:
    report = OnboardReport(
        mode="connect",
        dry_run=False,
        gateway_url=base_url,
        server_name=server_name,
    )
    endpoint_url = (
        f"{base_url}/p/{machine_slug}/{agent_slug}/mcp"
        if machine_slug and agent_slug
        else f"{base_url}/mcp"
    )
    has_error = False
    configured_results: list[ClientResult] = []

    for client in targets:
        res = _make_base_client_result(client, status="configured")
        res.endpoint_url = endpoint_url
        if machine_slug and agent_slug:
            res.agent_slug = agent_slug
        try:
            merge_res = write_client_config(
                client,
                server_name=server_name,
                endpoint_url=endpoint_url,
                token=token,
            )
            res.changed = merge_res.changed
            res.backup_path = str(merge_res.backup_path) if merge_res.backup_path else None
            configured_results.append(res)
        except (ConfigMergeError, OSError) as exc:
            res.status = "error"
            res.error = scrub_secrets(str(exc), secrets_to_scrub)
            has_error = True
        report.clients.append(res)

    if configured_results:
        ok, tool_count, err = await verify_mcp_endpoint(
            endpoint_url=endpoint_url,
            token=token,
            secrets_to_scrub=secrets_to_scrub,
        )
        for res in configured_results:
            if ok:
                res.verification_status = "ok"
                res.verification_tool_count = tool_count
            else:
                res.verification_status = "error"
                res.verification_error = err
                has_error = True

    report.exit_code = EXIT_ERROR if has_error else EXIT_OK
    return report


async def _find_working_token(
    client: DetectedClient,
    *,
    server_name: str,
    endpoint_url: str,
    secrets_to_scrub: list[str],
) -> str | None:
    """Return the token in the client's config when that entry is current and still works."""
    text = read_existing_config(client.config_path)
    entry = read_server_entries(client).get(gateway_entry_key(client, server_name))
    match = _MFM_TOKEN_PATTERN_RE.search(json.dumps(entry)) if entry is not None else None
    if text is None or match is None:
        return None
    token = match.group(0)
    secrets_to_scrub.append(token)
    expected = render_merged_config(
        client,
        existing_text=text,
        server_name=server_name,
        endpoint_url=endpoint_url,
        token=token,
    )
    if expected != text:
        return None
    ok, _, _ = await verify_mcp_endpoint(
        endpoint_url=endpoint_url,
        token=token,
        secrets_to_scrub=secrets_to_scrub,
    )
    return token if ok else None


async def _run_provision_async(
    *,
    base_url: str,
    server_name: str,
    admin_pat: str | None,
    machine_slug: str,
    machine_display_name: str,
    os_hint: str,
    grant_all: bool,
    targets: list[DetectedClient],
    secrets_to_scrub: list[str],
    grant_new_server_ids: frozenset[str] | None = None,
    reuse_working_tokens: bool = False,
    agent_slug_override: str | None = None,
) -> OnboardReport:
    """Provision machine, agents, tokens and (optionally) rules, then write client configs.

    ``grant_new_server_ids`` is the narrower alternative to ``grant_all`` used by ``setup``:
    a machine or agent created in this run may use every server, while one that already existed
    only gains the listed servers, so access somebody removed is never handed back.
    """
    report = OnboardReport(
        mode="provision",
        dry_run=False,
        gateway_url=base_url,
        server_name=server_name,
        grant_all=grant_all,
    )
    if not targets:
        report.exit_code = EXIT_OK
        return report

    has_error = False
    valid_targets: list[tuple[DetectedClient, ClientResult]] = []
    for client in targets:
        res = _make_base_client_result(client, status="skipped")
        try:
            validate_existing_config(client, server_name=server_name)
        except ConfigMergeError as exc:
            res.status = "error"
            res.error = scrub_secrets(str(exc), secrets_to_scrub)
            has_error = True
            report.clients.append(res)
            continue
        valid_targets.append((client, res))
        report.clients.append(res)

    if not valid_targets:
        report.exit_code = EXIT_ERROR
        return report

    verify_queue: list[tuple[ClientResult, str, str]] = []
    try:
        async with _AdminApiClient(
            base_url=base_url,
            admin_pat=admin_pat,
            secrets_to_scrub=secrets_to_scrub,
        ) as api:
            machine, machine_created = await api.ensure_machine(
                slug=machine_slug,
                display_name=machine_display_name,
                os_hint=os_hint,
            )
            machine_id = str(machine["id"])
            resolved_machine_slug = str(machine["slug"])
            report.machine = {
                "id": machine_id,
                "slug": resolved_machine_slug,
                "display_name": str(machine.get("display_name", machine_display_name)),
                "created": machine_created,
            }

            provisioned_agents: list[tuple[DetectedClient, ClientResult, dict[str, Any]]] = []
            for client, res in valid_targets:
                effective_agent_slug = agent_slug_override or client.spec.agent_slug
                agent, agent_created = await api.ensure_agent(
                    machine=machine,
                    agent_slug=effective_agent_slug,
                    display_name=client.spec.display_name,
                    client_type=client.spec.client_type,
                )
                res.agent_id = str(agent["id"])
                res.agent_slug = str(agent["slug"])
                res.agent_created = agent_created
                provisioned_agents.append((client, res, agent))

            def may_grant(server_id: str, *, scope_created: bool) -> bool:
                return grant_all or scope_created or server_id in (grant_new_server_ids or ())

            if grant_all or grant_new_server_ids is not None:
                servers = await api.list_servers()
                for srv in servers:
                    srv_id = str(srv["id"])
                    srv_slug = str(srv.get("slug", srv_id))

                    m_added = may_grant(
                        srv_id, scope_created=machine_created
                    ) and await api.ensure_wildcard_allow_rule(
                        scope_type="machine",
                        scope_id=machine_id,
                        server_id=srv_id,
                    )
                    m_rec = RuleActionRecord(
                        scope_type="machine",
                        scope_id=machine_id,
                        scope_slug=resolved_machine_slug,
                        server_id=srv_id,
                        server_slug=srv_slug,
                        reason=None if m_added else "existing_rules_preserved",
                    )
                    if m_added:
                        report.rules_added.append(m_rec)
                    else:
                        report.rules_skipped.append(m_rec)

                    for _client, agent_res, agent in provisioned_agents:
                        ag_id = str(agent["id"])
                        ag_slug = str(agent["slug"])
                        a_added = may_grant(
                            srv_id, scope_created=bool(agent_res.agent_created)
                        ) and await api.ensure_wildcard_allow_rule(
                            scope_type="agent",
                            scope_id=ag_id,
                            server_id=srv_id,
                        )
                        a_rec = RuleActionRecord(
                            scope_type="agent",
                            scope_id=ag_id,
                            scope_slug=ag_slug,
                            server_id=srv_id,
                            server_slug=srv_slug,
                            reason=None if a_added else "existing_rules_preserved",
                        )
                        if a_added:
                            report.rules_added.append(a_rec)
                        else:
                            report.rules_skipped.append(a_rec)

            for client, res, agent in provisioned_agents:
                agent_id = str(agent["id"])
                agent_slug = str(agent["slug"])
                endpoint_url = f"{base_url}/p/{resolved_machine_slug}/{agent_slug}/mcp"
                res.endpoint_url = endpoint_url

                if reuse_working_tokens:
                    working_token = await _find_working_token(
                        client,
                        server_name=server_name,
                        endpoint_url=endpoint_url,
                        secrets_to_scrub=secrets_to_scrub,
                    )
                    if working_token is not None:
                        res.status = "configured"
                        verify_queue.append((res, endpoint_url, working_token))
                        continue

                raw_token, token_prefix = await api.issue_client_token(
                    agent_id=agent_id,
                    label=f"onboard-{client.spec.id}",
                )
                res.token_issued = True
                res.token_prefix = token_prefix
                try:
                    merge_res = write_client_config(
                        client,
                        server_name=server_name,
                        endpoint_url=endpoint_url,
                        token=raw_token,
                    )
                    res.status = "configured"
                    res.changed = merge_res.changed
                    res.backup_path = (
                        str(merge_res.backup_path) if merge_res.backup_path else None
                    )
                    verify_queue.append((res, endpoint_url, raw_token))
                except (ConfigMergeError, OSError) as exc:
                    res.status = "error"
                    res.error = scrub_secrets(str(exc), secrets_to_scrub)
                    has_error = True
    except OnboardApiError as exc:
        report.error = scrub_secrets(str(exc), secrets_to_scrub)
        report.exit_code = EXIT_ERROR
        return report

    for res, endpoint_url, raw_token in verify_queue:
        ok, tool_count, err = await verify_mcp_endpoint(
            endpoint_url=endpoint_url,
            token=raw_token,
            secrets_to_scrub=secrets_to_scrub,
            tool_names=res.tool_names,
        )
        if ok:
            res.verification_status = "ok"
            res.verification_tool_count = tool_count
        else:
            res.verification_status = "error"
            res.verification_error = err
            has_error = True

    report.exit_code = EXIT_ERROR if has_error else EXIT_OK
    return report


def format_onboard_human(report: OnboardReport) -> str:
    """Render a concise human-readable summary with no plaintext tokens."""
    lines: list[str] = []
    if report.mode == "list_clients":
        lines.append("Detected coding-agent clients:")
        if not report.clients:
            lines.append("  (none detected)")
            return "\n".join(lines)
        for c in report.clients:
            state = "detected" if c.detected else "not detected"
            reason_str = (
                f" [{', '.join(c.detection_reasons)}]" if c.detection_reasons else ""
            )
            lines.append(f"  - {c.id} ({state}): {c.config_path} ({c.format}){reason_str}")
        return "\n".join(lines)

    header = f"mcp-for-mcp onboard ({report.mode}"
    if report.dry_run:
        header += ", dry-run"
    header += f") -> {report.gateway_url}"
    lines.append(header)

    if report.machine is not None:
        m_slug = report.machine.get("slug")
        m_created = report.machine.get("created")
        if m_created is True:
            m_state = "created"
        elif m_created is False:
            m_state = "existing"
        else:
            m_state = "planned"
        lines.append(f"Machine: {m_slug} ({m_state})")

    if report.error:
        lines.append(f"Error: {report.error}")

    if not report.clients:
        lines.append("No supported coding-agent clients detected.")
    else:
        for c in report.clients:
            parts = [f"  [{c.status.upper()}] {c.id}: {c.config_path}"]
            if c.status == "configured" and not c.changed:
                parts.append("(unchanged)")
            if c.backup_path:
                parts.append(f"(backup: {c.backup_path})")
            if c.token_issued and c.token_prefix:
                parts.append(f"(token prefix: {c.token_prefix})")
            if c.verification_status == "ok":
                parts.append(f"[verified: {c.verification_tool_count} tool(s)]")
            elif c.verification_status == "error":
                parts.append(f"[verify failed: {c.verification_error}]")
            if c.error:
                parts.append(f"- {c.error}")
            lines.append(" ".join(parts))
            if report.dry_run and c.config_preview is not None:
                lines.append("    Planned config (masked):")
                for preview_line in c.config_preview.rstrip().splitlines():
                    lines.append(f"      {preview_line}")

    if report.grant_all and not report.dry_run:
        lines.append(
            f"Rules (--grant-all): {len(report.rules_added)} added, "
            f"{len(report.rules_skipped)} skipped (existing rules preserved)"
        )
    elif report.grant_all and report.dry_run:
        lines.append(
            "Rules (--grant-all): would ensure wildcard allow rules where no rules exist yet"
        )

    lines.append(f"Exit code: {report.exit_code}")
    return "\n".join(lines)


def _emit_report(
    report: OnboardReport,
    *,
    json_output: bool,
    stdout: TextIO,
    secrets_to_scrub: list[str],
) -> None:
    raw = json.dumps(report.to_dict(), indent=2) if json_output else format_onboard_human(report)
    safe = scrub_secrets(raw, secrets_to_scrub)
    stdout.write(safe + "\n")
    stdout.flush()


def run_onboard(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    roots: ClientRoots | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp onboard``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr

    json_output = bool(getattr(args, "json_output", False))
    dry_run = bool(getattr(args, "dry_run", False))
    list_clients = bool(getattr(args, "list_clients", False))
    grant_all = bool(getattr(args, "grant_all", False))
    server_name = str(getattr(args, "server_name", DEFAULT_SERVER_NAME)).strip()

    cli_token = getattr(args, "token", None)
    cli_admin_pat = getattr(args, "admin_pat", None)
    cli_machine_slug = getattr(args, "machine_slug", None)
    cli_agent_slug = getattr(args, "agent_slug", None)
    token = _resolve_env_value(cli_token, "MFM_TOKEN", env)
    admin_pat = _resolve_env_value(cli_admin_pat, "MFM_ADMIN_PAT", env)
    secrets_to_scrub: list[str] = [s for s in (token, admin_pat) if s]

    try:
        base_url = resolve_base_url(getattr(args, "url", None), env)
        if not _SERVER_NAME_RE.match(server_name):
            raise OnboardUsageError(
                f"Invalid --server-name {server_name!r}: "
                "must match ^[a-z0-9][a-z0-9_-]{0,31}$"
            )
        requested_clients = _validate_client_ids(getattr(args, "clients", None))
        machine_slug, machine_display_name, os_hint = _resolve_machine_identity(
            cli_machine_slug
        )
        agent_slug_override = _validate_agent_slug(cli_agent_slug)
    except OnboardUsageError as exc:
        msg = scrub_secrets(str(exc), secrets_to_scrub)
        err.write(f"mcp-for-mcp onboard: {msg}\n")
        err.flush()
        return EXIT_CONFIG_ERROR

    active_roots = roots if roots is not None else ClientRoots.from_env(env)

    if list_clients:
        selected = _select_target_clients(
            active_roots,
            requested_ids=requested_clients,
            include_undetected_requested=True,
        )
        report = OnboardReport(
            mode="list_clients",
            dry_run=False,
            gateway_url=base_url,
            server_name=server_name,
            clients=[
                _make_base_client_result(
                    client,
                    status="detected" if client.detected else "not_detected",
                )
                for client in selected
            ],
            exit_code=EXIT_OK,
        )
        _emit_report(report, json_output=json_output, stdout=out, secrets_to_scrub=secrets_to_scrub)
        return EXIT_OK

    # Mode selection: connect-only when a client token is provided and no admin PAT is set.
    mode: OnboardMode = "connect" if (token is not None and admin_pat is None) else "provision"

    if grant_all and mode != "provision":
        err.write(
            "mcp-for-mcp onboard: --grant-all is only supported in provisioning mode "
            "(omit --token / MFM_TOKEN or supply --admin-pat / MFM_ADMIN_PAT)\n"
        )
        err.flush()
        return EXIT_CONFIG_ERROR

    targets = _select_target_clients(
        active_roots,
        requested_ids=requested_clients,
        include_undetected_requested=True,
    )

    if mode == "connect" and cli_machine_slug is not None and agent_slug_override is None:
        err.write(
            "mcp-for-mcp onboard: --machine-slug in connect-only mode requires "
            "--agent-slug (omit both to use the unified /mcp endpoint)\n"
        )
        err.flush()
        return EXIT_CONFIG_ERROR

    if agent_slug_override is not None:
        if mode == "connect" and cli_machine_slug is None:
            err.write(
                "mcp-for-mcp onboard: --agent-slug in connect-only mode requires "
                "--machine-slug\n"
            )
            err.flush()
            return EXIT_CONFIG_ERROR
        if (requested_clients is not None and len(requested_clients) != 1) or len(
            targets
        ) > 1:
            err.write(
                "mcp-for-mcp onboard: --agent-slug requires a single --client target\n"
            )
            err.flush()
            return EXIT_CONFIG_ERROR
        if requested_clients is None and len(targets) != 1:
            err.write(
                "mcp-for-mcp onboard: --agent-slug requires a single --client target\n"
            )
            err.flush()
            return EXIT_CONFIG_ERROR

    explicit_machine_slug = cli_machine_slug is not None
    if dry_run:
        report = _run_dry_run(
            mode=mode,
            base_url=base_url,
            server_name=server_name,
            machine_slug=machine_slug,
            machine_display_name=machine_display_name,
            grant_all=grant_all,
            targets=targets,
            secrets_to_scrub=secrets_to_scrub,
            agent_slug_override=agent_slug_override,
            explicit_machine_slug=explicit_machine_slug,
        )
        _emit_report(report, json_output=json_output, stdout=out, secrets_to_scrub=secrets_to_scrub)
        return report.exit_code

    if mode == "connect":
        assert token is not None
        report = asyncio.run(
            _run_connect_async(
                base_url=base_url,
                server_name=server_name,
                token=token,
                targets=targets,
                secrets_to_scrub=secrets_to_scrub,
                machine_slug=machine_slug if explicit_machine_slug else None,
                agent_slug=agent_slug_override,
            )
        )
    else:
        report = asyncio.run(
            _run_provision_async(
                base_url=base_url,
                server_name=server_name,
                admin_pat=admin_pat,
                machine_slug=machine_slug,
                machine_display_name=machine_display_name,
                os_hint=os_hint,
                grant_all=grant_all,
                targets=targets,
                secrets_to_scrub=secrets_to_scrub,
                agent_slug_override=agent_slug_override,
            )
        )

    _emit_report(report, json_output=json_output, stdout=out, secrets_to_scrub=secrets_to_scrub)
    return report.exit_code


__all__ = [
    "DEFAULT_ONBOARD_BASE_URL",
    "DEFAULT_SERVER_NAME",
    "ClientResult",
    "OnboardApiError",
    "OnboardMode",
    "OnboardReport",
    "OnboardUsageError",
    "RuleActionRecord",
    "format_onboard_human",
    "resolve_base_url",
    "run_onboard",
    "sanitize_machine_slug",
    "scrub_secrets",
    "verify_mcp_endpoint",
]
