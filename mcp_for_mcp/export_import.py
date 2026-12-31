"""Declarative YAML/JSON export/import and online SQLite backup."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import re
import sqlite3
import weakref
from collections.abc import Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, cast

import aiosqlite

from mcp_for_mcp import __version__
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.config import enforce_private_dir_mode, enforce_private_file_mode
from mcp_for_mcp.db.repositories import (
    SLUG_RE,
    AccessRuleRepository,
    AgentRepository,
    AppSettingsRepository,
    CapabilityType,
    ClientTokenRepository,
    ClientType,
    DiscoveryMode,
    MachineRepository,
    OsHint,
    RestartPolicy,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    ThemePreference,
    UpstreamHealthState,
    UpstreamServer,
    UpstreamServerRepository,
    UpstreamTransport,
    new_uuid7,
    utc_now_iso,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import (
    RestartPolicyKind,
    SessionModeKind,
    StartupModeKind,
    UpstreamSpec,
    UpstreamTransportKind,
    _validate_http_url,
)
from mcp_for_mcp.supervisor.env_sanitizer import validate_argv
from mcp_for_mcp.supervisor.health import PoolHealthAdapter
from mcp_for_mcp.supervisor.reconnector import UpstreamSupervisor
from mcp_for_mcp.vault.base import (
    InvalidSecretNameError,
    InvalidSecretRefError,
    SecretNotFoundError,
    validate_env_var_name,
    validate_secret_name,
)
from mcp_for_mcp.vault.redactor import SecretRedactor, global_redactor
from mcp_for_mcp.vault.resolver import VaultResolver

SCHEMA_VERSION = 1

_PLACEHOLDER_RE = re.compile(r"\$\{([^}]*)\}")
_BARE_REF_RE = re.compile(r"^(secret|env):(.+)$")
_SECRET_REF_FINDER_RE = re.compile(r"\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}")

_FORBIDDEN_KEYS: frozenset[str] = frozenset(
    {
        "token_hash",
        "password_hash",
        "admin_auth",
        "admin_sessions",
        "client_tokens",
        "secret_value",
        "plaintext",
        "raw_token",
    }
)

_YAML_SPECIAL_CHARS = frozenset(":#{}[],&*?|>!%@`\"'\\")
_YAML_RESERVED_SCALARS = frozenset({"true", "false", "null", "~", "yes", "no", "on", "off"})
_INT_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)$")
_FLOAT_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$")


class ExportImportValidationError(ValueError):
    """Raised when an export/import document fails schema or security validation."""

    def __init__(self, message: str, *, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.details = details or {}


class ExportImportConflictError(ValueError):
    """Raised when an import encounters a conflict that cannot be resolved."""

    def __init__(self, message: str, *, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.details = details or {}


@dataclass(frozen=True, slots=True)
class ImportResult:
    """Summary of a validated or applied declarative import."""

    dry_run: bool
    mode: str
    servers_added: int
    servers_updated: int
    machines_added: int
    machines_updated: int
    agents_added: int
    agents_updated: int
    rules_applied: int
    missing_secrets: list[str]


# ---------------------------------------------------------------------------
# Stdlib-only JSON-compatible YAML subset emitter & parser
# ---------------------------------------------------------------------------


def _needs_yaml_quotes(text: str) -> bool:
    if text == "" or text.strip() != text:
        return True
    if text.lower() in _YAML_RESERVED_SCALARS:
        return True
    if _INT_RE.match(text) or _FLOAT_RE.match(text):
        return True
    if text[0] in ("-", "?", ":", "[", "]", "{", "}", "#", "&", "*", "!", "|", ">", "%", "@", "`"):
        return True
    return any(ch in _YAML_SPECIAL_CHARS or ord(ch) < 32 for ch in text)


def _format_yaml_scalar(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    if _needs_yaml_quotes(text):
        return json.dumps(text, ensure_ascii=False)
    return text


def _dump_yaml_lines(value: Any, indent: int) -> list[str]:
    prefix = " " * indent
    if isinstance(value, Mapping):
        if not value:
            return [f"{prefix}{{}}"]
        lines: list[str] = []
        for key, item in value.items():
            key_str = _format_yaml_scalar(str(key))
            if isinstance(item, Mapping):
                if not item:
                    lines.append(f"{prefix}{key_str}: {{}}")
                else:
                    lines.append(f"{prefix}{key_str}:")
                    lines.extend(_dump_yaml_lines(item, indent + 2))
            elif isinstance(item, list):
                if not item:
                    lines.append(f"{prefix}{key_str}: []")
                else:
                    lines.append(f"{prefix}{key_str}:")
                    lines.extend(_dump_yaml_lines(item, indent + 2))
            else:
                lines.append(f"{prefix}{key_str}: {_format_yaml_scalar(item)}")
        return lines

    if isinstance(value, list):
        if not value:
            return [f"{prefix}[]"]
        lines = []
        for item in value:
            if isinstance(item, Mapping):
                if not item:
                    lines.append(f"{prefix}- {{}}")
                else:
                    sub_lines = _dump_yaml_lines(item, indent + 2)
                    first = sub_lines[0].lstrip()
                    lines.append(f"{prefix}- {first}")
                    lines.extend(sub_lines[1:])
            elif isinstance(item, list):
                if not item:
                    lines.append(f"{prefix}- []")
                else:
                    lines.append(f"{prefix}-")
                    lines.extend(_dump_yaml_lines(item, indent + 2))
            else:
                lines.append(f"{prefix}- {_format_yaml_scalar(item)}")
        return lines

    return [f"{prefix}{_format_yaml_scalar(value)}"]


def dump_yaml(data: Any) -> str:
    """Serialize a Python data structure to clean, JSON-compatible YAML."""
    return "\n".join(_dump_yaml_lines(data, 0)) + "\n"


def _strip_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "#" and (idx == 0 or line[idx - 1].isspace()):
            return line[:idx].rstrip()
    return line.rstrip()


def _split_top_level(text: str, sep: str) -> list[str]:
    parts: list[str] = []
    depth_brace = 0
    depth_bracket = 0
    in_single = False
    in_double = False
    escaped = False
    start = 0
    for idx, ch in enumerate(text):
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace -= 1
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket -= 1
        elif ch == sep and depth_brace == 0 and depth_bracket == 0:
            parts.append(text[start:idx])
            start = idx + 1
    if in_single or in_double or depth_brace != 0 or depth_bracket != 0:
        raise ExportImportValidationError("Malformed YAML flow collection or unterminated quote")
    parts.append(text[start:])
    return parts


def _find_mapping_colon(text: str) -> int:
    in_single = False
    in_double = False
    escaped = False
    depth_brace = 0
    depth_bracket = 0
    for idx, ch in enumerate(text):
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace -= 1
        elif ch == "[":
            depth_bracket += 1
        elif ch == "]":
            depth_bracket -= 1
        elif (
            ch == ":"
            and depth_brace == 0
            and depth_bracket == 0
            and (idx + 1 == len(text) or text[idx + 1].isspace())
        ):
            return idx
    return -1


def _parse_yaml_scalar(raw: str) -> Any:
    text = raw.strip()
    if not text:
        return None
    if text.startswith('"'):
        if not text.endswith('"') or len(text) < 2:
            raise ExportImportValidationError(f"Unterminated double-quoted string: {text!r}")
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise ExportImportValidationError(f"Invalid double-quoted string: {exc}") from exc
    if text.startswith("'"):
        if not text.endswith("'") or len(text) < 2:
            raise ExportImportValidationError(f"Unterminated single-quoted string: {text!r}")
        return text[1:-1].replace("''", "'")
    if text.startswith("[") and text.endswith("]"):
        inner = text[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(item) for item in _split_top_level(inner, ",")]
    if text.startswith("{") and text.endswith("}"):
        inner = text[1:-1].strip()
        if not inner:
            return {}
        result: dict[str, Any] = {}
        for item in _split_top_level(inner, ","):
            colon = _find_mapping_colon(item)
            if colon == -1:
                raise ExportImportValidationError(f"Invalid flow mapping entry: {item!r}")
            k = _parse_yaml_scalar(item[:colon])
            v = _parse_yaml_scalar(item[colon + 1 :])
            result[str(k)] = v
        return result
    lower = text.lower()
    if lower in ("null", "~"):
        return None
    if lower == "true":
        return True
    if lower == "false":
        return False
    if _INT_RE.match(text):
        return int(text)
    if _FLOAT_RE.match(text):
        return float(text)
    return text


def _preprocess_yaml_lines(text: str) -> list[tuple[int, str]]:
    tokens: list[tuple[int, str]] = []
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        if "\t" in raw_line[: len(raw_line) - len(raw_line.lstrip(" \t"))]:
            raise ExportImportValidationError(
                f"Tab indentation is not supported in YAML (line {line_no})"
            )
        cleaned = _strip_yaml_comment(raw_line)
        stripped = cleaned.lstrip(" ")
        if not stripped or stripped in ("---", "..."):
            continue
        indent = len(cleaned) - len(stripped)
        tokens.append((indent, stripped))
    return tokens


def _parse_yaml_block(tokens: list[tuple[int, str]], index: int, indent: int) -> tuple[Any, int]:
    if index >= len(tokens):
        return None, index
    cur_indent, cur_text = tokens[index]
    if cur_indent < indent:
        return None, index
    if cur_text == "-" or cur_text.startswith("- "):
        return _parse_yaml_sequence(tokens, index, cur_indent)
    if _find_mapping_colon(cur_text) != -1:
        return _parse_yaml_mapping(tokens, index, cur_indent)
    return _parse_yaml_scalar(cur_text), index + 1


def _parse_yaml_sequence(
    tokens: list[tuple[int, str]], index: int, seq_indent: int
) -> tuple[list[Any], int]:
    items: list[Any] = []
    while index < len(tokens):
        cur_indent, cur_text = tokens[index]
        if cur_indent < seq_indent:
            break
        if cur_indent > seq_indent or not (cur_text == "-" or cur_text.startswith("- ")):
            break
        rest = cur_text[1:].lstrip(" ")
        if not rest:
            index += 1
            if index < len(tokens) and tokens[index][0] > seq_indent:
                item, index = _parse_yaml_block(tokens, index, tokens[index][0])
            else:
                item = None
            items.append(item)
            continue

        colon = _find_mapping_colon(rest)
        if colon != -1:
            # Inline mapping start inside sequence item: `- key: val`
            item_indent = cur_indent + 2
            synthetic = [(item_indent, rest)]
            next_idx = index + 1
            while next_idx < len(tokens) and tokens[next_idx][0] >= item_indent:
                synthetic.append(tokens[next_idx])
                next_idx += 1
            mapping, _ = _parse_yaml_mapping(synthetic, 0, item_indent)
            items.append(mapping)
            index = next_idx
            continue

        items.append(_parse_yaml_scalar(rest))
        index += 1
    return items, index


def _parse_yaml_mapping(
    tokens: list[tuple[int, str]], index: int, map_indent: int
) -> tuple[dict[str, Any], int]:
    mapping: dict[str, Any] = {}
    while index < len(tokens):
        cur_indent, cur_text = tokens[index]
        if cur_indent < map_indent:
            break
        if cur_indent > map_indent:
            raise ExportImportValidationError(f"Unexpected indentation near {cur_text!r}")
        if cur_text == "-" or cur_text.startswith("- "):
            break
        colon = _find_mapping_colon(cur_text)
        if colon == -1:
            raise ExportImportValidationError(f"Expected mapping key near {cur_text!r}")
        raw_key = cur_text[:colon].strip()
        key = str(_parse_yaml_scalar(raw_key))
        rest = cur_text[colon + 1 :].strip()
        index += 1
        if rest:
            mapping[key] = _parse_yaml_scalar(rest)
        elif index < len(tokens) and tokens[index][0] > map_indent:
            val, index = _parse_yaml_block(tokens, index, tokens[index][0])
            mapping[key] = val
        elif (
            index < len(tokens)
            and tokens[index][0] == map_indent
            and (tokens[index][1] == "-" or tokens[index][1].startswith("- "))
        ):
            val, index = _parse_yaml_sequence(tokens, index, map_indent)
            mapping[key] = val
        else:
            mapping[key] = None
    return mapping, index


def load_yaml(text: str) -> Any:
    """Parse a YAML subset (or JSON) document into Python primitives."""
    stripped = text.strip()
    if not stripped:
        raise ExportImportValidationError("Import document is empty")
    if stripped[0] in ("{", "["):
        with suppress(json.JSONDecodeError):
            return json.loads(stripped)
    tokens = _preprocess_yaml_lines(text)
    if not tokens:
        raise ExportImportValidationError("Import document is empty")
    value, next_idx = _parse_yaml_block(tokens, 0, tokens[0][0])
    if next_idx < len(tokens):
        raise ExportImportValidationError(
            f"Unexpected trailing content near {tokens[next_idx][1]!r}"
        )
    return value


# ---------------------------------------------------------------------------
# Validation & Secret-Free Helpers
# ---------------------------------------------------------------------------


def _safe_json_loads(raw: str | None, default: Any) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def _scan_for_forbidden_keys(obj: Any, path: str = "$") -> None:
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            key_str = str(k)
            if key_str in _FORBIDDEN_KEYS:
                raise ExportImportValidationError(
                    f"Forbidden secret or hash key {key_str!r} at {path}",
                    details={"path": f"{path}.{key_str}"},
                )
            _scan_for_forbidden_keys(v, f"{path}.{key_str}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _scan_for_forbidden_keys(item, f"{path}[{idx}]")


def _validate_ref_placeholders(text: str, field_path: str) -> None:
    for match in _PLACEHOLDER_RE.finditer(text):
        inner = match.group(1)
        ref_match = _BARE_REF_RE.match(inner)
        if not ref_match:
            raise ExportImportValidationError(
                f"Invalid placeholder ${{{inner}}} in {field_path}",
                details={"field": field_path},
            )
        kind, target = ref_match.groups()
        try:
            if kind == "secret":
                validate_secret_name(target)
            else:
                validate_env_var_name(target)
        except (InvalidSecretNameError, InvalidSecretRefError) as exc:
            raise ExportImportValidationError(
                f"Invalid {kind} reference in {field_path}: {exc}",
                details={"field": field_path},
            ) from exc


def _collect_secret_refs(value: Any, out: set[str]) -> None:
    if isinstance(value, str):
        for match in _SECRET_REF_FINDER_RE.finditer(value):
            out.add(match.group(1))
    elif isinstance(value, Mapping):
        for item in value.values():
            _collect_secret_refs(item, out)
    elif isinstance(value, list):
        for item in value:
            _collect_secret_refs(item, out)


def _validate_slug_value(raw: Any, field_path: str) -> str:
    if not isinstance(raw, str) or not SLUG_RE.match(raw):
        raise ExportImportValidationError(
            f"Invalid slug {raw!r} at {field_path}; must match ^[a-z0-9][a-z0-9-]{{0,31}}$",
            details={"field": field_path},
        )
    return raw


def _validate_non_empty_str(raw: Any, field_path: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise ExportImportValidationError(
            f"Field {field_path} must be a non-empty string",
            details={"field": field_path},
        )
    return raw.strip()


def _validate_str_list(raw: Any, field_path: str) -> list[str]:
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise ExportImportValidationError(
            f"Field {field_path} must be a list of strings",
            details={"field": field_path},
        )
    return list(raw)


def _validate_str_dict(raw: Any, field_path: str) -> dict[str, str]:
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(
            f"Field {field_path} must be a mapping of string keys to string values",
            details={"field": field_path},
        )
    result: dict[str, str] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise ExportImportValidationError(
                f"Field {field_path} must contain only string keys and values",
                details={"field": field_path},
            )
        _validate_ref_placeholders(v, f"{field_path}.{k}")
        result[k] = v
    return result


def _validate_cidrs(raw: Any, field_path: str) -> list[str] | None:
    if raw is None:
        return None
    cidrs = _validate_str_list(raw, field_path)
    normalized: list[str] = []
    for entry in cidrs:
        stripped = entry.strip()
        try:
            ipaddress.ip_network(stripped, strict=False)
        except ValueError as exc:
            raise ExportImportValidationError(
                f"Invalid CIDR {entry!r} in {field_path}: {exc}",
                details={"field": field_path},
            ) from exc
        normalized.append(stripped)
    return normalized


def _validate_enum(raw: Any, enum_cls: Any, field_path: str) -> Any:
    try:
        return enum_cls(raw)
    except ValueError as exc:
        allowed = [e.value for e in enum_cls]
        raise ExportImportValidationError(
            f"Invalid value {raw!r} for {field_path}; expected one of {allowed}",
            details={"field": field_path},
        ) from exc


def _validate_int_range(raw: Any, low: int, high: int, field_path: str) -> int:
    if isinstance(raw, bool) or not isinstance(raw, int) or not (low <= raw <= high):
        raise ExportImportValidationError(
            f"Field {field_path} must be an integer between {low} and {high}",
            details={"field": field_path},
        )
    return raw


def _validate_bool(raw: Any, field_path: str) -> bool:
    if not isinstance(raw, bool):
        raise ExportImportValidationError(
            f"Field {field_path} must be a boolean",
            details={"field": field_path},
        )
    return raw


def _generate_renamed_slug(base_slug: str, taken_slugs: set[str]) -> str:
    idx = 2
    while True:
        suffix = f"-{idx}"
        max_prefix = 32 - len(suffix)
        prefix = base_slug[:max_prefix].rstrip("-") or "item"
        candidate = f"{prefix}{suffix}"
        if candidate not in taken_slugs and SLUG_RE.match(candidate):
            return candidate
        idx += 1


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


async def build_export_document(conn: aiosqlite.Connection) -> dict[str, Any]:
    """Build a secret-free declarative export document (`schema_version: 1`)."""
    servers = await UpstreamServerRepository(conn).list_all()
    machines = await MachineRepository(conn).list_all()
    agents = await AgentRepository(conn).list_all()
    rules = await AccessRuleRepository(conn).list_all()
    settings = await AppSettingsRepository(conn).get()

    cursor = await conn.execute(
        "SELECT name, description FROM secret_metadata ORDER BY name ASC"
    )
    secret_rows = await cursor.fetchall()
    await cursor.close()
    secret_desc_map: dict[str, str | None] = {
        str(row["name"]): row["description"] for row in secret_rows
    }

    server_by_id = {srv.id: srv for srv in servers}
    machine_by_id = {m.id: m for m in machines}
    agent_by_id = {ag.id: ag for ag in agents}

    exported_servers: list[dict[str, Any]] = []
    referenced_secrets: set[str] = set()
    for srv in sorted(servers, key=lambda s: s.slug):
        args = _safe_json_loads(srv.args_json, [])
        env_refs = _safe_json_loads(srv.env_refs_json, {})
        headers_refs = _safe_json_loads(srv.headers_refs_json, {})
        tags = _safe_json_loads(srv.tags_json, [])
        oauth_cfg = (
            _safe_json_loads(srv.oauth_config_json, None)
            if srv.oauth_config_json is not None
            else None
        )
        entry: dict[str, Any] = {
            "slug": srv.slug,
            "display_name": srv.display_name,
            "transport": srv.transport.value,
            "enabled": srv.enabled,
            "command": srv.command,
            "args": args,
            "cwd": srv.cwd,
            "env_refs": env_refs,
            "url": srv.url,
            "headers_refs": headers_refs,
            "accept_encoding_identity": srv.accept_encoding_identity,
            "oauth_config": oauth_cfg,
            "session_mode": srv.session_mode.value,
            "startup_mode": srv.startup_mode.value,
            "request_timeout_s": srv.request_timeout_s,
            "ping_interval_s": srv.ping_interval_s,
            "max_sessions": srv.max_sessions,
            "restart_policy": srv.restart_policy.value,
            "tags": tags,
        }
        _collect_secret_refs(entry, referenced_secrets)
        exported_servers.append(entry)

    exported_machines: list[dict[str, Any]] = [
        {
            "slug": m.slug,
            "display_name": m.display_name,
            "os_hint": m.os_hint.value if m.os_hint is not None else None,
            "allowed_cidrs": (
                _safe_json_loads(m.allowed_cidrs_json, None)
                if m.allowed_cidrs_json is not None
                else None
            ),
            "enabled": m.enabled,
        }
        for m in sorted(machines, key=lambda item: item.slug)
    ]

    exported_agents: list[dict[str, Any]] = []
    for ag in sorted(
        agents,
        key=lambda a: (
            machine_by_id[a.machine_id].slug if a.machine_id in machine_by_id else "",
            a.slug,
        ),
    ):
        machine = machine_by_id.get(ag.machine_id)
        if machine is None:
            continue
        exported_agents.append(
            {
                "machine_slug": machine.slug,
                "slug": ag.slug,
                "display_name": ag.display_name,
                "client_type": ag.client_type.value,
                "discovery_mode": ag.discovery_mode.value,
                "pinned_tools": _safe_json_loads(ag.pinned_tools_json, []),
                "enabled": ag.enabled,
            }
        )

    exported_rules: list[dict[str, Any]] = []
    for rule in rules:
        srv = server_by_id.get(rule.server_id)
        if srv is None:
            continue
        if rule.scope_type == RuleScopeType.MACHINE:
            machine = machine_by_id.get(rule.scope_id)
            if machine is None:
                continue
            exported_rules.append(
                {
                    "scope_type": rule.scope_type.value,
                    "machine_slug": machine.slug,
                    "agent_slug": None,
                    "server_slug": srv.slug,
                    "capability_type": rule.capability_type.value,
                    "target_pattern": rule.target_pattern,
                    "effect": rule.effect.value,
                }
            )
        else:
            ag = agent_by_id.get(rule.scope_id)
            if ag is None:
                continue
            machine = machine_by_id.get(ag.machine_id)
            if machine is None:
                continue
            exported_rules.append(
                {
                    "scope_type": rule.scope_type.value,
                    "machine_slug": machine.slug,
                    "agent_slug": ag.slug,
                    "server_slug": srv.slug,
                    "capability_type": rule.capability_type.value,
                    "target_pattern": rule.target_pattern,
                    "effect": rule.effect.value,
                }
            )
    exported_rules.sort(
        key=lambda r: (
            r["scope_type"],
            r["machine_slug"],
            r["agent_slug"] or "",
            r["server_slug"],
            r["capability_type"],
            r["target_pattern"],
        )
    )

    all_secret_names = sorted(referenced_secrets | set(secret_desc_map.keys()))
    secrets_required = [
        {"name": name, "description": secret_desc_map.get(name)}
        for name in all_secret_names
    ]

    settings_subset: dict[str, Any] = {
        "bind_host": settings.bind_host,
        "bind_port": settings.bind_port,
        "lan_mode_enabled": settings.lan_mode_enabled,
        "allowed_hosts": _safe_json_loads(settings.allowed_hosts_json, []),
        "allowed_origins": _safe_json_loads(settings.allowed_origins_json, []),
        "tls_enabled": settings.tls_enabled,
        "admin_session_ttl_hours": settings.admin_session_ttl_hours,
        "global_max_sessions": settings.global_max_sessions,
        "idle_session_timeout_s": settings.idle_session_timeout_s,
        "audit_retention_days": settings.audit_retention_days,
        "audit_max_rows": settings.audit_max_rows,
        "update_check_enabled": settings.update_check_enabled,
        "theme_preference": settings.theme_preference.value,
    }

    return {
        "schema_version": SCHEMA_VERSION,
        "exported_at": utc_now_iso(),
        "gateway_version": __version__,
        "servers": exported_servers,
        "machines": exported_machines,
        "agents": exported_agents,
        "rules": exported_rules,
        "secrets_required": secrets_required,
        "settings": settings_subset,
    }


async def export_config(
    conn: aiosqlite.Connection,
    *,
    format: Literal["yaml", "json"] = "yaml",
) -> str:
    """Serialize the secret-free declarative gateway configuration."""
    if format not in ("yaml", "json"):
        raise ExportImportValidationError(f"Unsupported export format {format!r}")
    doc = await build_export_document(conn)
    if format == "json":
        return json.dumps(doc, indent=2) + "\n"
    return dump_yaml(doc)


# ---------------------------------------------------------------------------
# Import Validation & Normalization
# ---------------------------------------------------------------------------


def _normalize_server_entry(raw: Any, idx: int) -> dict[str, Any]:
    path = f"servers[{idx}]"
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(f"{path} must be a mapping", details={"field": path})
    slug = _validate_slug_value(raw.get("slug"), f"{path}.slug")
    display_name = _validate_non_empty_str(raw.get("display_name"), f"{path}.display_name")
    transport = _validate_enum(raw.get("transport"), UpstreamTransport, f"{path}.transport")
    enabled = _validate_bool(raw.get("enabled", True), f"{path}.enabled")

    command: str | None = None
    args: list[str] = []
    cwd: str | None = None
    env_refs: dict[str, str] = {}
    url: str | None = None
    headers_refs: dict[str, str] = {}

    if transport == UpstreamTransport.STDIO:
        command = _validate_non_empty_str(raw.get("command"), f"{path}.command")
        _validate_ref_placeholders(command, f"{path}.command")
        args = _validate_str_list(raw.get("args", []), f"{path}.args")
        for arg_idx, arg in enumerate(args):
            _validate_ref_placeholders(arg, f"{path}.args[{arg_idx}]")
        try:
            validate_argv(command, args)
        except ValueError as exc:
            raise ExportImportValidationError(
                f"Invalid command/args in {path}: {exc}", details={"field": path}
            ) from exc
        raw_cwd = raw.get("cwd")
        if raw_cwd is not None:
            cwd = _validate_non_empty_str(raw_cwd, f"{path}.cwd")
            _validate_ref_placeholders(cwd, f"{path}.cwd")
        env_refs = _validate_str_dict(raw.get("env_refs", {}), f"{path}.env_refs")
    else:
        url = _validate_non_empty_str(raw.get("url"), f"{path}.url")
        _validate_ref_placeholders(url, f"{path}.url")
        try:
            _validate_http_url(url, transport.value)
        except ValueError as exc:
            raise ExportImportValidationError(
                f"Invalid URL in {path}.url: {exc}", details={"field": f"{path}.url"}
            ) from exc
        headers_refs = _validate_str_dict(raw.get("headers_refs", {}), f"{path}.headers_refs")

    accept_encoding_identity = _validate_bool(
        raw.get("accept_encoding_identity", False),
        f"{path}.accept_encoding_identity",
    )
    oauth_config = raw.get("oauth_config")
    if oauth_config is not None and not isinstance(oauth_config, Mapping):
        raise ExportImportValidationError(
            f"{path}.oauth_config must be a mapping or null",
            details={"field": f"{path}.oauth_config"},
        )
    session_mode = _validate_enum(
        raw.get("session_mode", SessionMode.SHARED_POOL.value),
        SessionMode,
        f"{path}.session_mode",
    )
    startup_mode = _validate_enum(
        raw.get("startup_mode", StartupMode.EAGER.value),
        StartupMode,
        f"{path}.startup_mode",
    )
    request_timeout_s = _validate_int_range(
        raw.get("request_timeout_s", 60), 1, 3600, f"{path}.request_timeout_s"
    )
    ping_interval_s = _validate_int_range(
        raw.get("ping_interval_s", 30), 0, 3600, f"{path}.ping_interval_s"
    )
    max_sessions = _validate_int_range(
        raw.get("max_sessions", 3), 1, 64, f"{path}.max_sessions"
    )
    restart_policy = _validate_enum(
        raw.get("restart_policy", RestartPolicy.ON_FAILURE.value),
        RestartPolicy,
        f"{path}.restart_policy",
    )
    tags = _validate_str_list(raw.get("tags", []), f"{path}.tags")

    return {
        "slug": slug,
        "display_name": display_name,
        "transport": transport.value,
        "enabled": enabled,
        "command": command,
        "args": args,
        "cwd": cwd,
        "env_refs": env_refs,
        "url": url,
        "headers_refs": headers_refs,
        "accept_encoding_identity": accept_encoding_identity,
        "oauth_config": dict(oauth_config) if oauth_config is not None else None,
        "session_mode": session_mode.value,
        "startup_mode": startup_mode.value,
        "request_timeout_s": request_timeout_s,
        "ping_interval_s": ping_interval_s,
        "max_sessions": max_sessions,
        "restart_policy": restart_policy.value,
        "tags": tags,
    }


def _normalize_machine_entry(raw: Any, idx: int) -> dict[str, Any]:
    path = f"machines[{idx}]"
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(f"{path} must be a mapping", details={"field": path})
    slug = _validate_slug_value(raw.get("slug"), f"{path}.slug")
    display_name = _validate_non_empty_str(raw.get("display_name"), f"{path}.display_name")
    raw_os = raw.get("os_hint")
    os_hint = (
        _validate_enum(raw_os, OsHint, f"{path}.os_hint").value if raw_os is not None else None
    )
    allowed_cidrs = _validate_cidrs(raw.get("allowed_cidrs"), f"{path}.allowed_cidrs")
    enabled = _validate_bool(raw.get("enabled", True), f"{path}.enabled")
    return {
        "slug": slug,
        "display_name": display_name,
        "os_hint": os_hint,
        "allowed_cidrs": allowed_cidrs,
        "enabled": enabled,
    }


def _normalize_agent_entry(raw: Any, idx: int) -> dict[str, Any]:
    path = f"agents[{idx}]"
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(f"{path} must be a mapping", details={"field": path})
    machine_slug = _validate_slug_value(raw.get("machine_slug"), f"{path}.machine_slug")
    slug = _validate_slug_value(raw.get("slug"), f"{path}.slug")
    display_name = _validate_non_empty_str(raw.get("display_name"), f"{path}.display_name")
    client_type = _validate_enum(
        raw.get("client_type", ClientType.CUSTOM.value),
        ClientType,
        f"{path}.client_type",
    )
    discovery_mode = _validate_enum(
        raw.get("discovery_mode", DiscoveryMode.DIRECT.value),
        DiscoveryMode,
        f"{path}.discovery_mode",
    )
    pinned_tools = _validate_str_list(raw.get("pinned_tools", []), f"{path}.pinned_tools")
    enabled = _validate_bool(raw.get("enabled", True), f"{path}.enabled")
    return {
        "machine_slug": machine_slug,
        "slug": slug,
        "display_name": display_name,
        "client_type": client_type.value,
        "discovery_mode": discovery_mode.value,
        "pinned_tools": pinned_tools,
        "enabled": enabled,
    }


def _normalize_rule_entry(raw: Any, idx: int) -> dict[str, Any]:
    path = f"rules[{idx}]"
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(f"{path} must be a mapping", details={"field": path})
    scope_type = _validate_enum(raw.get("scope_type"), RuleScopeType, f"{path}.scope_type")
    machine_slug = _validate_slug_value(raw.get("machine_slug"), f"{path}.machine_slug")
    raw_agent_slug = raw.get("agent_slug")
    if scope_type == RuleScopeType.AGENT:
        agent_slug: str | None = _validate_slug_value(raw_agent_slug, f"{path}.agent_slug")
    else:
        if raw_agent_slug is not None:
            raise ExportImportValidationError(
                f"{path}.agent_slug must be null for machine-scoped rules",
                details={"field": f"{path}.agent_slug"},
            )
        agent_slug = None
    server_slug = _validate_slug_value(raw.get("server_slug"), f"{path}.server_slug")
    capability_type = _validate_enum(
        raw.get("capability_type", CapabilityType.ALL.value),
        CapabilityType,
        f"{path}.capability_type",
    )
    target_pattern = _validate_non_empty_str(
        raw.get("target_pattern", "*"), f"{path}.target_pattern"
    )
    if capability_type == CapabilityType.ALL and target_pattern != "*":
        raise ExportImportValidationError(
            f"{path}.target_pattern must be '*' when capability_type is '*'",
            details={"field": f"{path}.target_pattern"},
        )
    effect = _validate_enum(raw.get("effect"), RuleEffect, f"{path}.effect")
    return {
        "scope_type": scope_type.value,
        "machine_slug": machine_slug,
        "agent_slug": agent_slug,
        "server_slug": server_slug,
        "capability_type": capability_type.value,
        "target_pattern": target_pattern,
        "effect": effect.value,
    }


def _normalize_settings_subset(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise ExportImportValidationError(
            "settings must be a mapping", details={"field": "settings"}
        )
    normalized: dict[str, Any] = {}
    if "bind_host" in raw:
        normalized["bind_host"] = _validate_non_empty_str(
            raw["bind_host"], "settings.bind_host"
        )
    if "bind_port" in raw:
        normalized["bind_port"] = _validate_int_range(
            raw["bind_port"], 1, 65535, "settings.bind_port"
        )
    if "lan_mode_enabled" in raw:
        normalized["lan_mode_enabled"] = _validate_bool(
            raw["lan_mode_enabled"], "settings.lan_mode_enabled"
        )
    if "allowed_hosts" in raw:
        normalized["allowed_hosts_json"] = json.dumps(
            _validate_str_list(raw["allowed_hosts"], "settings.allowed_hosts")
        )
    if "allowed_origins" in raw:
        normalized["allowed_origins_json"] = json.dumps(
            _validate_str_list(raw["allowed_origins"], "settings.allowed_origins")
        )
    if "tls_enabled" in raw:
        normalized["tls_enabled"] = _validate_bool(raw["tls_enabled"], "settings.tls_enabled")
    if "admin_session_ttl_hours" in raw:
        normalized["admin_session_ttl_hours"] = _validate_int_range(
            raw["admin_session_ttl_hours"], 1, 8760, "settings.admin_session_ttl_hours"
        )
    if "global_max_sessions" in raw:
        normalized["global_max_sessions"] = _validate_int_range(
            raw["global_max_sessions"], 1, 512, "settings.global_max_sessions"
        )
    if "idle_session_timeout_s" in raw:
        normalized["idle_session_timeout_s"] = _validate_int_range(
            raw["idle_session_timeout_s"], 30, 86400, "settings.idle_session_timeout_s"
        )
    if "audit_retention_days" in raw:
        normalized["audit_retention_days"] = _validate_int_range(
            raw["audit_retention_days"], 1, 3650, "settings.audit_retention_days"
        )
    if "audit_max_rows" in raw:
        normalized["audit_max_rows"] = _validate_int_range(
            raw["audit_max_rows"], 1000, 10000000, "settings.audit_max_rows"
        )
    if "update_check_enabled" in raw:
        normalized["update_check_enabled"] = _validate_bool(
            raw["update_check_enabled"], "settings.update_check_enabled"
        )
    if "theme_preference" in raw:
        normalized["theme_preference"] = _validate_enum(
            raw["theme_preference"], ThemePreference, "settings.theme_preference"
        ).value
    return normalized


def parse_and_validate_import_document(
    content: str,
    *,
    format: Literal["yaml", "json"] = "yaml",
) -> dict[str, Any]:
    """Parse and validate a declarative YAML/JSON import document without DB writes."""
    if not isinstance(content, str) or not content.strip():
        raise ExportImportValidationError("Import content must be a non-empty string")
    if format == "json":
        try:
            doc = json.loads(content)
        except json.JSONDecodeError as exc:
            raise ExportImportValidationError(f"Invalid JSON import document: {exc}") from exc
    elif format == "yaml":
        doc = load_yaml(content)
    else:
        raise ExportImportValidationError(f"Unsupported import format {format!r}")

    if not isinstance(doc, Mapping):
        raise ExportImportValidationError("Import document root must be a mapping/object")

    _scan_for_forbidden_keys(doc)

    schema_version = doc.get("schema_version")
    if isinstance(schema_version, bool) or schema_version != SCHEMA_VERSION:
        raise ExportImportValidationError(
            f"Unsupported schema_version {schema_version!r}; expected {SCHEMA_VERSION}",
            details={"field": "schema_version"},
        )

    raw_servers = doc.get("servers", [])
    if not isinstance(raw_servers, list):
        raise ExportImportValidationError("servers must be a list", details={"field": "servers"})
    servers = [_normalize_server_entry(item, idx) for idx, item in enumerate(raw_servers)]
    seen_server_slugs: set[str] = set()
    for srv in servers:
        if srv["slug"] in seen_server_slugs:
            raise ExportImportValidationError(
                f"Duplicate server slug {srv['slug']!r} in import document",
                details={"field": "servers"},
            )
        seen_server_slugs.add(srv["slug"])

    raw_machines = doc.get("machines", [])
    if not isinstance(raw_machines, list):
        raise ExportImportValidationError("machines must be a list", details={"field": "machines"})
    machines = [_normalize_machine_entry(item, idx) for idx, item in enumerate(raw_machines)]
    seen_machine_slugs: set[str] = set()
    for machine in machines:
        if machine["slug"] in seen_machine_slugs:
            raise ExportImportValidationError(
                f"Duplicate machine slug {machine['slug']!r} in import document",
                details={"field": "machines"},
            )
        seen_machine_slugs.add(machine["slug"])

    raw_agents = doc.get("agents", [])
    if not isinstance(raw_agents, list):
        raise ExportImportValidationError("agents must be a list", details={"field": "agents"})
    agents = [_normalize_agent_entry(item, idx) for idx, item in enumerate(raw_agents)]
    seen_agents: set[tuple[str, str]] = set()
    for ag in agents:
        key = (ag["machine_slug"], ag["slug"])
        if key in seen_agents:
            raise ExportImportValidationError(
                f"Duplicate agent {key!r} in import document",
                details={"field": "agents"},
            )
        seen_agents.add(key)

    raw_rules = doc.get("rules", [])
    if not isinstance(raw_rules, list):
        raise ExportImportValidationError("rules must be a list", details={"field": "rules"})
    rules = [_normalize_rule_entry(item, idx) for idx, item in enumerate(raw_rules)]

    raw_secrets = doc.get("secrets_required", [])
    if not isinstance(raw_secrets, list):
        raise ExportImportValidationError(
            "secrets_required must be a list", details={"field": "secrets_required"}
        )
    secrets_required: list[dict[str, str | None]] = []
    for idx, item in enumerate(raw_secrets):
        if not isinstance(item, Mapping):
            raise ExportImportValidationError(
                f"secrets_required[{idx}] must be a mapping",
                details={"field": f"secrets_required[{idx}]"},
            )
        if "value" in item or "secret" in item:
            raise ExportImportValidationError(
                f"secrets_required[{idx}] must not contain secret values",
                details={"field": f"secrets_required[{idx}]"},
            )
        raw_name = item.get("name")
        if not isinstance(raw_name, str):
            raise ExportImportValidationError(
                f"secrets_required[{idx}].name must be a string",
                details={"field": f"secrets_required[{idx}].name"},
            )
        try:
            validate_secret_name(raw_name)
        except InvalidSecretNameError as exc:
            raise ExportImportValidationError(
                f"Invalid secret name in secrets_required[{idx}]: {exc}",
                details={"field": f"secrets_required[{idx}].name"},
            ) from exc
        raw_desc = item.get("description")
        if raw_desc is not None and not isinstance(raw_desc, str):
            raise ExportImportValidationError(
                f"secrets_required[{idx}].description must be a string or null",
                details={"field": f"secrets_required[{idx}].description"},
            )
        secrets_required.append({"name": raw_name, "description": raw_desc})

    settings_subset = _normalize_settings_subset(doc.get("settings"))

    return {
        "schema_version": SCHEMA_VERSION,
        "servers": servers,
        "machines": machines,
        "agents": agents,
        "rules": rules,
        "secrets_required": secrets_required,
        "settings": settings_subset,
    }


# ---------------------------------------------------------------------------
# Atomic Import Execution + Post-Commit Runtime Sync
# ---------------------------------------------------------------------------


def _resolve_server_spec(server: UpstreamServer, vault_resolver: VaultResolver) -> UpstreamSpec:
    resolved_env = vault_resolver.resolve_mapping(_safe_json_loads(server.env_refs_json, {}))
    resolved_headers = vault_resolver.resolve_mapping(
        _safe_json_loads(server.headers_refs_json, {})
    )
    resolved_command = (
        vault_resolver.resolve_string(server.command) if server.command is not None else None
    )
    resolved_args = [
        vault_resolver.resolve_string(arg) for arg in _safe_json_loads(server.args_json, [])
    ]
    resolved_cwd = vault_resolver.resolve_string(server.cwd) if server.cwd is not None else None
    resolved_url = vault_resolver.resolve_string(server.url) if server.url is not None else None
    return UpstreamSpec(
        slug=server.slug,
        transport=cast(UpstreamTransportKind, server.transport.value),
        command=resolved_command,
        args=tuple(resolved_args),
        cwd=resolved_cwd,
        env=resolved_env,
        url=resolved_url,
        headers=resolved_headers,
        accept_encoding_identity=server.accept_encoding_identity,
        session_mode=cast(SessionModeKind, server.session_mode.value),
        request_timeout_s=server.request_timeout_s,
        max_sessions=server.max_sessions,
        startup_mode=cast(StartupModeKind, server.startup_mode.value),
        restart_policy=cast(RestartPolicyKind, server.restart_policy.value),
    )


async def _sync_registry_after_import(
    *,
    conn: aiosqlite.Connection,
    registry: UpstreamRegistry,
    vault_resolver: VaultResolver | None,
    pool_health_adapter: PoolHealthAdapter | None,
    supervisor: UpstreamSupervisor | None,
    redactor: SecretRedactor,
    removed_slugs: Sequence[str],
    changed_slugs: Sequence[str],
) -> None:
    for slug in removed_slugs:
        with suppress(Exception):
            await registry.remove_upstream(slug, broadcast=False, wait_for_drain=False)

    if vault_resolver is not None and changed_slugs:
        server_repo = UpstreamServerRepository(conn)
        for slug in changed_slugs:
            srv = await server_repo.get_by_slug(slug)
            if srv is None or not srv.enabled:
                with suppress(Exception):
                    await registry.remove_upstream(slug, broadcast=False, wait_for_drain=False)
                continue
            try:
                spec = _resolve_server_spec(srv, vault_resolver)
                await registry.add_upstream(
                    spec,
                    server_id=srv.id,
                    sync_catalog=(srv.startup_mode == StartupMode.EAGER),
                    broadcast=False,
                    replace_if_exists=True,
                )
                if (
                    supervisor is not None
                    and pool_health_adapter is not None
                    and spec.transport == "stdio"
                ):
                    with suppress(Exception):
                        tracker = pool_health_adapter.get_tracker(spec.slug)

                        async def _ping(s: str = spec.slug) -> bool:
                            async with pool_health_adapter.acquire_shared(s) as client, client:
                                return bool(await client.ping())

                        ping_fn = _ping if spec.session_mode == "shared_pool" else None
                        supervisor.register(tracker, ping_fn=ping_fn)
            except Exception as exc:
                err_msg = redactor.scrub_str(str(exc))
                if pool_health_adapter is not None:
                    with suppress(Exception):
                        tracker = pool_health_adapter.get_tracker(srv.slug)
                        tracker.transition_to(
                            UpstreamHealthState.FAILED,
                            reason=f"import_sync_failed:{err_msg}",
                            allow_same=True,
                        )

    await registry.notify_policy_changed()


_CONN_IMPORT_LOCKS: weakref.WeakKeyDictionary[aiosqlite.Connection, asyncio.Lock] = (
    weakref.WeakKeyDictionary()
)


def _get_conn_import_lock(conn: aiosqlite.Connection) -> asyncio.Lock:
    """Return the per-connection `asyncio.Lock` serializing `import_config` transactions."""
    lock = _CONN_IMPORT_LOCKS.get(conn)
    if lock is None:
        lock = asyncio.Lock()
        _CONN_IMPORT_LOCKS[conn] = lock
    return lock


async def import_config(
    conn: aiosqlite.Connection,
    *,
    content: str,
    format: Literal["yaml", "json"] = "yaml",
    mode: Literal["merge", "replace"] = "merge",
    collision_policy: Literal["replace", "skip", "rename"] = "replace",
    dry_run: bool = False,
    vault_resolver: VaultResolver | None = None,
    policy_engine: PolicyEngine | None = None,
    registry: UpstreamRegistry | None = None,
    pool_health_adapter: PoolHealthAdapter | None = None,
    supervisor: UpstreamSupervisor | None = None,
    redactor: SecretRedactor | None = None,
    discovery_middleware: Any | None = None,
    event_bus: Any | None = None,
) -> ImportResult:
    """Validate and atomically import a declarative YAML/JSON configuration."""
    if mode not in ("merge", "replace"):
        raise ExportImportValidationError(f"Unsupported import mode {mode!r}")
    if collision_policy not in ("replace", "skip", "rename"):
        raise ExportImportValidationError(f"Unsupported collision_policy {collision_policy!r}")

    doc = parse_and_validate_import_document(content, format=format)

    servers_added = 0
    servers_updated = 0
    machines_added = 0
    machines_updated = 0
    agents_added = 0
    agents_updated = 0
    rules_applied = 0

    removed_server_slugs: list[str] = []
    changed_server_slugs: list[str] = []
    now = utc_now_iso()

    import_lock = _get_conn_import_lock(conn)
    await import_lock.acquire()
    try:
        if not conn.in_transaction:
            await conn.execute("BEGIN IMMEDIATE")

        existing_servers = await UpstreamServerRepository(conn).list_all()
        existing_machines = await MachineRepository(conn).list_all()
        existing_agents = await AgentRepository(conn).list_all()

        if mode == "replace":
            removed_server_slugs = [s.slug for s in existing_servers]
            await conn.execute("DELETE FROM access_rules")
            await conn.execute("DELETE FROM agents")
            await conn.execute("DELETE FROM machines")
            await conn.execute("DELETE FROM upstream_servers")
            existing_server_by_slug: dict[str, UpstreamServer] = {}
            existing_machine_by_slug = {}
            existing_agent_by_key = {}
        else:
            existing_server_by_slug = {s.slug: s for s in existing_servers}
            existing_machine_by_slug = {m.slug: m for m in existing_machines}
            machine_id_to_slug = {m.id: m.slug for m in existing_machines}
            existing_agent_by_key = {
                (machine_id_to_slug[ag.machine_id], ag.slug): ag
                for ag in existing_agents
                if ag.machine_id in machine_id_to_slug
            }

        # Slug -> DB ID resolution maps (supports rename collision mapping)
        server_id_map: dict[str, str] = {s.slug: s.id for s in existing_server_by_slug.values()}
        taken_server_slugs = set(existing_server_by_slug.keys())

        for srv in doc["servers"]:
            orig_slug = srv["slug"]
            existing_srv = existing_server_by_slug.get(orig_slug)
            if existing_srv is not None:
                if collision_policy == "skip":
                    server_id_map[orig_slug] = existing_srv.id
                    continue
                if collision_policy == "replace":
                    await conn.execute(
                        """
                        UPDATE upstream_servers
                        SET display_name = ?, transport = ?, enabled = ?,
                            command = ?, args_json = ?, cwd = ?, env_refs_json = ?,
                            url = ?, headers_refs_json = ?, accept_encoding_identity = ?,
                            oauth_config_json = ?, session_mode = ?, startup_mode = ?,
                            request_timeout_s = ?, ping_interval_s = ?, max_sessions = ?,
                            restart_policy = ?, tags_json = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            srv["display_name"],
                            srv["transport"],
                            int(srv["enabled"]),
                            srv["command"],
                            json.dumps(srv["args"]),
                            srv["cwd"],
                            json.dumps(srv["env_refs"]),
                            srv["url"],
                            json.dumps(srv["headers_refs"]),
                            int(srv["accept_encoding_identity"]),
                            (
                                json.dumps(srv["oauth_config"])
                                if srv["oauth_config"] is not None
                                else None
                            ),
                            srv["session_mode"],
                            srv["startup_mode"],
                            srv["request_timeout_s"],
                            srv["ping_interval_s"],
                            srv["max_sessions"],
                            srv["restart_policy"],
                            json.dumps(srv["tags"]),
                            now,
                            existing_srv.id,
                        ),
                    )
                    servers_updated += 1
                    server_id_map[orig_slug] = existing_srv.id
                    changed_server_slugs.append(orig_slug)
                    continue
                target_slug = _generate_renamed_slug(orig_slug, taken_server_slugs)
            else:
                target_slug = orig_slug

            taken_server_slugs.add(target_slug)
            sid = new_uuid7()
            await conn.execute(
                """
                INSERT INTO upstream_servers (
                    id, slug, display_name, transport, enabled,
                    command, args_json, cwd, env_refs_json,
                    url, headers_refs_json, accept_encoding_identity, oauth_config_json,
                    session_mode, startup_mode, request_timeout_s, ping_interval_s,
                    max_sessions, restart_policy, tags_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sid,
                    target_slug,
                    srv["display_name"],
                    srv["transport"],
                    int(srv["enabled"]),
                    srv["command"],
                    json.dumps(srv["args"]),
                    srv["cwd"],
                    json.dumps(srv["env_refs"]),
                    srv["url"],
                    json.dumps(srv["headers_refs"]),
                    int(srv["accept_encoding_identity"]),
                    json.dumps(srv["oauth_config"]) if srv["oauth_config"] is not None else None,
                    srv["session_mode"],
                    srv["startup_mode"],
                    srv["request_timeout_s"],
                    srv["ping_interval_s"],
                    srv["max_sessions"],
                    srv["restart_policy"],
                    json.dumps(srv["tags"]),
                    now,
                    now,
                ),
            )
            servers_added += 1
            server_id_map[orig_slug] = sid
            changed_server_slugs.append(target_slug)

        machine_id_map: dict[str, str] = {m.slug: m.id for m in existing_machine_by_slug.values()}
        machine_target_slug_map: dict[str, str] = {
            m.slug: m.slug for m in existing_machine_by_slug.values()
        }
        taken_machine_slugs = set(existing_machine_by_slug.keys())

        for machine in doc["machines"]:
            orig_slug = machine["slug"]
            existing_machine = existing_machine_by_slug.get(orig_slug)
            cidrs_json = (
                json.dumps(machine["allowed_cidrs"])
                if machine["allowed_cidrs"] is not None
                else None
            )
            if existing_machine is not None:
                if collision_policy == "skip":
                    machine_id_map[orig_slug] = existing_machine.id
                    machine_target_slug_map[orig_slug] = existing_machine.slug
                    continue
                if collision_policy == "replace":
                    await conn.execute(
                        """
                        UPDATE machines
                        SET display_name = ?, os_hint = ?, allowed_cidrs_json = ?,
                            enabled = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            machine["display_name"],
                            machine["os_hint"],
                            cidrs_json,
                            int(machine["enabled"]),
                            now,
                            existing_machine.id,
                        ),
                    )
                    machines_updated += 1
                    machine_id_map[orig_slug] = existing_machine.id
                    machine_target_slug_map[orig_slug] = existing_machine.slug
                    continue
                target_slug = _generate_renamed_slug(orig_slug, taken_machine_slugs)
            else:
                target_slug = orig_slug

            taken_machine_slugs.add(target_slug)
            mid = new_uuid7()
            await conn.execute(
                """
                INSERT INTO machines (
                    id, slug, display_name, os_hint, allowed_cidrs_json,
                    enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    mid,
                    target_slug,
                    machine["display_name"],
                    machine["os_hint"],
                    cidrs_json,
                    int(machine["enabled"]),
                    now,
                    now,
                ),
            )
            machines_added += 1
            machine_id_map[orig_slug] = mid
            machine_target_slug_map[orig_slug] = target_slug

        agent_id_map: dict[tuple[str, str], str] = {
            k: v.id for k, v in existing_agent_by_key.items()
        }
        taken_agent_slugs_by_machine: dict[str, set[str]] = {}
        for m_slug, a_slug in existing_agent_by_key:
            taken_agent_slugs_by_machine.setdefault(m_slug, set()).add(a_slug)

        for ag in doc["agents"]:
            orig_m_slug = ag["machine_slug"]
            if orig_m_slug not in machine_id_map:
                raise ExportImportValidationError(
                    f"Agent {ag['slug']!r} references unknown machine {orig_m_slug!r}",
                    details={"field": "agents"},
                )
            target_mid = machine_id_map[orig_m_slug]
            target_m_slug = machine_target_slug_map[orig_m_slug]
            orig_a_slug = ag["slug"]
            existing_ag = existing_agent_by_key.get((target_m_slug, orig_a_slug))
            taken_for_machine = taken_agent_slugs_by_machine.setdefault(target_m_slug, set())

            if existing_ag is not None:
                if collision_policy == "skip":
                    agent_id_map[(orig_m_slug, orig_a_slug)] = existing_ag.id
                    continue
                if collision_policy == "replace":
                    await conn.execute(
                        """
                        UPDATE agents
                        SET display_name = ?, client_type = ?, discovery_mode = ?,
                            pinned_tools_json = ?, enabled = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            ag["display_name"],
                            ag["client_type"],
                            ag["discovery_mode"],
                            json.dumps(ag["pinned_tools"]),
                            int(ag["enabled"]),
                            now,
                            existing_ag.id,
                        ),
                    )
                    agents_updated += 1
                    agent_id_map[(orig_m_slug, orig_a_slug)] = existing_ag.id
                    continue
                target_a_slug = _generate_renamed_slug(orig_a_slug, taken_for_machine)
            else:
                target_a_slug = orig_a_slug

            taken_for_machine.add(target_a_slug)
            aid = new_uuid7()
            await conn.execute(
                """
                INSERT INTO agents (
                    id, machine_id, slug, display_name, client_type,
                    discovery_mode, pinned_tools_json, enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    aid,
                    target_mid,
                    target_a_slug,
                    ag["display_name"],
                    ag["client_type"],
                    ag["discovery_mode"],
                    json.dumps(ag["pinned_tools"]),
                    int(ag["enabled"]),
                    now,
                    now,
                ),
            )
            agents_added += 1
            agent_id_map[(orig_m_slug, orig_a_slug)] = aid

        for rule in doc["rules"]:
            srv_slug = rule["server_slug"]
            if srv_slug not in server_id_map:
                raise ExportImportValidationError(
                    f"Rule references unknown server {srv_slug!r}",
                    details={"field": "rules"},
                )
            server_id = server_id_map[srv_slug]
            if rule["scope_type"] == RuleScopeType.MACHINE.value:
                m_slug = rule["machine_slug"]
                if m_slug not in machine_id_map:
                    raise ExportImportValidationError(
                        f"Rule references unknown machine {m_slug!r}",
                        details={"field": "rules"},
                    )
                scope_id = machine_id_map[m_slug]
            else:
                ag_key = (rule["machine_slug"], rule["agent_slug"])
                if ag_key not in agent_id_map:
                    raise ExportImportValidationError(
                        f"Rule references unknown agent {ag_key!r}",
                        details={"field": "rules"},
                    )
                scope_id = agent_id_map[ag_key]

            if collision_policy == "skip":
                cur = await conn.execute(
                    """
                    SELECT 1 FROM access_rules
                    WHERE scope_type = ? AND scope_id = ? AND server_id = ?
                      AND capability_type = ? AND target_pattern = ?
                    """,
                    (
                        rule["scope_type"],
                        scope_id,
                        server_id,
                        rule["capability_type"],
                        rule["target_pattern"],
                    ),
                )
                exists = await cur.fetchone()
                await cur.close()
                if exists is not None:
                    continue

            await conn.execute(
                """
                INSERT INTO access_rules (
                    id, scope_type, scope_id, server_id,
                    capability_type, target_pattern, effect, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(scope_type, scope_id, server_id, capability_type, target_pattern)
                DO UPDATE SET effect = excluded.effect
                """,
                (
                    new_uuid7(),
                    rule["scope_type"],
                    scope_id,
                    server_id,
                    rule["capability_type"],
                    rule["target_pattern"],
                    rule["effect"],
                    now,
                ),
            )
            rules_applied += 1

        if doc["settings"] is not None:
            settings_fields = doc["settings"]
            if settings_fields:
                assignments: list[str] = []
                params: list[Any] = []
                for col, val in settings_fields.items():
                    assignments.append(f"{col} = ?")
                    params.append(int(val) if isinstance(val, bool) else val)
                assignments.append("updated_at = ?")
                params.append(now)
                await conn.execute(
                    f"UPDATE app_settings SET {', '.join(assignments)} WHERE id = 1",
                    params,
                )

        if dry_run:
            await conn.rollback()
        else:
            await conn.commit()
    except Exception:
        await conn.rollback()
        raise
    finally:
        import_lock.release()

    # Compute missing_secrets without ever returning or logging secret values
    referenced_secrets: set[str] = set()
    _collect_secret_refs(doc["servers"], referenced_secrets)
    for sec in doc["secrets_required"]:
        referenced_secrets.add(sec["name"])

    missing_secrets: list[str] = []
    if vault_resolver is not None:
        for name in sorted(referenced_secrets):
            try:
                vault_resolver.resolve_secret(name)
            except SecretNotFoundError:
                missing_secrets.append(name)

    if not dry_run:
        if policy_engine is not None:
            await policy_engine.reload(
                server_repo=UpstreamServerRepository(conn),
                machine_repo=MachineRepository(conn),
                agent_repo=AgentRepository(conn),
                token_repo=ClientTokenRepository(conn),
                rule_repo=AccessRuleRepository(conn),
            )
        if discovery_middleware is not None and hasattr(discovery_middleware, "manager"):
            mgr = discovery_middleware.manager
            if hasattr(mgr, "invalidate_all"):
                mgr.invalidate_all()
        if registry is not None:
            await _sync_registry_after_import(
                conn=conn,
                registry=registry,
                vault_resolver=vault_resolver,
                pool_health_adapter=pool_health_adapter,
                supervisor=supervisor,
                redactor=redactor or global_redactor,
                removed_slugs=removed_server_slugs,
                changed_slugs=changed_server_slugs,
            )
        if event_bus is not None and hasattr(event_bus, "publish"):
            event_bus.publish(
                "policy.changed",
                {"source": "backup_import", "mode": mode},
            )

    return ImportResult(
        dry_run=dry_run,
        mode=mode,
        servers_added=servers_added,
        servers_updated=servers_updated,
        machines_added=machines_added,
        machines_updated=machines_updated,
        agents_added=agents_added,
        agents_updated=agents_updated,
        rules_applied=rules_applied,
        missing_secrets=missing_secrets,
    )


# ---------------------------------------------------------------------------
# Online SQLite Backup
# ---------------------------------------------------------------------------


def create_sqlite_backup(source_db_path: Path, dest_db_path: Path) -> Path:
    """Create a consistent online SQLite backup using `sqlite3.Connection.backup()`."""
    if not source_db_path.exists():
        raise FileNotFoundError(f"Source SQLite database not found: {source_db_path}")

    dest_db_path.parent.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(dest_db_path.parent)

    src_conn = sqlite3.connect(str(source_db_path), timeout=5.0)
    dst_conn = sqlite3.connect(str(dest_db_path))
    try:
        src_conn.backup(dst_conn)
        dst_conn.commit()
    finally:
        dst_conn.close()
        src_conn.close()

    os.chmod(dest_db_path, 0o600)
    enforce_private_file_mode(dest_db_path)
    return dest_db_path


__all__ = [
    "SCHEMA_VERSION",
    "ExportImportConflictError",
    "ExportImportValidationError",
    "ImportResult",
    "build_export_document",
    "create_sqlite_backup",
    "dump_yaml",
    "export_config",
    "import_config",
    "load_yaml",
    "parse_and_validate_import_document",
]
