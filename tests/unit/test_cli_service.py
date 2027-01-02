"""Unit tests for the per-user background service installed by `mcp-for-mcp setup`."""

from __future__ import annotations

import os
import plistlib
import sqlite3
import subprocess
from collections.abc import Sequence
from pathlib import Path

import pytest

from mcp_for_mcp import __version__
from mcp_for_mcp.cli import service
from mcp_for_mcp.cli.service import (
    ServiceError,
    build_service_env,
    build_service_path,
    get_service_status,
    install_for_user,
    install_service,
    render_systemd_unit,
    uninstall_service,
)
from mcp_for_mcp.config import EnvConfig

pytestmark = pytest.mark.skipif(os.name != "posix", reason="systemd/launchd paths are POSIX")


class FakeRunner:
    def __init__(
        self,
        failing: tuple[str, ...] = (),
        outputs: dict[str, str] | None = None,
    ) -> None:
        self.calls: list[str] = []
        self._failing = failing
        self._outputs = outputs or {}

    def __call__(self, cmd: Sequence[str]) -> subprocess.CompletedProcess[str]:
        line = " ".join(cmd)
        self.calls.append(line)
        failed = any(part in line for part in self._failing)
        stdout = next((val for key, val in self._outputs.items() if key in line), "")
        return subprocess.CompletedProcess(list(cmd), 1 if failed else 0, stdout, "refused")


def _cfg(tmp_path: Path, **env: str) -> EnvConfig:
    return EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data"), **env})


def _store_secret_metadata(cfg: EnvConfig, backend: str) -> None:
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(cfg.db_path)
    conn.execute("CREATE TABLE secret_metadata (name TEXT, backend TEXT)")
    conn.execute("INSERT INTO secret_metadata VALUES ('k', ?)", (backend,))
    conn.commit()
    conn.close()


def _install(tmp_path: Path, runner: FakeRunner, platform: str = "linux", **kwargs):
    return install_service(
        _cfg(tmp_path),
        env={"PATH": "/usr/bin"},
        home=tmp_path / "home",
        platform=platform,
        command="/opt/tools/mcp-for-mcp",
        runner=runner,
        **kwargs,
    )


def test_service_path_keeps_callers_node_and_drops_unusable_entries(tmp_path: Path) -> None:
    node_bin = tmp_path / "nvm" / "bin"
    node_bin.mkdir(parents=True)
    path = build_service_path(
        {"PATH": f"{node_bin}:relative/bin::/does/not/exist:{node_bin}:/usr/bin"}, tmp_path
    )
    assert path.split(":")[0] == str(node_bin)
    assert path.count(str(node_bin)) == 1
    assert "relative/bin" not in path
    assert "/does/not/exist" not in path
    assert "/usr/bin" in path.split(":")


def test_service_path_drops_the_temporary_uvx_folder(tmp_path: Path) -> None:
    uvx_bin = tmp_path / "uv" / "archive-v0" / "abc" / "bin"
    uvx_bin.mkdir(parents=True)
    path = build_service_path({"PATH": f"{uvx_bin}:/usr/bin"}, tmp_path)
    assert str(uvx_bin) not in path
    assert "/usr/bin" in path.split(":")


@pytest.mark.parametrize("wheel", [None, "/tmp/mcp_for_mcp-9.9.9-py3-none-any.whl"])
def test_install_for_user_installs_this_version_with_the_uv_that_runs_it(
    tmp_path: Path, wheel: str | None
) -> None:
    runner = FakeRunner(outputs={"tool dir": f"{tmp_path}\n"})
    env = {"UV": "/opt/uv", **({"MFM_WHEEL": wheel} if wheel else {})}

    with pytest.raises(ServiceError, match="the command is not in"):
        install_for_user(env, runner=runner)
    (tmp_path / "mcp-for-mcp").touch()
    assert install_for_user(env, runner=runner) == tmp_path / "mcp-for-mcp"
    source = wheel or f"mcp-for-mcp=={__version__}"
    assert runner.calls[0] == f"/opt/uv tool install --python 3.12 {source}"

    with pytest.raises(ServiceError, match="refused"):
        install_for_user(env, runner=FakeRunner(failing=("tool install",)))


