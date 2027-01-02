"""Install for real with ``npx mcp-for-mcp``, ``uvx mcp-for-mcp setup`` or pip and then ``setup``.

Starts from a machine where an app has one MCP server, and checks that the gateway is installed for
good and started, that the server moves in and the app is connected. Then it uninstalls.

It installs a background service and changes app configs of the current user, so it only runs on a
machine that is thrown away afterwards. Not collected by pytest:

    python tests/smoke/test_one_command.py npx --wheel dist/*.whl --npm-package npm/*.tgz
    python tests/smoke/test_one_command.py uvx --wheel dist/*.whl
    python tests/smoke/test_one_command.py pip --wheel dist/*.whl
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

WINDOWS = sys.platform == "win32"
HEALTH_URL = "http://127.0.0.1:8765/healthz"


def gateway_version() -> str | None:
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=3) as response:
            return json.load(response)["version"]
    except (urllib.error.URLError, OSError):
        return None


def run(*cmd: str, env: dict[str, str]) -> None:
    print("$", *cmd, flush=True)
    executable = shutil.which(cmd[0], path=env["PATH"])
    assert executable, f"{cmd[0]} is not on the PATH"
    subprocess.run([executable, *cmd[1:]], env=env, check=True, timeout=400)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["npx", "uvx", "pip"])
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--npm-package", type=Path)
    args = parser.parse_args()
    if "true" not in (os.environ.get("GITHUB_ACTIONS"), os.environ.get("MFM_THROWAWAY_MACHINE")):
        sys.exit("This test really installs MCP for MCP. It only runs in GitHub Actions.")

    wheel = args.wheel.resolve()
    version = wheel.name.split("-")[1]
    assert gateway_version() is None, "a gateway is already running"

    # The setup-uv action moves uv's folders with UV_* variables. Users do not have those.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("UV_")}
    env["MFM_WHEEL"] = str(wheel)
    if sys.platform == "linux":
        env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    if WINDOWS:  # As in a PowerShell 7 terminal.
        env["PSMODULEPATH"] = r"C:\Program Files\PowerShell\7\Modules"

    app_config = Path.home() / ".cursor" / "mcp.json"
    app_config.parent.mkdir(exist_ok=True)
    original = {"mcpServers": {"time": {"command": "uvx", "args": ["mcp-server-time"]}}}
    app_config.write_text(json.dumps(original), encoding="utf-8")

    exe = "mcp-for-mcp.exe" if WINDOWS else "mcp-for-mcp"
    installed = Path.home() / ".local" / "bin" / exe
    if args.command == "pip":
        venv = Path(tempfile.mkdtemp(prefix="mfm-pip-"))
        bin_dir = venv / ("Scripts" if WINDOWS else "bin")
        run(sys.executable, "-m", "venv", str(venv), env=env)
        run(str(bin_dir / "python"), "-m", "pip", "install", "--quiet", str(wheel), env=env)
        installed = bin_dir / exe
        one_command = [str(installed)]
    elif args.command == "npx":
        assert args.npm_package, "--npm-package is required for npx"
        package = str(args.npm_package.resolve())
        one_command = ["npx", "--yes", "--package", package, "mcp-for-mcp"]
    else:
        one_command = ["uvx", "--from", str(wheel), "mcp-for-mcp"]

    run(*one_command, "setup", "--dry-run", env=env)
    if args.command != "pip":
        assert not installed.exists(), "--dry-run installed something"

    run(*one_command, "setup", "--yes", env=env)
    assert installed.is_file(), f"{installed} was not installed"
    assert gateway_version() == version
    servers = json.loads(app_config.read_text(encoding="utf-8"))["mcpServers"]
    assert list(servers) == ["mcp-for-mcp"], f"unexpected servers in the app: {list(servers)}"
    for definition in (
        Path.home() / ".config/systemd/user/mcp-for-mcp.service",
        Path.home() / "Library/LaunchAgents/dev.mcp-for-mcp.plist",
    ):
        if definition.is_file():
            text = definition.read_text(encoding="utf-8")
            assert str(installed) in text
            assert "archive-v" not in text and "_npx" not in text, text

    # Still there after the command and its terminal are gone, and safe to run again.
    time.sleep(3)
    run(str(installed), "status", env=env)
    run(*one_command, "setup", "--yes", env=env)

    run(str(installed), "uninstall", "--yes", env=env)
    assert json.loads(app_config.read_text(encoding="utf-8")) == original
    if WINDOWS:
        subprocess.run(["taskkill", "/F", "/IM", "mcp-for-mcp.exe"], check=True)
    else:
        assert gateway_version() is None, "the gateway still runs after uninstall"
    print(f"PASS: {args.command} installs, sets up and uninstalls.")


if __name__ == "__main__":
    main()
