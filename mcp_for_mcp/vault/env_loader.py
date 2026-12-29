"""Tier 3 read-only `.env` and process environment loader.

Strictly scoped to `${env:VAR}` references; NEVER resolves `${secret:NAME}` references.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path

from mcp_for_mcp.vault.base import (
    VaultBackend,
    VaultHealth,
    validate_env_var_name,
)


def _unquote_env_value(raw: str) -> str:
    """Parse a dotenv value supporting single/double quotes and unquoted inline comments."""
    trimmed = raw.strip()
    if not trimmed:
        return ""

    if len(trimmed) >= 2 and trimmed[0] == '"' and trimmed[-1] == '"':
        inner = trimmed[1:-1]
        return (
            inner.replace('\\"', '"')
            .replace("\\n", "\n")
            .replace("\\r", "\r")
            .replace("\\t", "\t")
            .replace("\\\\", "\\")
        )

    if len(trimmed) >= 2 and trimmed[0] == "'" and trimmed[-1] == "'":
        return trimmed[1:-1]

    # Unquoted: strip trailing ` # comment` if separated by whitespace.
    for idx, ch in enumerate(trimmed):
        if ch == "#" and idx > 0 and trimmed[idx - 1].isspace():
            return trimmed[:idx].rstrip()
    return trimmed


def parse_dotenv(content: str) -> dict[str, str]:
    """Parse `.env` text into a `{VAR: value}` dictionary."""
    result: dict[str, str] = {}
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export ") and len(line) > 7:
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key_part, val_part = line.split("=", 1)
        key = key_part.strip()
        if not key:
            continue
        result[key] = _unquote_env_value(val_part)
    return result


class EnvLoader:
    """Read-only Tier 3 loader for `${env:VAR}` from `<data_dir>/.env` and host env.

    Host process environment variables take precedence over `.env` entries.
    """

    def __init__(
        self,
        env_file: Path | None = None,
        *,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._env_file = env_file
        self._environ = os.environ if environ is None else environ

    @property
    def backend(self) -> VaultBackend:
        return VaultBackend.ENV

    @property
    def env_file(self) -> Path | None:
        return self._env_file

    def health(self) -> VaultHealth:
        if self._env_file is not None and self._env_file.is_file():
            detail = f".env ({self._env_file}) + host env"
        else:
            detail = "host env only (.env absent)"
        return VaultHealth(backend=self.backend, available=True, detail=detail)

    def load_dotenv(self) -> dict[str, str]:
        """Load key-value pairs from `env_file` if it exists."""
        if self._env_file is None or not self._env_file.is_file():
            return {}
        return parse_dotenv(self._env_file.read_text(encoding="utf-8"))

    def get(self, var_name: str) -> str | None:
        """Resolve an environment variable name; never resolves `secret:` references."""
        validate_env_var_name(var_name)
        if var_name in self._environ:
            return self._environ[var_name]
        return self.load_dotenv().get(var_name)
