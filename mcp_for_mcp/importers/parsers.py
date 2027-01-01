"""Parsers for external MCP client configuration formats."""

from __future__ import annotations

import json
import re
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlparse

from mcp_for_mcp.db.repositories import SessionMode, StartupMode, UpstreamTransport
from mcp_for_mcp.engine.namespace import SLUG_RE

ImporterFormat = Literal["mcp_servers_json", "opencode_json", "codex_toml"]
FormatHint = Literal["auto", "mcp_servers_json", "opencode_json", "codex_toml"]

_NON_SLUG_CHARS_RE = re.compile(r"[^a-z0-9-]+")
_MULTI_HYPHEN_RE = re.compile(r"-{2,}")


class ConfigParseError(ValueError):
    """Raised when configuration text cannot be parsed into a supported MCP format."""


@dataclass(slots=True)
class ServerSpecDraft:
    """Normalized intermediate server draft shared across all config importers."""

    source_key: str
    slug: str
    display_name: str
    transport: UpstreamTransport
    command: str | None = None
    args: list[str] = field(default_factory=list)
    cwd: str | None = None
    env_refs: dict[str, str] = field(default_factory=dict)
    url: str | None = None
    headers_refs: dict[str, str] = field(default_factory=dict)
    session_mode: SessionMode = SessionMode.SHARED_POOL
    startup_mode: StartupMode = StartupMode.EAGER
    enabled: bool = True


@dataclass(slots=True)
class ParseResult:
    """Result of parsing an external MCP client configuration."""

    detected_format: ImporterFormat
    candidates: list[ServerSpecDraft]
    warnings: list[str] = field(default_factory=list)


def normalize_slug(raw: str) -> str:
    """Normalize an arbitrary server key into a valid `^[a-z0-9][a-z0-9-]{0,31}$` slug."""
    cleaned = _NON_SLUG_CHARS_RE.sub("-", raw.strip().lower())
    cleaned = _MULTI_HYPHEN_RE.sub("-", cleaned).strip("-")
    if not cleaned:
        return "imported-server"
    truncated = cleaned[:32].rstrip("-")
    if not truncated or not SLUG_RE.match(truncated):
        return "imported-server"
    return truncated


def _coerce_string_map(raw: Any, *, field_label: str, warnings: list[str]) -> dict[str, str]:
    """Coerce a mapping of env/headers into `dict[str, str]`, preserving `${secret:*}` refs."""
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        warnings.append(f"{field_label} is not an object; ignoring")
        return {}
    result: dict[str, str] = {}
    for k, v in raw.items():
        key = str(k).strip()
        if not key:
            continue
        if isinstance(v, (str, int, float, bool)):
            result[key] = str(v)
        else:
            warnings.append(f"{field_label}[{key!r}] has non-scalar value; skipping")
    return result


