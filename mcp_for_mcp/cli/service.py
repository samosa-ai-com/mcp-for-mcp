"""Install and start the gateway as a per-user background service.

Linux uses ``systemd --user`` and macOS uses a ``launchd`` LaunchAgent. Never needs root. Windows
only gets a hidden process here; starting at sign-in is up to ``install.ps1 -Service``.

A service does not inherit the login shell's environment, so stdio servers started through
``npx`` or ``uvx`` would not be found when Node or uv live in a per-user directory (nvm, Homebrew,
``~/.local/bin``). The caller's ``PATH`` is therefore written into the service definition.
"""

from __future__ import annotations

import os
import plistlib
import shutil
import sqlite3
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

import httpx

from mcp_for_mcp import __version__
from mcp_for_mcp.config import EnvConfig, enforce_private_dir_mode, ensure_data_dir
from mcp_for_mcp.http.security import is_loopback_host

SYSTEMD_UNIT_NAME = "mcp-for-mcp.service"
LAUNCHD_LABEL = "dev.mcp-for-mcp"
HEALTH_WAIT_S = 30.0
# Downloads the package and its dependencies, and Python 3.12 if it is missing.
_UV_INSTALL_TIMEOUT_S = 600.0
# A gateway with connected apps takes several seconds to stop (see SHUTDOWN_GRACE_S).
_LAUNCHD_START_ATTEMPTS = 20

# Settings that must reach the service when the user has set them in the shell.
_PASSTHROUGH_ENV = (
    "MFM_VAULT_BACKEND",
    "MFM_MASTER_KEY_FILE",
    "MFM_ENV_FILE",
    "MFM_LOG_LEVEL",
    "MFM_DISABLE_UPDATE_CHECK",
)
_FALLBACK_PATH_DIRS = ("/usr/local/bin", "/usr/bin", "/bin")

_DEFAULT_PORT = 8765
_ANY_HOST = frozenset({"0.0.0.0", "::", ""})

CommandRunner = Callable[[Sequence[str]], subprocess.CompletedProcess[str]]
ServiceManager = Literal["systemd", "launchd"]


class ServiceError(RuntimeError):
    """The background service could not be installed or started."""


@dataclass(frozen=True, slots=True)
class ServiceInstallResult:
    """What installing the service changed."""

    manager: ServiceManager
    path: Path
    backup_path: Path | None = None
    notes: list[str] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class ServiceStatus:
    """Whether the background service is installed and running."""

    path: Path
    installed: bool
    running: bool


