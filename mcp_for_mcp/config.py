"""Data-directory resolution and `MFM_*` environment configuration."""

from __future__ import annotations

import os
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr

APP_DIR_NAME = "mcp-for-mcp"
DIR_MODE = 0o700
FILE_MODE = 0o600

VaultBackendChoice = Literal["auto", "keychain", "encrypted_file"]
LogLevelChoice = Literal["DEBUG", "INFO", "WARNING", "ERROR"]

_TRUTHY_VALUES = frozenset({"1", "true", "yes", "on"})


def _parse_bool(raw: str | None, *, default: bool = False) -> bool:
    if raw is None:
        return default
    stripped = raw.strip().lower()
    if not stripped:
        return default
    return stripped in _TRUTHY_VALUES


def _is_container_environment(env: Mapping[str, str]) -> bool:
    return env.get("MFM_IN_CONTAINER", "").strip() == "1" or Path("/.dockerenv").exists()


def _is_writable_dir(path: Path) -> bool:
    return path.is_dir() and os.access(path, os.W_OK | os.X_OK)


def resolve_data_dir(env: Mapping[str, str] | None = None) -> Path:
    """Resolve the persistent runtime data directory.

    Precedence:
      1. `MFM_DATA_DIR` (if set and non-empty; `os.path.expanduser` applied).
      2. Container default `/data` when `MFM_IN_CONTAINER=1` or `/.dockerenv` exists
         and `/data` exists and is writable.
      3. OS-native data directory (`~/Library/Application Support/mcp-for-mcp` on macOS,
         `%LOCALAPPDATA%\\mcp-for-mcp` on Windows, `$XDG_DATA_HOME/mcp-for-mcp` or
         `~/.local/share/mcp-for-mcp` on Linux/POSIX).
    """
    environ = os.environ if env is None else env

    override = environ.get("MFM_DATA_DIR", "").strip()
    if override:
        return Path(os.path.expanduser(override))

    container_data = Path("/data")
    if _is_container_environment(environ) and _is_writable_dir(container_data):
        return container_data

    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / APP_DIR_NAME

    if sys.platform == "win32":
        local_app_data = environ.get("LOCALAPPDATA", "").strip()
        base = (
            Path(os.path.expanduser(local_app_data))
            if local_app_data
            else Path.home() / "AppData" / "Local"
        )
        return base / APP_DIR_NAME

    xdg_data_home = environ.get("XDG_DATA_HOME", "").strip()
    base = (
        Path(os.path.expanduser(xdg_data_home))
        if xdg_data_home
        else Path.home() / ".local" / "share"
    )
    return base / APP_DIR_NAME


def enforce_private_dir_mode(path: Path) -> None:
    """Apply `0700` permissions on POSIX; no-op on non-POSIX platforms."""
    if os.name == "posix" and path.exists():
        os.chmod(path, DIR_MODE)


def enforce_private_file_mode(path: Path) -> None:
    """Apply `0600` permissions on POSIX; no-op on non-POSIX platforms."""
    if os.name == "posix" and path.exists():
        os.chmod(path, FILE_MODE)


def ensure_data_dir(data_dir: Path | None = None) -> Path:
    """Create `<data_dir>` and `<data_dir>/backups` with `0700` POSIX permissions."""
    target = resolve_data_dir() if data_dir is None else data_dir
    target.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(target)
    backups = target / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    enforce_private_dir_mode(backups)
    return target


class EnvConfig(BaseModel):
    """Canonical `MFM_*` environment configuration."""

    model_config = ConfigDict(frozen=True)

    data_dir: Path
    host: str | None = None
    port: int | None = Field(default=None, ge=1, le=65535)
    vault_backend: VaultBackendChoice = "auto"
    master_key_file: Path
    env_file: Path
    token: SecretStr | None = None
    disable_update_check: bool = False
    log_level: LogLevelChoice = "INFO"
    in_container: bool = False

    @property
    def db_path(self) -> Path:
        return self.data_dir / "state.db"

    @property
    def backups_dir(self) -> Path:
        return self.data_dir / "backups"

    @property
    def secrets_enc_path(self) -> Path:
        return self.data_dir / "secrets.enc"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> EnvConfig:
        """Load configuration from `MFM_*` environment variables."""
        environ = os.environ if env is None else env
        data_dir = resolve_data_dir(environ)

        host_raw = environ.get("MFM_HOST", "").strip()
        host = host_raw or None

        port_raw = environ.get("MFM_PORT", "").strip()
        port = int(port_raw) if port_raw else None

        vault_raw = environ.get("MFM_VAULT_BACKEND", "").strip().lower()
        vault_backend: VaultBackendChoice = (
            vault_raw  # type: ignore[assignment]
            if vault_raw in {"auto", "keychain", "encrypted_file"}
            else "auto"
        )
        if vault_raw and vault_raw not in {"auto", "keychain", "encrypted_file"}:
            raise ValueError(
                f"Invalid MFM_VAULT_BACKEND={vault_raw!r}; "
                "expected 'auto', 'keychain', or 'encrypted_file'."
            )

        master_key_raw = environ.get("MFM_MASTER_KEY_FILE", "").strip()
        master_key_file = (
            Path(os.path.expanduser(master_key_raw))
            if master_key_raw
            else data_dir / "master.key"
        )

        env_file_raw = environ.get("MFM_ENV_FILE", "").strip()
        env_file = (
            Path(os.path.expanduser(env_file_raw))
            if env_file_raw
            else data_dir / ".env"
        )

        token_raw = environ.get("MFM_TOKEN", "").strip()
        token = SecretStr(token_raw) if token_raw else None

        log_level_raw = environ.get("MFM_LOG_LEVEL", "").strip().upper()
        if log_level_raw and log_level_raw not in {"DEBUG", "INFO", "WARNING", "ERROR"}:
            raise ValueError(
                f"Invalid MFM_LOG_LEVEL={log_level_raw!r}; "
                "expected 'DEBUG', 'INFO', 'WARNING', or 'ERROR'."
            )
        log_level: LogLevelChoice = (
            log_level_raw  # type: ignore[assignment]
            if log_level_raw in {"DEBUG", "INFO", "WARNING", "ERROR"}
            else "INFO"
        )

        return cls(
            data_dir=data_dir,
            host=host,
            port=port,
            vault_backend=vault_backend,
            master_key_file=master_key_file,
            env_file=env_file,
            token=token,
            disable_update_check=_parse_bool(environ.get("MFM_DISABLE_UPDATE_CHECK")),
            log_level=log_level,
            in_container=_is_container_environment(environ),
        )


__all__ = [
    "APP_DIR_NAME",
    "DIR_MODE",
    "FILE_MODE",
    "EnvConfig",
    "LogLevelChoice",
    "VaultBackendChoice",
    "enforce_private_dir_mode",
    "enforce_private_file_mode",
    "ensure_data_dir",
    "resolve_data_dir",
]
