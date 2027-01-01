"""CLI command ``mcp-for-mcp uninstall``: undo what ``setup`` did on this machine.

Puts the original server entries back into local apps, disconnects those apps from the gateway,
and removes the background service. The gateway's data is kept unless ``--purge`` is given.

Apps are changed first. If one of them cannot be changed, the gateway keeps running, so nothing
is left pointing at a gateway that is gone.

Exit codes:
    0: Done, or nothing changed because the user declined or used ``--dry-run``.
    1: Something could not be removed or restored.
    2: Invalid configuration, or confirmation needed without a terminal.
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TextIO

from mcp_for_mcp.cli.client_servers import (
    load_moved_entries,
    local_gateway_entries,
    moved_entries_path,
)
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.console import Prompt, confirm, join_names, plural, write_line
from mcp_for_mcp.cli.onboard import DEFAULT_SERVER_NAME
from mcp_for_mcp.cli.onboard_clients import (
    ClientRoots,
    ConfigMergeError,
    DetectedClient,
    detect_clients,
    edit_server_entries,
    read_server_entries,
)
from mcp_for_mcp.cli.service import (
    CommandRunner,
    LocalGateway,
    ServiceError,
    fetch_gateway_version,
    get_service_status,
    resolve_local_gateway,
    uninstall_service,
)
from mcp_for_mcp.cli.update_check import UPDATE_CACHE_FILENAME
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.vault.base import VaultError
from mcp_for_mcp.vault.keychain import KeychainVault

_STOP_WAIT_S = 15.0


class UninstallError(RuntimeError):
    """Uninstall cannot continue; the message says what to do next."""


@dataclass(slots=True)
class AppPlan:
    """What changes in one app's config file."""

    client: DetectedClient
    gateway_entries: dict[str, Any] = field(default_factory=dict)
    restore: dict[Path, list[str]] = field(default_factory=dict)

    @property
    def restore_keys(self) -> list[str]:
        return [key for keys in self.restore.values() for key in keys]


@dataclass(slots=True)
class Plan:
    apps: list[AppPlan] = field(default_factory=list)
    unreadable: list[tuple[DetectedClient, str]] = field(default_factory=list)
    # Moved entries whose backup is gone, as "name (App)".
    lost: list[str] = field(default_factory=list)


def _data_files(cfg: EnvConfig) -> list[Path]:
    """The files the gateway itself writes. Nothing else is deleted, not even in its folders.

    The data folder can be any folder the user chose, so files are matched by name. ``.env`` is
    written by the user and stays.
    """
    data = cfg.data_dir
    candidates = [
        *sorted(data.glob("state.db*")),
        cfg.secrets_enc_path,
        data / "master.key",
        data / UPDATE_CACHE_FILENAME,
        moved_entries_path(data),
        *sorted(cfg.backups_dir.glob("state.db*")),
        *sorted(cfg.backups_dir.glob("backup-*.db")),
        *sorted((data / "logs").glob("mcp-for-mcp.*.log")),
    ]
    return [path for path in candidates if path.is_file() or path.is_symlink()]


def _keychain_secret_names(cfg: EnvConfig) -> list[str]:
    if not cfg.db_path.is_file():
        return []
    try:
        conn = sqlite3.connect(f"{cfg.db_path.absolute().as_uri()}?mode=ro", uri=True)
        try:
            rows = conn.execute(
                "SELECT name FROM secret_metadata WHERE backend = 'keychain'"
            ).fetchall()
        finally:
            conn.close()
    except sqlite3.Error:
        return []
    return [str(row[0]) for row in rows]


