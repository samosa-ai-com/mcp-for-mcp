"""Primary CLI entrypoint for `mcp-for-mcp` and `mfm`."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import sys
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path
from typing import Any

import structlog
import uvicorn

from mcp_for_mcp import __version__
from mcp_for_mcp.app import DEFAULT_BIND_HOST, DEFAULT_BIND_PORT, create_gateway_app
from mcp_for_mcp.auth.policy import PolicyEngine
from mcp_for_mcp.cli.auth import run_auth_set_password
from mcp_for_mcp.cli.config_io import run_export, run_import
from mcp_for_mcp.cli.connect import (
    DEFAULT_CONNECT_TIMEOUT_S,
    DEFAULT_GATEWAY_URL,
    EXIT_CONFIG_ERROR,
    EXIT_ERROR,
    EXIT_OK,
    resolve_token,
    run_connect,
)
from mcp_for_mcp.cli.doctor import run_doctor
from mcp_for_mcp.cli.onboard import DEFAULT_SERVER_NAME, run_onboard
from mcp_for_mcp.cli.setup import run_setup
from mcp_for_mcp.cli.status import run_status
from mcp_for_mcp.cli.uninstall import run_uninstall
from mcp_for_mcp.cli.update_check import check_for_update
from mcp_for_mcp.cli.upgrade import run_rollback, run_upgrade
from mcp_for_mcp.config import EnvConfig, ensure_data_dir
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AppSettingsRepository,
    CatalogRepository,
    ToolNameAliasRepository,
    UpstreamHealthState,
    UpstreamServerRepository,
)
from mcp_for_mcp.engine.registry import UpstreamRegistry
from mcp_for_mcp.engine.transports import UpstreamSpec
from mcp_for_mcp.http.security import is_loopback_host
from mcp_for_mcp.supervisor.health import HealthTracker, PoolHealthAdapter
from mcp_for_mcp.supervisor.pool import StdioProcessPool
from mcp_for_mcp.supervisor.reconnector import (
    HttpSessionReconnector,
    UpstreamSupervisor,
    make_remote_ping_fn,
)
from mcp_for_mcp.vault.base import VaultUnavailableError
from mcp_for_mcp.vault.redactor import global_redactor
from mcp_for_mcp.vault.resolver import create_vault

_LOG_LEVEL_MAP: dict[str, int] = {
    "DEBUG": logging.DEBUG,
    "INFO": logging.INFO,
    "WARNING": logging.WARNING,
    "ERROR": logging.ERROR,
}

# How long running requests get to finish on shutdown. Without a limit, one app with an open
# stream or a slow tool call keeps the gateway from ever stopping.
SHUTDOWN_GRACE_S = 5


def _configure_logging(log_level: str) -> structlog.stdlib.BoundLogger:
    level = _LOG_LEVEL_MAP.get(log_level.upper(), logging.INFO)
    logging.basicConfig(
        format="%(message)s",
        stream=sys.stderr,
        level=level,
        force=True,
    )
    structlog.configure(
        processors=[
            structlog.processors.TimeStamper(fmt="iso", utc=True),
            structlog.processors.add_log_level,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(level),
        logger_factory=structlog.PrintLoggerFactory(file=sys.stderr),
        cache_logger_on_first_use=False,
    )
    return structlog.get_logger("mcp_for_mcp.cli")


def _valid_port(raw: str) -> int:
    try:
        value = int(raw)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"Invalid port: {raw!r}") from exc
    if not (1 <= value <= 65535):
        raise argparse.ArgumentTypeError(f"Port must be between 1 and 65535, got {value}")
    return value


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mcp-for-mcp",
        description=(
            "MCP for MCP — single-endpoint LAN MCP gateway with per-machine "
            "and per-agent deny-by-default permissions."
        ),
    )
    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {__version__}",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    setup_parser = subparsers.add_parser(
        "setup",
        help="Start here: run the gateway in the background and connect your apps.",
        description=(
            "Start the gateway in the background, move the MCP servers already configured in "
            "your apps into it, connect those apps, and check that their tools show up. "
            "Shows what it will do and asks first. Safe to run again."
        ),
        epilog=(
            "If the gateway has an admin password, set MFM_ADMIN_PAT. "
            "To connect a machine to a gateway that runs elsewhere, use `onboard`. "
            "Exit codes: 0 = ok, 1 = setup failed, 2 = usage error."
        ),
    )
    setup_parser.add_argument(
        "-y", "--yes", action="store_true", help="Accept every step without asking."
    )
    setup_parser.add_argument(
        "--dry-run", action="store_true", help="Show what would happen without changing anything."
    )
    setup_parser.add_argument(
        "--keep-originals",
        action="store_true",
        help="Keep the original server entries in your apps after moving them.",
    )
    setup_parser.add_argument(
        "--client",
        dest="clients",
        action="extend",
        nargs="+",
        metavar="ID",
        default=None,
        help="Only set up specific apps (see `onboard --list-clients`).",
    )
    setup_parser.add_argument(
        "--machine-slug",
        default=None,
        help="Name for this machine in the gateway (default: from the hostname).",
    )
    setup_parser.add_argument(
        "--port",
        type=_valid_port,
        default=None,
        help="Port for the gateway (default: saved setting or 8765).",
    )
    service_group = setup_parser.add_mutually_exclusive_group()
    service_group.add_argument(
        "--no-service",
        action="store_true",
        help="Use a gateway you started yourself instead of a background service.",
    )
    service_group.add_argument(
        "--refresh-service",
        action="store_true",
        help="Rewrite and restart the background service, for example after Node moved.",
    )
    service_group.add_argument(
        "--service-only",
        action="store_true",
        help="Only install the background service; do not touch any app.",
    )
    setup_parser.add_argument(
        "--no-start",
        action="store_true",
        help="With --service-only: install the service without starting it.",
    )

    status_parser = subparsers.add_parser(
        "status",
        help="Show whether the gateway, its servers and your apps are working.",
        description="Check the gateway, its background service, its servers and connected apps.",
        epilog="Exit codes: 0 = all good, 1 = something needs attention, 2 = config error.",
    )
    status_parser.add_argument(
        "--port", type=_valid_port, default=None, help="Gateway port (default: saved setting)."
    )
    status_parser.add_argument(
        "--json", dest="json_output", action="store_true", help="Machine-readable output."
    )

    uninstall_parser = subparsers.add_parser(
        "uninstall",
        help="Undo setup: restore your apps' own servers and remove the background service.",
        description=(
            "Put the original server entries back into your apps, disconnect them from this "
            "gateway, and remove the background service. Shows what it will do and asks first. "
            "The gateway's data is kept unless --purge is given."
        ),
        epilog="Exit codes: 0 = ok, 1 = something could not be undone, 2 = usage error.",
    )
    uninstall_parser.add_argument(
        "-y", "--yes", action="store_true", help="Accept without asking."
    )
    uninstall_parser.add_argument(
        "--dry-run", action="store_true", help="Show what would happen without changing anything."
    )
    uninstall_parser.add_argument(
        "--purge",
        action="store_true",
        help="Also delete the gateway's servers, permissions, keys and history. Permanent.",
    )
    uninstall_parser.add_argument(
        "--port", type=_valid_port, default=None, help="Gateway port (default: saved setting)."
    )

    serve_parser = subparsers.add_parser(
        "serve",
        help="Start the MCP for MCP gateway HTTP/MCP server.",
        description=(
            "Start the unified FastAPI + FastMCP gateway server. "
            "Binds 127.0.0.1:8765 by default (or MFM_HOST / MFM_PORT)."
        ),
    )
    serve_parser.add_argument(
        "--host",
        default=None,
        help="Bind host override (default: MFM_HOST or 127.0.0.1).",
    )
    serve_parser.add_argument(
        "--port",
        type=_valid_port,
        default=None,
        help="Bind port override (default: MFM_PORT or 8765).",
    )
    serve_parser.add_argument(
        "--lan",
        action="store_true",
        help=(
            "Bind 0.0.0.0 for LAN access. Refuses to start if no admin password "
            "is configured in the gateway database."
        ),
    )
    serve_parser.add_argument(
        "--log-level",
        choices=("DEBUG", "INFO", "WARNING", "ERROR"),
        default=None,
        help="Structured log level override (default: MFM_LOG_LEVEL or INFO).",
    )

    connect_parser = subparsers.add_parser(
        "connect",
        help="Bridge local stdio JSON-RPC to a gateway Streamable HTTP endpoint.",
        description=(
            "Read newline-delimited JSON-RPC 2.0 requests from stdin, forward them "
            "to the gateway Streamable HTTP endpoint with Bearer authentication, "
            "and write responses to stdout."
        ),
        epilog=(
            "Token resolution: --token flag, then MFM_TOKEN environment variable "
            "(prefer MFM_TOKEN so the token is not visible in process listings). "
            "Exit codes: 0 = clean EOF/shutdown, 1 = fatal transport/runtime error, "
            "2 = missing token or invalid arguments."
        ),
    )
    connect_parser.add_argument(
        "--url",
        default=DEFAULT_GATEWAY_URL,
        help=f"Gateway Streamable HTTP endpoint URL (default: {DEFAULT_GATEWAY_URL}).",
    )
    connect_parser.add_argument(
        "--token",
        default=None,
        help="Client bearer token (prefer MFM_TOKEN env var to keep secrets out of argv).",
    )
    connect_parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_CONNECT_TIMEOUT_S,
        help=f"HTTP request timeout in seconds (default: {DEFAULT_CONNECT_TIMEOUT_S:.0f}).",
    )

    export_parser = subparsers.add_parser(
        "export",
        help="Export secret-free declarative configuration to YAML or JSON.",
        description=(
            "Export servers, machines, agents, rules, and non-secret settings "
            "using ${secret:NAME} references only (never exports secret values or hashes)."
        ),
    )
    export_parser.add_argument(
        "--out",
        required=True,
        help="Destination file path for the exported configuration.",
    )
    export_parser.add_argument(
        "--format",
        choices=("yaml", "json"),
        default=None,
        help="Output format (default: inferred from --out extension, or yaml).",
    )

    import_parser = subparsers.add_parser(
        "import",
        help="Validate and atomically import a declarative YAML or JSON configuration.",
        description=(
            "Validate a declarative YAML/JSON configuration and apply it atomically "
            "to the gateway SQLite database."
        ),
    )
    import_parser.add_argument(
        "--in",
        dest="in_path",
        required=True,
        help="Source YAML or JSON configuration file path.",
    )
    import_parser.add_argument(
        "--format",
        choices=("yaml", "json"),
        default=None,
        help="Input format (default: inferred from --in extension, or yaml).",
    )
    import_parser.add_argument(
        "--mode",
        choices=("merge", "replace"),
        default="merge",
        help="Import mode: merge into existing state or replace all config (default: merge).",
    )
    import_parser.add_argument(
        "--collision",
        choices=("replace", "skip", "rename"),
        default="replace",
        help="Collision policy for existing slugs in merge mode (default: replace).",
    )
    import_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and compute import summary without modifying the database.",
    )

    doctor_parser = subparsers.add_parser(
        "doctor",
        help="Run environment, vault, database, and port-bind diagnostics.",
        description=(
            "Check Python version (>=3.12), uv, optional node/npx, vault health, "
            "SQLite integrity and migration currency, and configured port availability."
        ),
        epilog="Exit codes: 0 = ok (warnings allowed), 1 = failed checks, 2 = config error.",
    )
    doctor_parser.add_argument(
        "--host",
        default=None,
        help="Host override for port bind probe (default: MFM_HOST or 127.0.0.1).",
    )
    doctor_parser.add_argument(
        "--port",
        type=_valid_port,
        default=None,
        help="Port override for port bind probe (default: MFM_PORT or 8765).",
    )
    doctor_parser.add_argument(
        "--json",
        dest="json_output",
        action="store_true",
        help="Emit machine-readable JSON diagnostics.",
    )

    upgrade_parser = subparsers.add_parser(
        "upgrade",
        help="Explicitly upgrade mcp-for-mcp with verified DB backup and migration check.",
        description=(
            "Back up state.db with SHA-256 checksum, test migrations on a backup copy, "
            "install the target version via uv tool install, and migrate the live database."
        ),
        epilog="Exit codes: 0 = ok, 1 = upgrade/verification failure, 2 = config error.",
    )
    upgrade_parser.add_argument(
        "--version",
        default=None,
        help="Target version to install (default: latest GitHub release).",
    )
    upgrade_parser.add_argument(
        "--wheel",
        default=None,
        help="Local wheel path to install instead of fetching from PyPI.",
    )
    upgrade_parser.add_argument(
        "--rollback",
        action="store_true",
        help="Restore the latest (or --backup) verified SQLite backup and previous package.",
    )
    upgrade_parser.add_argument(
        "--backup",
        default=None,
        help="Explicit .bak file path when using --rollback.",
    )
    upgrade_parser.add_argument(
        "--skip-reinstall",
        action="store_true",
        help="When rolling back, restore state.db only without reinstalling the package.",
    )
    upgrade_parser.add_argument(
        "--restart-service",
        action="store_true",
        help="Restart detected user service (systemd/launchd/schtasks) after upgrade/rollback.",
    )
    upgrade_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print upgrade/rollback plan without modifying files or running uv.",
    )

    rollback_parser = subparsers.add_parser(
        "rollback",
        help="Restore a verified SQLite backup and reinstall the previous version.",
        description=(
            "Verify the companion .sha256 checksum, restore state.db from backup, "
            "and reinstall the previous mcp-for-mcp version via uv tool install."
        ),
        epilog="Exit codes: 0 = ok, 1 = checksum/restore failure, 2 = config error.",
    )
    rollback_parser.add_argument(
        "--backup",
        default=None,
        help="Explicit .bak file path (default: latest state.db.pre-*.bak in backups/).",
    )
    rollback_parser.add_argument(
        "--wheel",
        default=None,
        help="Local wheel path for the previous version to reinstall.",
    )
    rollback_parser.add_argument(
        "--skip-reinstall",
        action="store_true",
        help="Restore state.db only without running uv tool install.",
    )
    rollback_parser.add_argument(
        "--restart-service",
        action="store_true",
        help="Restart detected user service (systemd/launchd/schtasks) after rollback.",
    )
    rollback_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify checksum and print rollback plan without modifying files.",
    )

    onboard_parser = subparsers.add_parser(
        "onboard",
        help="Auto-detect and configure coding-agent CLIs for this gateway.",
        description=(
            "Detect local coding-agent CLIs, optionally provision a machine, agents, "
            "client tokens, and wildcard allow rules via the admin API, safely merge "
            "MCP server entries with backups and 0600 permissions, and verify via MCP."
        ),
        epilog=(
            "Exit codes: 0 = ok, 1 = provision/config/verify failure, "
            "2 = usage/config error."
        ),
    )
    onboard_parser.add_argument(
        "--url",
        default=None,
        help="Gateway base URL (default: MFM_GATEWAY_URL or http://127.0.0.1:8765).",
    )
    onboard_parser.add_argument(
        "--token",
        default=None,
        help=(
            "Client bearer token for connect-only mode "
            "(prefer MFM_TOKEN env var to keep secrets out of argv)."
        ),
    )
    onboard_parser.add_argument(
        "--admin-pat",
        default=None,
        help=(
            "Admin PAT for provisioning mode "
            "(prefer MFM_ADMIN_PAT env var to keep secrets out of argv)."
        ),
    )
    onboard_parser.add_argument(
        "--machine-slug",
        default=None,
        help="Machine slug override (default: sanitized local hostname).",
    )
    onboard_parser.add_argument(
        "--agent-slug",
        default=None,
        help=(
            "Target a specific agent slug (requires a single target client: pass one "
            "--client or have exactly one client detected; in connect-only mode also "
            "requires --machine-slug to write /p/<m>/<a>/mcp)."
        ),
    )
    onboard_parser.add_argument(
        "--client",
        dest="clients",
        action="extend",
        nargs="+",
        metavar="ID",
        default=None,
        help="Limit onboarding to specific client ID(s).",
    )
    onboard_parser.add_argument(
        "--grant-all",
        action="store_true",
        help=(
            "In provisioning mode, add wildcard allow rules for every server where "
            "no rules already exist for the machine or agent scope."
        ),
    )
    onboard_parser.add_argument(
        "--server-name",
        default=DEFAULT_SERVER_NAME,
        help=f"MCP server entry name in client configs (default: {DEFAULT_SERVER_NAME}).",
    )
    onboard_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned actions and masked config merges without writing or mutating.",
    )
    onboard_parser.add_argument(
        "--list-clients",
        action="store_true",
        help="List detected coding-agent clients and config paths, then exit 0.",
    )
    onboard_parser.add_argument(
        "--json",
        dest="json_output",
        action="store_true",
        help="Emit machine-readable JSON summary (never includes raw tokens).",
    )

    auth_parser = subparsers.add_parser(
        "auth",
        help="Manage local gateway admin authentication.",
        description="Set or rotate the local gateway admin password without argv leaks.",
    )
    auth_subparsers = auth_parser.add_subparsers(dest="auth_command", required=True)
    set_password_parser = auth_subparsers.add_parser(
        "set-password",
        allow_abbrev=False,
        help="Set or rotate the admin password interactively or via stdin.",
        description=(
            "Set or rotate the gateway admin password in the local state database. "
            "Never accepts passwords via CLI flags."
        ),
        epilog=(
            "Exit codes: 0 = ok, 1 = wrong current password, "
            "2 = validation/TTY/config error."
        ),
    )
    set_password_parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read the new admin password from stdin instead of prompting interactively.",
    )
    set_password_parser.add_argument(
        "--current-password-stdin",
        action="store_true",
        help=(
            "With --password-stdin, read current password on line 1 and new password "
            "on line 2 when rotating an existing password."
        ),
    )
    set_password_parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite an existing admin password without verifying the current one.",
    )
    set_password_parser.add_argument(
        "--keep-sessions",
        action="store_true",
        help="Keep existing active browser cookie sessions instead of revoking them.",
    )

    return parser


def _run_serve(args: argparse.Namespace) -> int:
    try:
        env_cfg = EnvConfig.from_env()
    except ValueError as exc:
        print(f"mcp-for-mcp serve: configuration error: {exc}", file=sys.stderr)
        return EXIT_CONFIG_ERROR

    log_level = args.log_level or env_cfg.log_level
    logger = _configure_logging(log_level)

    if args.lan and args.host is not None and is_loopback_host(args.host):
        print(
            "mcp-for-mcp serve: --lan cannot be combined with a loopback --host",
            file=sys.stderr,
        )
        return EXIT_CONFIG_ERROR

    update_notice = check_for_update(config=env_cfg)
    if update_notice is not None:
        logger.info(
            "gateway.update_available",
            current_version=update_notice.current_version,
            latest_version=update_notice.latest_version,
            release_url=update_notice.release_url,
            notice=update_notice.format_notice(),
        )

    async def _run_idle_eviction_loop(
        pool_ref: StdioProcessPool,
        *,
        interval_s: float,
    ) -> None:
        while True:
            await asyncio.sleep(interval_s)
            with suppress(Exception):
                evicted = await pool_ref.evict_idle()
                if evicted:
                    logger.info("pool.idle_evicted", count=len(evicted))

    async def _serve_async() -> int:
        ensure_data_dir(env_cfg.data_dir)
        await run_migrations(env_cfg.db_path)
        db_conn = await open_connection(env_cfg.db_path)
        try:
            persisted_settings = await AppSettingsRepository(db_conn).get()

            if args.host is not None:
                bind_host = args.host
            elif args.lan:
                bind_host = "0.0.0.0"
            elif env_cfg.host is not None:
                bind_host = env_cfg.host
            else:
                bind_host = persisted_settings.bind_host or DEFAULT_BIND_HOST

            if args.port is not None:
                bind_port = args.port
            elif env_cfg.port is not None:
                bind_port = env_cfg.port
            else:
                bind_port = persisted_settings.bind_port or DEFAULT_BIND_PORT

            if args.lan and is_loopback_host(bind_host):
                print(
                    "mcp-for-mcp serve: --lan cannot be combined with a loopback --host",
                    file=sys.stderr,
                )
                return EXIT_CONFIG_ERROR

            ssl_certfile: str | None = None
            ssl_keyfile: str | None = None
            effective_scheme = "http"
            if persisted_settings.tls_enabled:
                for field_name, path_val in (
                    ("tls_cert_path", persisted_settings.tls_cert_path),
                    ("tls_key_path", persisted_settings.tls_key_path),
                ):
                    if not path_val or not path_val.strip():
                        print(
                            f"mcp-for-mcp serve: TLS is enabled in settings but {field_name} "
                            "is not configured",
                            file=sys.stderr,
                        )
                        return EXIT_CONFIG_ERROR
                    tls_path = Path(path_val)
                    if not tls_path.is_file() or not os.access(tls_path, os.R_OK):
                        print(
                            f"mcp-for-mcp serve: TLS is enabled in settings but {field_name} "
                            f"is missing or unreadable: {path_val}",
                            file=sys.stderr,
                        )
                        return EXIT_CONFIG_ERROR
                ssl_certfile = persisted_settings.tls_cert_path
                ssl_keyfile = persisted_settings.tls_key_path
                effective_scheme = "https"

            effective_cfg = env_cfg.model_copy(update={"host": bind_host, "port": bind_port})
            redactor = global_redactor
            try:
                vault_resolver = create_vault(effective_cfg, redactor=redactor)
            except (VaultUnavailableError, ValueError) as exc:
                print(
                    f"mcp-for-mcp serve: vault configuration error: {redactor.scrub_str(str(exc))}",
                    file=sys.stderr,
                )
                return EXIT_CONFIG_ERROR

            logger.info(
                "gateway.starting",
                version=__version__,
                host=bind_host,
                port=bind_port,
                scheme=effective_scheme,
                lan_mode=not is_loopback_host(bind_host),
                data_dir=str(effective_cfg.data_dir),
                log_level=log_level,
            )

            pool = StdioProcessPool(
                global_cap=persisted_settings.global_max_sessions,
                idle_timeout_s=float(persisted_settings.idle_session_timeout_s),
                resolver=vault_resolver,
                redactor=redactor,
            )
            health_adapter = PoolHealthAdapter(pool)
            registry = UpstreamRegistry(
                pool_health_adapter=health_adapter,
                catalog_repo=CatalogRepository(db_conn),
                alias_repo=ToolNameAliasRepository(db_conn),
            )
            policy_engine = PolicyEngine()
            supervisor = UpstreamSupervisor()
            ping_task: asyncio.Task[None] | None = None
            evict_task: asyncio.Task[None] | None = None
            load_task: asyncio.Task[None] | None = None

            def _make_stdio_ping_fn(slug: str) -> Any:
                async def _ping() -> bool:
                    async with health_adapter.acquire_shared(slug) as client, client:
                        return bool(await client.ping())

                return _ping

            async def _load_catalog(slug: str) -> None:
                result = await registry.sync_server_catalog(slug)
                if result.stale or not supervisor.has_upstream(slug):
                    return
                tracker = supervisor.get_tracker(slug)
                if tracker.state not in (
                    UpstreamHealthState.UNKNOWN,
                    UpstreamHealthState.STARTING,
                ):
                    return
                if result.ok:
                    tracker.record_success("catalog_sync_ok")
                else:
                    tracker.record_transient_error(redactor.scrub_str("; ".join(result.errors)))

            async def _load_catalogs(slugs: list[str]) -> None:
                results = await asyncio.gather(
                    *(_load_catalog(slug) for slug in slugs), return_exceptions=True
                )
                for slug, result in zip(slugs, results, strict=True):
                    if isinstance(result, Exception):
                        logger.error(
                            "upstream.load_failed",
                            server_slug=slug,
                            error=redactor.scrub_str(str(result)),
                        )
                logger.info("gateway.servers_loaded", upstreams_count=len(slugs))

            async def _on_startup(fastapi_app: Any) -> None:
                nonlocal ping_task, evict_task, load_task
                active_conn = fastapi_app.state.db_conn
                all_servers = await UpstreamServerRepository(active_conn).list_all()
                servers = [srv for srv in all_servers if srv.enabled]
                loaded: list[tuple[Any, UpstreamSpec]] = []

                for srv in all_servers:
                    if not srv.enabled:
                        # Register disabled upstreams so /readyz upstream totals match
                        # live disable transitions before and after restart.
                        supervisor.register(
                            HealthTracker(
                                srv.slug,
                                enabled=False,
                                startup_mode=srv.startup_mode.value,
                                restart_policy=srv.restart_policy.value,
                            )
                        )

                for srv in servers:
                    try:
                        raw_env = json.loads(srv.env_refs_json) if srv.env_refs_json else {}
                        raw_headers = (
                            json.loads(srv.headers_refs_json) if srv.headers_refs_json else {}
                        )
                        if not isinstance(raw_env, dict) or not isinstance(raw_headers, dict):
                            raise ValueError(
                                "env_refs_json and headers_refs_json must be JSON objects"
                            )
                        resolved_env = (
                            vault_resolver.resolve_mapping(raw_env) if raw_env else {}
                        )
                        resolved_headers = (
                            vault_resolver.resolve_mapping(raw_headers) if raw_headers else {}
                        )
                        spec = UpstreamSpec.from_server(
                            srv,
                            resolved_env=resolved_env,
                            resolved_headers=resolved_headers,
                        )
                        await registry.add_upstream(
                            spec,
                            server_id=srv.id,
                            sync_catalog=False,
                            broadcast=False,
                            replace_if_exists=True,
                        )
                        loaded.append((srv, spec))
                    except Exception as exc:
                        err_msg = redactor.scrub_str(str(exc))
                        logger.error(
                            "upstream.startup_failed",
                            server_slug=srv.slug,
                            server_id=srv.id,
                            error=err_msg,
                        )
                        try:
                            failed_tracker = health_adapter.get_tracker(srv.slug)
                        except KeyError:
                            failed_tracker = HealthTracker(
                                srv.slug,
                                enabled=True,
                                startup_mode=srv.startup_mode.value,
                                restart_policy=srv.restart_policy.value,
                            )
                        with suppress(Exception):
                            failed_tracker.record_transient_error(
                                f"startup_failed:{err_msg}",
                                is_fatal=True,
                            )
                        supervisor.register(
                            failed_tracker,
                            ping_interval_s=float(srv.ping_interval_s),
                        )
                        registry.set_health_tracker(srv.slug, failed_tracker)

                for srv, spec in loaded:
                    if spec.transport == "stdio":
                        tracker = health_adapter.get_tracker(spec.slug)
                        ping_fn = (
                            _make_stdio_ping_fn(spec.slug)
                            if spec.session_mode == "shared_pool" and srv.ping_interval_s > 0
                            else None
                        )
                        supervisor.register(
                            tracker,
                            ping_fn=ping_fn,
                            ping_interval_s=float(srv.ping_interval_s),
                        )
                    else:
                        tracker = HealthTracker(
                            spec.slug,
                            enabled=True,
                            startup_mode=srv.startup_mode.value,
                            restart_policy=srv.restart_policy.value,
                        )
                        reconnector = HttpSessionReconnector(spec, tracker)
                        ping_fn = (
                            make_remote_ping_fn(reconnector)
                            if srv.ping_interval_s > 0
                            else None
                        )
                        supervisor.register(
                            tracker,
                            ping_fn=ping_fn,
                            close_fn=reconnector.close,
                            ping_interval_s=float(srv.ping_interval_s),
                        )
                        registry.set_health_tracker(spec.slug, tracker)
                        tracker.mark_starting("startup")

                # Not awaited: a server that is slow to start must not keep the others offline.
                load_task = asyncio.create_task(
                    _load_catalogs([spec.slug for _srv, spec in loaded]),
                    name="mfm-load-catalogs",
                )

                ping_task = asyncio.create_task(
                    supervisor.run_ping_loop(),
                    name="mfm-supervisor-ping",
                )
                evict_interval_s = min(
                    60.0,
                    max(1.0, float(persisted_settings.idle_session_timeout_s) / 2.0),
                )
                evict_task = asyncio.create_task(
                    _run_idle_eviction_loop(pool, interval_s=evict_interval_s),
                    name="mfm-pool-evict-idle",
                )
                logger.info(
                    "gateway.started",
                    host=bind_host,
                    port=bind_port,
                    scheme=effective_scheme,
                    upstreams_count=len(loaded),
                )

            async def _on_shutdown(_fastapi_app: Any) -> None:
                logger.info("gateway.stopping", host=bind_host, port=bind_port)
                for task in (load_task, ping_task, evict_task):
                    if task is not None:
                        task.cancel()
                        with suppress(asyncio.CancelledError, Exception):
                            await task
                await registry.cancel_late_loads()
                await supervisor.close()
                await health_adapter.close_all()

            gateway_app = create_gateway_app(
                config=effective_cfg,
                db_conn=db_conn,
                registry=registry,
                policy_engine=policy_engine,
                supervisor=supervisor,
                pool=pool,
                pool_health_adapter=health_adapter,
                vault_resolver=vault_resolver,
                redactor=redactor,
                on_startup=_on_startup,
                on_shutdown=_on_shutdown,
                effective_scheme=effective_scheme,
                tls_cert_path=ssl_certfile,
                tls_key_path=ssl_keyfile,
            )

            uvicorn_kwargs: dict[str, Any] = {
                "host": bind_host,
                "port": bind_port,
                "log_level": log_level.lower(),
                "access_log": False,
                "timeout_graceful_shutdown": SHUTDOWN_GRACE_S,
            }
            if ssl_certfile is not None and ssl_keyfile is not None:
                uvicorn_kwargs["ssl_certfile"] = ssl_certfile
                uvicorn_kwargs["ssl_keyfile"] = ssl_keyfile

            uvicorn_config = uvicorn.Config(gateway_app, **uvicorn_kwargs)
            server = uvicorn.Server(uvicorn_config)
            await server.serve()

            if not server.started:
                print(
                    "mcp-for-mcp serve: gateway failed to start (see error details above)",
                    file=sys.stderr,
                )
                return EXIT_ERROR

            logger.info("gateway.stopped", host=bind_host, port=bind_port)
            return EXIT_OK
        finally:
            await db_conn.close()

    try:
        return asyncio.run(_serve_async())
    except KeyboardInterrupt:
        return EXIT_OK


def _run_connect(args: argparse.Namespace) -> int:
    token = resolve_token(args.token)
    if not token:
        print(
            "mcp-for-mcp connect: missing bearer token; pass --token or set MFM_TOKEN",
            file=sys.stderr,
        )
        return EXIT_CONFIG_ERROR
    if args.timeout <= 0:
        print(
            "mcp-for-mcp connect: --timeout must be greater than 0",
            file=sys.stderr,
        )
        return EXIT_CONFIG_ERROR
    return run_connect(url=args.url, token=token, timeout_s=args.timeout)


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint for `mcp-for-mcp` and `mfm`."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.command == "setup":
        return run_setup(args)
    if args.command == "status":
        return run_status(args)
    if args.command == "uninstall":
        return run_uninstall(args)
    if args.command == "serve":
        return _run_serve(args)
    if args.command == "connect":
        return _run_connect(args)
    if args.command == "export":
        return run_export(args)
    if args.command == "import":
        return run_import(args)
    if args.command == "doctor":
        return run_doctor(args)
    if args.command == "upgrade":
        return run_upgrade(args)
    if args.command == "rollback":
        return run_rollback(args)
    if args.command == "onboard":
        return run_onboard(args)
    if args.command == "auth" and args.auth_command == "set-password":
        return run_auth_set_password(args)

    parser.print_help(sys.stderr)
    return EXIT_CONFIG_ERROR


app = main

if __name__ == "__main__":
    raise SystemExit(main())

__all__ = ["app", "main"]
