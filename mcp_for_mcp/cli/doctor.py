"""Diagnostic CLI command ``mcp-for-mcp doctor``.

Exit codes:
    0: All required checks passed (optional warnings may still be present).
    1: One or more required checks failed.
    2: Invalid configuration or CLI arguments.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, TextIO

from mcp_for_mcp import __version__
from mcp_for_mcp.app import DEFAULT_BIND_HOST, DEFAULT_BIND_PORT
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.service import fetch_gateway_version
from mcp_for_mcp.cli.update_check import Fetcher, UpdateNotice, check_for_update
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.migrator import discover_migrations
from mcp_for_mcp.vault.redactor import global_redactor
from mcp_for_mcp.vault.resolver import create_vault

CheckStatus = Literal["ok", "warn", "fail"]

CommandRunner = Callable[
    [Sequence[str], Mapping[str, str] | None], subprocess.CompletedProcess[str]
]
PortProbe = Callable[[str, int], tuple[bool, str]]


@dataclass(frozen=True, slots=True)
class DoctorCheck:
    """Result of a single diagnostic check."""

    name: str
    status: CheckStatus
    message: str
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "status": self.status,
            "message": self.message,
            "details": dict(self.details),
        }


@dataclass(frozen=True, slots=True)
class DoctorReport:
    """Aggregated diagnostic report for ``mcp-for-mcp doctor``."""

    version: str
    checks: tuple[DoctorCheck, ...]
    update_notice: UpdateNotice | None = None

    @property
    def has_failures(self) -> bool:
        return any(check.status == "fail" for check in self.checks)

    @property
    def has_warnings(self) -> bool:
        return any(check.status == "warn" for check in self.checks)

    @property
    def overall_status(self) -> CheckStatus:
        if self.has_failures:
            return "fail"
        if self.has_warnings:
            return "warn"
        return "ok"

    @property
    def exit_code(self) -> int:
        return EXIT_ERROR if self.has_failures else EXIT_OK

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "version": self.version,
            "status": self.overall_status,
            "exit_code": self.exit_code,
            "checks": [c.to_dict() for c in self.checks],
            "update_notice": (
                {
                    "current_version": self.update_notice.current_version,
                    "latest_version": self.update_notice.latest_version,
                    "release_url": self.update_notice.release_url,
                    "cached": self.update_notice.cached,
                }
                if self.update_notice is not None
                else None
            ),
        }
        return payload


def _default_command_runner(
    cmd: Sequence[str], env: Mapping[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    merged_env = dict(os.environ) if env is None else dict(env)
    return subprocess.run(
        list(cmd),
        capture_output=True,
        text=True,
        check=False,
        env=merged_env,
        timeout=10,
    )


def _default_port_probe(host: str, port: int) -> tuple[bool, str]:
    family = socket.AF_INET6 if ":" in host and host != "0.0.0.0" else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
        return True, f"{host}:{port} is available to bind"
    except OSError as exc:
        return False, f"Cannot bind {host}:{port}: {exc}"


def _check_python_version(
    python_version: tuple[int, int, int] | None = None,
) -> DoctorCheck:
    ver = sys.version_info[:3] if python_version is None else python_version
    ver_str = f"{ver[0]}.{ver[1]}.{ver[2]}"
    if ver >= (3, 12, 0):
        return DoctorCheck(
            name="python",
            status="ok",
            message=f"Python {ver_str} (>= 3.12 required)",
            details={"version": ver_str},
        )
    return DoctorCheck(
        name="python",
        status="fail",
        message=f"Python {ver_str} is below required >= 3.12",
        details={"version": ver_str},
    )


def _check_uv(
    runner: CommandRunner,
    env: Mapping[str, str] | None,
) -> DoctorCheck:
    path_env = None if env is None else env.get("PATH")
    uv_bin = shutil.which("uv", path=path_env) if env is not None else shutil.which("uv")
    if uv_bin is None and env is None:
        return DoctorCheck(
            name="uv",
            status="fail",
            message="uv not found on PATH",
            details={"present": False},
        )
    try:
        proc = runner(["uv", "--version"], env)
    except FileNotFoundError:
        return DoctorCheck(
            name="uv",
            status="fail",
            message="uv not found on PATH",
            details={"present": False},
        )
    except Exception as exc:
        return DoctorCheck(
            name="uv",
            status="fail",
            message=f"Failed executing uv --version: {type(exc).__name__}",
            details={"present": False},
        )

    if proc.returncode != 0:
        return DoctorCheck(
            name="uv",
            status="fail",
            message=f"uv --version exited {proc.returncode}",
            details={"present": True, "returncode": proc.returncode},
        )

    out_text = (proc.stdout or proc.stderr).strip()
    ver_line = out_text.splitlines()[0] if out_text else "uv"
    return DoctorCheck(
        name="uv",
        status="ok",
        message=f"{ver_line}",
        details={"present": True, "version": ver_line},
    )


def _check_npx_node(
    runner: CommandRunner,
    env: Mapping[str, str] | None,
) -> DoctorCheck:
    found: dict[str, str] = {}
    missing: list[str] = []
    for tool in ("node", "npx"):
        try:
            proc = runner([tool, "--version"], env)
            if proc.returncode == 0:
                out = (proc.stdout or proc.stderr).strip()
                found[tool] = out.splitlines()[0] if out else "ok"
            else:
                missing.append(tool)
        except Exception:
            missing.append(tool)

    if not missing:
        return DoctorCheck(
            name="node_npx",
            status="ok",
            message=f"node {found.get('node', '')}, npx {found.get('npx', '')}".strip(),
            details=found,
        )
    return DoctorCheck(
        name="node_npx",
        status="warn",
        message=(
            f"Optional runtime missing ({', '.join(missing)}); "
            "needed only for npm/npx-based stdio MCP upstreams"
        ),
        details={"found": found, "missing": missing},
    )


def _check_vault(env_cfg: EnvConfig) -> DoctorCheck:
    try:
        vault = create_vault(env_cfg)
        health_map = vault.health()
        store_health = health_map["secret_store"]
        env_health = health_map["env_loader"]
        try:
            secret_names = sorted(vault.store.list_names())
        except Exception:
            secret_names = []

        details: dict[str, Any] = {
            "secret_store": {
                "backend": store_health.backend.value,
                "available": store_health.available,
                "detail": global_redactor.scrub_str(store_health.detail),
                "secret_count": len(secret_names),
                "secret_names": secret_names,
            },
            "env_loader": {
                "backend": env_health.backend.value,
                "available": env_health.available,
                "detail": global_redactor.scrub_str(env_health.detail),
            },
        }
        if not store_health.available:
            return DoctorCheck(
                name="vault",
                status="fail",
                message=(
                    f"Vault backend {store_health.backend.value} unavailable: "
                    f"{global_redactor.scrub_str(store_health.detail)}"
                ),
                details=details,
            )
        return DoctorCheck(
            name="vault",
            status="ok",
            message=(
                f"Vault ready ({store_health.backend.value}, "
                f"{len(secret_names)} stored secret name(s))"
            ),
            details=details,
        )
    except Exception as exc:
        safe_msg = global_redactor.scrub_str(str(exc))
        return DoctorCheck(
            name="vault",
            status="fail",
            message=f"Vault check failed: {type(exc).__name__}: {safe_msg}",
            details={},
        )


def _check_database(db_path: Path) -> DoctorCheck:
    if not db_path.exists():
        return DoctorCheck(
            name="database",
            status="warn",
            message=f"Database not initialized yet at {db_path} (created on first serve)",
            details={"db_path": str(db_path), "exists": False},
        )

    try:
        discovered = discover_migrations()
    except Exception as exc:
        return DoctorCheck(
            name="database",
            status="fail",
            message=f"Failed loading migrations: {exc}",
            details={"db_path": str(db_path), "exists": True},
        )

    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        row = conn.execute("PRAGMA integrity_check").fetchone()
        integrity = str(row[0]) if row else "unknown"
        if integrity.lower() != "ok":
            return DoctorCheck(
                name="database",
                status="fail",
                message=f"SQLite integrity_check failed: {integrity}",
                details={"db_path": str(db_path), "integrity": integrity},
            )

        has_table = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
        ).fetchone()
        if has_table is None:
            return DoctorCheck(
                name="database",
                status="fail",
                message="Database missing schema_migrations table (migrations not applied)",
                details={
                    "db_path": str(db_path),
                    "integrity": "ok",
                    "pending_migrations": len(discovered),
                },
            )

        applied_rows = conn.execute(
            "SELECT version, checksum FROM schema_migrations ORDER BY version ASC"
        ).fetchall()
        applied = {int(v): str(c) for v, c in applied_rows}
        by_version = {m.version: m for m in discovered}

        for ver, checksum in applied.items():
            mig = by_version.get(ver)
            if mig is None:
                return DoctorCheck(
                    name="database",
                    status="fail",
                    message=f"Applied migration v{ver} is missing from package migrations",
                    details={"db_path": str(db_path), "integrity": "ok"},
                )
            if mig.checksum != checksum:
                return DoctorCheck(
                    name="database",
                    status="fail",
                    message=f"Migration checksum mismatch for v{ver}",
                    details={"db_path": str(db_path), "integrity": "ok"},
                )

        pending = [m.version for m in discovered if m.version not in applied]
        if pending:
            return DoctorCheck(
                name="database",
                status="fail",
                message=f"Pending database migrations: {pending}",
                details={
                    "db_path": str(db_path),
                    "integrity": "ok",
                    "applied_versions": sorted(applied),
                    "pending_versions": pending,
                },
            )

        return DoctorCheck(
            name="database",
            status="ok",
            message=f"SQLite integrity ok; {len(applied)} migration(s) current",
            details={
                "db_path": str(db_path),
                "integrity": "ok",
                "applied_versions": sorted(applied),
                "pending_versions": [],
            },
        )
    except sqlite3.DatabaseError as exc:
        return DoctorCheck(
            name="database",
            status="fail",
            message=f"SQLite error: {exc}",
            details={"db_path": str(db_path), "exists": True},
        )
    finally:
        if conn is not None:
            conn.close()


def _check_port_bind(host: str, port: int, probe: PortProbe) -> DoctorCheck:
    ok, msg = probe(host, port)
    if not ok:
        # A running gateway holds its own port; that is healthy, not a conflict.
        url_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
        url_host = f"[{url_host}]" if ":" in url_host else url_host
        version = fetch_gateway_version(f"http://{url_host}:{port}")
        if version is not None:
            return DoctorCheck(
                name="port_bind",
                status="ok",
                message=f"Gateway v{version} is running on {host}:{port}",
                details={"host": host, "port": port, "bindable": False, "gateway": version},
            )
    return DoctorCheck(
        name="port_bind",
        status="ok" if ok else "fail",
        message=msg,
        details={"host": host, "port": port, "bindable": ok},
    )


def run_doctor_checks(
    env_cfg: EnvConfig,
    *,
    host: str | None = None,
    port: int | None = None,
    env: Mapping[str, str] | None = None,
    python_version: tuple[int, int, int] | None = None,
    command_runner: CommandRunner | None = None,
    port_probe: PortProbe | None = None,
    update_fetcher: Fetcher | None = None,
    update_cache_path: Path | None = None,
    clock: Callable[[], float] | None = None,
) -> DoctorReport:
    """Execute all diagnostic checks and return a structured ``DoctorReport``."""
    runner = _default_command_runner if command_runner is None else command_runner
    probe = _default_port_probe if port_probe is None else port_probe

    bind_host = host or env_cfg.host or DEFAULT_BIND_HOST
    bind_port = port if port is not None else (env_cfg.port or DEFAULT_BIND_PORT)

    checks = (
        _check_python_version(python_version),
        _check_uv(runner, env),
        _check_npx_node(runner, env),
        _check_vault(env_cfg),
        _check_database(env_cfg.db_path),
        _check_port_bind(bind_host, bind_port, probe),
    )

    notice = check_for_update(
        config=env_cfg,
        env=env,
        cache_path=update_cache_path,
        clock=clock,
        fetcher=update_fetcher,
    )

    return DoctorReport(
        version=__version__,
        checks=checks,
        update_notice=notice,
    )


def format_doctor_human(report: DoctorReport) -> str:
    """Render ``DoctorReport`` as human-readable diagnostic output."""
    lines = [f"mcp-for-mcp doctor (v{report.version})"]
    for check in report.checks:
        tag = {"ok": "OK", "warn": "WARN", "fail": "FAIL"}[check.status]
        lines.append(f"  [{tag}] {check.name}: {check.message}")
    if report.update_notice is not None:
        lines.append(f"  [NOTICE] {report.update_notice.format_notice()}")
    lines.append(f"Summary: {report.overall_status.upper()} (exit {report.exit_code})")
    return "\n".join(lines)


def run_doctor(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    command_runner: CommandRunner | None = None,
    port_probe: PortProbe | None = None,
    update_fetcher: Fetcher | None = None,
    clock: Callable[[], float] | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp doctor``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr

    try:
        env_cfg = EnvConfig.from_env(env)
    except ValueError as exc:
        print(f"mcp-for-mcp doctor: configuration error: {exc}", file=err)
        return EXIT_CONFIG_ERROR

    report = run_doctor_checks(
        env_cfg,
        host=getattr(args, "host", None),
        port=getattr(args, "port", None),
        env=env,
        command_runner=command_runner,
        port_probe=port_probe,
        update_fetcher=update_fetcher,
        clock=clock,
    )

    if getattr(args, "json_output", False):
        out.write(json.dumps(report.to_dict(), indent=2) + "\n")
    else:
        out.write(format_doctor_human(report) + "\n")
    out.flush()
    return report.exit_code


__all__ = [
    "CheckStatus",
    "CommandRunner",
    "DoctorCheck",
    "DoctorReport",
    "PortProbe",
    "format_doctor_human",
    "run_doctor",
    "run_doctor_checks",
]
