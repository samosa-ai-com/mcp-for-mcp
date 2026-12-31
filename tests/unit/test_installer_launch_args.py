"""Regression tests ensuring installer service definitions invoke bare `serve`."""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_install_sh_delegates_the_service_to_the_cli() -> None:
    script = (REPO_ROOT / "install" / "install.sh").read_text(encoding="utf-8")
    assert "set -- setup --service-only" in script
    assert "ExecStart=" not in script
    assert "ProgramArguments" not in script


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
