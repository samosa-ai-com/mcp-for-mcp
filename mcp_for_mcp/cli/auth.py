"""CLI command ``mcp-for-mcp auth set-password`` (and ``mfm auth set-password``).

Sets or rotates the gateway admin password locally without passing plaintext
passwords via command-line arguments.

Exit codes:
    0: Password updated.
    1: Authentication failure (wrong current password) or database error.
    2: Invalid arguments, validation error, or missing TTY.
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import sys
from collections.abc import Callable, Mapping
from typing import TextIO

from mcp_for_mcp.auth.admin import AdminAuthService
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.config import EnvConfig, ensure_data_dir
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AdminAuthRepository,
    AdminSessionRepository,
    AdminSessionType,
)

MIN_PASSWORD_LENGTH = 8


def _strip_line_ending(raw: str) -> str:
    if raw.endswith("\r\n"):
        return raw[:-2]
    if raw.endswith("\n") or raw.endswith("\r"):
        return raw[:-1]
    return raw


def _read_stdin_line(inp: TextIO) -> str | None:
    line = inp.readline()
    if line == "":
        return None
    return _strip_line_ending(line)


async def _apply_password(
    cfg: EnvConfig,
    *,
    force: bool,
    keep_sessions: bool,
    password_stdin: bool,
    current_password_stdin: bool,
    inp: TextIO,
    out: TextIO,
    err: TextIO,
    prompt_fn: Callable[[str], str],
    can_prompt: bool,
) -> int:
    ensure_data_dir(cfg.data_dir)
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    try:
        auth_service = AdminAuthService(
            AdminAuthRepository(conn),
            AdminSessionRepository(conn),
        )
        already_set = await auth_service.has_password()
        needs_current = already_set and not force

        current_password: str | None = None
        new_password: str | None = None

        if password_stdin and current_password_stdin:
            first_line = _read_stdin_line(inp)
            second_line = _read_stdin_line(inp)
            if first_line is None or second_line is None:
                err.write(
                    "mcp-for-mcp auth set-password: expected two lines on stdin "
                    "(current password, then new password).\n"
                )
                return EXIT_CONFIG_ERROR
            current_password = first_line
            new_password = second_line
        elif password_stdin:
            if current_password_stdin:
                # unreachable; handled above
                return EXIT_CONFIG_ERROR
            line = _read_stdin_line(inp)
            if line is None:
                err.write(
                    "mcp-for-mcp auth set-password: no password received on stdin.\n"
                )
                return EXIT_CONFIG_ERROR
            new_password = line
            if needs_current:
                if not can_prompt:
                    err.write(
                        "mcp-for-mcp auth set-password: an admin password is already set. "
                        "Pass --current-password-stdin (line 1: current, line 2: new) "
                        "or --force to overwrite.\n"
                    )
                    return EXIT_CONFIG_ERROR
                current_password = prompt_fn("Current admin password: ")
        elif current_password_stdin:
            err.write(
                "mcp-for-mcp auth set-password: --current-password-stdin requires "
                "--password-stdin.\n"
            )
            return EXIT_CONFIG_ERROR
        else:
            if not can_prompt:
                err.write(
                    "mcp-for-mcp auth set-password: interactive prompt requires a TTY. "
                    "Use --password-stdin to provide the password over stdin.\n"
                )
                return EXIT_CONFIG_ERROR
            if needs_current:
                current_password = prompt_fn("Current admin password: ")
            first = prompt_fn(
                f"New admin password (min {MIN_PASSWORD_LENGTH} characters): "
            )
            confirm = prompt_fn("Confirm new admin password: ")
            if first != confirm:
                err.write("mcp-for-mcp auth set-password: passwords do not match.\n")
                return EXIT_CONFIG_ERROR
            new_password = first

        if not new_password or not new_password.strip() or len(new_password) < MIN_PASSWORD_LENGTH:
            err.write(
                "mcp-for-mcp auth set-password: new password must be at least "
                f"{MIN_PASSWORD_LENGTH} non-whitespace characters.\n"
            )
            return EXIT_CONFIG_ERROR

        if needs_current and (
            not current_password or not await auth_service.verify_password(current_password)
        ):
            err.write(
                "mcp-for-mcp auth set-password: current admin password is incorrect.\n"
            )
            return EXIT_ERROR

        await auth_service.set_password(new_password)

        revoked_count = 0
        if not keep_sessions:
            active_cookies = await auth_service.list_active_sessions(
                session_type=AdminSessionType.COOKIE
            )
            for sess in active_cookies:
                if await auth_service.revoke_session(sess.id):
                    revoked_count += 1

        msg = "Admin password updated" if already_set else "Admin password set"
        if revoked_count > 0:
            suffix = "session" if revoked_count == 1 else "sessions"
            msg += f" (revoked {revoked_count} active browser {suffix})"
        out.write(f"{msg}.\n")
        out.flush()
        return EXIT_OK
    finally:
        await conn.close()


def run_auth_set_password(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    getpass_fn: Callable[[str], str] | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp auth set-password``."""
    inp = sys.stdin if stdin is None else stdin
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr

    try:
        cfg = EnvConfig.from_env(env)
    except ValueError as exc:
        err.write(f"mcp-for-mcp auth set-password: configuration error: {exc}\n")
        return EXIT_CONFIG_ERROR

    prompt_fn = getpass.getpass if getpass_fn is None else getpass_fn
    can_prompt = getpass_fn is not None or bool(getattr(inp, "isatty", lambda: False)())

    try:
        return asyncio.run(
            _apply_password(
                cfg,
                force=bool(getattr(args, "force", False)),
                keep_sessions=bool(getattr(args, "keep_sessions", False)),
                password_stdin=bool(getattr(args, "password_stdin", False)),
                current_password_stdin=bool(getattr(args, "current_password_stdin", False)),
                inp=inp,
                out=out,
                err=err,
                prompt_fn=prompt_fn,
                can_prompt=can_prompt,
            )
        )
    except (EOFError, KeyboardInterrupt):
        err.write("mcp-for-mcp auth set-password: cancelled.\n")
        return EXIT_CONFIG_ERROR


__all__ = ["MIN_PASSWORD_LENGTH", "run_auth_set_password"]
