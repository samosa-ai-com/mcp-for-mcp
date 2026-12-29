"""Strictly read-only OS path scanner for local MCP client configs."""

from __future__ import annotations

import os
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from mcp_for_mcp.importers.parsers import ConfigParseError, FormatHint, parse_config_content


@dataclass(frozen=True, slots=True)
class ScanRootSpec:
    """Allowlisted local client config path definition."""

    source_id: str
    client_type: str
    display_name: str
    path: Path
    format_hint: FormatHint


@dataclass(frozen=True, slots=True)
class ScanRootsConfig:
    """Injectable OS/environment roots for deterministic testing."""

    home_dir: Path
    platform: str = sys.platform
    xdg_config_home: Path | None = None
    appdata_dir: Path | None = None
    codex_home: Path | None = None


@dataclass(frozen=True, slots=True)
class LocalConfigSource:
    """Read-only scan result for a single known MCP client config path."""

    source_id: str
    client_type: str
    display_name: str
    path: str
    format_hint: FormatHint
    exists: bool
    readable: bool
    server_count: int
    error: str | None = None


def _resolve_env_roots(config: ScanRootsConfig | None = None) -> ScanRootsConfig:
    if config is not None:
        return config
    xdg_raw = os.environ.get("XDG_CONFIG_HOME")
    appdata_raw = os.environ.get("APPDATA")
    codex_raw = os.environ.get("CODEX_HOME")
    return ScanRootsConfig(
        home_dir=Path.home(),
        platform=sys.platform,
        xdg_config_home=Path(xdg_raw) if xdg_raw else None,
        appdata_dir=Path(appdata_raw) if appdata_raw else None,
        codex_home=Path(codex_raw) if codex_raw else None,
    )


def default_scan_roots(config: ScanRootsConfig | None = None) -> list[ScanRootSpec]:
    """Build the allowlisted set of known OS-specific MCP client config paths."""
    cfg = _resolve_env_roots(config)
    home = cfg.home_dir
    plat = cfg.platform.lower()
    xdg = cfg.xdg_config_home or (home / ".config")
    codex_dir = cfg.codex_home or (home / ".codex")

    if plat == "darwin":
        claude_path = (
            home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
        )
        vscode_path = home / "Library" / "Application Support" / "Code" / "User" / "mcp.json"
    elif plat.startswith("win"):
        appdata = cfg.appdata_dir or (home / "AppData" / "Roaming")
        claude_path = appdata / "Claude" / "claude_desktop_config.json"
        vscode_path = appdata / "Code" / "User" / "mcp.json"
    else:
        claude_path = xdg / "Claude" / "claude_desktop_config.json"
        vscode_path = xdg / "Code" / "User" / "mcp.json"

    return [
        ScanRootSpec(
            source_id="claude_desktop",
            client_type="claude_desktop",
            display_name="Claude Desktop",
            path=claude_path,
            format_hint="mcp_servers_json",
        ),
        ScanRootSpec(
            source_id="claude_code",
            client_type="claude_code",
            display_name="Claude Code",
            path=home / ".claude.json",
            format_hint="mcp_servers_json",
        ),
        ScanRootSpec(
            source_id="cursor_global",
            client_type="cursor",
            display_name="Cursor (Global)",
            path=home / ".cursor" / "mcp.json",
            format_hint="mcp_servers_json",
        ),
        ScanRootSpec(
            source_id="vscode_user",
            client_type="vscode",
            display_name="VS Code (User)",
            path=vscode_path,
            format_hint="mcp_servers_json",
        ),
        ScanRootSpec(
            source_id="windsurf",
            client_type="windsurf",
            display_name="Windsurf",
            path=home / ".codeium" / "windsurf" / "mcp_config.json",
            format_hint="mcp_servers_json",
        ),
        ScanRootSpec(
            source_id="codex",
            client_type="codex",
            display_name="Codex CLI",
            path=codex_dir / "config.toml",
            format_hint="codex_toml",
        ),
        ScanRootSpec(
            source_id="opencode",
            client_type="opencode",
            display_name="OpenCode",
            path=xdg / "opencode" / "opencode.json",
            format_hint="opencode_json",
        ),
    ]


def scan_local_configs(
    *,
    roots: Sequence[ScanRootSpec] | None = None,
    config: ScanRootsConfig | None = None,
) -> list[LocalConfigSource]:
    """Perform a strictly read-only scan of allowlisted local MCP config paths."""
    target_roots = list(roots) if roots is not None else default_scan_roots(config)
    results: list[LocalConfigSource] = []

    for spec in target_roots:
        resolved = spec.path.expanduser()
        path_str = str(resolved)
        try:
            exists = resolved.exists()
        except OSError as exc:
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=False,
                    readable=False,
                    server_count=0,
                    error=f"Cannot stat path: {exc}",
                )
            )
            continue

        if not exists:
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=False,
                    readable=False,
                    server_count=0,
                    error=None,
                )
            )
            continue

        if not resolved.is_file():
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=True,
                    readable=False,
                    server_count=0,
                    error="Path exists but is not a regular file",
                )
            )
            continue

        try:
            content = resolved.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=True,
                    readable=False,
                    server_count=0,
                    error=f"Failed to read file: {exc}",
                )
            )
            continue

        try:
            parsed = parse_config_content(content, format_hint=spec.format_hint)
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=True,
                    readable=True,
                    server_count=len(parsed.candidates),
                    error=None,
                )
            )
        except ConfigParseError as exc:
            results.append(
                LocalConfigSource(
                    source_id=spec.source_id,
                    client_type=spec.client_type,
                    display_name=spec.display_name,
                    path=path_str,
                    format_hint=spec.format_hint,
                    exists=True,
                    readable=True,
                    server_count=0,
                    error=str(exc),
                )
            )

    return results


def find_allowlisted_source(
    sources: Sequence[LocalConfigSource],
    *,
    source_id: str | None = None,
    source_path: str | None = None,
) -> LocalConfigSource | None:
    """Match `source_id` or `Path.resolve()`-verified `source_path` against allowlisted sources."""
    if source_path is not None:
        try:
            target_resolved = Path(source_path).expanduser().resolve()
        except OSError:
            return None
        for src in sources:
            try:
                if Path(src.path).expanduser().resolve() == target_resolved and (
                    source_id is None or src.source_id == source_id
                ):
                    return src
            except OSError:
                continue
        return None

    if source_id is not None:
        for src in sources:
            if src.source_id == source_id:
                return src
    return None
