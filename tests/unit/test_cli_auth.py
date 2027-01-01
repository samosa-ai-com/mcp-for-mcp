"""Unit tests for `mcp-for-mcp auth set-password`."""

from __future__ import annotations

import asyncio
import io
from argparse import Namespace
from pathlib import Path

import pytest

from mcp_for_mcp.auth.admin import AdminAuthService
from mcp_for_mcp.cli.auth import MAX_PASSWORD_LENGTH, run_auth_set_password
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.main import _build_parser
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AdminAuthRepository,
    AdminSessionRepository,
    AdminSessionType,
)


def _parse_auth_args(argv: list[str]) -> Namespace:
    return _build_parser().parse_args(["auth", "set-password", *argv])


class _FakeTtyStringIO(io.StringIO):
    def isatty(self) -> bool:
        return True


def test_auth_set_password_parser_has_no_argv_password_flag(
    capsys: pytest.CaptureFixture[str],
) -> None:
    parser = _build_parser()
    with pytest.raises(SystemExit) as exc_info:
        parser.parse_args(["auth", "set-password", "--password", "secret123"])
    assert exc_info.value.code == 2
    captured = capsys.readouterr()
    assert "unrecognized arguments" in captured.err
    assert "--password" in captured.err


def test_auth_set_password_stdin_fresh_validation_and_rotation(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}

    # Reject short, blank, >256 chars, and flag combinations (exit 2) without echoing.
    for bad in ["short\n", "       \n", "        \n", "", ("x" * (MAX_PASSWORD_LENGTH + 1)) + "\n"]:
        out, err = io.StringIO(), io.StringIO()
        rc = run_auth_set_password(
            _parse_auth_args(["--password-stdin"]),
            env=env,
            stdin=io.StringIO(bad),
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_CONFIG_ERROR
        assert "short" not in out.getvalue()
        assert "short" not in err.getvalue()

    # --current-password-stdin without --password-stdin exits 2.
    out, err = io.StringIO(), io.StringIO()
    assert (
        run_auth_set_password(
            _parse_auth_args(["--current-password-stdin"]),
            env=env,
            stdin=io.StringIO("old\nnew-pass-1\n"),
            stdout=out,
            stderr=err,
        )
        == EXIT_CONFIG_ERROR
    )
    assert "--password-stdin" in err.getvalue()

    # --force combined with --current-password-stdin exits 2.
    out, err = io.StringIO(), io.StringIO()
    assert (
        run_auth_set_password(
            _parse_auth_args(["--password-stdin", "--current-password-stdin", "--force"]),
            env=env,
            stdin=io.StringIO("old\nnew-pass-1\n"),
            stdout=out,
            stderr=err,
        )
        == EXIT_CONFIG_ERROR
    )
    assert "cannot combine --force" in err.getvalue()

    # --password-stdin refuses a TTY stdin to avoid echoing secrets.
    out, err = io.StringIO(), io.StringIO()
    assert (
        run_auth_set_password(
            _parse_auth_args(["--password-stdin"]),
            env=env,
            stdin=_FakeTtyStringIO("secret-pass-1\n"),
            stdout=out,
            stderr=err,
        )
        == EXIT_CONFIG_ERROR
    )
    assert "interactive terminal" in err.getvalue()

    # Set initial password via stdin; never echoed.
    first_pw = "initial-strong-pass-1!"
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin"]),
        env=env,
        stdin=io.StringIO(f"{first_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    assert first_pw not in out.getvalue()
    assert first_pw not in err.getvalue()

    # Seed an active browser cookie session to confirm revocation and --keep-sessions.
    async def _seed_session() -> str:
        await run_migrations(data_dir / "state.db")
        conn = await open_connection(data_dir / "state.db")
        try:
            svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))
            assert await svc.verify_password(first_pw) is True
            issued = await svc.issue_session_cookie(label="browser-test")
            return issued.session.id
        finally:
            await conn.close()

    session_id = asyncio.run(_seed_session())

    # --keep-sessions preserves existing browser session.
    kept_pw = "kept-session-pass-1!"
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin", "--current-password-stdin", "--keep-sessions"]),
        env=env,
        stdin=io.StringIO(f"{first_pw}\n{kept_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    assert "revoked" not in out.getvalue()

    async def _has_session(sid: str) -> bool:
        conn = await open_connection(data_dir / "state.db")
        try:
            svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))
            active = await svc.list_active_sessions(session_type=AdminSessionType.COOKIE)
            return any(s.id == sid for s in active)
        finally:
            await conn.close()

    assert asyncio.run(_has_session(session_id)) is True

    # Re-running without current password or --force fails (exit 2 on non-TTY).
    second_pw = "rotated-strong-pass-2!"
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin"]),
        env=env,
        stdin=io.StringIO(f"{second_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_CONFIG_ERROR

    # Wrong current password fails with exit 1.
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin", "--current-password-stdin"]),
        env=env,
        stdin=io.StringIO(f"wrong-current-pass\n{second_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_ERROR
    assert second_pw not in out.getvalue()
    assert "wrong-current-pass" not in err.getvalue()

    # Valid current + new password rotates and revokes active cookie sessions.
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin", "--current-password-stdin"]),
        env=env,
        stdin=io.StringIO(f"{kept_pw}\n{second_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    assert kept_pw not in out.getvalue()
    assert second_pw not in out.getvalue()
    assert "revoked 1 active browser session" in out.getvalue()
    assert asyncio.run(_has_session(session_id)) is False

    # --force overwrites without current password.
    third_pw = "forced-recovery-pass-3!"
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin", "--force"]),
        env=env,
        stdin=io.StringIO(f"{third_pw}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    assert third_pw not in out.getvalue()


def test_auth_set_password_interactive_getpass_rotation_and_cancel(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}

    # Confirmation mismatch fails (exit 2).
    responses = iter(["alpha-beta-1", "alpha-beta-2"])
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args([]),
        env=env,
        stdin=io.StringIO(""),
        stdout=out,
        stderr=err,
        getpass_fn=lambda _prompt: next(responses),
    )
    assert rc == EXIT_CONFIG_ERROR
    assert "do not match" in err.getvalue()

    # Matching confirmation succeeds (exit 0).
    pw = "interactive-pass-99!"
    responses = iter([pw, pw])
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args([]),
        env=env,
        stdin=io.StringIO(""),
        stdout=out,
        stderr=err,
        getpass_fn=lambda _prompt: next(responses),
    )
    assert rc == EXIT_OK
    assert pw not in out.getvalue()

    # Interactive rotation rejects wrong current password (exit 1) and accepts right one (exit 0).
    pw2 = "interactive-rotated-22!"
    bad_rot = iter(["wrong-current", pw2, pw2])
    out, err = io.StringIO(), io.StringIO()
    assert (
        run_auth_set_password(
            _parse_auth_args([]),
            env=env,
            stdin=io.StringIO(""),
            stdout=out,
            stderr=err,
            getpass_fn=lambda _prompt: next(bad_rot),
        )
        == EXIT_ERROR
    )
    good_rot = iter([pw, pw2, pw2])
    out, err = io.StringIO(), io.StringIO()
    assert (
        run_auth_set_password(
            _parse_auth_args([]),
            env=env,
            stdin=io.StringIO(""),
            stdout=out,
            stderr=err,
            getpass_fn=lambda _prompt: next(good_rot),
        )
        == EXIT_OK
    )

    # EOFError and KeyboardInterrupt cancel cleanly with exit 2.
    for exc in (EOFError(), KeyboardInterrupt()):
        def _raise(_prompt: str, _exc: BaseException = exc) -> str:
            raise _exc

        out, err = io.StringIO(), io.StringIO()
        assert (
            run_auth_set_password(
                _parse_auth_args([]),
                env=env,
                stdin=io.StringIO(""),
                stdout=out,
                stderr=err,
                getpass_fn=_raise,
            )
            == EXIT_CONFIG_ERROR
        )
        assert "cancelled" in err.getvalue()


def test_auth_set_password_corrupt_db_returns_exit_1_without_traceback(
    tmp_path: Path,
) -> None:
    data_dir = tmp_path / "corrupt-data"
    data_dir.mkdir(parents=True)
    db_file = data_dir / "state.db"
    db_file.write_bytes(b"not a valid sqlite database")
    secret = "never-leak-this-pass!"
    out, err = io.StringIO(), io.StringIO()
    rc = run_auth_set_password(
        _parse_auth_args(["--password-stdin"]),
        env={"MFM_DATA_DIR": str(data_dir)},
        stdin=io.StringIO(f"{secret}\n"),
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_ERROR
    assert "failed to update password" in err.getvalue()
    assert "Traceback" not in err.getvalue()
    assert secret not in err.getvalue()
    assert secret not in out.getvalue()