def build_plan(cfg: EnvConfig, roots: ClientRoots, gateway: LocalGateway) -> Plan:
    plan = Plan()
    moved = load_moved_entries(cfg.data_dir)
    by_path = {c.config_path: c for c in detect_clients(roots) if c.detected}
    for item in moved:
        by_path.setdefault(item.client.config_path, item.client)

    for path, client in by_path.items():
        app = AppPlan(client)
        try:
            app.gateway_entries = local_gateway_entries(
                client, DEFAULT_SERVER_NAME, own_host=gateway.host, port=gateway.port
            )
            present = set(read_server_entries(client))
        except ConfigMergeError as exc:
            plan.unreadable.append((client, str(exc)))
            continue
        # Newest first: when a name was moved twice, the latest version is the one to restore.
        for item in reversed(moved):
            if item.client.config_path != path:
                continue
            try:
                available = set(read_server_entries(client, item.backup_path))
            except ConfigMergeError:
                available = set()
            for key in item.keys:
                if key in present:
                    continue
                if key in available:
                    app.restore.setdefault(item.backup_path, []).append(key)
                    present.add(key)
                else:
                    plan.lost.append(f"{key} ({client.spec.display_name})")
        if app.gateway_entries or app.restore:
            plan.apps.append(app)
    return plan


def _describe(
    out: TextIO,
    plan: Plan,
    cfg: EnvConfig,
    *,
    service_installed: bool,
    purge: list[Path],
    keychain_names: list[str],
) -> None:
    write_line(out, "Uninstall will:")
    for app in plan.apps:
        name = app.client.spec.display_name
        steps = []
        if app.gateway_entries:
            steps.append(f"disconnect {name}")
        if app.restore:
            verb = "put back" if steps else f"put back in {name}:"
            steps.append(f"{verb} {join_names(app.restore_keys)}")
        write_line(out, f"  - {' and '.join(steps)}")
    if service_installed:
        write_line(out, "  - stop the gateway and remove its background service")
    if purge or keychain_names:
        write_line(
            out,
            f"  - permanently delete the gateway's servers, permissions, keys and history in "
            f"{cfg.data_dir}:",
        )
        for path in purge:
            write_line(out, f"      {path.relative_to(cfg.data_dir)}")
        if keychain_names:
            count = plural(len(keychain_names), "key")
            write_line(out, f"      and {count} in your desktop keychain")
    if plan.lost:
        write_line(
            out,
            f"These cannot be put back, because their backup is gone: {join_names(plan.lost)}. "
            "Their settings are only in the gateway now.",
        )


def _change_apps(out: TextIO, plan: Plan) -> bool:
    ok = True
    for client, reason in plan.unreadable:
        write_line(out, f"✗ {client.spec.display_name}: its config cannot be read: {reason}")
        ok = False
    for app in plan.apps:
        name = app.client.spec.display_name
        try:
            result = edit_server_entries(
                app.client, remove=app.gateway_entries, restore=app.restore
            )
        except (ConfigMergeError, OSError) as exc:
            write_line(out, f"✗ {name} was not changed: {exc}")
            ok = False
            continue
        done = [f"put back {join_names(app.restore_keys)}"] if app.restore else []
        if app.gateway_entries:
            done.insert(0, "disconnected")
        backup = f" Backup: {result.backup_path}" if result.backup_path else ""
        write_line(out, f"✓ {name}: {' and '.join(done)}.{backup}")
    return ok


def _purge(out: TextIO, cfg: EnvConfig, keychain_names: list[str]) -> None:
    # Keychain names are stored in state.db, so the keychain has to go first.
    if keychain_names:
        keychain = KeychainVault()
        for name in keychain_names:
            keychain.delete(name)
    for path in _data_files(cfg):
        path.unlink()
    for folder in (cfg.backups_dir, cfg.data_dir / "logs", cfg.data_dir):
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
    write_line(out, f"✓ Deleted the gateway's data in {cfg.data_dir}")
    if cfg.data_dir.is_dir():
        names = join_names(sorted(path.name for path in cfg.data_dir.iterdir()))
        write_line(out, f"  Left there, because the gateway did not create it: {names}")


def _wait_until_stopped(base_url: str) -> bool:
    deadline = time.monotonic() + _STOP_WAIT_S
    while fetch_gateway_version(base_url, timeout_s=1.0) is not None:
        if time.monotonic() > deadline:
            return False
        time.sleep(0.2)
    return True


