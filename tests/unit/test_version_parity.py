"""Version parity tests across package metadata and cross-OS installers (`VAL-F-03`)."""

from __future__ import annotations

import json
import re
import tomllib
from pathlib import Path

import mcp_for_mcp

REPO_ROOT = Path(__file__).resolve().parents[2]


def _extract_single(pattern: str, text: str, label: str, *, flags: int = 0) -> str:
    matches = re.findall(pattern, text, flags)
    assert len(matches) == 1, f"Expected exactly 1 match for {label}, found: {matches!r}"
    match = matches[0]
    if isinstance(match, tuple):
        return match[-1]
    return match


def test_version_parity_across_package_and_installers() -> None:
    pyproject_data = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    pyproject_version = pyproject_data["project"]["version"]
    assert pyproject_version

    init_text = (REPO_ROOT / "mcp_for_mcp" / "__init__.py").read_text(encoding="utf-8")
    init_file_version = _extract_single(
        r'^__version__\s*=\s*"([^"]+)"',
        init_text,
        "mcp_for_mcp/__init__.py __version__",
        flags=re.MULTILINE,
    )

    install_sh_text = (REPO_ROOT / "install" / "install.sh").read_text(encoding="utf-8")
    install_sh_version = _extract_single(
        r'^VERSION="\$\{MFM_VERSION:-([^"}]+)\}"',
        install_sh_text,
        "install/install.sh MFM_VERSION default",
        flags=re.MULTILINE,
    )

    install_ps1_text = (REPO_ROOT / "install" / "install.ps1").read_text(encoding="utf-8")
    install_ps1_param_version = _extract_single(
        r"""^\s*\[string\]\$Version\s*=\s*(['"])([^'"]+)\1""",
        install_ps1_text,
        "install/install.ps1 [string]$Version default",
        flags=re.MULTILINE,
    )
    install_ps1_doc_version = _extract_single(
        r"Target mcp-for-mcp package version when installing from PyPI \(default:\s*([^)]+)\)\.",
        install_ps1_text,
        "install/install.ps1 .PARAMETER Version default",
    )

    npm_package = json.loads((REPO_ROOT / "npm" / "package.json").read_text(encoding="utf-8"))

    versions = {
        "pyproject.toml": pyproject_version,
        "mcp_for_mcp/__init__.py (file)": init_file_version,
        "mcp_for_mcp.__version__": mcp_for_mcp.__version__,
        "install/install.sh": install_sh_version,
        "install/install.ps1 (param)": install_ps1_param_version,
        "install/install.ps1 (help)": install_ps1_doc_version,
        "npm/package.json": npm_package["version"],
    }
    assert set(versions.values()) == {pyproject_version}, f"Version mismatch: {versions}"