@pytest.mark.parametrize(
    ("stored", "explicit", "pinned", "before_login"),
    [
        (None, None, "encrypted_file", True),
        ("encrypted_file", None, "encrypted_file", True),
        ("keychain", None, None, False),
        (None, "keychain", "keychain", False),
    ],
)
def test_vault_is_pinned_so_a_start_before_login_finds_its_secrets(
    tmp_path: Path, stored: str | None, explicit: str | None, pinned: str | None, before_login: bool
) -> None:
    env = {"MFM_VAULT_BACKEND": explicit} if explicit else {}
    cfg = _cfg(tmp_path, **env)
    if stored:
        _store_secret_metadata(cfg, stored)
    result, can_start = build_service_env(env, cfg, home=tmp_path, platform="linux")
    assert result.get("MFM_VAULT_BACKEND") == pinned
    assert can_start is before_login


def test_systemd_unit_escapes_special_characters(tmp_path: Path) -> None:
    unit = render_systemd_unit(
        "/opt/my tools/50%/$x/mcp-for-mcp", {"PATH": '/a "b"/100%'}, tmp_path / "50%"
    )
    assert 'ExecStart="/opt/my tools/50%%/$$x/mcp-for-mcp" serve' in unit
    assert 'Environment="PATH=/a \\"b\\"/100%%"' in unit
    assert f"WorkingDirectory={tmp_path}/50%%" in unit


def test_install_on_linux_enables_starts_and_backs_up_a_different_unit(tmp_path: Path) -> None:
    unit_path = tmp_path / "home/.config/systemd/user/mcp-for-mcp.service"
    unit_path.parent.mkdir(parents=True)
    unit_path.write_text("custom", encoding="utf-8")

    runner = FakeRunner()
    result = _install(tmp_path, runner)

    assert result.path == unit_path
    assert result.backup_path is not None
    assert result.backup_path.read_text(encoding="utf-8") == "custom"
    assert "systemctl --user enable mcp-for-mcp.service" in runner.calls
    assert "systemctl --user restart mcp-for-mcp.service" in runner.calls
    assert any("enable-linger" in call for call in runner.calls)
    assert result.notes == []
    # Installing the same definition again leaves no further backup behind.
    assert _install(tmp_path, FakeRunner()).backup_path is None


def test_install_on_linux_without_start_or_linger_permission(tmp_path: Path) -> None:
    runner = FakeRunner(failing=("enable-linger",))
    result = _install(tmp_path, runner, start=False)
    assert not any("restart" in call for call in runner.calls)
    assert "sudo loginctl enable-linger" in result.notes[0]


def test_install_explains_missing_systemd_uvx_and_windows(tmp_path: Path) -> None:
    with pytest.raises(ServiceError, match="no systemd user session"):
        _install(tmp_path, FakeRunner(failing=("show-environment",)))
    with pytest.raises(ServiceError, match="refused"):
        _install(tmp_path, FakeRunner(failing=("restart",)))
    with pytest.raises(ServiceError, match="install.ps1"):
        _install(tmp_path, FakeRunner(), platform="win32")
    with pytest.raises(ServiceError, match="uv tool install"):
        install_service(
            _cfg(tmp_path),
            env={},
            home=tmp_path,
            platform="linux",
            command="/home/u/.cache/uv/archive-v0/abc/bin/mcp-for-mcp",
            runner=FakeRunner(),
        )


def test_install_on_macos_writes_a_valid_plist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(service.time, "sleep", lambda _s: None)
    runner = FakeRunner()
    result = _install(tmp_path, runner, platform="darwin")
    plist = plistlib.loads(result.path.read_bytes())
    assert plist["ProgramArguments"] == ["/opt/tools/mcp-for-mcp", "serve"]
    assert "/usr/bin" in plist["EnvironmentVariables"]["PATH"].split(":")
    assert "MFM_VAULT_BACKEND" not in plist["EnvironmentVariables"]
    assert [call.split()[1] for call in runner.calls] == ["bootout", "bootstrap"]


