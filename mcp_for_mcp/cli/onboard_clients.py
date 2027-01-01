"""Client detection, config merging, backups, and atomic writes for `mcp-for-mcp onboard`."""

from __future__ import annotations

import contextlib
import copy
import json
import os
import re
import shutil
import sys
import tempfile
import tomllib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from mcp_for_mcp.cli.service import resolve_cli_command
from mcp_for_mcp.importers.parsers import opencode_1_entries, uses_opencode_2_layout

ConfigFormat = Literal["json", "jsonc", "toml"]
ConfigWriteStatus = Literal["configured", "error", "dry_run"]

MASKED_TOKEN_PLACEHOLDER = "<REDACTED>"

_BARE_TOML_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_VALID_SERVER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")


class ConfigMergeError(ValueError):
    """Raised when an existing client config cannot be safely parsed or merged."""


@dataclass(frozen=True, slots=True)
class ClientRoots:
    """Injectable filesystem/environment roots for deterministic cross-platform testing."""

    home_dir: Path
    cwd: Path
    platform: str = sys.platform
    xdg_config_home: Path | None = None
    appdata_dir: Path | None = None
    codex_home: Path | None = None
    path_env: str | None = None

    @classmethod
    def from_env(
        cls,
        env: Mapping[str, str] | None = None,
        *,
        cwd: Path | None = None,
        platform: str | None = None,
    ) -> ClientRoots:
        environ = os.environ if env is None else env
        plat = (platform if platform is not None else sys.platform).lower()
        if env is None:
            home_dir = Path.home()
        else:
            home_raw = environ.get("HOME", "").strip()
            if plat.startswith("win"):
                home_raw = environ.get("USERPROFILE", "").strip() or home_raw
            home_dir = Path(home_raw) if home_raw else Path.home()

        xdg_raw = environ.get("XDG_CONFIG_HOME", "").strip()
        appdata_raw = environ.get("APPDATA", "").strip()
        codex_raw = environ.get("CODEX_HOME", "").strip()
        path_raw = environ.get("PATH") if "PATH" in environ else None

        return cls(
            home_dir=home_dir,
            cwd=cwd if cwd is not None else Path.cwd(),
            platform=plat,
            xdg_config_home=Path(xdg_raw) if xdg_raw else None,
            appdata_dir=Path(appdata_raw) if appdata_raw else None,
            codex_home=Path(codex_raw) if codex_raw else None,
            path_env=path_raw,
        )

    @property
    def xdg(self) -> Path:
        return self.xdg_config_home or (self.home_dir / ".config")

    @property
    def appdata(self) -> Path:
        return self.appdata_dir or (self.home_dir / "AppData" / "Roaming")

    @property
    def codex_dir(self) -> Path:
        return self.codex_home or (self.home_dir / ".codex")

    @property
    def vscode_user_dir(self) -> Path:
        if self.platform == "darwin":
            return self.home_dir / "Library" / "Application Support" / "Code" / "User"
        if self.platform.startswith("win"):
            return self.appdata / "Code" / "User"
        return self.xdg / "Code" / "User"

    @property
    def claude_desktop_dir(self) -> Path:
        if self.platform == "darwin":
            return self.home_dir / "Library" / "Application Support" / "Claude"
        if self.platform.startswith("win"):
            return self.appdata / "Claude"
        return self.xdg / "Claude"

    @property
    def opencode_dir(self) -> Path:
        if self.platform.startswith("win"):
            return self.appdata / "opencode"
        return self.xdg / "opencode"

    @property
    def zed_dir(self) -> Path:
        if self.platform.startswith("win"):
            return self.appdata / "Zed"
        return self.xdg / "zed"


@dataclass(frozen=True, slots=True)
class ClientSpec:
    """Static definition of a supported coding-agent client."""

    id: str
    display_name: str
    agent_slug: str
    client_type: str
    config_format: ConfigFormat


CLIENT_SPECS: tuple[ClientSpec, ...] = (
    ClientSpec(
        id="cursor",
        display_name="Cursor",
        agent_slug="cursor",
        client_type="cursor",
        config_format="json",
    ),
    ClientSpec(
        id="claude-code",
        display_name="Claude Code",
        agent_slug="claude-code",
        client_type="claude_code",
        config_format="json",
    ),
    ClientSpec(
        id="claude-desktop",
        display_name="Claude Desktop",
        agent_slug="claude-desktop",
        client_type="claude_desktop",
        config_format="json",
    ),
    ClientSpec(
        id="codex",
        display_name="Codex CLI",
        agent_slug="codex",
        client_type="codex",
        config_format="toml",
    ),
    ClientSpec(
        id="opencode",
        display_name="OpenCode",
        agent_slug="opencode",
        client_type="opencode",
        config_format="json",
    ),
    ClientSpec(
        id="vscode",
        display_name="VS Code",
        agent_slug="vscode",
        client_type="vscode",
        config_format="json",
    ),
    ClientSpec(
        id="windsurf",
        display_name="Windsurf",
        agent_slug="windsurf",
        client_type="windsurf",
        config_format="json",
    ),
    ClientSpec(
        id="cline",
        display_name="Cline",
        agent_slug="cline",
        client_type="custom",
        config_format="json",
    ),
    ClientSpec(
        id="roo-code",
        display_name="Roo Code",
        agent_slug="roo-code",
        client_type="custom",
        config_format="json",
    ),
    ClientSpec(
        id="gemini-cli",
        display_name="Gemini CLI",
        agent_slug="gemini-cli",
        client_type="custom",
        config_format="json",
    ),
    ClientSpec(
        id="zed",
        display_name="Zed",
        agent_slug="zed",
        client_type="custom",
        config_format="jsonc",
    ),
)

CLIENT_SPECS_BY_ID: dict[str, ClientSpec] = {spec.id: spec for spec in CLIENT_SPECS}
ALL_CLIENT_IDS: tuple[str, ...] = tuple(spec.id for spec in CLIENT_SPECS)


