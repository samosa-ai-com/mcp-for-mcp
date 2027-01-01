"""Integration tests for `mcp-for-mcp onboard` / `mfm onboard` against a live gateway."""

from __future__ import annotations

import asyncio
import io
import json
import os
import stat
import subprocess
import sys
import tomllib
from pathlib import Path

import httpx

from mcp_for_mcp.app import create_gateway_app
from mcp_for_mcp.auth.admin import AdminAuthService
from mcp_for_mcp.cli.connect import EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.main import _build_parser
from mcp_for_mcp.cli.onboard import run_onboard
from mcp_for_mcp.cli.onboard_clients import ClientRoots
from mcp_for_mcp.db.connection import open_connection
from mcp_for_mcp.db.migrator import run_migrations
from mcp_for_mcp.db.repositories import (
    AccessRuleRepository,
    AdminAuthRepository,
    AdminSessionRepository,
    CapabilityType,
    MachineRepository,
    RuleEffect,
    RuleScopeType,
    SessionMode,
    StartupMode,
    UpstreamServerRepository,
    UpstreamTransport,
)
from tests.integration.conftest import (
    CLI_EXE,
    ECHO_STDIO_SCRIPT,
    MFM_EXE,
    SeededAgentSpec,
    SeededRuleSpec,
    SeededServerSpec,
    make_test_config,
    run_uvicorn_app,
    seed_gateway_entities,
    terminate_process,
    wait_for_healthz,
)


def _parse_onboard(argv: list[str]):
    return _build_parser().parse_args(["onboard", *argv])


def _make_roots(tmp_path: Path) -> ClientRoots:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    cwd = tmp_path / "cwd"
    cwd.mkdir(parents=True, exist_ok=True)
    xdg = tmp_path / "xdg"
    xdg.mkdir(parents=True, exist_ok=True)
    return ClientRoots(
        home_dir=home,
        cwd=cwd,
        platform="linux",
        xdg_config_home=xdg,
        appdata_dir=tmp_path / "appdata",
        codex_home=None,
        path_env="",
    )


async def _setup_admin_password_and_pat(data_dir: Path, password: str) -> str:
    """Configure an admin password and issue a PAT directly in the temp SQLite DB."""
    conn = await open_connection(data_dir / "state.db")
    try:
        svc = AdminAuthService(AdminAuthRepository(conn), AdminSessionRepository(conn))
        await svc.change_password(None, password)
        issued = await svc.issue_pat(label="onboard-test-pat")
        return issued.token
    finally:
        await conn.close()


