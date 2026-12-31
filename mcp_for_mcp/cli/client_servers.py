"""Find MCP servers already configured in local clients and plan moving them to the gateway.

An entry is only planned when the gateway can run it exactly as the client did. Everything else
is reported with a reason and stays where it is.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path, PurePath
from typing import Any
from urllib.parse import urlsplit

from mcp_for_mcp.cli.onboard_clients import (
    CLIENT_SPECS_BY_ID,
    ConfigMergeError,
    DetectedClient,
    gateway_entry_key,
    read_server_entries,
)
from mcp_for_mcp.config import enforce_private_file_mode, ensure_data_dir
from mcp_for_mcp.importers.parsers import ServerSpecDraft, _build_draft
from mcp_for_mcp.importers.secret_detector import detect_and_rewrite_secrets

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

_CLIENT_TOKEN_RE = re.compile(r"\bmfm_[a-z0-9]{8}_[A-Za-z0-9_-]{43}")
# ${VAR}, ${input:id}, {env:VAR}, {file:path} and a bare $VAR are filled in by the client itself.
_CLIENT_VARIABLE_RE = re.compile(r"\$\{|\{(?:env|file):|^\$[A-Za-z_][A-Za-z0-9_]*$")
_TOOL_LIMIT_KEYS = (
    "disabledTools",
    "disabled_tools",
    "enabledTools",
    "enabled_tools",
    "excludeTools",
    "includeTools",
)
_CLIENT_ONLY_KEYS = (
    "auth",
    "authProviderType",
    "envFile",
    "env_http_headers",
    "env_vars",
    "headersHelper",
    "oauth",
)


@dataclass(frozen=True, slots=True)
class ClientEntry:
    """One server entry in one client's config file."""

    client: DetectedClient
    key: str
    raw: dict[str, Any]


@dataclass(frozen=True, slots=True)
class LeftAlone:
    """An entry that is not moved to the gateway, and why."""

    client: DetectedClient
    key: str
    reason: str


@dataclass(slots=True)
class PlannedServer:
    """A distinct server to run in the gateway, and every client entry that defines it."""

    slug: str
    draft: ServerSpecDraft
    entries: list[ClientEntry] = field(default_factory=list)

    @property
    def client_names(self) -> list[str]:
        return list(dict.fromkeys(e.client.spec.display_name for e in self.entries))


@dataclass(slots=True)
class DiscoveredServers:
    planned: list[PlannedServer] = field(default_factory=list)
    left_alone: list[LeftAlone] = field(default_factory=list)
    project_only_count: int = 0


def _strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, Mapping):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def _is_gateway_entry(raw: Mapping[str, Any], gateway_port: int) -> bool:
    """True for entries that already lead to a gateway; importing one would create a loop."""
    command = raw.get("command")
    if isinstance(command, str) and PurePath(command).stem in ("mcp-for-mcp", "mfm"):
        return True
    for text in _strings(raw):
        if _CLIENT_TOKEN_RE.search(text):
            return True
        if text.startswith(("http://", "https://")):
            try:
                parts = urlsplit(text)
                if parts.hostname in LOOPBACK_HOSTS and parts.port == gateway_port:
                    return True
            except ValueError:
                continue
    return False


def remote_gateway_url(
    client: DetectedClient,
    server_name: str,
    *,
    own_host: str = "127.0.0.1",
) -> str | None:
    """Return the URL when the client already uses a gateway on another machine."""
    raw = read_server_entries(client).get(gateway_entry_key(client, server_name))
    for text in _strings(raw):
        if text.startswith(("http://", "https://")):
            try:
                host = urlsplit(text).hostname
            except ValueError:
                continue
            if host and host != own_host and host not in LOOPBACK_HOSTS:
                return text
    return None


def local_gateway_entries(
    client: DetectedClient,
    server_name: str,
    *,
    own_host: str,
    port: int,
) -> dict[str, Any]:
    """Return the client's entries that connect it to the gateway on this machine."""
    default_key = gateway_entry_key(client, server_name)
    found: dict[str, Any] = {}
    for key, raw in read_server_entries(client).items():
        has_token = any(_CLIENT_TOKEN_RE.search(text) for text in _strings(raw))
        for text in _strings(raw):
            if not text.startswith(("http://", "https://")):
                continue
            try:
                parts = urlsplit(text)
                is_local = parts.hostname in LOOPBACK_HOSTS or parts.hostname == own_host
                if is_local and (key == default_key or (has_token and parts.port == port)):
                    found[key] = raw
            except ValueError:
                continue
    return found


