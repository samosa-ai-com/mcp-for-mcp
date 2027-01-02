"""`install.sh` runs setup at the end, but only when somebody can answer its questions."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

INSTALL_SH = Path(__file__).resolve().parents[2] / "install" / "install.sh"

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX installer")

FAKE_UV = """#!/bin/sh
if [ "$1" = "--version" ]; then echo "uv 99.0.0"; exit 0; fi
cat > "$UV_TOOL_BIN_DIR/mcp-for-mcp" <<'EOF'
#!/bin/sh
printf 'Continue? '
read -r answer
echo "ran: $* answer: $answer"
[ "$answer" != "fail" ]
EOF
chmod +x "$UV_TOOL_BIN_DIR/mcp-for-mcp"
"""


@pytest.fixture
def env(tmp_path: Path) -> dict[str, str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "uv").write_text(FAKE_UV, encoding="utf-8")
    (bin_dir / "uv").chmod(0o755)
    wheel = tmp_path / "mcp_for_mcp-0-py3-none-any.whl"
    wheel.touch()
    return {
        "HOME": str(tmp_path),
        "PATH": f"{bin_dir}{os.pathsep}/usr/bin{os.pathsep}/bin",
        "UV_TOOL_BIN_DIR": str(bin_dir),
        "MFM_WHEEL": str(wheel),
    }


def _in_terminal(env: dict[str, str], *flags: str, answer: str = "yes") -> tuple[int, str]:
    """Run ``cat install.sh | sh -s -- <flags>`` in a terminal and type ``answer``."""
    import pty

    pid, terminal = pty.fork()
    if pid == 0:
        command = f"cat '{INSTALL_SH}' | sh -s -- {' '.join(flags)}"
        os.execve("/bin/sh", ["sh", "-c", command], env)
    os.write(terminal, f"{answer}\n".encode())
    output = b""
    while True:
        try:
            chunk = os.read(terminal, 4096)
        except OSError:  # Linux reports the end of a terminal as an error.
            break
        if not chunk:
            break
        output += chunk
    os.close(terminal)
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), output.decode()


def test_piped_installer_runs_setup_and_reads_answers_from_the_terminal(
    env: dict[str, str],
) -> None:
    code, output = _in_terminal(env)
    assert code == 0, output
    assert "ran: setup answer: yes" in output

    code, output = _in_terminal(env, answer="fail")
    assert code == 1
    assert "setup did not finish" in output


@pytest.mark.parametrize("flag", ["--no-setup", "--no-start", "--upgrade", "--dry-run"])
def test_setup_is_not_run_when_not_wanted(env: dict[str, str], flag: str) -> None:
    code, output = _in_terminal(env, flag)
    assert code == 0, output
    assert "ran: setup" not in output


def test_setup_is_not_run_without_a_terminal(env: dict[str, str]) -> None:
    done = subprocess.run(
        ["sh", str(INSTALL_SH)], env=env, capture_output=True, text=True, start_new_session=True
    )
    assert done.returncode == 0, done.stderr
    assert "ran: setup" not in done.stdout
    assert "mcp-for-mcp setup" in done.stdout