async def test_onboard_provisioning_loopback_unlocked_and_no_token_leak(
    tmp_path: Path,
) -> None:
    cfg = make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    roots = _make_roots(tmp_path)
    (roots.home_dir / ".cursor").mkdir(parents=True)
    (roots.home_dir / ".codex").mkdir(parents=True)
    assert roots.xdg_config_home is not None
    (roots.xdg_config_home / "zed").mkdir(parents=True)
    zed_cfg = roots.xdg_config_home / "zed" / "settings.json"
    zed_cfg.write_text('// comment\n{"theme": "Ayu",}\n', encoding="utf-8")

    app = create_gateway_app(config=cfg)
    with run_uvicorn_app(app) as base_url:
        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(
                ["--url", base_url, "--machine-slug", "dev-laptop", "--json"]
            ),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_OK, f"stdout={out.getvalue()}\nstderr={err.getvalue()}"

        raw_json = out.getvalue()
        payload = json.loads(raw_json)
        assert payload["mode"] == "provision"
        assert payload["machine"]["slug"] == "dev-laptop"
        assert payload["machine"]["created"] is True
        assert payload["summary"]["configured"] == 3
        assert payload["summary"]["verified_ok"] == 3
        assert payload["summary"]["errors"] == 0

        cursor_data = json.loads((roots.home_dir / ".cursor" / "mcp.json").read_text("utf-8"))
        cursor_auth = cursor_data["mcpServers"]["mcp-for-mcp"]["headers"]["Authorization"]
        cursor_tok = cursor_auth.removeprefix("Bearer ")
        assert cursor_data["mcpServers"]["mcp-for-mcp"]["url"] == (
            f"{base_url}/p/dev-laptop/cursor/mcp"
        )

        codex_data = tomllib.loads((roots.home_dir / ".codex" / "config.toml").read_text("utf-8"))
        codex_tok = codex_data["mcp_servers"]["mcp_for_mcp"]["http_headers"][
            "Authorization"
        ].removeprefix("Bearer ")
        assert codex_data["mcp_servers"]["mcp_for_mcp"]["url"] == (
            f"{base_url}/p/dev-laptop/codex/mcp"
        )

        zed_data = json.loads(zed_cfg.read_text("utf-8"))
        zed_auth = zed_data["context_servers"]["mcp-for-mcp"]["headers"]["Authorization"]
        zed_tok = zed_auth.removeprefix("Bearer ")
        assert zed_data["theme"] == "Ayu"
        assert zed_data["context_servers"]["mcp-for-mcp"]["url"] == (
            f"{base_url}/p/dev-laptop/zed/mcp"
        )

        # Raw client tokens must never appear in stdout or stderr.
        combined_output = raw_json + "\n" + err.getvalue()
        for raw_tok in (cursor_tok, codex_tok, zed_tok):
            assert raw_tok.startswith("mfm_")
            assert raw_tok not in combined_output

        # Verify POSIX 0600 on all written configs containing tokens.
        if os.name == "posix":
            for path in (
                roots.home_dir / ".cursor" / "mcp.json",
                roots.home_dir / ".codex" / "config.toml",
                zed_cfg,
            ):
                assert stat.S_IMODE(path.stat().st_mode) == 0o600

        # Confirm exact client_type mappings in gateway admin API.
        agents = httpx.get(f"{base_url}/api/v1/agents", timeout=5.0).json()["items"]
        by_slug = {a["slug"]: a["client_type"] for a in agents}
        assert by_slug == {"cursor": "cursor", "codex": "codex", "zed": "custom"}

        # Without --grant-all, zero rules exist and tools/list count is 0.
        for c in payload["clients"]:
            assert c["verification"]["status"] == "ok"
            assert c["verification"]["tool_count"] == 0
            assert c["token_issued"] is True
            assert c["token_prefix"] and c["token_prefix"].startswith("mfm_")