def run_uninstall(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    roots: ClientRoots | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    prompt: Prompt | None = None,
    runner: CommandRunner | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp uninstall``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    environ = os.environ if env is None else env
    asks = not (args.yes or args.dry_run)
    try:
        cfg = EnvConfig.from_env(env)
        active_roots = ClientRoots.from_env(env) if roots is None else roots
        gateway = resolve_local_gateway(cfg, args.port)
        plan = build_plan(cfg, active_roots, gateway)
    except ValueError as exc:
        err.write(f"mcp-for-mcp uninstall: {exc}\n")
        return EXIT_CONFIG_ERROR
    if asks and prompt is None:
        if not sys.stdin.isatty():
            err.write(
                "mcp-for-mcp uninstall: there is no terminal to ask for confirmation. "
                "Preview with --dry-run, or accept with --yes.\n"
            )
            return EXIT_CONFIG_ERROR
        prompt = input

    try:
        return _uninstall(
            args,
            cfg=cfg,
            env=environ,
            roots=active_roots,
            gateway=gateway,
            plan=plan,
            out=out,
            prompt=prompt if asks else None,
            runner=runner,
        )
    except (UninstallError, ServiceError, VaultError, OSError) as exc:
        err.write(f"mcp-for-mcp uninstall: {exc}\n")
        return EXIT_ERROR
    except KeyboardInterrupt:
        err.write("\nmcp-for-mcp uninstall: stopped. Run it again to continue.\n")
        return EXIT_ERROR


def _uninstall(
    args: argparse.Namespace,
    *,
    cfg: EnvConfig,
    env: Mapping[str, str],
    roots: ClientRoots,
    gateway: LocalGateway,
    plan: Plan,
    out: TextIO,
    prompt: Prompt | None,
    runner: CommandRunner | None,
) -> int:
    service = get_service_status(
        env=env, home=roots.home_dir, platform=roots.platform, runner=runner
    )
    running = fetch_gateway_version(gateway.base_url) is not None
    # Started by hand, or by the Windows scheduled task: not ours to stop.
    started_elsewhere = running and not service.running
    purge = _data_files(cfg) if args.purge else []
    keychain_names = _keychain_secret_names(cfg) if args.purge else []

    if args.purge and started_elsewhere and not args.dry_run:
        raise UninstallError(
            f"The gateway at {gateway.base_url} was not started by the background service. "
            "Stop it before deleting its data."
        )
    if not (plan.apps or plan.unreadable or service.installed or purge or keychain_names):
        write_line(out, "Nothing to undo: no app is connected and no service is installed.")
    else:
        _describe(
            out,
            plan,
            cfg,
            service_installed=service.installed,
            purge=purge,
            keychain_names=keychain_names,
        )
        if args.dry_run:
            write_line(out, "\nDry run: nothing was changed.")
            return EXIT_OK
        write_line(out)
        if not confirm(prompt, "Continue?", default=not args.purge):
            write_line(out, "Nothing was changed.")
            return EXIT_OK

        if not _change_apps(out, plan):
            raise UninstallError(
                "Not every app could be changed, so the gateway was left as it is. "
                "Fix the problem above and run this again."
            )
        if uninstall_service(
            env=env, home=roots.home_dir, platform=roots.platform, runner=runner
        ):
            write_line(out, "✓ Stopped the gateway and removed its background service")
        if args.purge:
            if not _wait_until_stopped(gateway.base_url):
                raise UninstallError("The gateway is still running, so its data was not deleted.")
            _purge(out, cfg, keychain_names)
        elif not plan.lost:
            moved_entries_path(cfg.data_dir).unlink(missing_ok=True)

    write_line(out)
    if started_elsewhere:
        hint = (
            " If it is the scheduled task, remove it with: "
            "Unregister-ScheduledTask MCP-for-MCP-Gateway"
            if roots.platform.startswith("win")
            else ""
        )
        write_line(out, f"A gateway started by hand is still running at {gateway.base_url}.{hint}")
    if not args.purge and cfg.db_path.is_file():
        write_line(
            out,
            f"Its servers, permissions and keys are kept in {cfg.data_dir}. "
            "Delete them with: mcp-for-mcp uninstall --purge",
        )
    if plan.apps:
        write_line(out, "Restart your apps to pick up the change.")
    write_line(out, "To remove the program itself, run: uv tool uninstall mcp-for-mcp")
    return EXIT_OK


__all__ = ["AppPlan", "Plan", "UninstallError", "build_plan", "run_uninstall"]
