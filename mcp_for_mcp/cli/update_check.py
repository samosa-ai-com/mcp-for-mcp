"""Passive, opt-out-aware GitHub Releases update check.

Never runs automatically on CLI `--help` or `--version` paths, never modifies
the installation, and silently ignores any network or cache errors.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from mcp_for_mcp import __version__
from mcp_for_mcp.config import EnvConfig, _parse_bool, enforce_private_file_mode

GITHUB_RELEASES_LATEST_URL = (
    "https://api.github.com/repos/samosa-ai-com/mcp-for-mcp/releases/latest"
)
DEFAULT_CACHE_TTL_S = 24 * 60 * 60.0  # 24 hours
DEFAULT_FETCH_TIMEOUT_S = 2.0
UPDATE_CACHE_FILENAME = "update_check.json"

_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")

Fetcher = Callable[[str, float], Mapping[str, Any] | None]


@dataclass(frozen=True, slots=True)
class UpdateNotice:
    """Result returned when a newer release is available."""

    current_version: str
    latest_version: str
    release_url: str
    cached: bool = False

    def format_notice(self) -> str:
        """Return a single-line human-readable update notice."""
        return (
            f"Update available: {self.current_version} -> {self.latest_version} "
            f"(run 'mcp-for-mcp upgrade' or see {self.release_url})"
        )


def _parse_version_tuple(raw: str) -> tuple[int, int, int] | None:
    match = _SEMVER_RE.match(raw.strip())
    if match is None:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def is_newer_version(current: str, candidate: str) -> bool:
    """Return True if ``candidate`` is strictly newer than ``current``."""
    cur_t = _parse_version_tuple(current)
    cand_t = _parse_version_tuple(candidate)
    if cur_t is None or cand_t is None:
        return False
    return cand_t > cur_t


def _default_fetcher(url: str, timeout_s: float) -> Mapping[str, Any] | None:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"mcp-for-mcp/{__version__}",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:  # noqa: S310
        if getattr(resp, "status", 200) != 200:
            return None
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    return parsed if isinstance(parsed, dict) else None


def _is_disabled(
    config: EnvConfig | None,
    env: Mapping[str, str] | None,
) -> bool:
    if env is not None and _parse_bool(env.get("MFM_DISABLE_UPDATE_CHECK")):
        return True
    if config is not None and config.disable_update_check:
        return True
    if env is None and config is None:
        return _parse_bool(os.environ.get("MFM_DISABLE_UPDATE_CHECK"))
    return False


def _read_cache(cache_path: Path, *, now: float, ttl_s: float) -> tuple[str, str] | None:
    try:
        if not cache_path.is_file():
            return None
        payload = json.loads(cache_path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            return None
        checked_at = payload.get("checked_at")
        latest_version = payload.get("latest_version")
        release_url = payload.get("release_url")
        if not isinstance(checked_at, (int, float)):
            return None
        if not isinstance(latest_version, str) or not latest_version.strip():
            return None
        if not isinstance(release_url, str) or not release_url.strip():
            return None
        if (now - float(checked_at)) >= ttl_s or (now - float(checked_at)) < 0:
            return None
        return latest_version.strip(), release_url.strip()
    except Exception:
        return None


def _write_cache(
    cache_path: Path,
    *,
    checked_at: float,
    latest_version: str,
    release_url: str,
) -> None:
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "checked_at": checked_at,
            "latest_version": latest_version,
            "release_url": release_url,
        }
        cache_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        enforce_private_file_mode(cache_path)
    except Exception:
        pass


def check_for_update(
    *,
    config: EnvConfig | None = None,
    env: Mapping[str, str] | None = None,
    current_version: str = __version__,
    cache_path: Path | None = None,
    cache_ttl_s: float = DEFAULT_CACHE_TTL_S,
    timeout_s: float = DEFAULT_FETCH_TIMEOUT_S,
    clock: Callable[[], float] | None = None,
    fetcher: Fetcher | None = None,
    releases_url: str = GITHUB_RELEASES_LATEST_URL,
) -> UpdateNotice | None:
    """Passively check for a newer release, using a 24h cache in the data dir.

    Returns ``UpdateNotice`` if a newer version is available, or ``None`` if
    up-to-date, disabled via ``MFM_DISABLE_UPDATE_CHECK=1``, or on any error.
    """
    if _is_disabled(config, env):
        return None

    now = time.time() if clock is None else clock()
    resolved_cache_path = cache_path
    if resolved_cache_path is None:
        if config is not None:
            resolved_cache_path = config.data_dir / UPDATE_CACHE_FILENAME
        else:
            try:
                resolved_cache_path = EnvConfig.from_env(env).data_dir / UPDATE_CACHE_FILENAME
            except Exception:
                return None

    cached_entry = _read_cache(resolved_cache_path, now=now, ttl_s=cache_ttl_s)
    if cached_entry is not None:
        latest_ver, html_url = cached_entry
        if is_newer_version(current_version, latest_ver):
            return UpdateNotice(
                current_version=current_version,
                latest_version=latest_ver,
                release_url=html_url,
                cached=True,
            )
        return None

    fetch_fn = _default_fetcher if fetcher is None else fetcher
    try:
        data = fetch_fn(releases_url, timeout_s)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError, Exception):
        return None

    if not isinstance(data, Mapping):
        return None

    tag_raw = data.get("tag_name")
    if not isinstance(tag_raw, str) or not tag_raw.strip():
        return None
    latest_ver = tag_raw.strip().lstrip("v")
    html_url_raw = data.get("html_url")
    html_url = (
        html_url_raw.strip()
        if isinstance(html_url_raw, str) and html_url_raw.strip()
        else "https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest"
    )

    _write_cache(
        resolved_cache_path,
        checked_at=now,
        latest_version=latest_ver,
        release_url=html_url,
    )

    if is_newer_version(current_version, latest_ver):
        return UpdateNotice(
            current_version=current_version,
            latest_version=latest_ver,
            release_url=html_url,
            cached=False,
        )
    return None


__all__ = [
    "DEFAULT_CACHE_TTL_S",
    "DEFAULT_FETCH_TIMEOUT_S",
    "GITHUB_RELEASES_LATEST_URL",
    "UPDATE_CACHE_FILENAME",
    "Fetcher",
    "UpdateNotice",
    "check_for_update",
    "is_newer_version",
]
