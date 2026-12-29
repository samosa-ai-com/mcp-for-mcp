"""Regression tests ensuring installer service definitions invoke bare `serve`."""

from __future__ import annotations

import plistlib
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_systemd_template_uses_bare_serve() -> None:
    unit = (REPO_ROOT / "install" / "systemd" / "mcp-for-mcp.service").read_text(
        encoding="utf-8"
    )
    exec_lines = [
        line.strip()
        for line in unit.splitlines()
        if line.strip().startswith("ExecStart=")
    ]
    assert exec_lines == ["ExecStart=%h/.local/bin/mcp-for-mcp serve"]


def test_launchd_template_uses_bare_serve() -> None:
    raw = (REPO_ROOT / "install" / "launchd" / "dev.mcp-for-mcp.plist").read_bytes()
    plist = plistlib.loads(raw)
    assert plist["ProgramArguments"] == ["__HOME__/.local/bin/mcp-for-mcp", "serve"]


def test_install_sh_fallback_units_use_bare_serve() -> None:
    script = (REPO_ROOT / "install" / "install.sh").read_text(encoding="utf-8")
    exec_lines = re.findall(r"^ExecStart=.*$", script, flags=re.MULTILINE)
    assert exec_lines == ["ExecStart=${MFM_BIN} serve"]

    plist_match = re.search(
        r"<key>ProgramArguments</key>\s*<array>(.*?)</array>",
        script,
        flags=re.DOTALL,
    )
    assert plist_match is not None
    prog_args = re.findall(r"<string>(.*?)</string>", plist_match.group(1))
    assert prog_args == ["${MFM_BIN}", "serve"]


def test_install_ps1_task_and_start_use_bare_serve() -> None:
    script = (REPO_ROOT / "install" / "install.ps1").read_text(encoding="utf-8")
    task_matches = re.findall(
        r"New-ScheduledTaskAction\s+-Execute\s+\$ExecutablePath\s+-Argument\s+([^\r\n]+)",
        script,
    )
    assert task_matches == ["'serve'"]

    start_matches = re.findall(
        r"Start-Process\s+-FilePath\s+\$mcpExe\s+-ArgumentList\s+(@\([^)]*\))",
        script,
    )
    assert start_matches == ["@('serve')"]
    assert not re.search(r"serve[^\r\n]*--(host|port)", script)