async def test_onboard_password_required_without_pat_and_grant_all_preserves_existing_rules(
    tmp_path: Path,
) -> None:
    cfg = make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    # Seed two servers (no live stdio needed for rule semantics) plus one machine with an
    # existing deny rule on server "locked" so --grant-all must NOT overwrite it.
    conn = await open_connection(cfg.db_path)
    try:
        srv_repo = UpstreamServerRepository(conn)
        srv_open = await srv_repo.create(
            slug="srv-open",
            display_name="Open Server",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
            session_mode=SessionMode.SHARED_POOL,
            startup_mode=StartupMode.EAGER,
        )
        srv_locked = await srv_repo.create(
            slug="srv-locked",
            display_name="Locked Server",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
            session_mode=SessionMode.SHARED_POOL,
            startup_mode=StartupMode.EAGER,
        )
        machine = await MachineRepository(conn).create(
            slug="workstation",
            display_name="Workstation",
        )
        await AccessRuleRepository(conn).create(
            scope_type=RuleScopeType.MACHINE,
            scope_id=machine.id,
            server_id=srv_locked.id,
            capability_type=CapabilityType.ALL,
            target_pattern="*",
            effect=RuleEffect.DENY,
        )
    finally:
        await conn.close()

    admin_pat = await _setup_admin_password_and_pat(cfg.data_dir, "Str0ng!AdminPass")

    roots = _make_roots(tmp_path)
    (roots.home_dir / ".cursor").mkdir(parents=True)

    app = create_gateway_app(config=cfg)
    with run_uvicorn_app(app) as base_url:
        # 1. Without admin PAT -> HTTP 401 -> exit 1 with actionable message.
        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(["--url", base_url, "--machine-slug", "workstation", "--json"]),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_ERROR
        fail_data = json.loads(out.getvalue())
        assert "MFM_ADMIN_PAT" in (fail_data["error"] or "")
        assert "--admin-pat" in (fail_data["error"] or "")
        assert "Settings" in (fail_data["error"] or "")
        assert not (roots.home_dir / ".cursor" / "mcp.json").exists()

        # 2. Dry-run with admin PAT -> zero rules/agents/files created, PAT never leaked.
        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(
                [
                    "--url",
                    base_url,
                    "--machine-slug",
                    "workstation",
                    "--admin-pat",
                    admin_pat,
                    "--grant-all",
                    "--dry-run",
                    "--json",
                ]
            ),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_OK
        assert admin_pat not in out.getvalue()
        assert not (roots.home_dir / ".cursor" / "mcp.json").exists()
        hdrs = {"Authorization": f"Bearer {admin_pat}"}
        agents_resp = httpx.get(f"{base_url}/api/v1/agents", headers=hdrs, timeout=5.0)
        assert agents_resp.json()["total"] == 0

        # 3. Real provisioning with --admin-pat and --grant-all.
        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(
                [
                    "--url",
                    base_url,
                    "--machine-slug",
                    "workstation",
                    "--admin-pat",
                    admin_pat,
                    "--grant-all",
                    "--json",
                ]
            ),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_OK, f"stdout={out.getvalue()}\nstderr={err.getvalue()}"
        raw_out = out.getvalue()
        assert admin_pat not in raw_out
        ok_data = json.loads(raw_out)
        assert ok_data["machine"]["created"] is False
        assert ok_data["summary"]["configured"] == 1
        assert ok_data["summary"]["verified_ok"] == 1

        cursor_data = json.loads((roots.home_dir / ".cursor" / "mcp.json").read_text("utf-8"))
        cursor_auth = cursor_data["mcpServers"]["mcp-for-mcp"]["headers"]["Authorization"]
        cursor_tok = cursor_auth.removeprefix("Bearer ")
        assert cursor_tok not in raw_out

        # Machine rule for srv-locked MUST remain deny (not overwritten).
        locked_rules = httpx.get(
            f"{base_url}/api/v1/rules",
            params={
                "scope_type": "machine",
                "scope_id": machine.id,
                "server_id": srv_locked.id,
            },
            headers=hdrs,
            timeout=5.0,
        ).json()["items"]
        assert len(locked_rules) == 1
        assert locked_rules[0]["effect"] == "deny"

        # Machine rule for srv-open MUST be newly created wildcard allow.
        open_rules = httpx.get(
            f"{base_url}/api/v1/rules",
            params={
                "scope_type": "machine",
                "scope_id": machine.id,
                "server_id": srv_open.id,
            },
            headers=hdrs,
            timeout=5.0,
        ).json()["items"]
        assert len(open_rules) == 1
        assert open_rules[0]["capability_type"] == "*"
        assert open_rules[0]["target_pattern"] == "*"
        assert open_rules[0]["effect"] == "allow"

        # Agent gets wildcard allow for both servers since agent had no rules yet.
        assert ok_data["summary"]["rules_added"] == 3
        assert ok_data["summary"]["rules_skipped"] == 1
        skipped = ok_data["rules"]["skipped"][0]
        assert skipped["scope_type"] == "machine"
        assert skipped["server_slug"] == "srv-locked"

        # Mistakenly passing client token as --admin-pat fails with 403 hint and no leak.
        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(
                ["--url", base_url, "--admin-pat", cursor_tok, "--json"]
            ),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_ERROR
        assert cursor_tok not in out.getvalue()
        err_payload = json.loads(out.getvalue())
        assert "client bearer token" in (err_payload["error"] or "").lower()