@pytest.mark.parametrize("platform", ["linux", "darwin"])
def test_service_status_and_removal(tmp_path: Path, platform: str) -> None:
    where = {"env": {}, "home": tmp_path / "home", "platform": platform}
    assert not get_service_status(**where, runner=FakeRunner()).installed
    assert uninstall_service(**where, runner=FakeRunner()) is False

    path = _install(tmp_path, FakeRunner(), platform=platform).path
    stopped = get_service_status(**where, runner=FakeRunner(failing=("is-active", "print")))
    assert stopped.installed and not stopped.running

    refuses = FakeRunner(failing=("disable", "bootout"))
    with pytest.raises(ServiceError) as exc_info:
        uninstall_service(**where, runner=refuses)
    if platform == "linux":
        assert not path.exists()
        assert "disable --now" in str(exc_info.value)
        assert any("daemon-reload" in call for call in refuses.calls)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("recreated", encoding="utf-8")
    else:
        assert path.is_file()

    runner = FakeRunner()
    assert uninstall_service(**where, runner=runner) is True
    assert not path.exists()
    expected = "disable --now" if platform == "linux" else "bootout"
    assert any(expected in call for call in runner.calls)


@pytest.mark.parametrize(
    ("linger_output", "linger_fails", "expected_substring", "unexpected_substring"),
    [
        ("Linger=yes\n", False, "disable-linger", "starts when you log in"),
        ("Linger=no\n", False, "starts when you log in", "could not check"),
        ("", True, "could not check whether systemd lingering is enabled", "disable-linger"),
    ],
)
def test_install_on_linux_with_keychain_checks_linger_state(
    tmp_path: Path,
    linger_output: str,
    linger_fails: bool,
    expected_substring: str,
    unexpected_substring: str,
) -> None:
    cfg = _cfg(tmp_path, MFM_VAULT_BACKEND="keychain")
    runner = FakeRunner(
        failing=("show-user",) if linger_fails else (),
        outputs={"show-user": linger_output},
    )
    result = install_service(
        cfg,
        env={"PATH": "/usr/bin", "USER": "alice", "MFM_VAULT_BACKEND": "keychain"},
        home=tmp_path / "home",
        platform="linux",
        command="/opt/tools/mcp-for-mcp",
        runner=runner,
    )
    joined = " ".join(result.notes)
    assert expected_substring in joined
    assert unexpected_substring not in joined
    assert any("loginctl show-user alice --property=Linger" in call for call in runner.calls)
    assert not any("enable-linger" in call for call in runner.calls)


@pytest.mark.parametrize("bad", ["a\nb", "a\rb", "a\x00b", "ok\n"])
def test_service_env_and_unit_reject_newlines_and_nul(tmp_path: Path, bad: str) -> None:
    env_bad_var = {"PATH": "/usr/bin", "MFM_ENV_FILE": f"/tmp/{bad}"}
    cfg = _cfg(tmp_path)
    with pytest.raises(ServiceError, match="MFM_ENV_FILE"):
        build_service_env(env_bad_var, cfg, home=tmp_path, platform="linux")

    env_bad_dir = {"PATH": "/usr/bin", "MFM_DATA_DIR": f"/tmp/{bad}"}
    with pytest.raises(ServiceError, match="MFM_DATA_DIR"):
        build_service_env(env_bad_dir, cfg, home=tmp_path, platform="linux")

    with pytest.raises(ServiceError, match="MFM_LOG_LEVEL"):
        render_systemd_unit(
            "/opt/tools/mcp-for-mcp",
            {"MFM_LOG_LEVEL": bad},
            tmp_path,
        )

    with pytest.raises(ServiceError, match="ExecStart"):
        render_systemd_unit(f"/opt/{bad}/mcp-for-mcp", {"PATH": "/usr/bin"}, tmp_path)

    with pytest.raises(ServiceError, match="WorkingDirectory"):
        render_systemd_unit("/opt/mcp-for-mcp", {"PATH": "/usr/bin"}, Path(f"/tmp/{bad}"))


def test_uninstall_on_linux_reports_all_errors_even_when_disable_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    where = {"env": {}, "home": tmp_path / "home", "platform": "linux"}
    path = _install(tmp_path, FakeRunner(), platform="linux").path
    real_unlink = Path.unlink

    def failing_unlink(self: Path, missing_ok: bool = False) -> None:
        if self == path:
            raise OSError("permission denied")
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", failing_unlink)
    runner = FakeRunner(failing=("disable", "daemon-reload"))
    with pytest.raises(ServiceError) as exc_info:
        uninstall_service(**where, runner=runner)
    msg = str(exc_info.value)
    assert "disable --now" in msg
    assert "permission denied" in msg
    assert "daemon-reload" in msg