def _coerce_args(raw: Any, *, warnings: list[str], source_key: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        warnings.append(f"Server {source_key!r} has non-list args; ignoring")
        return []
    return [str(item) for item in raw]


def _infer_transport(
    *,
    explicit_type: str | None,
    command: str | None,
    url: str | None,
) -> UpstreamTransport | None:
    """Infer canonical `UpstreamTransport` from explicit type or command/url shape."""
    norm = explicit_type.strip().lower().replace("_", "-") if explicit_type else ""
    if norm in ("stdio", "local"):
        return UpstreamTransport.STDIO
    if norm == "sse":
        return UpstreamTransport.SSE
    if norm in ("streamable-http", "http"):
        return UpstreamTransport.STREAMABLE_HTTP
    if norm == "remote":
        if url:
            path = urlparse(url.strip()).path.rstrip("/").lower()
            if path.endswith("/sse"):
                return UpstreamTransport.SSE
        return UpstreamTransport.STREAMABLE_HTTP

    if command and not url:
        return UpstreamTransport.STDIO
    if url:
        path = urlparse(url.strip()).path.rstrip("/").lower()
        if path.endswith("/sse"):
            return UpstreamTransport.SSE
        return UpstreamTransport.STREAMABLE_HTTP
    return None


def _build_draft(
    *,
    source_key: str,
    entry: Mapping[str, Any],
    warnings: list[str],
    opencode_mode: bool = False,
    codex_mode: bool = False,
) -> ServerSpecDraft | None:
    raw_type = entry.get("type") or entry.get("transport")
    explicit_type = str(raw_type) if isinstance(raw_type, str) else None

    raw_command = entry.get("command")
    command: str | None = None
    args: list[str] = []
    if opencode_mode and isinstance(raw_command, list):
        parts = [str(p) for p in raw_command if str(p).strip()]
        if parts:
            command = parts[0]
            args = parts[1:]
        if "args" in entry:
            args.extend(_coerce_args(entry.get("args"), warnings=warnings, source_key=source_key))
    elif isinstance(raw_command, str) and raw_command.strip():
        command = raw_command.strip()
        args = _coerce_args(entry.get("args"), warnings=warnings, source_key=source_key)

    raw_url = entry.get("url")
    url = raw_url.strip() if isinstance(raw_url, str) and raw_url.strip() else None

    transport = _infer_transport(explicit_type=explicit_type, command=command, url=url)
    if transport is None:
        warnings.append(
            f"Skipping {source_key!r}: could not determine transport (no command or url)"
        )
        return None

    cwd_raw = entry.get("cwd")
    cwd = cwd_raw.strip() if isinstance(cwd_raw, str) and cwd_raw.strip() else None

    if opencode_mode:
        env_raw = entry.get("environment") if "environment" in entry else entry.get("env")
    else:
        env_raw = entry.get("env")
    env_refs = _coerce_string_map(env_raw, field_label=f"{source_key}.env", warnings=warnings)

    if codex_mode:
        headers_raw = entry.get("http_headers") if "http_headers" in entry else entry.get("headers")
    else:
        headers_raw = entry.get("headers")
    headers_refs = _coerce_string_map(
        headers_raw, field_label=f"{source_key}.headers", warnings=warnings
    )

    if codex_mode:
        bearer_env = entry.get("bearer_token_env_var")
        if isinstance(bearer_env, str) and bearer_env.strip():
            has_auth = any(k.lower() == "authorization" for k in headers_refs)
            if not has_auth:
                headers_refs["Authorization"] = f"Bearer ${{env:{bearer_env.strip()}}}"

    enabled = bool(entry["enabled"]) if isinstance(entry.get("enabled"), bool) else True
    if entry.get("disabled") is True:
        enabled = False

    if transport == UpstreamTransport.STDIO:
        if not command:
            warnings.append(f"Skipping {source_key!r}: stdio transport requires command")
            return None
        url = None
        headers_refs = {}
    else:
        if not url:
            warnings.append(f"Skipping {source_key!r}: {transport.value} transport requires url")
            return None
        command = None
        args = []
        cwd = None
        env_refs = {}

    display_raw = entry.get("name") or entry.get("display_name") or source_key
    display_name = str(display_raw).strip() or source_key

    return ServerSpecDraft(
        source_key=source_key,
        slug=normalize_slug(source_key),
        display_name=display_name,
        transport=transport,
        command=command,
        args=args,
        cwd=cwd,
        env_refs=env_refs,
        url=url,
        headers_refs=headers_refs,
        # Each app ran its own process before, and servers such as browser automation rely on it.
        session_mode=(
            SessionMode.PER_SESSION
            if transport == UpstreamTransport.STDIO
            else SessionMode.SHARED_POOL
        ),
        enabled=enabled,
    )


def _parse_mcp_servers_json(data: Mapping[str, Any]) -> ParseResult:
    warnings: list[str] = []
    servers_obj = data.get("mcpServers")
    if servers_obj is None and "servers" in data:
        servers_obj = data.get("servers")
    if not isinstance(servers_obj, Mapping):
        raise ConfigParseError("JSON config must contain an 'mcpServers' (or 'servers') object")

    candidates: list[ServerSpecDraft] = []
    for key, raw_entry in servers_obj.items():
        if not isinstance(raw_entry, Mapping):
            warnings.append(f"Skipping {key!r}: server entry must be an object")
            continue
        draft = _build_draft(source_key=str(key), entry=raw_entry, warnings=warnings)
        if draft is not None:
            candidates.append(draft)
    return ParseResult(
        detected_format="mcp_servers_json",
        candidates=candidates,
        warnings=warnings,
    )


def _is_opencode_1_entry(raw: Any) -> bool:
    return isinstance(raw, Mapping) and (
        isinstance(raw.get("type"), str) or isinstance(raw.get("enabled"), bool)
    )


def uses_opencode_2_layout(mcp: Mapping[str, Any]) -> bool:
    """True when servers belong in ``mcp.servers``; OpenCode 1 lists them directly in ``mcp``."""
    return any(key in mcp and not _is_opencode_1_entry(mcp[key]) for key in ("servers", "timeout"))


def opencode_1_entries(mcp: Mapping[str, Any]) -> dict[str, Any]:
    """Return the servers listed directly in ``mcp``, which OpenCode 2 still reads."""
    return {
        key: raw
        for key, raw in mcp.items()
        if key not in ("servers", "timeout") or _is_opencode_1_entry(raw)
    }


def _parse_opencode_json(data: Mapping[str, Any]) -> ParseResult:
    warnings: list[str] = []
    mcp_obj = data.get("mcp")
    if not isinstance(mcp_obj, Mapping):
        raise ConfigParseError("OpenCode JSON config must contain a 'mcp' object")

    entries = opencode_1_entries(mcp_obj)
    if uses_opencode_2_layout(mcp_obj) and isinstance(mcp_obj.get("servers"), Mapping):
        entries.update(mcp_obj["servers"])

    candidates: list[ServerSpecDraft] = []
    for key, raw_entry in entries.items():
        if not isinstance(raw_entry, Mapping):
            warnings.append(f"Skipping {key!r}: OpenCode mcp entry must be an object")
            continue
        draft = _build_draft(
            source_key=str(key),
            entry=raw_entry,
            warnings=warnings,
            opencode_mode=True,
        )
        if draft is not None:
            candidates.append(draft)
    return ParseResult(
        detected_format="opencode_json",
        candidates=candidates,
        warnings=warnings,
    )


def _parse_codex_toml(data: Mapping[str, Any]) -> ParseResult:
    warnings: list[str] = []
    mcp_servers = data.get("mcp_servers")
    if not isinstance(mcp_servers, Mapping):
        raise ConfigParseError("Codex TOML config must contain [mcp_servers.*] tables")

    candidates: list[ServerSpecDraft] = []
    for key, raw_entry in mcp_servers.items():
        if not isinstance(raw_entry, Mapping):
            warnings.append(f"Skipping {key!r}: [mcp_servers.{key}] must be a TOML table")
            continue
        draft = _build_draft(
            source_key=str(key),
            entry=raw_entry,
            warnings=warnings,
            codex_mode=True,
        )
        if draft is not None:
            candidates.append(draft)
    return ParseResult(
        detected_format="codex_toml",
        candidates=candidates,
        warnings=warnings,
    )


def parse_config_content(
    content: str,
    *,
    format_hint: FormatHint = "auto",
) -> ParseResult:
    """Parse external MCP client config text into normalized `ServerSpecDraft` objects."""
    stripped = content.strip()
    if not stripped:
        raise ConfigParseError("Configuration content is empty")

    if format_hint == "codex_toml":
        try:
            toml_data = tomllib.loads(stripped)
        except tomllib.TOMLDecodeError as exc:
            raise ConfigParseError(f"Invalid TOML syntax: {exc}") from exc
        return _parse_codex_toml(toml_data)

    if format_hint in ("mcp_servers_json", "opencode_json"):
        try:
            json_data = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ConfigParseError(f"Invalid JSON syntax: {exc}") from exc
        if not isinstance(json_data, Mapping):
            raise ConfigParseError("JSON root must be an object")
        if format_hint == "opencode_json":
            return _parse_opencode_json(json_data)
        return _parse_mcp_servers_json(json_data)

    # Auto-detection: try JSON first, then TOML.
    try:
        json_data = json.loads(stripped)
    except json.JSONDecodeError:
        json_data = None

    if isinstance(json_data, Mapping):
        if "mcpServers" in json_data or "servers" in json_data:
            return _parse_mcp_servers_json(json_data)
        if "mcp" in json_data and isinstance(json_data["mcp"], Mapping):
            return _parse_opencode_json(json_data)
        raise ConfigParseError(
            "Unrecognized JSON config: expected 'mcpServers', 'servers', or 'mcp' top-level key"
        )

    try:
        toml_data = tomllib.loads(stripped)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigParseError(
            "Could not parse configuration as JSON or Codex TOML"
        ) from exc

    if "mcp_servers" in toml_data:
        return _parse_codex_toml(toml_data)

    raise ConfigParseError(
        "Unrecognized TOML config: expected [mcp_servers.*] tables"
    )
