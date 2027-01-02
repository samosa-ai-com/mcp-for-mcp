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
    assert start_matches == ["@('serve')", "@('setup')"]
    assert not re.search(r"serve[^\r\n]*--(host|port)", script)


def test_install_ps1_is_plain_ascii_without_a_byte_order_mark() -> None:
    """`irm ... | iex` runs the text as is: a byte-order mark stops PowerShell from parsing it, and
    Windows PowerShell 5.1 misreads other non-ASCII characters."""
    (REPO_ROOT / "install" / "install.ps1").read_bytes().decode("ascii")


def test_install_ps1_uv_function_outputs_only_the_path() -> None:
    """Anything written with Write-Output would become part of the command the caller runs."""
    script = (REPO_ROOT / "install" / "install.ps1").read_text(encoding="utf-8")
    body = script.split("function Install-PinnedUvIfMissing {", 1)[1].split("\nfunction ", 1)[0]
    assert "return $targetUvExe" in body
    assert "Write-Output" not in body
