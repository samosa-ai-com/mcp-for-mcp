"""Unit tests for CLI lifecycle commands: doctor, upgrade, rollback, update_check."""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
from argparse import Namespace
from collections.abc import Mapping, Sequence
from pathlib import Path

from mcp_for_mcp import __version__
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.doctor import run_doctor, run_doctor_checks
from mcp_for_mcp.cli.main import main
from mcp_for_mcp.cli.update_check import check_for_update
from mcp_for_mcp.cli.upgrade import run_rollback, run_upgrade
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.vault.encrypted_file import EncryptedFileVault


def _ok_runner(
    cmd: Sequence[str], _env: Mapping[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    tool = cmd[0]
    if tool == "uv":
        return subprocess.CompletedProcess(list(cmd), 0, stdout="uv 0.5.0\n", stderr="")
    if tool in {"node", "npx"}:
        return subprocess.CompletedProcess(list(cmd), 0, stdout="22.0.0\n", stderr="")
    return subprocess.CompletedProcess(list(cmd), 0, stdout="", stderr="")


def _make_fake_uv(bin_dir: Path, log_file: Path, *, exit_code: int = 0) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        py_script = bin_dir / "fake_uv.py"
        py_script.write_text(
            "import sys\n"
            "from pathlib import Path\n"
            f"with Path({str(log_file)!r}).open('a', encoding='utf-8') as fh:\n"
            "    fh.write(' '.join(sys.argv[1:]) + '\\n')\n"
            f"raise SystemExit({exit_code})\n",
            encoding="utf-8",
        )
        python_exe = getattr(sys, "_base_executable", None) or sys.executable
        uv_cmd = bin_dir / "uv.cmd"
        uv_cmd.write_text(
            f'@echo off\r\n"{python_exe}" "{py_script}" %*\r\n',
            encoding="utf-8",
        )
        return uv_cmd

    uv_script = bin_dir / "uv"
    uv_script.write_text(
        "#!/usr/bin/env bash\n"
        f'printf "%s\\n" "$*" >> "{log_file}"\n'
        f"exit {exit_code}\n",
        encoding="utf-8",
    )
    uv_script.chmod(uv_script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return uv_script


def _path_with_bin(bin_dir: Path) -> str:
    existing = os.environ.get("PATH", "")
    return f"{bin_dir}{os.pathsep}{existing}" if existing else str(bin_dir)


def _shim_command_runner(
    cmd: Sequence[str], env: Mapping[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    merged_env = dict(os.environ)
    if env is not None:
        merged_env.update(env)
    argv = list(cmd)
    resolved = shutil.which(argv[0], path=merged_env.get("PATH"))
    if resolved is not None:
        argv[0] = resolved
    return subprocess.run(
        argv,
        capture_output=True,
        text=True,
        check=False,
        env=merged_env,
        timeout=120,
    )


def _seed_db(db_path: Path) -> None:
    asyncio.run(run_migrations(db_path))
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO app_settings (id, setup_completed) VALUES (1, 1) "
            "ON CONFLICT(id) DO UPDATE SET setup_completed = 1"
        )
        conn.commit()
    finally:
        conn.close()


def test_doctor_json_and_human_ok_and_never_prints_secrets(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    _seed_db(data_dir / "state.db")

    secret_val = "super-secret-value-never-leak-12345"
    vault = EncryptedFileVault(data_dir / "secrets.enc", data_dir / "master.key")
    vault.set("MY_API_KEY", secret_val)

    env = {
        "MFM_DATA_DIR": str(data_dir),
        "MFM_VAULT_BACKEND": "encrypted_file",
        "MFM_DISABLE_UPDATE_CHECK": "1",
    }
    env_cfg = EnvConfig.from_env(env)
    report = run_doctor_checks(
        env_cfg,
        env=env,
        python_version=(3, 12, 4),
        command_runner=_ok_runner,
        port_probe=lambda h, p: (True, f"{h}:{p} available"),
    )
    assert report.exit_code == EXIT_OK
    assert report.overall_status == "ok"

    stdout_json = io.StringIO()
    code_json = run_doctor(
        Namespace(host="127.0.0.1", port=8765, json_output=True),
        env=env,
        stdout=stdout_json,
        stderr=io.StringIO(),
        command_runner=_ok_runner,
        port_probe=lambda h, p: (True, f"{h}:{p} available"),
    )
    assert code_json == EXIT_OK
    parsed = json.loads(stdout_json.getvalue())
    assert parsed["status"] == "ok"
    assert parsed["exit_code"] == 0
    assert secret_val not in stdout_json.getvalue()

    stdout_human = io.StringIO()
    code_human = run_doctor(
        Namespace(host="127.0.0.1", port=8765, json_output=False),
        env=env,
        stdout=stdout_human,
        stderr=io.StringIO(),
        command_runner=_ok_runner,
        port_probe=lambda h, p: (True, f"{h}:{p} available"),
        update_fetcher=lambda _u, _t: {
            "tag_name": "v99.0.0",
            "html_url": "https://example.invalid/releases/v99.0.0",
        },
    )
    assert code_human == EXIT_OK
    assert "[OK] python:" in stdout_human.getvalue()
    assert "MY_API_KEY" not in stdout_human.getvalue() or secret_val not in stdout_human.getvalue()
    assert secret_val not in stdout_human.getvalue()


def test_doctor_failure_and_warning_exit_codes(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    _seed_db(data_dir / "state.db")

    env = {
        "MFM_DATA_DIR": str(data_dir),
        "MFM_VAULT_BACKEND": "encrypted_file",
        "MFM_DISABLE_UPDATE_CHECK": "1",
    }
    env_cfg = EnvConfig.from_env(env)

    def _no_npx_runner(
        cmd: Sequence[str], _env: Mapping[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        if cmd[0] == "uv":
            return subprocess.CompletedProcess(list(cmd), 0, stdout="uv 0.5.0\n", stderr="")
        return subprocess.CompletedProcess(list(cmd), 127, stdout="", stderr="not found")

    warn_report = run_doctor_checks(
        env_cfg,
        env=env,
        python_version=(3, 12, 4),
        command_runner=_no_npx_runner,
        port_probe=lambda h, p: (True, f"{h}:{p} available"),
    )
    assert warn_report.overall_status == "warn"
    assert warn_report.exit_code == EXIT_OK

    fail_report = run_doctor_checks(
        env_cfg,
        env=env,
        python_version=(3, 11, 9),
        command_runner=_no_npx_runner,
        port_probe=lambda h, p: (False, f"{h}:{p} in use"),
    )
    assert fail_report.overall_status == "fail"
    assert fail_report.exit_code == EXIT_ERROR

    bad_env = {"MFM_DATA_DIR": str(data_dir), "MFM_VAULT_BACKEND": "invalid_backend"}
    cfg_code = run_doctor(
        Namespace(host=None, port=None, json_output=False),
        env=bad_env,
        stdout=io.StringIO(),
        stderr=io.StringIO(),
    )
    assert cfg_code == EXIT_CONFIG_ERROR


def test_upgrade_dry_run_touches_nothing(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    _seed_db(data_dir / "state.db")

    bin_dir = tmp_path / "bin"
    uv_log = tmp_path / "uv.log"
    _make_fake_uv(bin_dir, uv_log)

    env = {
        "MFM_DATA_DIR": str(data_dir),
        "PATH": _path_with_bin(bin_dir),
    }
    out = io.StringIO()
    code = run_upgrade(
        Namespace(version="0.2.0", wheel=None, dry_run=True, rollback=False, restart_service=False),
        env=env,
        stdout=out,
        stderr=io.StringIO(),
    )
    assert code == EXIT_OK
    assert "[dry-run]" in out.getvalue()
    assert not (data_dir / "backups").exists()
    assert not uv_log.exists()


def test_upgrade_backup_checksum_and_rollback_roundtrip_with_fake_uv(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    db_path = data_dir / "state.db"
    _seed_db(db_path)

    bin_dir = tmp_path / "bin"
    uv_log = tmp_path / "uv.log"
    _make_fake_uv(bin_dir, uv_log)

    env = {
        "MFM_DATA_DIR": str(data_dir),
        "PATH": _path_with_bin(bin_dir),
    }
    runner = _shim_command_runner if sys.platform == "win32" else None

    out = io.StringIO()
    err = io.StringIO()
    up_code = run_upgrade(
        Namespace(
            version="0.2.0",
            wheel=None,
            dry_run=False,
            rollback=False,
            restart_service=False,
        ),
        env=env,
        stdout=out,
        stderr=err,
        command_runner=runner,
    )
    assert up_code == EXIT_OK, err.getvalue()

    backups = list((data_dir / "backups").glob(f"state.db.pre-{__version__}-*.bak"))
    assert len(backups) == 1
    checksum_file = backups[0].parent / f"{backups[0].name}.sha256"
    assert checksum_file.is_file()
    assert "tool install --python 3.12 --force mcp-for-mcp==0.2.0" in uv_log.read_text(
        encoding="utf-8"
    )

    # Mutate live DB after upgrade, then rollback and verify original state returns
    conn = sqlite3.connect(db_path)
    try:
        conn.execute("UPDATE app_settings SET setup_completed = 0 WHERE id = 1")
        conn.commit()
    finally:
        conn.close()

    rb_out = io.StringIO()
    rb_err = io.StringIO()
    rb_code = run_rollback(
        Namespace(
            backup=None,
            wheel=None,
            skip_reinstall=False,
            restart_service=False,
            dry_run=False,
        ),
        env=env,
        stdout=rb_out,
        stderr=rb_err,
        command_runner=runner,
    )
    assert rb_code == EXIT_OK, rb_err.getvalue()

    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("SELECT setup_completed FROM app_settings WHERE id = 1").fetchone()
        assert row is not None and row[0] == 1
    finally:
        conn.close()

    log_lines = uv_log.read_text(encoding="utf-8").splitlines()
    assert any(f"mcp-for-mcp=={__version__}" in line for line in log_lines)


def test_rollback_aborts_on_malformed_or_mismatched_checksum(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    db_path = data_dir / "state.db"
    _seed_db(db_path)

    backups_dir = data_dir / "backups"
    backups_dir.mkdir()
    bak = backups_dir / "state.db.pre-1.0.0-20261216T000000Z.bak"
    bak.write_bytes(b"not-a-valid-backup")
    sha = backups_dir / f"{bak.name}.sha256"
    sha.write_text("malformed-checksum-value\n", encoding="utf-8")

    env = {"MFM_DATA_DIR": str(data_dir)}
    err = io.StringIO()
    code = run_rollback(
        Namespace(
            backup=str(bak),
            wheel=None,
            skip_reinstall=True,
            restart_service=False,
            dry_run=False,
        ),
        env=env,
        stdout=io.StringIO(),
        stderr=err,
    )
    assert code == EXIT_ERROR
    assert "Malformed SHA-256" in err.getvalue()

    # Live DB must remain intact
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("PRAGMA integrity_check").fetchone()
        assert row is not None and row[0] == "ok"
    finally:
        conn.close()


def test_update_check_ttl_opt_out_and_network_failure_silent(tmp_path: Path) -> None:
    cache_path = tmp_path / "update_check.json"
    now = [1000.0]
    calls = 0

    def _fetcher(_url: str, _timeout: float) -> dict[str, str]:
        nonlocal calls
        calls += 1
        return {
            "tag_name": "v99.1.0",
            "html_url": "https://github.com/samosa-ai-com/mcp-for-mcp/releases/tag/v99.1.0",
        }

    # First call fetches
    notice1 = check_for_update(
        current_version="1.0.0",
        cache_path=cache_path,
        clock=lambda: now[0],
        fetcher=_fetcher,
        env={},
    )
    assert notice1 is not None
    assert notice1.latest_version == "99.1.0"
    assert notice1.cached is False
    assert calls == 1

    # Within 24h TTL uses cache
    now[0] += 3600.0
    notice2 = check_for_update(
        current_version="1.0.0",
        cache_path=cache_path,
        clock=lambda: now[0],
        fetcher=_fetcher,
        env={},
    )
    assert notice2 is not None
    assert notice2.cached is True
    assert calls == 1

    # After 24h TTL refreshes
    now[0] += 86400.0
    notice3 = check_for_update(
        current_version="1.0.0",
        cache_path=cache_path,
        clock=lambda: now[0],
        fetcher=_fetcher,
        env={},
    )
    assert notice3 is not None
    assert notice3.cached is False
    assert calls == 2

    # Opt-out disables completely
    notice_disabled = check_for_update(
        current_version="1.0.0",
        cache_path=cache_path,
        clock=lambda: now[0] + 100000.0,
        fetcher=_fetcher,
        env={"MFM_DISABLE_UPDATE_CHECK": "1"},
    )
    assert notice_disabled is None
    assert calls == 2

    # Network failure is silent
    def _failing_fetcher(_url: str, _timeout: float) -> dict[str, str]:
        raise OSError("network unreachable")

    notice_fail = check_for_update(
        current_version="1.0.0",
        cache_path=tmp_path / "other_cache.json",
        clock=lambda: now[0],
        fetcher=_failing_fetcher,
        env={},
    )
    assert notice_fail is None


def test_cli_main_registers_doctor_upgrade_rollback() -> None:
    try:
        main(["doctor", "--help"])
    except SystemExit as exc:
        assert exc.code == 0

    try:
        main(["upgrade", "--help"])
    except SystemExit as exc:
        assert exc.code == 0

    try:
        main(["rollback", "--help"])
    except SystemExit as exc:
        assert exc.code == 0
