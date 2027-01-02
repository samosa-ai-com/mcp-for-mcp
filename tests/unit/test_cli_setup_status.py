"""Focused unit tests for `status` exit codes and `setup` service/alias fixes."""

from __future__ import annotations

import asyncio
import io
import json
import os
import subprocess
from argparse import Namespace
from dataclasses import replace
from pathlib import Path

import pytest

from mcp_for_mcp.cli import service as service_mod
from mcp_for_mcp.cli import setup as setup_mod
from mcp_for_mcp.cli import status as status_mod
from mcp_for_mcp.cli.client_servers import ClientEntry, PlannedServer
from mcp_for_mcp.cli.connect import EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.onboard import ClientResult, OnboardReport
from mcp_for_mcp.cli.onboard_clients import (
    CLIENT_SPECS_BY_ID,
    ClientRoots,
    detect_client,
)
from mcp_for_mcp.cli.service import (
    WINDOWS_SERVICE_COMMAND,
    ServiceInstallResult,
    ServiceStatus,
    service_definition_path,
)
from mcp_for_mcp.cli.setup import ImportOutcome, _Setup, run_setup
from mcp_for_mcp.cli.status import run_status
from mcp_for_mcp.config import EnvConfig
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.repositories import AppSettingsRepository, UpstreamTransport
from mcp_for_mcp.engine.namespace import format_namespaced_tool_name
from mcp_for_mcp.importers.parsers import ServerSpecDraft


def _roots(tmp_path: Path) -> ClientRoots:
    return ClientRoots(
        home_dir=tmp_path / "home",
        cwd=tmp_path,
        platform="linux",
        xdg_config_home=tmp_path / "xdg",
    )


def test_status_exits_nonzero_when_installed_service_is_not_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = _roots(tmp_path)
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}
    monkeypatch.setattr(status_mod, "fetch_gateway_version", lambda _url: "1.0.0")
    monkeypatch.setattr(
        status_mod,
        "get_service_status",
        lambda **_kw: ServiceStatus(
            tmp_path / "mcp-for-mcp.service", installed=True, running=False
        ),
    )

    async def _fake_collect(*_args, **_kwargs):
        return {"enabled": 0, "problems": 0, "details": []}, []

    monkeypatch.setattr(status_mod, "_collect", _fake_collect)

    out = io.StringIO()
    rc = run_status(
        Namespace(port=8765, json_output=True),
        env=env,
        roots=roots,
        stdout=out,
        stderr=io.StringIO(),
    )
    assert rc == EXIT_ERROR
    report = json.loads(out.getvalue())
    assert report["ok"] is False
    assert report["service"]["installed"] is True
    assert report["service"]["running"] is False


@pytest.mark.parametrize("platform", ["win32", "linux"])
def test_setup_says_how_to_keep_the_gateway_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, platform: str
) -> None:
    """`setup` cannot install the service on Windows, so it must not say to run it again there."""
    monkeypatch.setattr(setup_mod, "fetch_gateway_version", lambda _url: "1.0.0")
    monkeypatch.setattr(setup_mod, "detect_clients", lambda *_a, **_kw: [])

    async def _no_import(self, _planned):
        return ImportOutcome()

    monkeypatch.setattr(_Setup, "import_servers", _no_import)
    args = Namespace(
        port=None,
        machine_slug="laptop",
        clients=None,
        yes=True,
        dry_run=False,
        service_only=False,
        no_start=False,
        no_service=False,
        refresh_service=False,
        keep_originals=False,
    )
    out = io.StringIO()
    rc = run_setup(
        args,
        env={"MFM_DATA_DIR": str(tmp_path / "data")},
        roots=replace(_roots(tmp_path), platform=platform),
        stdout=out,
        stderr=io.StringIO(),
    )
    assert rc == EXIT_OK
    assert (WINDOWS_SERVICE_COMMAND in out.getvalue()) == (platform == "win32")
    assert ("started by hand" in out.getvalue()) == (platform == "linux")


