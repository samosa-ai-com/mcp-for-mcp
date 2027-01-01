"""CLI command ``mcp-for-mcp status``: is everything on this machine working?

Shows the gateway, its background service, its servers, and which local apps are connected.
Read-only.

Exit codes:
    0: The gateway runs, and nothing needs attention.
    1: The gateway is not running, or a server or connected app has a problem.
    2: Invalid configuration.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sqlite3
import sys
from collections.abc import Mapping
from typing import Any, TextIO

import httpx

from mcp_for_mcp.cli.client_servers import local_gateway_entries, remote_gateway_url
from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.console import join_names, plural, write_line
from mcp_for_mcp.cli.onboard import (
    _MFM_TOKEN_PATTERN_RE,
    DEFAULT_SERVER_NAME,
    OnboardApiError,
    _AdminApiClient,
    _resolve_env_value,
    verify_mcp_endpoint,
)
from mcp_for_mcp.cli.onboard_clients import (
    ClientRoots,
    ConfigMergeError,
    DetectedClient,
    detect_clients,
)
from mcp_for_mcp.cli.service import (
    CommandRunner,
    LocalGateway,
    fetch_gateway_version,
    get_service_status,
    resolve_local_gateway,
)
from mcp_for_mcp.config import EnvConfig

_PROBLEM_STATES = frozenset({"failed", "degraded"})


def _find_url(raw: Any) -> str | None:
    if isinstance(raw, str):
        return raw if raw.startswith(("http://", "https://")) else None
    values = raw.values() if isinstance(raw, Mapping) else raw if isinstance(raw, list) else ()
    return next((url for url in map(_find_url, values) if url), None)


async def _check_app(
    client: DetectedClient, gateway: LocalGateway, *, running: bool
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "id": client.spec.id,
        "name": client.spec.display_name,
        "state": "not_connected",
        "tool_count": None,
        "detail": None,
    }
    try:
        entries = local_gateway_entries(
            client, DEFAULT_SERVER_NAME, own_host=gateway.host, port=gateway.port
        )
        other = remote_gateway_url(client, DEFAULT_SERVER_NAME, own_host=gateway.host)
    except ConfigMergeError as exc:
        return result | {"state": "error", "detail": f"its config cannot be read: {exc}"}
    if not entries:
        return result | ({"state": "other_gateway", "detail": other} if other else {})
    if not running:
        return result | {"state": "waiting"}
    entry = next(iter(entries.values()))
    url = _find_url(entry)
    token = _MFM_TOKEN_PATTERN_RE.search(json.dumps(entry))
    if url is None or token is None:
        return result | {"state": "error", "detail": "its entry has no access token"}
    ok, count, error = await verify_mcp_endpoint(endpoint_url=url, token=token.group(0))
    if not ok:
        return result | {"state": "error", "detail": error}
    return result | {"state": "connected", "tool_count": count}


async def _check_servers(gateway: LocalGateway, admin_pat: str | None) -> dict[str, Any]:
    """Return server health; names and errors need admin access, totals do not."""
    try:
        async with _AdminApiClient(
            base_url=gateway.base_url,
            admin_pat=admin_pat,
            secrets_to_scrub=[admin_pat] if admin_pat else [],
        ) as api:
            servers = await api.list_servers()
    except OnboardApiError:
        try:
            async with httpx.AsyncClient(verify=False, trust_env=False, timeout=5.0) as http:
                totals = (await http.get(f"{gateway.base_url}/readyz")).json()["upstreams"]
            return {
                "enabled": int(totals["enabled"]),
                "problems": int(totals["failed"]) + int(totals["degraded"]),
                "details": None,
            }
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return {"enabled": 0, "problems": 0, "details": None}
    details = []
    for server in servers:
        if not server.get("enabled"):
            continue
        runtime = server.get("runtime") or {}
        details.append(
            {
                "slug": server.get("slug"),
                "state": runtime.get("health_state"),
                "tool_count": runtime.get("tool_count"),
                "error": runtime.get("last_error"),
            }
        )
    return {
        "enabled": len(details),
        "problems": sum(1 for item in details if item["state"] in _PROBLEM_STATES),
        "details": details,
    }


def _read_saved_network_settings(cfg: EnvConfig | None) -> dict[str, Any] | None:
    """Read persisted network settings from local SQLite when admin API is unavailable."""
    if cfg is None or not cfg.db_path.is_file():
        return None
    try:
        conn = sqlite3.connect(f"{cfg.db_path.absolute().as_uri()}?mode=ro", uri=True)
        try:
            row = conn.execute(
                "SELECT bind_host, bind_port, tls_enabled, lan_mode_enabled "
                "FROM app_settings WHERE id = 1"
            ).fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return None
    if row is None:
        return None
    return {
        "bind_host": str(row[0]),
        "bind_port": int(row[1]),
        "tls_enabled": bool(row[2]),
        "lan_mode_enabled": bool(row[3]),
    }


async def _check_network_settings(
    gateway: LocalGateway,
    admin_pat: str | None,
    cfg: EnvConfig | None = None,
) -> dict[str, Any] | None:
    """Return runtime/saved network status, falling back to local DB without admin access."""
    try:
        async with _AdminApiClient(
            base_url=gateway.base_url,
            admin_pat=admin_pat,
            secrets_to_scrub=[admin_pat] if admin_pat else [],
        ) as api:
            settings = await api.request_json("GET", "/api/v1/settings")
        network_info = settings.get("network_info")
        if isinstance(network_info, Mapping):
            return {
                "source": "api",
                "restart_required": bool(network_info.get("restart_required", False)),
                "lan_mode_enabled": bool(settings.get("lan_mode_enabled", False)),
                "bind_host": settings.get("bind_host"),
                "bind_port": settings.get("bind_port"),
                "tls_enabled": bool(settings.get("tls_enabled", False)),
                "effective_bind_host": network_info.get("effective_bind_host"),
                "effective_bind_port": network_info.get("effective_bind_port"),
                "effective_scheme": network_info.get("effective_scheme"),
            }
    except OnboardApiError:
        pass

    saved = _read_saved_network_settings(cfg)
    if saved is None:
        return None
    restart_required = (
        saved["bind_port"] != gateway.port or saved["tls_enabled"] != gateway.tls
    )
    return {
        "source": "db_fallback",
        "restart_required": restart_required,
        "lan_mode_enabled": saved["lan_mode_enabled"],
        "bind_host": saved["bind_host"],
        "bind_port": saved["bind_port"],
        "tls_enabled": saved["tls_enabled"],
        "effective_bind_host": None,
        "effective_bind_port": gateway.port,
        "effective_scheme": "https" if gateway.tls else "http",
    }


async def _collect(
    gateway: LocalGateway, clients: list[DetectedClient], admin_pat: str | None, *, running: bool
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    apps = asyncio.gather(*(_check_app(client, gateway, running=running) for client in clients))
    servers = await _check_servers(gateway, admin_pat) if running else None
    return servers, list(await apps)


def _print_human(report: dict[str, Any], out: TextIO, *, platform: str) -> None:
    gateway, service, servers = report["gateway"], report["service"], report["servers"]

    if gateway["running"]:
        write_line(out, f"✓ Gateway: running at {gateway['url']} (v{gateway['version']})")
    else:
        write_line(out, f"✗ Gateway: not running at {gateway['url']}")

    if service["running"]:
        write_line(out, "✓ Background service: running")
    elif service["installed"]:
        write_line(out, "✗ Background service: installed, but not running")
    elif not platform.startswith("win"):
        write_line(out, "- Background service: not installed")

    network = report.get("network")
    if isinstance(network, Mapping) and network.get("restart_required"):
        write_line(
            out,
            "✗ Network: saved settings require restart "
            "(run mcp-for-mcp setup --refresh-service or restart mcp-for-mcp serve)",
        )

    if servers is not None:
        total, problems = servers["enabled"], servers["problems"]
        starting = [
            item["slug"] for item in servers["details"] or [] if item["state"] == "starting"
        ]
        if not total:
            write_line(out, "- Servers: none yet")
        elif not problems:
            mark = "-" if starting else "✓"
            write_line(out, f"{mark} Servers: {total - len(starting)} of {total} working")
        else:
            working = total - problems - len(starting)
            write_line(out, f"✗ Servers: {working} of {total} working")
        if starting:
            write_line(out, f"    still starting: {join_names(starting)}")
        for item in servers["details"] or []:
            if item["state"] in _PROBLEM_STATES:
                error = str(item["error"] or item["state"]).strip().splitlines()[0]
                write_line(out, f"    {item['slug']}: {error}")

    for app in report["apps"]:
        name = app["name"]
        if app["state"] == "connected":
            tools = plural(app["tool_count"] or 0, "tool")
            write_line(out, f"✓ {name}: connected, {tools}")
        elif app["state"] == "error":
            write_line(out, f"✗ {name}: {app['detail']}")
        elif app["state"] == "waiting":
            write_line(out, f"- {name}: set up, waiting for the gateway")
        elif app["state"] == "other_gateway":
            write_line(out, f"- {name}: uses another gateway ({app['detail']})")
        else:
            write_line(out, f"- {name}: not connected")

    if not gateway["running"]:
        write_line(out, "\nStart it with: mcp-for-mcp setup")
    elif servers is not None and servers["details"] is None and servers["problems"]:
        write_line(out, "\nSet MFM_ADMIN_PAT to see which servers have a problem.")


def run_status(
    args: argparse.Namespace,
    *,
    env: Mapping[str, str] | None = None,
    roots: ClientRoots | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    runner: CommandRunner | None = None,
) -> int:
    """CLI handler for ``mcp-for-mcp status``."""
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    try:
        cfg = EnvConfig.from_env(env)
    except ValueError as exc:
        err.write(f"mcp-for-mcp status: {exc}\n")
        return EXIT_CONFIG_ERROR

    active_roots = ClientRoots.from_env(env) if roots is None else roots
    gateway = resolve_local_gateway(cfg, args.port)
    version = fetch_gateway_version(gateway.base_url)
    service = get_service_status(
        env=os.environ if env is None else env,
        home=active_roots.home_dir,
        platform=active_roots.platform,
        runner=runner,
    )
    clients = [client for client in detect_clients(active_roots) if client.detected]
    admin_pat = _resolve_env_value(None, "MFM_ADMIN_PAT", env)
    servers, apps = asyncio.run(
        _collect(
            gateway,
            clients,
            admin_pat,
            running=version is not None,
        )
    )
    network = (
        asyncio.run(_check_network_settings(gateway, admin_pat, cfg))
        if version is not None
        else None
    )
    service_ok = not service.installed or service.running
    restart_pending = isinstance(network, Mapping) and bool(network.get("restart_required"))
    healthy = (
        version is not None
        and service_ok
        and not restart_pending
        and not (servers and servers["problems"])
        and not any(app["state"] == "error" for app in apps)
    )
    report: dict[str, Any] = {
        "ok": healthy,
        "gateway": {
            "running": version is not None,
            "url": gateway.base_url,
            "version": version,
        },
        "service": {
            "installed": service.installed,
            "running": service.running,
            "path": str(service.path) if service.installed else None,
        },
        "network": network,
        "servers": servers,
        "apps": apps,
    }
    if args.json_output:
        write_line(out, json.dumps(report, indent=2))
    else:
        _print_human(report, out, platform=active_roots.platform)
    return EXIT_OK if healthy else EXIT_ERROR


__all__ = ["run_status"]
