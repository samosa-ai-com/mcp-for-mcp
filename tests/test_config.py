"""Smoke and unit tests for package scaffold and config."""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest

import mcp_for_mcp
import mcp_for_mcp.engine
from mcp_for_mcp.config import (
    DIR_MODE,
    EnvConfig,
    ensure_data_dir,
    resolve_data_dir,
)


def test_package_version_and_engine_boundary() -> None:
    assert mcp_for_mcp.__version__ == "1.0.0"
    assert mcp_for_mcp.engine.__doc__ is not None
    # Verify the engine adapter boundary exposes the core middleware and transform exports.
    assert hasattr(mcp_for_mcp.engine, "GatewayNamespaceTransform")
    assert hasattr(mcp_for_mcp.engine, "GatewayAuthMiddleware")
    assert hasattr(mcp_for_mcp.engine, "build_upstream_provider")


def test_resolve_data_dir_override_precedence(tmp_path: Path) -> None:
    override = tmp_path / "custom-data"
    resolved = resolve_data_dir(
        {
            "MFM_DATA_DIR": str(override),
            "XDG_DATA_HOME": str(tmp_path / "xdg"),
            "MFM_IN_CONTAINER": "1",
        }
    )
    assert resolved == override


def test_resolve_data_dir_xdg_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("sys.platform", "linux")
    xdg_dir = tmp_path / "xdg-data"
    resolved = resolve_data_dir({"XDG_DATA_HOME": str(xdg_dir)})
    assert resolved == xdg_dir / "mcp-for-mcp"


def test_ensure_data_dir_creates_private_dirs(tmp_path: Path) -> None:
    target = tmp_path / "mfm-state"
    result = ensure_data_dir(target)
    assert result == target
    assert target.is_dir()
    assert (target / "backups").is_dir()
    if os.name == "posix":
        assert stat.S_IMODE(target.stat().st_mode) == DIR_MODE
        assert stat.S_IMODE((target / "backups").stat().st_mode) == DIR_MODE


def test_env_config_from_env(tmp_path: Path) -> None:
    cfg = EnvConfig.from_env(
        {
            "MFM_DATA_DIR": str(tmp_path),
            "MFM_HOST": "0.0.0.0",
            "MFM_PORT": "9000",
            "MFM_VAULT_BACKEND": "encrypted_file",
            "MFM_DISABLE_UPDATE_CHECK": "true",
            "MFM_LOG_LEVEL": "debug",
        }
    )
    assert cfg.data_dir == tmp_path
    assert cfg.host == "0.0.0.0"
    assert cfg.port == 9000
    assert cfg.vault_backend == "encrypted_file"
    assert cfg.master_key_file == tmp_path / "master.key"
    assert cfg.env_file == tmp_path / ".env"
    assert cfg.disable_update_check is True
    assert cfg.log_level == "DEBUG"