@dataclass(frozen=True, slots=True)
class LocalGateway:
    """Where the gateway on this machine listens."""

    host: str
    port: int
    tls: bool

    @property
    def base_url(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{'https' if self.tls else 'http'}://{host}:{self.port}"


def resolve_local_gateway(cfg: EnvConfig, port: int | None) -> LocalGateway:
    """Resolve the local gateway address: flag, then environment, then saved settings."""
    saved_host, saved_port, tls = "127.0.0.1", _DEFAULT_PORT, False
    if cfg.db_path.is_file():
        try:
            conn = sqlite3.connect(f"{cfg.db_path.absolute().as_uri()}?mode=ro", uri=True)
            try:
                row = conn.execute(
                    "SELECT bind_host, bind_port, tls_enabled FROM app_settings WHERE id = 1"
                ).fetchone()
            finally:
                conn.close()
        except sqlite3.Error:
            row = None
        if row is not None:
            saved_host, saved_port, tls = str(row[0]), int(row[1]), bool(row[2])
    host = cfg.host or saved_host
    if host in _ANY_HOST or is_loopback_host(host):
        host = "127.0.0.1"
    return LocalGateway(host=host, port=port or cfg.port or saved_port, tls=tls)


def _run(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(list(cmd), capture_output=True, text=True, check=False, timeout=60)


def resolve_cli_command() -> str:
    """Return the absolute path of the installed ``mcp-for-mcp`` command when it can be found."""
    names = ("mcp-for-mcp", "mfm", "mcp-for-mcp.exe", "mfm.exe")
    invoked = Path(sys.argv[0])
    if invoked.name in names and invoked.is_file():
        return str(invoked.absolute())
    found = shutil.which("mcp-for-mcp")
    if found:
        return str(Path(found).absolute())
    for name in names:
        sibling = Path(sys.executable).parent / name
        if sibling.is_file():
            return str(sibling)
    return "mcp-for-mcp"


def is_temporary_install(command: str) -> bool:
    """True when ``command`` lives in uv's cache (``uvx``), which can be cleaned at any time."""
    return any(part.startswith("archive-v") for part in Path(command).parts)


def _run_uv(cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd), capture_output=True, text=True, check=False, timeout=_UV_INSTALL_TIMEOUT_S
    )


def install_for_user(env: Mapping[str, str], *, runner: CommandRunner | None = None) -> Path:
    """Install this version with ``uv tool install`` and return the path of its command."""
    run = _run_uv if runner is None else runner
    # uv passes its own path to what it runs, also when it is not on the PATH.
    uv = env.get("UV", "").strip() or shutil.which("uv")
    if not uv:
        raise ServiceError("uv was not found. See https://docs.astral.sh/uv/ to install it.")
    source = env.get("MFM_WHEEL", "").strip() or f"mcp-for-mcp=={__version__}"
    _checked(run, (uv, "tool", "install", "--python", "3.12", source))
    bin_dir = Path(_checked(run, (uv, "tool", "dir", "--bin")).stdout.strip())
    for name in ("mcp-for-mcp", "mcp-for-mcp.exe"):
        if (bin_dir / name).is_file():
            return bin_dir / name
    raise ServiceError(f"uv installed mcp-for-mcp, but the command is not in {bin_dir}.")


def fetch_gateway_version(base_url: str, *, timeout_s: float = 2.0) -> str | None:
    """Return the version of the gateway answering at ``base_url``, or ``None``."""
    try:
        # No secret is sent, and a local certificate rarely matches the loopback address.
        resp = httpx.get(f"{base_url}/healthz", timeout=timeout_s, trust_env=False, verify=False)
        data = resp.json() if resp.status_code == 200 else None
    except (httpx.HTTPError, ValueError):
        return None
    if isinstance(data, dict) and data.get("status") == "ok" and "uptime_s" in data:
        return str(data.get("version", "unknown"))
    return None


def wait_until_healthy(base_url: str, *, timeout_s: float = HEALTH_WAIT_S) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if fetch_gateway_version(base_url) is not None:
            return True
        time.sleep(0.25)
    return False


def _reject_control_newlines(name: str, value: str) -> str:
    if any(ch in value for ch in "\r\n\x00"):
        raise ServiceError(f"{name} must not contain newline or NUL characters.")
    return value


def build_service_path(env: Mapping[str, str], home: Path) -> str:
    """Build the service ``PATH``: the caller's existing absolute directories plus safe defaults."""
    raw = env.get("PATH", "").split(os.pathsep)
    dirs: list[str] = []
    for entry in (*raw, str(home / ".local" / "bin"), *_FALLBACK_PATH_DIRS):
        if not entry or entry in dirs or not os.path.isabs(entry):
            continue
        if any(ch in entry for ch in "\r\n\x00") or not os.path.isdir(entry):
            continue
        if is_temporary_install(entry):
            continue
        dirs.append(entry)
    return os.pathsep.join(dirs)


def stored_secret_backends(db_path: Path) -> set[str]:
    """Return which vault backends hold secrets already, read directly from ``state.db``."""
    if not db_path.is_file():
        return set()
    try:
        conn = sqlite3.connect(f"{db_path.absolute().as_uri()}?mode=ro", uri=True)
        try:
            rows = conn.execute("SELECT DISTINCT backend FROM secret_metadata").fetchall()
        finally:
            conn.close()
    except sqlite3.Error:
        return {"unknown"}
    return {str(row[0]) for row in rows}


def build_service_env(
    env: Mapping[str, str],
    cfg: EnvConfig,
    *,
    home: Path,
    platform: str,
) -> tuple[dict[str, str], bool]:
    """Return ``(environment, can_start_before_login)`` for the service.

    With the default ``auto`` vault, a gateway started before login finds the desktop keychain
    locked, falls back to the encrypted file, and loses sight of its secrets. On Linux the vault
    is pinned to the encrypted file unless secrets already live in the keychain, in which case
    the service must wait for login.
    """
    raw_data_dir = env.get("MFM_DATA_DIR", "")
    if raw_data_dir:
        _reject_control_newlines("MFM_DATA_DIR", raw_data_dir)
    result = {
        "MFM_DATA_DIR": _reject_control_newlines("MFM_DATA_DIR", str(cfg.data_dir.absolute())),
        "PATH": build_service_path(env, home),
    }
    for name in _PASSTHROUGH_ENV:
        raw_value = env.get(name, "")
        value = raw_value.strip()
        if value:
            result[name] = _reject_control_newlines(name, raw_value).strip()
    if not platform.startswith("linux"):
        return result, False
    if cfg.vault_backend == "auto":
        if stored_secret_backends(cfg.db_path) - {"encrypted_file", "env"}:
            return result, False
        result["MFM_VAULT_BACKEND"] = "encrypted_file"
        return result, True
    return result, cfg.vault_backend == "encrypted_file"


def _systemd_quote(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    return f'"{escaped}"'


def render_systemd_unit(command: str, service_env: Mapping[str, str], work_dir: Path) -> str:
    _reject_control_newlines("ExecStart command", command)
    work_dir_str = _reject_control_newlines("WorkingDirectory", str(work_dir))
    env_lines = "\n".join(
        "Environment="
        + _systemd_quote(
            f"{_reject_control_newlines(key, key)}={_reject_control_newlines(key, value)}"
        )
        for key, value in service_env.items()
    )
    exec_path = _systemd_quote(command.replace("$", "$$"))
    return f"""\
# Written by `mcp-for-mcp setup`. Put your own changes in a drop-in instead of this file:
#   systemctl --user edit {SYSTEMD_UNIT_NAME}
[Unit]
Description=MCP for MCP Gateway
Documentation=https://github.com/samosa-ai-com/mcp-for-mcp

[Service]
Type=simple
WorkingDirectory={work_dir_str.replace("%", "%%")}
{env_lines}
ExecStart={exec_path} serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"""


def render_launchd_plist(command: str, service_env: Mapping[str, str], work_dir: Path) -> str:
    log_dir = work_dir / "logs"
    return plistlib.dumps(
        {
            "Label": LAUNCHD_LABEL,
            "ProgramArguments": [command, "serve"],
            "WorkingDirectory": str(work_dir),
            "EnvironmentVariables": dict(service_env),
            "RunAtLoad": True,
            "KeepAlive": {"SuccessfulExit": False},
            "StandardOutPath": str(log_dir / "mcp-for-mcp.out.log"),
            "StandardErrorPath": str(log_dir / "mcp-for-mcp.err.log"),
        },
        sort_keys=False,
    ).decode("utf-8")


# Reinstalls nothing when MCP for MCP is already installed; it only adds the scheduled task.
WINDOWS_SERVICE_COMMAND = (
    "& ([scriptblock]::Create((irm https://github.com/samosa-ai-com/mcp-for-mcp/releases/latest"
    "/download/install.ps1))) -Service"
)


def service_definition_path(platform: str, home: Path, env: Mapping[str, str]) -> Path:
    if platform == "darwin":
        return home / "Library" / "LaunchAgents" / f"{LAUNCHD_LABEL}.plist"
    xdg = env.get("XDG_CONFIG_HOME", "").strip()
    config_root = Path(xdg).expanduser() if xdg else home / ".config"
    return config_root / "systemd" / "user" / SYSTEMD_UNIT_NAME


def logs_hint(platform: str, cfg: EnvConfig) -> str:
    if platform == "darwin":
        return str(cfg.data_dir / "logs" / "mcp-for-mcp.err.log")
    return "journalctl --user -u mcp-for-mcp -n 50"


def _write_definition(path: Path, content: str) -> Path | None:
    """Write the service definition; keep a copy of a different one that was already there."""
    path.parent.mkdir(parents=True, exist_ok=True)
    backup: Path | None = None
    if path.is_file():
        if path.read_text(encoding="utf-8", errors="replace") == content:
            return None
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        backup = path.with_name(f"{path.name}.mfm.bak-{stamp}")
        shutil.copy2(path, backup)
    path.write_text(content, encoding="utf-8")
    return backup


def _checked(run: CommandRunner, cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
    try:
        proc = run(cmd)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ServiceError(f"`{' '.join(cmd)}` failed: {exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip() or f"exit code {proc.returncode}"
        raise ServiceError(f"`{' '.join(cmd)}` failed: {detail}")
    return proc


def _succeeds(run: CommandRunner, cmd: Sequence[str]) -> bool:
    try:
        return run(cmd).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _linger_enabled(run: CommandRunner, env: Mapping[str, str]) -> bool | None:
    user = env.get("USER", "").strip() or env.get("LOGNAME", "").strip()
    if not user and os.name == "posix":
        import pwd

        with suppress(KeyError, OSError):
            user = pwd.getpwuid(os.getuid()).pw_name
    cmd: tuple[str, ...] = (
        ("loginctl", "show-user", user, "--property=Linger")
        if user
        else ("loginctl", "show-user", "--property=Linger")
    )
    try:
        proc = run(cmd)
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    value = proc.stdout.strip().lower()
    if value in ("yes", "linger=yes"):
        return True
    if value in ("no", "linger=no"):
        return False
    return None


def install_service(
    cfg: EnvConfig,
    *,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    platform: str | None = None,
    command: str | None = None,
    start: bool = True,
    runner: CommandRunner | None = None,
) -> ServiceInstallResult:
    """Write, enable and (unless ``start=False``) start the per-user background service."""
    environ = os.environ if env is None else env
    home_dir = Path.home() if home is None else home
    plat = sys.platform if platform is None else platform
    run = _run if runner is None else runner
    cli = resolve_cli_command() if command is None else command

    if not (plat == "darwin" or plat.startswith("linux")):
        raise ServiceError(
            "Automatic background service setup is only available on Linux and macOS. "
            f"On Windows, run this in PowerShell: {WINDOWS_SERVICE_COMMAND}"
        )
    if is_temporary_install(cli):
        raise ServiceError(
            "mcp-for-mcp is running from a temporary uvx environment. "
            "Install it first with: uv tool install mcp-for-mcp"
        )
    if not os.path.isabs(cli):
        raise ServiceError("Could not find the installed mcp-for-mcp command.")

    path = service_definition_path(plat, home_dir, environ)
    service_env, before_login = build_service_env(environ, cfg, home=home_dir, platform=plat)
    data_dir = cfg.data_dir.absolute()
    notes: list[str] = []

    if plat == "darwin":
        ensure_data_dir(data_dir)
        log_dir = data_dir / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        enforce_private_dir_mode(log_dir)
        backup = _write_definition(path, render_launchd_plist(cli, service_env, data_dir))
        if start:
            _start_launchd(run, path)
        return ServiceInstallResult("launchd", path, backup, notes)

    if not _succeeds(run, ("systemctl", "--user", "show-environment")):
        raise ServiceError("This system has no systemd user session to run the gateway in.")
    ensure_data_dir(data_dir)
    backup = _write_definition(path, render_systemd_unit(cli, service_env, data_dir))
    _checked(run, ("systemctl", "--user", "daemon-reload"))
    _checked(run, ("systemctl", "--user", "enable", SYSTEMD_UNIT_NAME))
    if start:
        _checked(run, ("systemctl", "--user", "restart", SYSTEMD_UNIT_NAME))
    if not before_login:
        linger = _linger_enabled(run, environ)
        if linger is True:
            notes.append(
                "Warning: systemd lingering is enabled for your user, so the gateway will start "
                "at boot while your desktop keychain is still locked and may not find its secrets. "
                "Either switch to the encrypted_file vault or run: "
                "sudo loginctl disable-linger $USER"
            )
        else:
            notes.append(
                "The gateway starts when you log in, because its secrets are in your desktop "
                "keychain."
            )
            if linger is None:
                notes.append(
                    "Note: could not check whether systemd lingering is enabled; if it is, the "
                    "gateway may start at boot before your keychain is unlocked."
                )
    elif not _succeeds(run, ("loginctl", "--no-ask-password", "enable-linger")):
        notes.append(
            "The gateway stops when you log out. To keep it running, run: "
            "sudo loginctl enable-linger $USER"
        )
    return ServiceInstallResult("systemd", path, backup, notes)


def start_windows_gateway(command: str, *, env: Mapping[str, str], home: Path) -> None:
    """Start the gateway on Windows without a window, so it outlives this terminal."""
    path = os.pathsep.join(
        entry for entry in env.get("PATH", "").split(os.pathsep) if not is_temporary_install(entry)
    )
    # Not DETACHED_PROCESS: without a console of its own, every stdio server would open a window.
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(
        subprocess, "CREATE_NEW_PROCESS_GROUP", 0
    )
    subprocess.Popen(
        [command, "serve"],
        cwd=home,
        env={**env, "PATH": path},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
    )


def get_service_status(
    *,
    env: Mapping[str, str],
    home: Path,
    platform: str,
    runner: CommandRunner | None = None,
) -> ServiceStatus:
    """Report whether the background service written by ``install_service`` exists and runs."""
    run = _run if runner is None else runner
    path = service_definition_path(platform, home, env)
    if not path.is_file():
        return ServiceStatus(path, installed=False, running=False)
    if platform == "darwin":
        try:
            proc = run(("launchctl", "print", f"{_launchd_domain()}/{LAUNCHD_LABEL}"))
            running = proc.returncode == 0 and "state = running" in proc.stdout
        except (OSError, subprocess.SubprocessError):
            running = False
    else:
        running = _succeeds(run, ("systemctl", "--user", "is-active", "--quiet", SYSTEMD_UNIT_NAME))
    return ServiceStatus(path, installed=True, running=running)


def uninstall_service(
    *,
    env: Mapping[str, str],
    home: Path,
    platform: str,
    runner: CommandRunner | None = None,
) -> bool:
    """Stop and remove the background service. Returns False when it was not installed."""
    run = _run if runner is None else runner
    path = service_definition_path(platform, home, env)
    if not path.is_file():
        return False
    if platform == "darwin":
        # Fails when the agent is not loaded, which is fine as long as it does not stay loaded.
        target = f"{_launchd_domain()}/{LAUNCHD_LABEL}"
        if not _succeeds(run, ("launchctl", "bootout", target)) and _succeeds(
            run, ("launchctl", "print", target)
        ):
            raise ServiceError(f"`launchctl bootout {target}` failed")
        path.unlink()
        return True
    errors: list[str] = []
    try:
        _checked(run, ("systemctl", "--user", "disable", "--now", SYSTEMD_UNIT_NAME))
    except ServiceError as exc:
        errors.append(str(exc))
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:
        errors.append(f"could not remove {path}: {exc}")
    try:
        _checked(run, ("systemctl", "--user", "daemon-reload"))
    except ServiceError as exc:
        errors.append(str(exc))
    if errors:
        raise ServiceError("; ".join(errors))
    return True


def _launchd_domain() -> str:
    # os.getuid is missing on Windows; launchd code only runs on macOS.
    return f"gui/{os.getuid() if sys.platform != 'win32' else 0}"


def _start_launchd(run: CommandRunner, path: Path) -> None:
    domain = _launchd_domain()
    with suppress(OSError, subprocess.SubprocessError):
        run(("launchctl", "bootout", f"{domain}/{LAUNCHD_LABEL}"))
    # bootout finishes asynchronously, so an immediate bootstrap can be refused.
    for attempt in range(_LAUNCHD_START_ATTEMPTS):
        try:
            _checked(run, ("launchctl", "bootstrap", domain, str(path)))
            return
        except ServiceError:
            if attempt == _LAUNCHD_START_ATTEMPTS - 1:
                raise
            time.sleep(0.5)


__all__ = [
    "LAUNCHD_LABEL",
    "SYSTEMD_UNIT_NAME",
    "WINDOWS_SERVICE_COMMAND",
    "CommandRunner",
    "LocalGateway",
    "ServiceError",
    "ServiceInstallResult",
    "ServiceStatus",
    "build_service_env",
    "build_service_path",
    "fetch_gateway_version",
    "get_service_status",
    "install_for_user",
    "install_service",
    "is_temporary_install",
    "logs_hint",
    "render_launchd_plist",
    "render_systemd_unit",
    "resolve_cli_command",
    "resolve_local_gateway",
    "service_definition_path",
    "start_windows_gateway",
    "stored_secret_backends",
    "uninstall_service",
    "wait_until_healthy",
]
