"""CLI command ``mcp-for-mcp setup``: from installed to working in one step.

Runs on the machine that hosts the gateway. It starts the gateway as a background service,
moves the MCP servers already configured in local apps into it, connects those apps, checks that
the tools show up, and then removes the original entries (with a backup) so tools are not listed
twice. Under ``uvx`` it first installs itself for good, because the gateway has to keep running.
Nothing changes before the user agrees, and it is safe to run again.

Exit codes:
    0: Set up, or nothing changed because the user declined or used ``--dry-run``.
    1: The gateway could not be started or an app could not be connected.
    2: Invalid arguments, or confirmation needed without a terminal.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import socket
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, TextIO

from mcp_for_mcp.cli.client_servers import (
    ClientEntry,
    DiscoveredServers,
    PlannedServer,
    discover_client_servers,
    find_existing_server,
    record_moved_entries,
    remote_gateway_url,
    unique_slug,
)
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.console import Prompt, confirm, join_names, plural, write_line
from mcp_for_mcp.cli.onboard import (
    DEFAULT_SERVER_NAME,
    OnboardApiError,
    OnboardReport,
    OnboardUsageError,
    _AdminApiClient,
    _resolve_env_value,
    _resolve_machine_identity,
    _run_provision_async,
    _validate_client_ids,
    scrub_secrets,
)
from mcp_for_mcp.cli.onboard_clients import (
    ClientRoots,
    ConfigMergeError,
    DetectedClient,
    detect_clients,
    read_server_entries,
    remove_server_entries,
)
from mcp_for_mcp.cli.service import (
    WINDOWS_SERVICE_COMMAND,
    CommandRunner,
    LocalGateway,
    ServiceError,
    fetch_gateway_version,
    install_for_user,
    install_service,
    is_temporary_install,
    logs_hint,
    resolve_cli_command,
    resolve_local_gateway,
    service_definition_path,
    start_windows_gateway,
    wait_until_healthy,
)
from mcp_for_mcp.config import EnvConfig, ensure_data_dir
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import AppSettingsRepository
from mcp_for_mcp.engine.namespace import matches_server_tool_name
from mcp_for_mcp.importers.secret_detector import detect_and_rewrite_secrets


class SetupError(RuntimeError):
    """Setup cannot continue; the message says what to do next."""


@dataclass(slots=True)
class ImportOutcome:
    """What happened to each planned server."""

    imported: list[PlannedServer] = field(default_factory=list)
    existing: list[PlannedServer] = field(default_factory=list)
    failed: list[tuple[PlannedServer, str]] = field(default_factory=list)
    imported_ids: set[str] = field(default_factory=set)
    # Slugs whose original client entries are safe to remove once the tools are visible.
    replaceable: list[PlannedServer] = field(default_factory=list)
    secrets_stored: int = 0


def _port_in_use(gateway: LocalGateway) -> bool:
    family = socket.AF_INET6 if ":" in gateway.host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.settimeout(1.0)
        return sock.connect_ex((gateway.host, gateway.port)) == 0


async def _save_port(cfg: EnvConfig, port: int) -> None:
    """Save the port in the gateway's own settings, so the service and later runs agree."""
    ensure_data_dir(cfg.data_dir)
    await run_migrations(cfg.db_path)
    conn = await open_connection(cfg.db_path)
    try:
        await AppSettingsRepository(conn).update(bind_port=port)
    finally:
        await conn.close()


