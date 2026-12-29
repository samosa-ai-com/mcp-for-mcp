"""Unit tests verifying GitHub Release wheel fallback in both installers."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
INSTALL_SH = REPO_ROOT / "install" / "install.sh"
INSTALL_PS1 = REPO_ROOT / "install" / "install.ps1"


def _pyproject_version() -> str:
    data = tomllib.loads((REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    return str(data["project"]["version"])


def test_install_sh_release_fallback_order_and_safety() -> None:
    text = INSTALL_SH.read_text(encoding="utf-8")

    assert 'DEFAULT_RELEASE_REPO="samosa-ai-com/mcp-for-mcp"' in text
    assert 'RELEASE_WHEEL_NAME="mcp_for_mcp-${VERSION}-py3-none-any.whl"' in text
    assert 'RELEASE_WHEEL_URL="${RELEASE_BASE_URL}/v${VERSION}/${RELEASE_WHEEL_NAME}"' in text
    assert "curl -fsSL -o" in text
    assert "is_valid_wheel_file" in text
    assert "trap cleanup EXIT INT TERM" in text
    assert re.search(r"\bM6\b", text) is None

    # Ensure resolution order: MFM_WHEEL -> ./dist -> ../dist -> GitHub Release -> PyPI.
    pos_wheel = text.index('if [ -n "${MFM_WHEEL:-}" ]')
    pos_cwd_dist = text.index("for whl in ./dist/mcp_for_mcp-*.whl")
    pos_repo_dist = text.index('for whl in "$SCRIPT_DIR"/../dist/mcp_for_mcp-*.whl')
    pos_release = text.index('INSTALL_SOURCE="$RELEASE_WHEEL_URL"')
    pos_pypi = text.index('INSTALL_SOURCE="$PYPI_FALLBACK_SPEC"')
    assert pos_wheel < pos_cwd_dist < pos_repo_dist < pos_release < pos_pypi


def test_install_ps1_release_fallback_order_and_safety() -> None:
    text = INSTALL_PS1.read_text(encoding="utf-8")

    assert "$DEFAULT_RELEASE_REPO = 'samosa-ai-com/mcp-for-mcp'" in text
    assert '$wheelName = "mcp_for_mcp-$PackageVersion-py3-none-any.whl"' in text
    assert 'WheelUrl   = "$baseUrl/v$PackageVersion/$wheelName"' in text
    assert re.search(r"Invoke-WebRequest[^\r\n]*-UseBasicParsing", text)
    assert "function Test-ValidWheelFile" in text
    assert "Remove-Item -LiteralPath $releaseTempRoot -Recurse -Force" in text
    assert "Write-Warning" in text
    assert "Falling back to PyPI pin" in text
    assert re.search(r"\bM6\b", text) is None

    # Ensure resolution order: -WheelPath -> local dist -> GitHub Release -> PyPI.
    pos_param = text.index("if (-not [string]::IsNullOrWhiteSpace($ExplicitWheelPath))")
    pos_dist = text.index("Get-ChildItem -LiteralPath $dir -Filter 'mcp_for_mcp-*.whl'")
    pos_release = text.index("Kind           = 'github-release'")
    pos_pypi = text.index("$installTarget = $sourceSpec.FallbackTarget")
    assert pos_param < pos_dist < pos_release < pos_pypi


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="POSIX sh installer dry-run is exercised on POSIX runners",
)
def test_install_sh_dry_run_offline_shows_release_and_pypi_fallback(tmp_path: Path) -> None:
    version = _pyproject_version()
    standalone = tmp_path / "install.sh"
    shutil.copy2(INSTALL_SH, standalone)

    stub_bin = tmp_path / "bin"
    stub_bin.mkdir()
    curl_marker = tmp_path / "curl-called"
    stub_curl = stub_bin / "curl"
    stub_curl.write_text(f"#!/bin/sh\n: > '{curl_marker}'\nexit 99\n", encoding="utf-8")
    stub_curl.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = f"{stub_bin}:{env.get('PATH', '')}"
    env.pop("MFM_WHEEL", None)
    env.pop("MFM_VERSION", None)
    env.pop("MFM_RELEASE_REPO", None)
    env.pop("MFM_RELEASE_BASE_URL", None)

    result = subprocess.run(
        ["sh", str(standalone), "--dry-run"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    expected_url = (
        f"https://github.com/samosa-ai-com/mcp-for-mcp/releases/download/"
        f"v{version}/mcp_for_mcp-{version}-py3-none-any.whl"
    )
    assert expected_url in result.stdout
    assert f"mcp-for-mcp=={version}" in result.stdout
    assert "GitHub Release wheel" in result.stdout
    assert "PyPI fallback" in result.stdout
    assert not curl_marker.exists()

    # Verify MFM_VERSION + MFM_RELEASE_BASE_URL overrides via piped stdin (curl | sh).
    override_env = env.copy()
    override_env["MFM_VERSION"] = "2.3.4"
    override_env["MFM_RELEASE_BASE_URL"] = "https://example.invalid/custom/"
    piped = subprocess.run(
        ["sh", "-s", "--", "--dry-run"],
        input=INSTALL_SH.read_text(encoding="utf-8"),
        cwd=tmp_path,
        env=override_env,
        capture_output=True,
        text=True,
        check=True,
    )
    assert (
        "https://example.invalid/custom/v2.3.4/mcp_for_mcp-2.3.4-py3-none-any.whl"
        in piped.stdout
    )
    assert "mcp-for-mcp==2.3.4" in piped.stdout
    assert not curl_marker.exists()