def _fresh_machine(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str) -> Namespace:
    """No gateway runs yet, no apps are found, and setup itself runs as ``command``."""
    monkeypatch.setattr(setup_mod, "fetch_gateway_version", lambda _url: None)
    monkeypatch.setattr(setup_mod, "_port_in_use", lambda _gateway: False)
    monkeypatch.setattr(setup_mod, "wait_until_healthy", lambda _url: True)
    monkeypatch.setattr(setup_mod, "detect_clients", lambda *_a, **_kw: [])
    monkeypatch.setattr(setup_mod, "resolve_cli_command", lambda: command)

    async def _no_import(self, _planned):
        return ImportOutcome()

    monkeypatch.setattr(_Setup, "import_servers", _no_import)
    return Namespace(
        port=None,
        machine_slug="laptop",
        clients=None,
        yes=True,
        dry_run=False,
        service_only=False,
        no_start=False,
        no_service=False,
        refresh_service=False,
        keep_originals=False,
    )


@pytest.mark.parametrize("platform", ["linux", "win32"])
def test_setup_from_uvx_installs_itself_and_runs_the_gateway_from_there(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, platform: str
) -> None:
    args = _fresh_machine(tmp_path, monkeypatch, "/home/u/.cache/uv/archive-v0/x/bin/mcp-for-mcp")
    installed = tmp_path / "bin" / "mcp-for-mcp"
    started: list[str] = []
    monkeypatch.setattr(setup_mod, "install_for_user", lambda _env, **_kw: installed)
    monkeypatch.setattr(
        setup_mod, "start_windows_gateway", lambda command, **_kw: started.append(command)
    )

    def _install_service(*_a, command: str, **_kw) -> ServiceInstallResult:
        started.append(command)
        return ServiceInstallResult("systemd", tmp_path / "unit")

    monkeypatch.setattr(setup_mod, "install_service", _install_service)
    out, err = io.StringIO(), io.StringIO()

    def _run(**changes: bool) -> int:
        return run_setup(
            Namespace(**{**vars(args), **changes}),
            env={"MFM_DATA_DIR": str(tmp_path / "data"), "PATH": ""},
            roots=replace(_roots(tmp_path), platform=platform),
            stdout=out,
            stderr=err,
        )

    assert _run(dry_run=True) == EXIT_OK
    assert "install mcp-for-mcp for your user" in out.getvalue()
    assert started == []

    assert _run() == EXIT_OK, err.getvalue()
    assert started == [str(installed)]
    assert "uv tool update-shell" in out.getvalue()
    assert ("whenever this computer runs" in out.getvalue()) == (platform == "linux")
    assert (WINDOWS_SERVICE_COMMAND in out.getvalue()) == (platform == "win32")


def test_setup_runs_the_gateway_from_an_existing_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    args = _fresh_machine(tmp_path, monkeypatch, "/home/u/.local/bin/mcp-for-mcp")
    started: list[str] = []
    monkeypatch.setattr(
        setup_mod, "start_windows_gateway", lambda command, **_kw: started.append(command)
    )
    out = io.StringIO()
    rc = run_setup(
        args,
        env={"MFM_DATA_DIR": str(tmp_path / "data")},
        roots=replace(_roots(tmp_path), platform="win32"),
        stdout=out,
        stderr=io.StringIO(),
    )
    assert rc == EXIT_OK
    assert started == ["/home/u/.local/bin/mcp-for-mcp"]
    assert "for your user" not in out.getvalue()


def test_windows_gateway_is_detached_and_does_not_look_in_the_uvx_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[list[str], dict]] = []
    monkeypatch.setattr(
        service_mod.subprocess, "Popen", lambda cmd, **kwargs: calls.append((cmd, kwargs))
    )
    uvx_bin = str(Path("cache") / "archive-v0" / "x" / "Scripts")
    service_mod.start_windows_gateway(
        "mcp-for-mcp.exe",
        env={"PATH": os.pathsep.join([uvx_bin, "node"]), "MFM_PORT": "9000"},
        home=tmp_path,
    )
    (cmd, kwargs) = calls[0]
    assert cmd == ["mcp-for-mcp.exe", "serve"]
    assert kwargs["env"] == {"PATH": "node", "MFM_PORT": "9000"}
    assert kwargs["cwd"] == tmp_path
    assert {kwargs[name] for name in ("stdin", "stdout", "stderr")} == {subprocess.DEVNULL}