async def test_onboard_connect_only_mode_idempotent_and_cli_aliases(tmp_path: Path) -> None:
    cfg = make_test_config(tmp_path)
    _, tokens = await seed_gateway_entities(
        cfg,
        servers=(
            SeededServerSpec(
                slug="echo",
                display_name="Echo",
                transport=UpstreamTransport.STDIO,
                command=sys.executable,
                args=(str(ECHO_STDIO_SCRIPT),),
            ),
        ),
        agents=(
            SeededAgentSpec(
                slug="cursor",
                display_name="Cursor",
                rules=(
                    SeededRuleSpec(
                        server_slug="echo",
                        capability_type=CapabilityType.TOOL,
                        target_pattern="*",
                        effect=RuleEffect.ALLOW,
                    ),
                ),
            ),
        ),
        machine_rules=(
            SeededRuleSpec(
                server_slug="echo",
                capability_type=CapabilityType.TOOL,
                target_pattern="*",
                effect=RuleEffect.ALLOW,
            ),
        ),
    )
    raw_token = tokens["cursor"].raw_token
    # Set admin password so any accidental unauthenticated admin call would fail loudly.
    await _setup_admin_password_and_pat(cfg.data_dir, "Str0ng!ConnectOnly")

    home = tmp_path / "cli_home"
    (home / ".cursor").mkdir(parents=True)
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["USERPROFILE"] = str(home)
    env["APPDATA"] = str(tmp_path / "cli_appdata")
    env["XDG_CONFIG_HOME"] = str(tmp_path / "cli_xdg")
    env["MFM_TOKEN"] = raw_token
    env["PATH"] = ""

    app = create_gateway_app(config=cfg)
    with run_uvicorn_app(app) as base_url:
        # First run via `mcp-for-mcp onboard`.
        res1 = subprocess.run(
            [str(CLI_EXE), "onboard", "--url", base_url, "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert res1.returncode == 0, f"stdout={res1.stdout}\nstderr={res1.stderr}"
        assert raw_token not in res1.stdout
        assert raw_token not in res1.stderr
        data1 = json.loads(res1.stdout)
        assert data1["mode"] == "connect"
        assert data1["summary"]["configured"] == 1
        assert data1["summary"]["verified_ok"] == 1
        assert data1["clients"][0]["endpoint_url"] == f"{base_url}/mcp"
        assert data1["clients"][0]["token_issued"] is False

        cfg_file = home / ".cursor" / "mcp.json"
        written = json.loads(cfg_file.read_text("utf-8"))
        assert written["mcpServers"]["mcp-for-mcp"] == {
            "url": f"{base_url}/mcp",
            "headers": {"Authorization": f"Bearer {raw_token}"},
        }

        # Second run via `mfm onboard` alias is strictly idempotent (changed=False, no backup).
        res2 = subprocess.run(
            [str(MFM_EXE), "onboard", "--url", base_url, "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert res2.returncode == 0, f"stdout={res2.stdout}\nstderr={res2.stderr}"
        assert raw_token not in res2.stdout
        data2 = json.loads(res2.stdout)
        assert data2["clients"][0]["changed"] is False
        assert data2["clients"][0]["backup_path"] is None
        assert list((home / ".cursor").glob("mcp.json.mfm.bak-*")) == []

        # `--list-clients` works via both aliases.
        list_res = subprocess.run(
            [str(MFM_EXE), "onboard", "--list-clients"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert list_res.returncode == 0
        assert "cursor" in list_res.stdout


async def test_onboard_grant_all_exposes_live_upstream_tools(tmp_path: Path) -> None:
    from tests.integration.conftest import free_port

    cfg = make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    conn = await open_connection(cfg.db_path)
    try:
        await UpstreamServerRepository(conn).create(
            slug="echo",
            display_name="Echo Stdio",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
            session_mode=SessionMode.SHARED_POOL,
            startup_mode=StartupMode.EAGER,
        )
    finally:
        await conn.close()

    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    gw_env = os.environ.copy()
    gw_env["MFM_DATA_DIR"] = str(cfg.data_dir)

    proc = subprocess.Popen(
        [str(CLI_EXE), "serve", "--host", "127.0.0.1", "--port", str(port)],
        env=gw_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        wait_for_healthz(base_url, proc)
        cli_home = tmp_path / "live_home"
        (cli_home / ".cursor").mkdir(parents=True)
        cli_env = os.environ.copy()
        cli_env["HOME"] = str(cli_home)
        cli_env["USERPROFILE"] = str(cli_home)
        cli_env["APPDATA"] = str(tmp_path / "live_appdata")
        cli_env["XDG_CONFIG_HOME"] = str(tmp_path / "live_xdg")
        cli_env["PATH"] = ""
        cli_env.pop("MFM_TOKEN", None)
        cli_env.pop("MFM_ADMIN_PAT", None)

        res = subprocess.run(
            [
                str(MFM_EXE),
                "onboard",
                "--url",
                base_url,
                "--machine-slug",
                "live-box",
                "--grant-all",
                "--json",
            ],
            env=cli_env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        assert res.returncode == 0, f"stdout={res.stdout}\nstderr={res.stderr}"
        data = json.loads(res.stdout)
        assert data["summary"]["configured"] == 1
        assert data["summary"]["verified_ok"] == 1
        assert data["summary"]["rules_added"] == 2
        assert data["clients"][0]["verification"]["tool_count"] >= 1

        cfg_data = json.loads((cli_home / ".cursor" / "mcp.json").read_text("utf-8"))
        tok = cfg_data["mcpServers"]["mcp-for-mcp"]["headers"]["Authorization"].removeprefix(
            "Bearer "
        )
        assert tok not in res.stdout
        assert tok not in res.stderr
    finally:
        terminate_process(proc)


async def test_onboard_connect_only_explicit_route_preserves_scoped_rules(
    tmp_path: Path,
) -> None:
    cfg = make_test_config(tmp_path)
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    await run_migrations(cfg.db_path)

    conn = await open_connection(cfg.db_path)
    try:
        server = await UpstreamServerRepository(conn).create(
            slug="echo",
            display_name="Echo Stdio",
            transport=UpstreamTransport.STDIO,
            command=sys.executable,
            args_json=json.dumps([str(ECHO_STDIO_SCRIPT)]),
            session_mode=SessionMode.SHARED_POOL,
            startup_mode=StartupMode.EAGER,
        )
        server_id = server.id
    finally:
        await conn.close()

    roots = _make_roots(tmp_path)
    (roots.home_dir / ".cursor").mkdir(parents=True)

    app = create_gateway_app(config=cfg)
    with run_uvicorn_app(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url) as client:
            sync_resp = await client.post(f"/api/v1/servers/{server_id}/sync")
            assert sync_resp.status_code == 200
            m_resp = await client.post(
                "/api/v1/machines",
                json={"slug": "wizard-ws", "display_name": "Wizard WS", "enabled": True},
            )
            assert m_resp.status_code == 201
            machine_id = m_resp.json()["id"]

            a_resp = await client.post(
                f"/api/v1/machines/{machine_id}/agents",
                json={
                    "slug": "wizard-agent",
                    "display_name": "Wizard Agent",
                    "client_type": "cursor",
                    "discovery_mode": "direct",
                    "enabled": True,
                },
            )
            assert a_resp.status_code == 201
            agent_id = a_resp.json()["id"]

            # Scoped rule allowing only the echo server.
            rule_payload = {
                "server_id": server_id,
                "rules": [
                    {
                        "server_id": server_id,
                        "capability_type": "*",
                        "target_pattern": "*",
                        "effect": "allow",
                    }
                ],
            }
            assert (
                await client.put(f"/api/v1/rules/machine/{machine_id}", json=rule_payload)
            ).status_code == 200
            assert (
                await client.put(f"/api/v1/rules/agent/{agent_id}", json=rule_payload)
            ).status_code == 200

            tok_resp = await client.post(
                f"/api/v1/agents/{agent_id}/tokens",
                json={"label": "wizard-token"},
            )
            assert tok_resp.status_code == 201
            client_token = tok_resp.json()["token"]

        out, err = io.StringIO(), io.StringIO()
        rc = await asyncio.to_thread(
            run_onboard,
            _parse_onboard(
                [
                    "--url",
                    base_url,
                    "--client",
                    "cursor",
                    "--machine-slug",
                    "wizard-ws",
                    "--agent-slug",
                    "wizard-agent",
                    "--json",
                ]
            ),
            env={"MFM_TOKEN": client_token},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_OK, f"stdout={out.getvalue()}\nstderr={err.getvalue()}"
        report = json.loads(out.getvalue())
        assert report["mode"] == "connect"
        assert report["clients"][0]["endpoint_url"] == (
            f"{base_url}/p/wizard-ws/wizard-agent/mcp"
        )
        assert report["clients"][0]["verification"]["status"] == "ok"
        assert report["clients"][0]["verification"]["tool_count"] >= 1
        assert client_token not in out.getvalue()

        cfg_data = json.loads((roots.home_dir / ".cursor" / "mcp.json").read_text("utf-8"))
        assert cfg_data["mcpServers"]["mcp-for-mcp"]["url"] == (
            f"{base_url}/p/wizard-ws/wizard-agent/mcp"
        )

        # Existing scoped rules remain intact (still exactly 1 rule on agent).
        async with httpx.AsyncClient(base_url=base_url) as client:
            rules_resp = await client.get(
                "/api/v1/rules",
                params={"scope_type": "agent", "scope_id": agent_id},
            )
            assert rules_resp.status_code == 200
            items = rules_resp.json()["items"]
            assert len(items) == 1
            assert items[0]["server_id"] == server_id