@dataclass(frozen=True, slots=True)
class DetectedClient:
    """Detection outcome and target config path for one client."""

    spec: ClientSpec
    detected: bool
    config_path: Path
    detection_reasons: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class MergeResult:
    """Outcome of computing or applying a client config merge."""

    config_path: Path
    changed: bool
    backup_path: Path | None
    content: str


def _safe_exists(path: Path) -> bool:
    try:
        return path.exists()
    except OSError:
        return False


def _safe_is_file(path: Path) -> bool:
    try:
        return path.is_file()
    except OSError:
        return False


def _which(command: str, roots: ClientRoots) -> str | None:
    if roots.path_env is None:
        return None
    if not roots.path_env:
        return None
    return shutil.which(command, path=roots.path_env)


def _check_cli_reasons(commands: tuple[str, ...], roots: ClientRoots) -> list[str]:
    reasons: list[str] = []
    for cmd in commands:
        if _which(cmd, roots) is not None:
            reasons.append(f"cli:{cmd}")
    return reasons


def detect_client(spec: ClientSpec, roots: ClientRoots) -> DetectedClient:
    """Detect whether a client is present and resolve its target config path."""
    home = roots.home_dir
    reasons: list[str] = []

    if spec.id == "cursor":
        cfg = home / ".cursor" / "mcp.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(home / ".cursor"):
            reasons.append(f"dir:{home / '.cursor'}")
        reasons.extend(_check_cli_reasons(("cursor",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "claude-code":
        cfg = home / ".claude.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(home / ".claude"):
            reasons.append(f"dir:{home / '.claude'}")
        reasons.extend(_check_cli_reasons(("claude",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "claude-desktop":
        cfg_dir = roots.claude_desktop_dir
        cfg = cfg_dir / "claude_desktop_config.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "codex":
        cfg_dir = roots.codex_dir
        cfg = cfg_dir / "config.toml"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("codex",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "opencode":
        cfg_dir = roots.opencode_dir
        cfg = cfg_dir / "opencode.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("opencode",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "vscode":
        cfg_dir = roots.vscode_user_dir
        cfg = cfg_dir / "mcp.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("code", "code-insiders"), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "windsurf":
        cfg_dir = home / ".codeium" / "windsurf"
        cfg = cfg_dir / "mcp_config.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("windsurf",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "cline":
        primary_cfg = home / ".cline" / "data" / "settings" / "cline_mcp_settings.json"
        ext_root = roots.vscode_user_dir / "globalStorage" / "saoudrizwan.claude-dev"
        vscode_cfg = ext_root / "settings" / "cline_mcp_settings.json"
        candidates = (primary_cfg, vscode_cfg)
        chosen: Path | None = None
        for cand in candidates:
            if _safe_exists(cand):
                reasons.append(f"file:{cand}")
                if chosen is None:
                    chosen = cand
        for probe_dir, target in (
            (primary_cfg.parent, primary_cfg),
            (home / ".cline", primary_cfg),
            (vscode_cfg.parent, vscode_cfg),
            (ext_root, vscode_cfg),
        ):
            if _safe_exists(probe_dir):
                reasons.append(f"dir:{probe_dir}")
                if chosen is None:
                    chosen = target
        reasons.extend(_check_cli_reasons(("cline",), roots))
        return DetectedClient(spec, bool(reasons), chosen or primary_cfg, tuple(reasons))

    if spec.id == "roo-code":
        project_cfg = roots.cwd / ".roo" / "mcp.json"
        ext_root = roots.vscode_user_dir / "globalStorage" / "rooveterinaryinc.roo-cline"
        vscode_cfg = ext_root / "settings" / "cline_mcp_settings.json"
        home_cfg = home / ".roo" / "mcp.json"
        chosen = None
        for cand in (project_cfg, vscode_cfg, home_cfg):
            if _safe_exists(cand):
                reasons.append(f"file:{cand}")
                if chosen is None:
                    chosen = cand
        for probe_dir, target in (
            (vscode_cfg.parent, vscode_cfg),
            (ext_root, vscode_cfg),
            (home / ".roo", home_cfg),
            (roots.cwd / ".roo", project_cfg),
        ):
            if _safe_exists(probe_dir):
                reasons.append(f"dir:{probe_dir}")
                if chosen is None:
                    chosen = target
        reasons.extend(_check_cli_reasons(("roo",), roots))
        # Default to home ~/.roo/mcp.json when detected via PATH only so we do not
        # write a bearer token into an unrelated project directory.
        return DetectedClient(spec, bool(reasons), chosen or home_cfg, tuple(reasons))

    if spec.id == "gemini-cli":
        cfg_dir = home / ".gemini"
        cfg = cfg_dir / "settings.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("gemini",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    if spec.id == "zed":
        cfg_dir = roots.zed_dir
        cfg = cfg_dir / "settings.json"
        if _safe_exists(cfg):
            reasons.append(f"file:{cfg}")
        if _safe_exists(cfg_dir):
            reasons.append(f"dir:{cfg_dir}")
        reasons.extend(_check_cli_reasons(("zed",), roots))
        return DetectedClient(spec, bool(reasons), cfg, tuple(reasons))

    raise ValueError(f"Unknown client id: {spec.id!r}")


def detect_clients(
    roots: ClientRoots,
    *,
    only_ids: list[str] | tuple[str, ...] | None = None,
) -> list[DetectedClient]:
    """Detect all known clients, or only those explicitly requested in ``only_ids``."""
    if only_ids is None:
        return [detect_client(spec, roots) for spec in CLIENT_SPECS]
    return [detect_client(CLIENT_SPECS_BY_ID[cid], roots) for cid in only_ids]


def _json_entry_target(
    client_id: str,
    *,
    endpoint_url: str,
    token: str,
) -> tuple[str, dict[str, Any]]:
    """Return ``(top_level_key, server_entry_dict)`` aligned with `snippets.py`."""
    auth_headers = {"Authorization": f"Bearer {token}"}
    if client_id == "cursor":
        return "mcpServers", {"url": endpoint_url, "headers": auth_headers}
    if client_id == "claude-code":
        return "mcpServers", {"type": "http", "url": endpoint_url, "headers": auth_headers}
    if client_id == "claude-desktop":
        # Its config file launches local processes, so connect through the stdio bridge.
        return "mcpServers", {
            "command": resolve_cli_command(),
            "args": ["connect", "--url", endpoint_url],
            "env": {"MFM_TOKEN": token},
        }
    if client_id == "opencode":
        return "mcp", {
            "type": "remote",
            "url": endpoint_url,
            "headers": auth_headers,
            "enabled": True,
        }
    if client_id == "vscode":
        return "servers", {"type": "http", "url": endpoint_url, "headers": auth_headers}
    if client_id == "windsurf":
        return "mcpServers", {"serverUrl": endpoint_url, "headers": auth_headers}
    if client_id == "cline":
        return "mcpServers", {
            "type": "streamableHttp",
            "url": endpoint_url,
            "headers": auth_headers,
        }
    if client_id == "roo-code":
        return "mcpServers", {
            "type": "streamable-http",
            "url": endpoint_url,
            "headers": auth_headers,
        }
    if client_id == "gemini-cli":
        return "mcpServers", {"httpUrl": endpoint_url, "headers": auth_headers}
    if client_id == "zed":
        return "context_servers", {"url": endpoint_url, "headers": auth_headers}
    raise ValueError(f"Client {client_id!r} does not use JSON format")


def strip_jsonc(text: str) -> str:
    """Strip JSONC `//` line comments, `/* */` block comments, and trailing commas.

    Uses a string-aware state machine so comment-like sequences and commas inside
    JSON string literals (e.g. URLs) are preserved intact.
    """
    if text.startswith("\ufeff"):
        text = text[1:]

    out: list[str] = []
    i = 0
    n = len(text)
    in_string = False
    escaped = False

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue

        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue

        if ch == "/" and nxt == "/":
            i += 2
            while i < n and text[i] not in ("\n", "\r"):
                i += 1
            continue

        if ch == "/" and nxt == "*":
            i += 2
            closed = False
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    i += 2
                    closed = True
                    break
                if text[i] == "\n":
                    out.append("\n")
                i += 1
            if not closed:
                raise ConfigMergeError("Unterminated block comment in JSONC config")
            continue

        out.append(ch)
        i += 1

    no_comments = "".join(out)

    # Second string-aware pass to remove trailing commas before `}` or `]`.
    cleaned: list[str] = []
    j = 0
    m = len(no_comments)
    in_string = False
    escaped = False
    while j < m:
        ch = no_comments[j]
        if in_string:
            cleaned.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            j += 1
            continue

        if ch == '"':
            in_string = True
            cleaned.append(ch)
            j += 1
            continue

        if ch == ",":
            k = j + 1
            while k < m and no_comments[k] in (" ", "\t", "\r", "\n"):
                k += 1
            if k < m and no_comments[k] in ("}", "]"):
                j += 1
                continue

        cleaned.append(ch)
        j += 1

    return "".join(cleaned)


def _parse_json_object(raw_text: str, *, allow_jsonc: bool) -> dict[str, Any]:
    text = raw_text[1:] if raw_text.startswith("\ufeff") else raw_text
    if allow_jsonc:
        text = strip_jsonc(text)
    stripped = text.strip()
    if not stripped:
        return {}
    try:
        parsed = json.loads(stripped)
    except json.JSONDecodeError as exc:
        kind = "JSONC" if allow_jsonc else "JSON"
        raise ConfigMergeError(f"Invalid {kind} syntax: {exc.msg}") from exc
    if not isinstance(parsed, dict):
        raise ConfigMergeError("Expected top-level JSON object")
    return parsed


def _merge_json_content(
    *,
    client_id: str,
    existing_text: str | None,
    server_name: str,
    endpoint_url: str,
    token: str,
    allow_jsonc: bool,
) -> str:
    if existing_text is None:
        data: dict[str, Any] = {}
        if client_id == "opencode":
            data["$schema"] = "https://opencode.ai/config.json"
    else:
        data = _parse_json_object(existing_text, allow_jsonc=allow_jsonc)

    container_key, entry = _json_entry_target(
        client_id,
        endpoint_url=endpoint_url,
        token=token,
    )
    existing_container = data.get(container_key)
    if existing_container is None:
        container: dict[str, Any] = {}
        data[container_key] = container
    elif isinstance(existing_container, dict):
        container = dict(existing_container)
        data[container_key] = container
    else:
        raise ConfigMergeError(
            f"Existing key {container_key!r} is {type(existing_container).__name__}, "
            "expected an object"
        )

    if client_id == "opencode" and uses_opencode_2_layout(container):
        servers = container.get("servers", {})
        if not isinstance(servers, dict):
            raise ConfigMergeError("Existing key 'mcp.servers' is not an object")
        entry.pop("enabled")  # OpenCode 2 rejects it; servers are on unless "disabled" is set
        outdated = container.pop(server_name, None)
        if outdated is None and servers.get(server_name) == entry and existing_text is not None:
            return existing_text
        container["servers"] = {**servers, server_name: entry}
        return json.dumps(data, indent=2, ensure_ascii=False) + "\n"

    # Return original bytes unchanged if the exact entry is already present.
    if (
        existing_text is not None
        and container.get(server_name) == entry
        and not allow_jsonc
    ):
        return existing_text

    if existing_text is not None and allow_jsonc and container.get(server_name) == entry:
        # Avoid rewriting a JSONC file (losing user comments) when nothing needs changing.
        return existing_text

    container[server_name] = entry
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _toml_key_for_server_name(server_name: str) -> str:
    # Align with mcp_for_mcp/api/routers/snippets.py and runtime tests.
    return server_name.replace("-", "_")


def _toml_format_key_segment(segment: str) -> str:
    if _BARE_TOML_KEY_RE.match(segment):
        return segment
    return _toml_escape_string(segment)


def _toml_escape_string(value: str) -> str:
    """Escape a string as a TOML 1.0 basic string literal."""
    out: list[str] = ['"']
    for ch in value:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\b":
            out.append("\\b")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\f":
            out.append("\\f")
        elif ch == "\r":
            out.append("\\r")
        elif code < 0x20 or code == 0x7F:
            out.append(f"\\u{code:04X}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _parse_toml_header_path(line: str) -> tuple[str, ...] | None:
    """Parse a single `[a.b."c"]` or `[[a.b]]` TOML header line into key segments."""
    stripped = line.lstrip()
    if not stripped.startswith("["):
        return None
    is_array = stripped.startswith("[[")
    idx = 2 if is_array else 1
    n = len(stripped)
    parts: list[str] = []

    while True:
        while idx < n and stripped[idx] in (" ", "\t"):
            idx += 1
        if idx >= n:
            return None

        ch = stripped[idx]
        if ch == '"':
            idx += 1
            buf: list[str] = []
            while idx < n:
                cur = stripped[idx]
                if cur == "\\":
                    if idx + 1 >= n:
                        return None
                    esc = stripped[idx + 1]
                    simple_map = {
                        "b": "\b",
                        "t": "\t",
                        "n": "\n",
                        "f": "\f",
                        "r": "\r",
                        '"': '"',
                        "\\": "\\",
                    }
                    if esc in simple_map:
                        buf.append(simple_map[esc])
                        idx += 2
                    elif esc == "u" and idx + 6 <= n:
                        try:
                            buf.append(chr(int(stripped[idx + 2 : idx + 6], 16)))
                        except ValueError:
                            return None
                        idx += 6
                    elif esc == "U" and idx + 10 <= n:
                        try:
                            buf.append(chr(int(stripped[idx + 2 : idx + 10], 16)))
                        except ValueError:
                            return None
                        idx += 10
                    else:
                        return None
                elif cur == '"':
                    idx += 1
                    break
                else:
                    buf.append(cur)
                    idx += 1
            else:
                return None
            parts.append("".join(buf))
        elif ch == "'":
            idx += 1
            end = stripped.find("'", idx)
            if end == -1:
                return None
            parts.append(stripped[idx:end])
            idx = end + 1
        else:
            start = idx
            while idx < n and (stripped[idx].isalnum() or stripped[idx] in ("_", "-")):
                idx += 1
            if idx == start:
                return None
            parts.append(stripped[start:idx])

        while idx < n and stripped[idx] in (" ", "\t"):
            idx += 1
        if idx >= n:
            return None
        if stripped[idx] == ".":
            idx += 1
            continue
        if is_array and stripped[idx : idx + 2] == "]]":
            idx += 2
            break
        if not is_array and stripped[idx] == "]":
            idx += 1
            break
        return None

    while idx < n and stripped[idx] in (" ", "\t"):
        idx += 1
    if idx < n and stripped[idx] not in ("#", "\r", "\n"):
        return None
    return tuple(parts) if parts else None


def _update_toml_multiline_state(line: str, state: str | None) -> str | None:
    """Track whether we end ``line`` inside a TOML multiline string (`'''` or `\"\"\"`)."""
    i = 0
    n = len(line)
    while i < n:
        if state is not None:
            if state == '"""' and line[i] == "\\":
                i += 2
                continue
            if line.startswith(state, i):
                state = None
                i += 3
                continue
            i += 1
            continue

        ch = line[i]
        if ch == "#":
            break
        if line.startswith('"""', i):
            state = '"""'
            i += 3
            continue
        if line.startswith("'''", i):
            state = "'''"
            i += 3
            continue
        if ch == '"':
            i += 1
            while i < n:
                if line[i] == "\\":
                    i += 2
                    continue
                if line[i] == '"':
                    i += 1
                    break
                i += 1
            continue
        if ch == "'":
            i += 1
            end = line.find("'", i)
            i = n if end == -1 else end + 1
            continue
        i += 1
    return state


def _split_codex_server_sections(
    raw_text: str,
    toml_key: str,
    *,
    all_subtables: bool = False,
) -> tuple[str, str]:
    """Split off `[mcp_servers.<toml_key>]` and its `http_headers` (or every) subtable.

    Returns ``(remaining_text, section_text)``. Comments directly above the section that follows
    belong to that section and stay in the remaining text.
    """
    target_root = ("mcp_servers", toml_key)
    target_headers = ("mcp_servers", toml_key, "http_headers")

    kept: list[str] = []
    removed: list[str] = []
    section: list[str] = []
    dropping = False
    multiline_state: str | None = None

    def close_section() -> None:
        end = len(section)
        while end and (not section[end - 1].strip() or section[end - 1].lstrip().startswith("#")):
            end -= 1
        tail = section[end:]
        first_comment = next((i for i, line in enumerate(tail) if line.strip()), len(tail))
        removed.extend(section[: end + first_comment])
        kept.extend(tail[first_comment:])
        section.clear()

    for line in raw_text.splitlines(keepends=True):
        if multiline_state is None:
            header_path = _parse_toml_header_path(line)
            if header_path is not None:
                if dropping:
                    close_section()
                dropping = header_path in (target_root, target_headers) or (
                    all_subtables and header_path[:2] == target_root
                )
        (section if dropping else kept).append(line)
        multiline_state = _update_toml_multiline_state(line, multiline_state)
    if dropping:
        close_section()

    return "".join(kept), "".join(removed)


def _strip_server_entry_copy(data: dict[str, Any], toml_key: str) -> dict[str, Any]:
    copied = copy.deepcopy(data)
    mcp_servers = copied.get("mcp_servers")
    if isinstance(mcp_servers, dict):
        mcp_servers.pop(toml_key, None)
        if not mcp_servers:
            del copied["mcp_servers"]
    return copied


def _merge_codex_toml_content(
    *,
    existing_text: str | None,
    server_name: str,
    endpoint_url: str,
    token: str,
) -> str:
    toml_key = _toml_key_for_server_name(server_name)
    formatted_key = _toml_format_key_segment(toml_key)
    expected_entry = {
        "url": endpoint_url,
        "http_headers": {
            "Authorization": f"Bearer {token}",
        },
    }

    if existing_text is not None:
        clean_existing = existing_text[1:] if existing_text.startswith("\ufeff") else existing_text
        if clean_existing.strip():
            try:
                existing_data = tomllib.loads(clean_existing)
            except tomllib.TOMLDecodeError as exc:
                raise ConfigMergeError(f"Invalid TOML syntax: {exc}") from exc
        else:
            existing_data = {}
    else:
        clean_existing = ""
        existing_data = {}

    existing_servers = existing_data.get("mcp_servers")
    if existing_servers is not None and not isinstance(existing_servers, dict):
        raise ConfigMergeError(
            f"Existing key 'mcp_servers' is {type(existing_servers).__name__}, expected a table"
        )
    if (
        isinstance(existing_servers, dict)
        and existing_servers.get(toml_key) == expected_entry
        and existing_text is not None
    ):
        return existing_text

    block = (
        f"[mcp_servers.{formatted_key}]\n"
        f"url = {_toml_escape_string(endpoint_url)}\n\n"
        f"[mcp_servers.{formatted_key}.http_headers]\n"
        f"Authorization = {_toml_escape_string(f'Bearer {token}')}\n"
    )

    kept = _split_codex_server_sections(clean_existing, toml_key)[0] if clean_existing else ""
    kept_trimmed = kept.rstrip()
    candidate = f"{kept_trimmed}\n\n{block}" if kept_trimmed else block

    try:
        parsed_candidate = tomllib.loads(candidate)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigMergeError(
            f"Cannot safely merge [mcp_servers.{formatted_key}] into existing TOML: {exc}"
        ) from exc

    merged_entry = (parsed_candidate.get("mcp_servers") or {}).get(toml_key)
    if not isinstance(merged_entry, dict) or (
        merged_entry.get("url") != endpoint_url
        or merged_entry.get("http_headers") != {"Authorization": f"Bearer {token}"}
    ):
        raise ConfigMergeError(
            f"Existing TOML structure conflicts with [mcp_servers.{formatted_key}]; "
            "refusing to overwrite"
        )

    # Confirm all unrelated keys/tables were preserved verbatim.
    if _strip_server_entry_copy(existing_data, toml_key) != _strip_server_entry_copy(
        parsed_candidate, toml_key
    ):
        raise ConfigMergeError(
            f"Existing TOML contains inline or dotted keys under mcp_servers.{formatted_key}; "
            "refusing to overwrite"
        )

    return candidate


def render_merged_config(
    client: DetectedClient,
    *,
    existing_text: str | None,
    server_name: str,
    endpoint_url: str,
    token: str,
) -> str:
    """Compute merged config text for ``client`` without writing to disk."""
    if not _VALID_SERVER_NAME_RE.match(server_name):
        raise ConfigMergeError(
            f"Invalid server name {server_name!r}; expected ^[a-z0-9][a-z0-9_-]{{0,31}}$"
        )
    if client.spec.config_format == "toml":
        return _merge_codex_toml_content(
            existing_text=existing_text,
            server_name=server_name,
            endpoint_url=endpoint_url,
            token=token,
        )
    return _merge_json_content(
        client_id=client.spec.id,
        existing_text=existing_text,
        server_name=server_name,
        endpoint_url=endpoint_url,
        token=token,
        allow_jsonc=(client.spec.config_format == "jsonc"),
    )


def read_existing_config(path: Path) -> str | None:
    """Read existing config text or return ``None`` if absent; raise on unreadable/non-file."""
    if not _safe_exists(path):
        return None
    if not _safe_is_file(path):
        raise ConfigMergeError(f"Config path exists but is not a regular file: {path}")
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigMergeError(f"Failed to read existing config {path}: {exc}") from exc


def validate_existing_config(
    client: DetectedClient,
    *,
    server_name: str = "mcp-for-mcp",
) -> str | None:
    """Validate that any existing config file can be parsed before provisioning/writing."""
    existing_text = read_existing_config(client.config_path)
    if existing_text is None:
        return None
    # Dry-merge with a dummy placeholder to catch invalid JSON/JSONC/TOML or type conflicts.
    render_merged_config(
        client,
        existing_text=existing_text,
        server_name=server_name,
        endpoint_url="http://127.0.0.1:8765/mcp",
        token=MASKED_TOKEN_PLACEHOLDER,
    )
    return existing_text


def _make_backup_path(path: Path) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    candidate = path.with_name(f"{path.name}.mfm.bak-{stamp}")
    if not candidate.exists():
        return candidate
    for idx in range(1, 1000):
        numbered = path.with_name(f"{path.name}.mfm.bak-{stamp}-{idx}")
        if not numbered.exists():
            return numbered
    micro = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    return path.with_name(f"{path.name}.mfm.bak-{micro}")


def _set_private_mode(path: Path) -> None:
    if os.name == "posix":
        os.chmod(path, 0o600)


def _atomic_write_private(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as fh:
            tmp_path = Path(fh.name)
            if os.name == "posix" and hasattr(os, "fchmod"):
                os.fchmod(fh.fileno(), 0o600)
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        _set_private_mode(tmp_path)
        os.replace(tmp_path, path)
        _set_private_mode(path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)


def write_client_config(
    client: DetectedClient,
    *,
    server_name: str,
    endpoint_url: str,
    token: str,
) -> MergeResult:
    """Merge, back up existing file if modified, and atomically write with mode 0600."""
    path = client.config_path
    existing_text = read_existing_config(path)
    merged_text = render_merged_config(
        client,
        existing_text=existing_text,
        server_name=server_name,
        endpoint_url=endpoint_url,
        token=token,
    )

    if existing_text is not None and merged_text == existing_text:
        return MergeResult(
            config_path=path,
            changed=False,
            backup_path=None,
            content=merged_text,
        )

    backup_path: Path | None = None
    if existing_text is not None:
        backup_path = _make_backup_path(path)
        shutil.copy2(path, backup_path)
        _set_private_mode(backup_path)

    _atomic_write_private(path, merged_text)
    return MergeResult(
        config_path=path,
        changed=True,
        backup_path=backup_path,
        content=merged_text,
    )


_CONTAINER_KEYS = {
    "codex": "mcp_servers",
    "opencode": "mcp",
    "vscode": "servers",
    "zed": "context_servers",
}


def _parse_config(client: DetectedClient, text: str) -> dict[str, Any]:
    if client.spec.config_format == "toml":
        try:
            return tomllib.loads(text.removeprefix("\ufeff"))
        except tomllib.TOMLDecodeError as exc:
            raise ConfigMergeError(f"Invalid TOML syntax: {exc}") from exc
    return _parse_json_object(text, allow_jsonc=(client.spec.config_format == "jsonc"))


def gateway_entry_key(client: DetectedClient, server_name: str) -> str:
    """Return the key under which `onboard` stores the gateway entry for this client."""
    if client.spec.config_format == "toml":
        return _toml_key_for_server_name(server_name)
    return server_name


def _entry_groups(client: DetectedClient, data: dict[str, Any]) -> list[dict[str, Any]]:
    """Return every object in the config that lists servers. Changing them changes ``data``."""
    key = _container_key(client)
    container = data.get(key)
    if container is None:
        container = data[key] = {}
    if not isinstance(container, dict):
        return []
    if client.spec.id == "opencode" and uses_opencode_2_layout(container):
        servers = container.setdefault("servers", {})
        return [servers, container] if isinstance(servers, dict) else [container]
    return [container]


def _servers_in_group(client: DetectedClient, group: dict[str, Any]) -> dict[str, Any]:
    return opencode_1_entries(group) if client.spec.id == "opencode" else dict(group)


def _container_key(client: DetectedClient) -> str:
    return _CONTAINER_KEYS.get(client.spec.id, "mcpServers")


def _entries_in(client: DetectedClient, text: str) -> dict[str, Any]:
    entries: dict[str, Any] = {}
    for group in reversed(_entry_groups(client, _parse_config(client, text))):
        entries.update(_servers_in_group(client, group))
    return entries


def read_server_entries(client: DetectedClient, path: Path | None = None) -> dict[str, Any]:
    """Return the raw MCP server entries in the client's config (or a backup of it) by name."""
    text = read_existing_config(client.config_path if path is None else path)
    return {} if text is None else _entries_in(client, text)


def remove_server_entries(
    client: DetectedClient,
    entries: Mapping[str, Any],
    *,
    make_backup: bool = True,
) -> MergeResult:
    """Remove named entries that still equal the given values; leave everything else alone."""
    return edit_server_entries(client, remove=entries, make_backup=make_backup)


@dataclass(frozen=True, slots=True)
class _JsoncEntry:
    key: str
    key_start: int
    val_start: int
    val_end: int
    comma_pos: int | None


def _jsonc_skip_ws_and_comments(text: str, pos: int) -> int:
    n = len(text)
    while pos < n:
        ch = text[pos]
        if ch in (" ", "\t", "\r", "\n"):
            pos += 1
            continue
        if ch == "/" and pos + 1 < n and text[pos + 1] == "/":
            pos += 2
            while pos < n and text[pos] not in ("\n", "\r"):
                pos += 1
            continue
        if ch == "/" and pos + 1 < n and text[pos + 1] == "*":
            pos += 2
            while pos + 1 < n and not (text[pos] == "*" and text[pos + 1] == "/"):
                pos += 1
            if pos + 1 >= n:
                raise ConfigMergeError("Unterminated block comment in JSONC config")
            pos += 2
            continue
        break
    return pos


def _jsonc_read_string(text: str, pos: int) -> tuple[str, int]:
    n = len(text)
    if pos >= n or text[pos] != '"':
        raise ConfigMergeError("Expected JSON string in JSONC config")
    idx = pos + 1
    escaped = False
    while idx < n:
        ch = text[idx]
        if escaped:
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == '"':
            end = idx + 1
            try:
                decoded = json.loads(text[pos:end])
            except json.JSONDecodeError as exc:
                raise ConfigMergeError(f"Invalid JSONC string: {exc.msg}") from exc
            return str(decoded), end
        idx += 1
    raise ConfigMergeError("Unterminated string in JSONC config")


def _jsonc_skip_value(text: str, pos: int) -> int:
    n = len(text)
    pos = _jsonc_skip_ws_and_comments(text, pos)
    if pos >= n:
        raise ConfigMergeError("Expected value in JSONC config")
    ch = text[pos]
    if ch == '"':
        return _jsonc_read_string(text, pos)[1]
    if ch in ("{", "["):
        stack = [ch]
        idx = pos + 1
        while idx < n and stack:
            idx = _jsonc_skip_ws_and_comments(text, idx)
            if idx >= n:
                break
            cur = text[idx]
            if cur == '"':
                idx = _jsonc_read_string(text, idx)[1]
                continue
            if cur in ("{", "["):
                stack.append(cur)
            elif (cur == "}" and stack[-1] == "{") or (cur == "]" and stack[-1] == "["):
                stack.pop()
            elif cur in ("}", "]"):
                raise ConfigMergeError("Mismatched bracket in JSONC config")
            idx += 1
        if stack:
            raise ConfigMergeError("Unterminated object or array in JSONC config")
        return idx
    idx = pos
    while idx < n and text[idx] not in (" ", "\t", "\r", "\n", ",", "}", "]", "/"):
        idx += 1
    if idx == pos:
        raise ConfigMergeError("Unexpected token in JSONC config")
    return idx


def _jsonc_object_entries(text: str, obj_start: int) -> tuple[int, list[_JsoncEntry]]:
    n = len(text)
    if obj_start >= n or text[obj_start] != "{":
        raise ConfigMergeError("Expected JSON object in JSONC config")
    entries: list[_JsoncEntry] = []
    pos = obj_start + 1
    while True:
        pos = _jsonc_skip_ws_and_comments(text, pos)
        if pos >= n:
            raise ConfigMergeError("Unterminated object in JSONC config")
        if text[pos] == "}":
            return pos, entries
        key_start = pos
        key, key_end = _jsonc_read_string(text, key_start)
        colon = _jsonc_skip_ws_and_comments(text, key_end)
        if colon >= n or text[colon] != ":":
            raise ConfigMergeError("Expected ':' after key in JSONC config")
        val_start = _jsonc_skip_ws_and_comments(text, colon + 1)
        val_end = _jsonc_skip_value(text, val_start)
        after = _jsonc_skip_ws_and_comments(text, val_end)
        comma_pos: int | None = None
        if after < n and text[after] == ",":
            comma_pos = after
            pos = after + 1
        elif after < n and text[after] == "}":
            pos = after
        else:
            raise ConfigMergeError("Expected ',' or '}' after value in JSONC config")
        entries.append(_JsoncEntry(key, key_start, val_start, val_end, comma_pos))


def _line_start_indent(text: str, pos: int) -> tuple[int, str] | None:
    line_start = text.rfind("\n", 0, pos) + 1
    prefix = text[line_start:pos]
    if all(ch in (" ", "\t") for ch in prefix):
        return line_start, prefix
    return None


def _line_bounds_if_isolated(text: str, start: int, end: int) -> tuple[int, int] | None:
    left = _line_start_indent(text, start)
    if left is None:
        return None
    idx = end
    n = len(text)
    while idx < n and text[idx] in (" ", "\t"):
        idx += 1
    if idx < n and text[idx] == "\r":
        idx += 1
    if idx < n and text[idx] == "\n":
        return left[0], idx + 1
    if idx == n:
        return left[0], n
    return None


def _indent_multiline(raw_value: str, indent: str) -> str:
    return raw_value.replace("\n", f"\n{indent}")


def _jsonc_find_container(
    text: str, container_key: str
) -> tuple[int, list[_JsoncEntry], _JsoncEntry | None]:
    top_start = _jsonc_skip_ws_and_comments(text, 0)
    top_end, top_entries = _jsonc_object_entries(text, top_start)
    matches = [entry for entry in top_entries if entry.key == container_key]
    if len(matches) > 1:
        raise ConfigMergeError(
            f"Duplicate key {container_key!r} in JSONC config; refusing to overwrite"
        )
    return top_end, top_entries, matches[0] if matches else None


def _jsonc_remove_entry(text: str, container_key: str, key: str) -> str:
    _, _, container = _jsonc_find_container(text, container_key)
    if container is None:
        return text
    if text[container.val_start] != "{":
        raise ConfigMergeError(f"Existing key {container_key!r} is not an object")
    _, entries = _jsonc_object_entries(text, container.val_start)
    matches = [(idx, entry) for idx, entry in enumerate(entries) if entry.key == key]
    if len(matches) > 1:
        raise ConfigMergeError(
            f"Duplicate key {container_key}.{key} in JSONC config; refusing to overwrite"
        )
    if not matches:
        return text
    idx, entry = matches[0]
    if entry.comma_pos is not None:
        isolated = _line_bounds_if_isolated(text, entry.key_start, entry.comma_pos + 1)
        if isolated is not None:
            return text[: isolated[0]] + text[isolated[1] :]
        del_end = entry.comma_pos + 1
        while del_end < len(text) and text[del_end] in (" ", "\t"):
            del_end += 1
        return text[: entry.key_start] + text[del_end:]
    isolated = _line_bounds_if_isolated(text, entry.key_start, entry.val_end)
    del_start, del_end = isolated if isolated is not None else (entry.key_start, entry.val_end)
    updated = text[:del_start] + text[del_end:]
    if idx > 0 and (comma := entries[idx - 1].comma_pos) is not None:
        updated = updated[:comma] + updated[comma + 1 :]
    return updated


def _jsonc_extract_raw_value(text: str, container_key: str, key: str) -> str | None:
    stripped = text.removeprefix("\ufeff")
    if not stripped.strip():
        return None
    _, _, container = _jsonc_find_container(stripped, container_key)
    if container is None or stripped[container.val_start] != "{":
        return None
    _, entries = _jsonc_object_entries(stripped, container.val_start)
    matches = [entry for entry in entries if entry.key == key]
    if len(matches) != 1:
        return None
    entry = matches[0]
    return stripped[entry.val_start : entry.val_end]


def _jsonc_insert_into_object(
    text: str,
    obj_start: int,
    obj_end: int,
    entries: list[_JsoncEntry],
    key: str,
    raw_value: str,
    *,
    indent_value: bool,
) -> str:
    close_info = _line_start_indent(text, obj_end)
    close_indent = close_info[1] if close_info is not None else ""
    entry_indent = f"{close_indent}  "
    if entries:
        last_line = _line_start_indent(text, entries[-1].key_start)
        if last_line is not None:
            entry_indent = last_line[1]

    if entries and entries[-1].comma_pos is None:
        comma_at = entries[-1].val_end
        text = f"{text[:comma_at]},{text[comma_at:]}"
        obj_end += 1
        if close_info is not None and comma_at < close_info[0]:
            close_info = (close_info[0] + 1, close_info[1])

    val_text = _indent_multiline(raw_value, entry_indent) if indent_value else raw_value
    rendered = f"{entry_indent}{json.dumps(key, ensure_ascii=False)}: {val_text}"

    if close_info is not None:
        return f"{text[: close_info[0]]}{rendered}\n{text[close_info[0] :]}"
    if not entries:
        return f"{text[: obj_start + 1]}\n{rendered}\n{close_indent}{text[obj_end:]}"
    return f"{text[:obj_end]}\n{rendered}\n{close_indent}{text[obj_end:]}"


def _jsonc_insert_entry(
    text: str,
    container_key: str,
    key: str,
    raw_value: str,
    *,
    indent_value: bool,
) -> str:
    top_start = _jsonc_skip_ws_and_comments(text, 0)
    top_end, top_entries, container = _jsonc_find_container(text, container_key)
    if container is None:
        close_info = _line_start_indent(text, top_end)
        top_close_indent = close_info[1] if close_info is not None else ""
        container_indent = f"{top_close_indent}  "
        if top_entries:
            last_line = _line_start_indent(text, top_entries[-1].key_start)
            if last_line is not None:
                container_indent = last_line[1]
        entry_indent = f"{container_indent}  "
        val_text = _indent_multiline(raw_value, entry_indent) if indent_value else raw_value
        container_raw = (
            f"{{\n{entry_indent}{json.dumps(key, ensure_ascii=False)}: {val_text}\n"
            f"{container_indent}}}"
        )
        return _jsonc_insert_into_object(
            text,
            top_start,
            top_end,
            top_entries,
            container_key,
            container_raw,
            indent_value=False,
        )
    if text[container.val_start] != "{":
        raise ConfigMergeError(f"Existing key {container_key!r} is not an object")
    c_end, c_entries = _jsonc_object_entries(text, container.val_start)
    return _jsonc_insert_into_object(
        text,
        container.val_start,
        c_end,
        c_entries,
        key,
        raw_value,
        indent_value=indent_value,
    )


def edit_server_entries(
    client: DetectedClient,
    *,
    remove: Mapping[str, Any],
    restore: Mapping[Path, Sequence[str]] | None = None,
    make_backup: bool = True,
) -> MergeResult:
    """Remove entries that still equal the given values and put back entries from backup files.

    Everything happens in one write, so the config never exists half-changed. An entry whose name
    is in use is not overwritten.
    """
    path = client.config_path
    text = read_existing_config(path)
    if text is None:
        text = ""
    data = _parse_config(client, text)
    groups = _entry_groups(client, data)
    container_key = _container_key(client)
    is_toml = client.spec.config_format == "toml"
    is_jsonc = client.spec.config_format == "jsonc"
    updated = text.removeprefix("\ufeff")
    edit_jsonc_text = is_jsonc and bool(updated.strip())

    removed: list[str] = []
    for key, raw in remove.items():
        for group in groups:
            if _servers_in_group(client, group).get(key) != raw:
                continue
            del group[key]
            removed.append(key)
            if is_toml:
                updated = _split_codex_server_sections(updated, key, all_subtables=True)[0]
            elif edit_jsonc_text:
                updated = _jsonc_remove_entry(updated, container_key, key)

    restored: list[str] = []
    for backup, keys in (restore or {}).items():
        backup_text = read_existing_config(backup)
        if backup_text is None:
            raise ConfigMergeError(f"Backup is missing: {backup}")
        backup_groups = _entry_groups(client, _parse_config(client, backup_text))
        for key in keys:
            source = next((g for g in backup_groups if key in _servers_in_group(client, g)), None)
            if source is None or any(key in _servers_in_group(client, g) for g in groups):
                continue
            if not groups:
                raise ConfigMergeError(f"Existing key {container_key!r} is not an object")
            # OpenCode 2 reads two places; an entry goes back to the one it came from.
            is_opencode_2_entry = len(backup_groups) > 1 and source is backup_groups[0]
            target = groups[0] if is_opencode_2_entry else groups[-1]
            target[key] = source[key]
            restored.append(key)
            if is_toml:
                section = _split_codex_server_sections(backup_text, key, all_subtables=True)[1]
                updated = f"{updated.rstrip()}\n\n{section.strip()}\n".lstrip()
            elif edit_jsonc_text:
                raw_value = _jsonc_extract_raw_value(backup_text, container_key, key)
                if raw_value is not None:
                    updated = _jsonc_insert_entry(
                        updated, container_key, key, raw_value, indent_value=False
                    )
                else:
                    updated = _jsonc_insert_entry(
                        updated,
                        container_key,
                        key,
                        json.dumps(source[key], indent=2, ensure_ascii=False),
                        indent_value=True,
                    )

    if not removed and not restored:
        return MergeResult(config_path=path, changed=False, backup_path=None, content=text)

    if is_toml:
        expected = data
        parsed = _parse_config(client, updated)
        # An empty parent table disappears along with its last section.
        if not expected.get(container_key) and not parsed.get(container_key):
            expected.pop(container_key, None)
            parsed.pop(container_key, None)
        if parsed != expected:
            raise ConfigMergeError(
                "The TOML layout does not allow changing these servers without affecting others"
            )
    elif edit_jsonc_text:
        expected = data
        parsed = _parse_config(client, updated)
        if not expected.get(container_key) and not parsed.get(container_key):
            expected.pop(container_key, None)
            parsed.pop(container_key, None)
        if parsed != expected:
            raise ConfigMergeError(
                "The JSONC layout does not allow changing these servers without affecting others"
            )
    else:
        updated = json.dumps(data, indent=2, ensure_ascii=False) + "\n"

    backup_path: Path | None = None
    if make_backup and _safe_exists(path):
        backup_path = _make_backup_path(path)
        shutil.copy2(path, backup_path)
        _set_private_mode(backup_path)
    _atomic_write_private(path, updated)
    return MergeResult(config_path=path, changed=True, backup_path=backup_path, content=updated)


__all__ = [
    "ALL_CLIENT_IDS",
    "CLIENT_SPECS",
    "CLIENT_SPECS_BY_ID",
    "MASKED_TOKEN_PLACEHOLDER",
    "ClientRoots",
    "ClientSpec",
    "ConfigFormat",
    "ConfigMergeError",
    "DetectedClient",
    "MergeResult",
    "detect_client",
    "detect_clients",
    "edit_server_entries",
    "gateway_entry_key",
    "read_existing_config",
    "read_server_entries",
    "remove_server_entries",
    "render_merged_config",
    "strip_jsonc",
    "validate_existing_config",
    "write_client_config",
]