class _Setup:
    def __init__(
        self,
        *,
        cfg: EnvConfig,
        env: Mapping[str, str],
        roots: ClientRoots,
        gateway: LocalGateway,
        admin_pat: str | None,
        machine: tuple[str, str, str],
        out: TextIO,
        prompt: Prompt | None,
        runner: CommandRunner | None,
    ) -> None:
        self.cfg = cfg
        self.env = env
        self.roots = roots
        self.gateway = gateway
        self.admin_pat = admin_pat
        self.machine = machine
        self.out = out
        self.prompt = prompt
        self.runner = runner
        self.secrets: list[str] = [admin_pat] if admin_pat else []

    def say(self, text: str = "") -> None:
        write_line(self.out, text, self.secrets)

    def confirm(self, question: str) -> bool:
        return confirm(self.prompt, question)

    # -- background service -------------------------------------------------

    def lasting_command(self) -> str:
        """The command the gateway can keep running from; installs it when this is ``uvx``."""
        command = resolve_cli_command()
        if not is_temporary_install(command):
            return command
        self.say("  Installing mcp-for-mcp for your user…")
        installed = install_for_user(self.env, runner=self.runner)
        self.say(f"✓ Installed {installed}")
        if str(installed.parent) not in self.env.get("PATH", "").split(os.pathsep):
            self.say("  To use the command in new terminals, run: uv tool update-shell")
        return str(installed)

    def _prepare_port(self, *, port_was_given: bool, start: bool = True) -> None:
        if start and _port_in_use(self.gateway):
            raise SetupError(
                f"Port {self.gateway.port} is already used by another program. "
                "Choose a different one with --port."
            )
        if port_was_given:
            asyncio.run(_save_port(self.cfg, self.gateway.port))

    def start_on_windows(self, *, port_was_given: bool) -> None:
        self._prepare_port(port_was_given=port_was_given)
        try:
            start_windows_gateway(self.lasting_command(), env=self.env, home=self.roots.home_dir)
        except (ServiceError, OSError) as exc:
            raise SetupError(f"The gateway could not be started: {exc}") from exc
        if not wait_until_healthy(self.gateway.base_url):
            raise SetupError(
                f"The gateway was started but does not answer at {self.gateway.base_url}. "
                "Run `mcp-for-mcp serve` to see why."
            )
        self.say(f"✓ Gateway running in the background at {self.gateway.base_url}")

    def start_service(self, *, port_was_given: bool, start: bool = True) -> None:
        self._prepare_port(port_was_given=port_was_given, start=start)
        try:
            result = install_service(
                self.cfg,
                env=self.env,
                home=self.roots.home_dir,
                platform=self.roots.platform,
                command=self.lasting_command(),
                start=start,
                runner=self.runner,
            )
        except (ServiceError, OSError) as exc:
            raise SetupError(
                f"The background service could not be started: {exc}\n"
                "You can also run `mcp-for-mcp serve` in another terminal, "
                "then run `mcp-for-mcp setup` again."
            ) from exc
        if result.backup_path is not None:
            self.say(f"  Previous service file saved as {result.backup_path}")
        if not start:
            self.say(f"✓ Background service installed, not started: {result.path}")
            return
        if not wait_until_healthy(self.gateway.base_url):
            raise SetupError(
                "The gateway was started but does not answer at "
                f"{self.gateway.base_url}. See its log: "
                f"{logs_hint(self.roots.platform, self.cfg)}"
            )
        self.say(f"✓ Gateway running in the background at {self.gateway.base_url}")
        for note in result.notes:
            self.say(f"  {note}")

    # -- servers ------------------------------------------------------------

    async def import_servers(self, planned: list[PlannedServer]) -> ImportOutcome:
        outcome = ImportOutcome()
        async with _AdminApiClient(
            base_url=self.gateway.base_url,
            admin_pat=self.admin_pat,
            timeout_s=60.0 + 30.0 * len(planned),
            secrets_to_scrub=self.secrets,
        ) as api:
            gateway_servers = await api.list_servers()
            vault_items = (await api.request_json("GET", "/api/v1/secrets")).get("items", [])
            used_secret_names = {str(item["name"]) for item in vault_items}
            used_slugs = {str(server["slug"]) for server in gateway_servers}

            items: list[dict[str, Any]] = []
            create_secrets: list[dict[str, str]] = []
            to_import: dict[str, PlannedServer] = {}
            for server in planned:
                match, certain = find_existing_server(server.draft, gateway_servers)
                if match is not None:
                    server.slug = str(match["slug"])
                    outcome.existing.append(server)
                    if certain:
                        outcome.replaceable.append(server)
                    continue
                server.slug = unique_slug(server.slug, used_slugs)
                detection = detect_and_rewrite_secrets(
                    replace(server.draft, slug=server.slug), used_names=used_secret_names
                )
                for name, value in detection.extracted_values.values():
                    self.secrets.append(value)
                    create_secrets.append({"name": name, "value": value})
                draft = detection.draft
                to_import[server.slug] = server
                items.append(
                    {
                        "action": "create",
                        "slug": server.slug,
                        "display_name": draft.display_name[:128],
                        "transport": draft.transport.value,
                        "command": draft.command,
                        "args": draft.args,
                        "cwd": draft.cwd,
                        "env_refs": draft.env_refs,
                        "url": draft.url,
                        "headers_refs": draft.headers_refs,
                        "session_mode": draft.session_mode.value,
                    }
                )
            if not items:
                return outcome

            self.say(f"  Testing {plural(len(items), 'server')}…")
            response = await api.request_json(
                "POST",
                "/api/v1/importers/commit",
                json_body={
                    "items": items,
                    "create_secrets": create_secrets,
                    "test_before_import": True,
                    "commit_on_test_failure": False,
                },
            )
        outcome.secrets_stored = len(response.get("secrets_created", []))
        for result in response.get("results", []):
            server = to_import[str(result["slug"])]
            created = result.get("server")
            if result.get("status") == "imported" and isinstance(created, dict):
                outcome.imported.append(server)
                outcome.replaceable.append(server)
                outcome.imported_ids.add(str(created["id"]))
            else:
                outcome.failed.append((server, str(result.get("error") or "test failed")))
        return outcome

    async def connect_clients(
        self, targets: list[DetectedClient], new_server_ids: set[str]
    ) -> OnboardReport:
        slug, display_name, os_hint = self.machine
        return await _run_provision_async(
            base_url=self.gateway.base_url,
            server_name=DEFAULT_SERVER_NAME,
            admin_pat=self.admin_pat,
            machine_slug=slug,
            machine_display_name=display_name,
            os_hint=os_hint,
            grant_all=False,
            grant_new_server_ids=frozenset(new_server_ids),
            reuse_working_tokens=True,
            targets=targets,
            secrets_to_scrub=self.secrets,
        )

    async def mark_setup_completed(self) -> None:
        async with _AdminApiClient(
            base_url=self.gateway.base_url,
            admin_pat=self.admin_pat,
            secrets_to_scrub=self.secrets,
        ) as api:
            await api.request_json("PATCH", "/api/v1/settings", json_body={"setup_completed": True})

    # -- output -------------------------------------------------------------

    def describe_plan(
        self,
        found: DiscoveredServers,
        targets: list[DetectedClient],
        skipped_clients: list[tuple[DetectedClient, str]],
        *,
        running_version: str | None,
    ) -> None:
        if running_version is not None:
            self.say(f"The gateway is already running at {self.gateway.base_url}.")
            # On Windows the installer starts it without a terminal, or as a scheduled task.
            if self.roots.platform != "win32" and not _service_file(self).is_file():
                self.say(
                    "It was started by hand, so it stops with its terminal. To have it run in the "
                    "background instead, stop it before you run setup."
                )
        if found.planned:
            self.say(f"Found {plural(len(found.planned), 'MCP server')} on this machine:")
            width = max(len(server.slug) for server in found.planned)
            for server in found.planned:
                self.say(f"  {server.slug:<{width}}  from {join_names(server.client_names)}")
        else:
            self.say("No MCP servers to move were found on this machine.")
        if found.left_alone:
            self.say("These stay where they are:")
            for item in found.left_alone:
                self.say(f"  {item.key} ({item.client.spec.display_name}): {item.reason}")
        if found.project_only_count:
            self.say(
                f"Claude Code also has {plural(found.project_only_count, 'server')} set up for "
                "single projects. Those are not moved."
            )
        for client, url in skipped_clients:
            self.say(
                f"{client.spec.display_name} already uses another gateway ({url}) "
                "and is left alone."
            )

        steps: list[str] = []
        if running_version is None:
            if is_temporary_install(resolve_cli_command()):
                steps.append("install mcp-for-mcp for your user")
            step = "start the gateway in the background"
            if self.roots.platform != "win32":
                step += ", now and whenever this computer runs"
            steps.append(step)
        if found.planned:
            steps.append("test these servers and move them into the gateway")
        if targets:
            names = join_names([client.spec.display_name for client in targets])
            steps.append(f"connect {names}")
        if not steps:
            return
        self.say()
        self.say("Setup will:")
        for step in steps:
            self.say(f"  - {step}")
        if targets and found.planned:
            self.say(
                "Every app connected here can use all of these servers. "
                "You can limit that later under Clients."
            )

    def report_import(self, outcome: ImportOutcome) -> None:
        if outcome.imported:
            slugs = join_names([server.slug for server in outcome.imported])
            self.say(f"✓ Moved into the gateway: {slugs}")
        if outcome.secrets_stored:
            self.say(f"✓ Encrypted {plural(outcome.secrets_stored, 'key')} in the gateway's vault")
        if outcome.existing:
            slugs = join_names([server.slug for server in outcome.existing])
            self.say(f"✓ Already in the gateway: {slugs}")
        unsure = [server for server in outcome.existing if server not in outcome.replaceable]
        for server in unsure:
            self.say(
                f"  {server.slug} also stays in {join_names(server.client_names)}, because its key "
                "may differ from the one in the gateway. Remove it there if you don't need both."
            )
        for server, error in outcome.failed:
            first_line = error.strip().splitlines()[0] if error.strip() else "test failed"
            self.say(f"✗ {server.slug} did not pass its test and stays where it is: {first_line}")
        if any("not found in PATH" in error for _, error in outcome.failed):
            self.say(
                "  The gateway cannot see that command. Run `mcp-for-mcp setup --refresh-service` "
                "from a terminal where the command works."
            )

    def report_clients(self, report: OnboardReport) -> None:
        for result in report.clients:
            if result.verification_status == "ok":
                count = plural(result.verification_tool_count or 0, "tool")
                self.say(f"✓ Connected {result.display_name}: {count} available")
            else:
                reason = (
                    result.error or result.verification_error or report.error or "not connected"
                )
                self.say(f"✗ {result.display_name}: {reason}")
        if report.error and not report.clients:
            self.say(f"✗ {report.error}")

    # -- removing the originals ----------------------------------------------

    async def fetch_server_tool_names(
        self, servers: list[PlannedServer]
    ) -> dict[str, set[str]] | None:
        """Fetch exact exposed tool names per server slug from the gateway catalog."""
        if not servers:
            return {}
        by_slug: dict[str, set[str]] = {}
        try:
            async with _AdminApiClient(
                base_url=self.gateway.base_url,
                admin_pat=self.admin_pat,
                secrets_to_scrub=self.secrets,
            ) as api:
                for server in servers:
                    names: set[str] = set()
                    offset = 0
                    while True:
                        data = await api.request_json(
                            "GET",
                            f"/api/v1/tools?server_slug={server.slug}&limit=500&offset={offset}",
                        )
                        items = data.get("items", [])
                        for item in items:
                            exposed = item.get("exposed_name")
                            if isinstance(exposed, str):
                                names.add(exposed)
                        if not items or not data.get("has_more"):
                            break
                        offset += len(items)
                    by_slug[server.slug] = names
        except OnboardApiError:
            return None
        return by_slug

    def removable_entries(
        self,
        outcome: ImportOutcome,
        report: OnboardReport,
        *,
        server_tool_names: Mapping[str, set[str]] | None = None,
    ) -> dict[str, list[ClientEntry]]:
        """Entries whose server's tools this client now really sees through the gateway."""
        by_client: dict[str, list[ClientEntry]] = {}
        for result in report.clients:
            if result.verification_status != "ok":
                continue
            seen = set(result.tool_names)
            for server in outcome.replaceable:
                if server_tool_names is not None and server.slug in server_tool_names:
                    matched = bool(server_tool_names[server.slug] & seen)
                else:
                    matched = any(matches_server_tool_name(server.slug, name) for name in seen)
                if not matched:
                    continue
                entries = [e for e in server.entries if e.client.spec.id == result.id]
                by_client.setdefault(result.id, []).extend(entries)
        return {client_id: entries for client_id, entries in by_client.items() if entries}

    def remove_originals(
        self, removable: dict[str, list[ClientEntry]], report: OnboardReport
    ) -> None:
        backups = {result.id: result.backup_path for result in report.clients}
        for client_id, entries in removable.items():
            client = entries[0].client
            name = client.spec.display_name
            existing_backup = backups.get(client_id)
            try:
                merged = remove_server_entries(
                    client,
                    {entry.key: entry.raw for entry in entries},
                    make_backup=existing_backup is None,
                )
            except (ConfigMergeError, OSError) as exc:
                self.say(f"✗ Could not remove the original entries from {name}: {exc}")
                continue
            if merged.changed:
                backup = existing_backup or merged.backup_path
                self.say(f"✓ Removed the original entries from {name}. Backup: {backup}")
                try:
                    left = read_server_entries(client)
                    record_moved_entries(
                        self.cfg.data_dir,
                        client,
                        backup_path=Path(str(backup)),
                        keys=[entry.key for entry in entries if entry.key not in left],
                    )
                except (ConfigMergeError, OSError) as exc:
                    self.say(f"  `uninstall` will not be able to put them back by itself: {exc}")