def _normalize_entry(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Translate client-specific field names into the shape the shared parser expects."""
    entry = dict(raw)
    command = entry.get("command")
    if isinstance(command, Mapping):  # older Zed layout
        entry["env"] = command.get("env") or entry.get("env")
        entry["args"] = command.get("args")
        entry["command"] = command.get("path")
    if isinstance(entry.get("httpUrl"), str):  # Gemini CLI: Streamable HTTP
        entry["url"] = entry["httpUrl"]
        entry["type"] = "http"
    elif isinstance(entry.get("serverUrl"), str):  # Windsurf
        entry["url"] = entry["serverUrl"]
    return entry


def _reason_to_leave(raw: Mapping[str, Any]) -> str | None:
    if raw.get("enabled") is False or raw.get("disabled") is True:
        return "it is turned off"
    if any(raw.get(key) for key in _TOOL_LIMIT_KEYS):
        return "it limits which tools can be used, and the gateway would not know those limits"
    if any(_CLIENT_VARIABLE_RE.search(text) for text in _strings(raw)):
        return "it uses variables that only this app can fill in"
    for key in _CLIENT_ONLY_KEYS:
        if raw.get(key):
            return f"it uses the app-specific setting {key!r}"
    return None


def _fingerprint(draft: ServerSpecDraft) -> str:
    return json.dumps(
        [
            draft.transport.value,
            draft.command,
            draft.args,
            draft.cwd,
            draft.env_refs,
            draft.url,
            draft.headers_refs,
        ],
        sort_keys=True,
    )


def unique_slug(base: str, used: set[str]) -> str:
    candidate, idx = base, 2
    while candidate in used:
        suffix = f"-{idx}"
        candidate = f"{base[: 32 - len(suffix)].rstrip('-')}{suffix}"
        idx += 1
    used.add(candidate)
    return candidate


def _count_project_only(client: DetectedClient) -> int:
    """Count Claude Code servers that were added for one project only."""
    if client.spec.id != "claude-code" or not client.config_path.is_file():
        return 0
    try:
        projects = json.loads(client.config_path.read_text(encoding="utf-8")).get("projects")
    except (OSError, ValueError, AttributeError):
        return 0
    if not isinstance(projects, dict):
        return 0
    return sum(
        len(project["mcpServers"])
        for project in projects.values()
        if isinstance(project, dict) and isinstance(project.get("mcpServers"), dict)
    )


def discover_client_servers(
    clients: Iterable[DetectedClient],
    *,
    server_name: str,
    gateway_port: int,
) -> DiscoveredServers:
    """Collect servers from every client, merging entries that define the same server."""
    result = DiscoveredServers()
    by_fingerprint: dict[str, PlannedServer] = {}
    used_slugs: set[str] = set()

    for client in clients:
        result.project_only_count += _count_project_only(client)
        try:
            raw_entries = read_server_entries(client)
        except ConfigMergeError:
            continue  # onboarding reports unreadable configs for this client
        for key, raw in raw_entries.items():
            if key == gateway_entry_key(client, server_name):
                continue
            if not isinstance(raw, dict):
                result.left_alone.append(LeftAlone(client, key, "its settings are not readable"))
                continue
            if _is_gateway_entry(raw, gateway_port):
                continue
            reason = _reason_to_leave(raw)
            warnings: list[str] = []
            draft = (
                _build_draft(
                    source_key=key,
                    entry=_normalize_entry(raw),
                    warnings=warnings,
                    opencode_mode=client.spec.id == "opencode",
                    codex_mode=client.spec.id == "codex",
                )
                if reason is None
                else None
            )
            if draft is None or warnings:
                reason = reason or "it has no command or URL the gateway can use"
                result.left_alone.append(LeftAlone(client, key, reason))
                continue

            fingerprint = _fingerprint(draft)
            planned = by_fingerprint.get(fingerprint)
            if planned is None:
                slug = unique_slug(draft.slug, used_slugs)
                planned = PlannedServer(slug=slug, draft=replace(draft, slug=slug))
                by_fingerprint[fingerprint] = planned
                result.planned.append(planned)
            planned.entries.append(ClientEntry(client, key, raw))
    return result


def _same_refs(ours: Mapping[str, str], theirs: Any) -> bool:
    """Compare env/header maps; a value held in the vault only has to be a secret on both sides."""
    if not isinstance(theirs, Mapping) or set(ours) != set(theirs):
        return False
    return all(
        "${secret:" in str(theirs[key]) if "${secret:" in value else theirs[key] == value
        for key, value in ours.items()
    )


def find_existing_server(
    draft: ServerSpecDraft,
    gateway_servers: Iterable[Mapping[str, Any]],
) -> tuple[Mapping[str, Any] | None, bool]:
    """Find the gateway server that runs the same thing as ``draft``.

    Returns ``(server, certain)``. Stored secrets cannot be read back, so a match that involves
    one is not certain: the client entry may hold a different account's key.
    """
    detection = detect_and_rewrite_secrets(draft)
    rewritten = detection.draft
    for server in gateway_servers:
        if (
            server.get("transport") == rewritten.transport.value
            and (server.get("command") or None) == rewritten.command
            and list(server.get("args") or []) == rewritten.args
            and (server.get("cwd") or None) == rewritten.cwd
            and (server.get("url") or None) == rewritten.url
            and _same_refs(rewritten.env_refs, server.get("env_refs") or {})
            and _same_refs(rewritten.headers_refs, server.get("headers_refs") or {})
        ):
            return server, not detection.detected
    return None, False


@dataclass(frozen=True, slots=True)
class MovedEntries:
    """Original entries that `setup` removed from one config file, and the backup that has them."""

    client: DetectedClient
    backup_path: Path
    keys: tuple[str, ...]


def moved_entries_path(data_dir: Path) -> Path:
    return data_dir / "moved-entries.json"


def load_moved_entries(data_dir: Path) -> list[MovedEntries]:
    """Read what earlier `setup` runs moved. Raises ``ValueError`` when the record is damaged."""
    path = moved_entries_path(data_dir)
    if not path.is_file():
        return []
    try:
        return [
            MovedEntries(
                client=DetectedClient(
                    spec=CLIENT_SPECS_BY_ID[item["client"]],
                    detected=True,
                    config_path=Path(item["config_path"]),
                    detection_reasons=(),
                ),
                backup_path=Path(item["backup_path"]),
                keys=tuple(str(key) for key in item["keys"]),
            )
            for item in json.loads(path.read_text(encoding="utf-8"))
        ]
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError(f"{path} is damaged") from exc


def record_moved_entries(
    data_dir: Path,
    client: DetectedClient,
    *,
    backup_path: Path,
    keys: list[str],
) -> None:
    """Remember where removed entries can be found, so `uninstall` can put them back.

    Only names and the backup's location are stored. The entries may hold keys, so they are not
    copied anywhere else.
    """
    if not keys:
        return
    try:
        moved = load_moved_entries(data_dir)
    except ValueError as exc:
        raise OSError(str(exc)) from exc
    moved.append(MovedEntries(client, backup_path, tuple(keys)))
    payload = [
        {
            "client": item.client.spec.id,
            "config_path": str(item.client.config_path),
            "backup_path": str(item.backup_path),
            "keys": list(item.keys),
        }
        for item in moved
    ]
    ensure_data_dir(data_dir)
    path = moved_entries_path(data_dir)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    enforce_private_file_mode(path)


__all__ = [
    "LOOPBACK_HOSTS",
    "ClientEntry",
    "DiscoveredServers",
    "LeftAlone",
    "MovedEntries",
    "PlannedServer",
    "discover_client_servers",
    "find_existing_server",
    "load_moved_entries",
    "local_gateway_entries",
    "moved_entries_path",
    "record_moved_entries",
    "remote_gateway_url",
    "unique_slug",
]