@pytest.mark.parametrize("mode", ["service_only", "refresh_service"])
def test_setup_persists_port_on_refresh_service_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    roots = _roots(tmp_path)
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}
    unit_path = service_definition_path(roots.platform, roots.home_dir, env)
    unit_path.parent.mkdir(parents=True, exist_ok=True)
    unit_path.write_text("[Unit]\n", encoding="utf-8")

    monkeypatch.setattr(setup_mod, "fetch_gateway_version", lambda _url: "1.0.0")
    monkeypatch.setattr(setup_mod, "wait_until_healthy", lambda _url: True)
    monkeypatch.setattr(
        setup_mod,
        "install_service",
        lambda *_a, **_kw: ServiceInstallResult("systemd", unit_path),
    )
    monkeypatch.setattr(setup_mod, "detect_clients", lambda *_a, **_kw: [])

    async def _no_import(self, _planned):
        return ImportOutcome()

    monkeypatch.setattr(_Setup, "import_servers", _no_import)

    args = Namespace(
        port=9456,
        machine_slug="laptop",
        clients=None,
        yes=True,
        dry_run=False,
        service_only=(mode == "service_only"),
        no_start=False,
        no_service=False,
        refresh_service=(mode == "refresh_service"),
        keep_originals=False,
    )
    rc = run_setup(args, env=env, roots=roots, stdout=io.StringIO(), stderr=io.StringIO())
    assert rc == EXIT_OK

    cfg = EnvConfig.from_env(env)

    async def _read_saved_port() -> int:
        conn = await open_connection(cfg.db_path)
        try:
            settings = await AppSettingsRepository(conn).get()
            return settings.bind_port
        finally:
            await conn.close()

    assert asyncio.run(_read_saved_port()) == 9456


def test_removable_entries_handles_aliased_long_slugs_and_catalog_map(tmp_path: Path) -> None:
    roots = _roots(tmp_path)
    cursor = detect_client(CLIENT_SPECS_BY_ID["cursor"], roots)
    long_slug_a = "very-long-server-name-alpha"
    long_slug_b = "very-long-server-name-beta"
    orig_tool = "perform_deep_analysis_over_all_repositories_now"
    aliased_a = format_namespaced_tool_name(long_slug_a, orig_tool)
    assert aliased_a.is_aliased
    assert not aliased_a.exposed_name.startswith(f"{long_slug_a}__")

    draft_a = ServerSpecDraft(
        source_key="a",
        slug=long_slug_a,
        display_name=long_slug_a,
        transport=UpstreamTransport.STDIO,
        command="a",
    )
    draft_b = ServerSpecDraft(
        source_key="b",
        slug=long_slug_b,
        display_name=long_slug_b,
        transport=UpstreamTransport.STDIO,
        command="b",
    )
    server_a = PlannedServer(
        slug=long_slug_a,
        draft=draft_a,
        entries=[ClientEntry(cursor, "a", {"command": "a"})],
    )
    server_b = PlannedServer(
        slug=long_slug_b,
        draft=draft_b,
        entries=[ClientEntry(cursor, "b", {"command": "b"})],
    )
    outcome = ImportOutcome(replaceable=[server_a, server_b])
    report = OnboardReport(
        mode="provision",
        dry_run=False,
        gateway_url="http://127.0.0.1:8765",
        server_name="mcp-for-mcp",
        clients=[
            ClientResult(
                id="cursor",
                display_name="Cursor",
                detected=True,
                detection_reasons=[],
                config_path=str(cursor.config_path),
                format="json",
                status="configured",
                verification_status="ok",
                tool_names=[aliased_a.exposed_name],
            )
        ],
    )
    setup = _Setup(
        cfg=EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path / "data")}),
        env={},
        roots=roots,
        gateway=setup_mod.LocalGateway(host="127.0.0.1", port=8765, tls=False),
        admin_pat=None,
        machine=("laptop", "Laptop", "linux"),
        out=io.StringIO(),
        prompt=None,
        runner=None,
    )

    # Exact catalog map avoids confusing server_b with server_a even when slug[:18] collides.
    exact = setup.removable_entries(
        outcome,
        report,
        server_tool_names={long_slug_a: {aliased_a.exposed_name}, long_slug_b: set()},
    )
    assert [e.key for e in exact["cursor"]] == ["a"]

    # Without catalog map, namespace aliasing logic still matches long_slug_a's aliased tool.
    fallback = setup.removable_entries(
        ImportOutcome(replaceable=[server_a]),
        report,
    )
    assert [e.key for e in fallback["cursor"]] == ["a"]

    # Unaliased tool from an 18-char server with "_abcdef" suffix must not match long_slug_a.
    false_positive_report = OnboardReport(
        mode="provision",
        dry_run=False,
        gateway_url="http://127.0.0.1:8765",
        server_name="mcp-for-mcp",
        clients=[
            ClientResult(
                id="cursor",
                display_name="Cursor",
                detected=True,
                detection_reasons=[],
                config_path=str(cursor.config_path),
                format="json",
                status="configured",
                verification_status="ok",
                tool_names=[f"{long_slug_a[:18]}__short_123abc"],
            )
        ],
    )
    assert (
        setup.removable_entries(ImportOutcome(replaceable=[server_a]), false_positive_report) == {}
    )