def run_setup(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    roots: ClientRoots | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    prompt: Prompt | None = None,
    runner: CommandRunner | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp setup``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    environ = os.environ if env is None else env

    try:
        cfg = EnvConfig.from_env(env)
        machine = _resolve_machine_identity(args.machine_slug)
        requested = _validate_client_ids(args.clients)
    except (ValueError, OnboardUsageError) as exc:
        err.write(f"mcp-for-mcp setup: {exc}\n")
        return EXIT_CONFIG_ERROR

    active_roots = ClientRoots.from_env(env) if roots is None else roots
    gateway = resolve_local_gateway(cfg, args.port)
    if gateway.tls:
        err.write(
            "mcp-for-mcp setup: this gateway uses HTTPS, which setup does not support. "
            "Connect your apps with: mcp-for-mcp onboard --url https://<gateway address>\n"
        )
        return EXIT_CONFIG_ERROR

    asks = not (args.yes or args.dry_run or args.service_only)
    if asks and prompt is None:
        if not sys.stdin.isatty():
            err.write(
                "mcp-for-mcp setup: there is no terminal to ask for confirmation. "
                "Preview with --dry-run, or accept everything with --yes.\n"
            )
            return EXIT_CONFIG_ERROR
        prompt = input

    setup = _Setup(
        cfg=cfg,
        env=environ,
        roots=active_roots,
        gateway=gateway,
        admin_pat=_resolve_env_value(None, "MFM_ADMIN_PAT", env),
        machine=machine,
        out=out,
        prompt=prompt if asks else None,
        runner=runner,
    )
    port_was_given = args.port is not None or cfg.port is not None
    try:
        if args.service_only:
            return _run_service_only(setup, args, port_was_given=port_was_given)
        return _run_full_setup(setup, args, requested, port_was_given=port_was_given)
    except (SetupError, OnboardApiError) as exc:
        message = str(exc)
        if isinstance(exc, OnboardApiError) and exc.status_code in (401, 403):
            message = (
                "This gateway has an admin password. Create an admin token in its web page under "
                "Settings, put it in the MFM_ADMIN_PAT environment variable, and run setup again."
            )
        err.write(f"mcp-for-mcp setup: {scrub_secrets(message, setup.secrets)}\n")
        return EXIT_ERROR
    except KeyboardInterrupt:
        err.write("\nmcp-for-mcp setup: stopped. Run it again to continue.\n")
        return EXIT_ERROR


def _service_file(setup: _Setup) -> Path:
    return service_definition_path(setup.roots.platform, setup.roots.home_dir, setup.env)


def _run_service_only(setup: _Setup, args: argparse.Namespace, *, port_was_given: bool) -> int:
    if args.dry_run:
        setup.say(f"Would install the background service: {_service_file(setup)}")
        return EXIT_OK
    running = fetch_gateway_version(setup.gateway.base_url) is not None
    if running and not args.no_start and not _service_file(setup).is_file():
        raise SetupError(
            f"A gateway that is not the background service already runs at "
            f"{setup.gateway.base_url}. Stop it first."
        )
    if running and not args.no_start:
        _restart_service(setup, port_was_given=port_was_given)
        return EXIT_OK
    setup.start_service(port_was_given=port_was_given, start=not args.no_start)
    return EXIT_OK


def _restart_service(setup: _Setup, *, port_was_given: bool = False) -> None:
    """Rewrite the definition of the running service and restart it."""
    if port_was_given:
        asyncio.run(_save_port(setup.cfg, setup.gateway.port))
    try:
        install_service(
            setup.cfg,
            env=setup.env,
            home=setup.roots.home_dir,
            platform=setup.roots.platform,
            command=setup.lasting_command(),
            runner=setup.runner,
        )
    except (ServiceError, OSError) as exc:
        raise SetupError(f"The background service could not be restarted: {exc}") from exc
    if not wait_until_healthy(setup.gateway.base_url):
        raise SetupError(
            "The gateway did not come back after the restart. See its log: "
            f"{logs_hint(setup.roots.platform, setup.cfg)}"
        )
    setup.say(f"✓ Background service refreshed: {setup.gateway.base_url}")


def _run_full_setup(
    setup: _Setup,
    args: argparse.Namespace,
    requested: list[str] | None,
    *,
    port_was_given: bool,
) -> int:
    detected = [
        client
        for client in detect_clients(setup.roots, only_ids=requested)
        if client.detected or requested is not None
    ]
    targets: list[DetectedClient] = []
    skipped_clients: list[tuple[DetectedClient, str]] = []
    for client in detected:
        try:
            other_gateway = remote_gateway_url(
                client, DEFAULT_SERVER_NAME, own_host=setup.gateway.host
            )
        except ConfigMergeError:
            other_gateway = None  # reported when connecting this client
        if other_gateway is None:
            targets.append(client)
        else:
            skipped_clients.append((client, other_gateway))

    found = discover_client_servers(
        targets, server_name=DEFAULT_SERVER_NAME, gateway_port=setup.gateway.port
    )
    version = fetch_gateway_version(setup.gateway.base_url)
    setup.describe_plan(found, targets, skipped_clients, running_version=version)

    if args.dry_run:
        setup.say("\nDry run: nothing was changed.")
        return EXIT_OK
    setup.say()
    if not setup.confirm("Continue?"):
        setup.say("Nothing was changed.")
        return EXIT_OK

    if version is None:
        if args.no_service:
            raise SetupError(
                "The gateway is not running. Start it with `mcp-for-mcp serve`, or leave out "
                "--no-service."
            )
        if setup.roots.platform == "win32":
            setup.start_on_windows(port_was_given=port_was_given)
        else:
            setup.start_service(port_was_given=port_was_given)
    elif args.refresh_service:
        if not _service_file(setup).is_file():
            raise SetupError(
                "The running gateway is not the background service. Stop it, then run setup again."
            )
        _restart_service(setup, port_was_given=port_was_given)

    outcome = asyncio.run(setup.import_servers(found.planned))
    setup.report_import(outcome)

    exit_code = EXIT_OK
    if targets:
        report = asyncio.run(setup.connect_clients(targets, outcome.imported_ids))
        setup.report_clients(report)
        exit_code = report.exit_code

        server_tool_names = (
            asyncio.run(setup.fetch_server_tool_names(outcome.replaceable))
            if outcome.replaceable and any(r.verification_status == "ok" for r in report.clients)
            else None
        )
        removable = setup.removable_entries(
            outcome, report, server_tool_names=server_tool_names
        )
        if removable and not args.keep_originals:
            names = join_names([e[0].client.spec.display_name for e in removable.values()])
            total = sum(len(entries) for entries in removable.values())
            setup.say()
            if setup.confirm(
                f"Remove the {plural(total, 'original entry', 'original entries')} "
                f"from {names}, so tools are not listed twice? Backups are kept."
            ):
                setup.remove_originals(removable, report)
        if exit_code == EXIT_OK and any(r.verification_tool_count for r in report.clients):
            asyncio.run(setup.mark_setup_completed())
    else:
        setup.say("No supported apps were found to connect.")

    setup.say()
    if setup.roots.platform == "win32":
        setup.say(
            "To have the gateway start whenever you sign in, run this in PowerShell "
            "(not needed if you installed it with -Service):"
        )
        setup.say(f"  {WINDOWS_SERVICE_COMMAND}")
    elif version is not None and not _service_file(setup).is_file():
        setup.say(
            "The gateway was started by hand and stops with its terminal. To run it in the "
            "background, stop it and run `mcp-for-mcp setup` again."
        )
    if targets:
        setup.say("Restart your apps to pick up the change.")
    setup.say(f"Manage servers and permissions at {setup.gateway.base_url}")
    return exit_code


__all__ = ["SetupError", "run_setup"]