def test_status_reports_restart_required_network_notice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = _roots(tmp_path)
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}
    monkeypatch.setattr(status_mod, "fetch_gateway_version", lambda _url: "1.0.0")
    monkeypatch.setattr(
        status_mod,
        "get_service_status",
        lambda **_kw: ServiceStatus(
            tmp_path / "mcp-for-mcp.service", installed=True, running=True
        ),
    )

    async def _fake_collect(*_args, **_kwargs):
        return {"enabled": 0, "problems": 0, "details": []}, []

    async def _fake_network(*_args, **_kwargs):
        return {
            "restart_required": True,
            "lan_mode_enabled": True,
            "bind_host": "0.0.0.0",
            "bind_port": 8765,
            "tls_enabled": False,
            "effective_bind_host": "127.0.0.1",
            "effective_bind_port": 8765,
            "effective_scheme": "http",
        }

    monkeypatch.setattr(status_mod, "_collect", _fake_collect)
    monkeypatch.setattr(status_mod, "_check_network_settings", _fake_network)

    out = io.StringIO()
    rc = run_status(
        Namespace(port=8765, json_output=False),
        env=env,
        roots=roots,
        stdout=out,
        stderr=io.StringIO(),
    )
    assert rc == EXIT_ERROR
    text = out.getvalue()
    assert "✗ Network: saved settings require restart" in text
    assert "mcp-for-mcp setup --refresh-service" in text


def test_status_db_fallback_detects_restart_required_without_pat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = _roots(tmp_path)
    data_dir = tmp_path / "data"
    env = {"MFM_DATA_DIR": str(data_dir)}
    cfg = EnvConfig.from_env(env)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)

    async def _seed_port() -> None:
        from mcp_for_mcp.db.migrator import run_migrations

        await run_migrations(cfg.db_path)
        conn = await open_connection(cfg.db_path)
        try:
            await AppSettingsRepository(conn).update(bind_port=9999)
        finally:
            await conn.close()

    asyncio.run(_seed_port())

    monkeypatch.setattr(status_mod, "fetch_gateway_version", lambda _url: "1.0.0")
    monkeypatch.setattr(
        status_mod,
        "get_service_status",
        lambda **_kw: ServiceStatus(
            tmp_path / "mcp-for-mcp.service", installed=False, running=False
        ),
    )

    async def _fake_collect(*_args, **_kwargs):
        return {"enabled": 0, "problems": 0, "details": []}, []

    class _FailApiClient:
        def __init__(self, **_kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return None

        async def request_json(self, *_a, **_kw):
            from mcp_for_mcp.cli.onboard import OnboardApiError

            raise OnboardApiError(401, "unauthorized")

    monkeypatch.setattr(status_mod, "_collect", _fake_collect)
    monkeypatch.setattr(status_mod, "_AdminApiClient", _FailApiClient)

    out = io.StringIO()
    rc = run_status(
        Namespace(port=8765, json_output=True),
        env=env,
        roots=roots,
        stdout=out,
        stderr=io.StringIO(),
    )
    assert rc == EXIT_ERROR
    report = json.loads(out.getvalue())
    assert report["ok"] is False
    assert report["network"]["source"] == "db_fallback"
    assert report["network"]["restart_required"] is True
