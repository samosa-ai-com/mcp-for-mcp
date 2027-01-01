"""Unit tests for `mcp-for-mcp onboard` client detection, config merging, and CLI UX."""

from __future__ import annotations

import io
import json
import os
import stat
import tomllib
from pathlib import Path
from unittest.mock import patch

import pytest

from mcp_for_mcp.cli.connect import EXIT_CONFIG_ERROR, EXIT_ERROR, EXIT_OK
from mcp_for_mcp.cli.main import _build_parser
from mcp_for_mcp.cli.onboard import (
    DEFAULT_ONBOARD_BASE_URL,
    OnboardUsageError,
    resolve_base_url,
    run_onboard,
    sanitize_machine_slug,
    scrub_secrets,
)
from mcp_for_mcp.cli.onboard_clients import (
    ALL_CLIENT_IDS,
    CLIENT_SPECS_BY_ID,
    ClientRoots,
    ConfigMergeError,
    detect_client,
    detect_clients,
    render_merged_config,
    strip_jsonc,
    write_client_config,
)
from mcp_for_mcp.cli.service import resolve_cli_command


def _make_roots(
    tmp_path: Path,
    *,
    platform: str = "linux",
    path_bins: tuple[str, ...] = (),
    with_xdg: bool = True,
    with_codex_home: bool = False,
) -> ClientRoots:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    cwd = tmp_path / "project"
    cwd.mkdir(parents=True, exist_ok=True)
    xdg = tmp_path / "xdg" if with_xdg else None
    appdata = tmp_path / "appdata"
    codex_home = tmp_path / "custom-codex" if with_codex_home else None
    bin_dir = tmp_path / "bin"
    if path_bins:
        bin_dir.mkdir(parents=True, exist_ok=True)
        for name in path_bins:
            on_windows = os.name == "nt"
            exe = bin_dir / (f"{name}.cmd" if on_windows else name)
            if on_windows:
                exe.write_text("@echo off\r\nexit /b 0\r\n", encoding="utf-8")
            else:
                exe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    return ClientRoots(
        home_dir=home,
        cwd=cwd,
        platform=platform,
        xdg_config_home=xdg,
        appdata_dir=appdata,
        codex_home=codex_home,
        path_env=str(bin_dir) if path_bins else "",
    )


def _parse_onboard_args(argv: list[str]):
    return _build_parser().parse_args(["onboard", *argv])


def test_resolve_base_url_and_sanitize_machine_slug() -> None:
    assert resolve_base_url(None, {}) == DEFAULT_ONBOARD_BASE_URL
    assert resolve_base_url(None, {"MFM_GATEWAY_URL": "http://10.0.0.5:9000/"}) == (
        "http://10.0.0.5:9000"
    )
    assert resolve_base_url("http://127.0.0.1:8765/mcp", {}) == "http://127.0.0.1:8765"
    assert resolve_base_url("https://gw.local:8443/sub/mcp/", {}) == (
        "https://gw.local:8443/sub"
    )

    with pytest.raises(OnboardUsageError):
        resolve_base_url("ftp://127.0.0.1:8765", {})
    with pytest.raises(OnboardUsageError):
        resolve_base_url("http://", {})
    with pytest.raises(OnboardUsageError):
        resolve_base_url("http://127.0.0.1:8765?foo=bar", {})

    assert sanitize_machine_slug("My_Dev.Box!!") == "my-dev-box"
    assert sanitize_machine_slug("___") == "local-machine"
    assert sanitize_machine_slug("") == "local-machine"
    long_slug = sanitize_machine_slug("a" * 50)
    assert len(long_slug) == 32
    assert long_slug == "a" * 32


def test_scrub_secrets_redacts_exact_and_pattern_tokens() -> None:
    fake_client = "mfm_abcd1234_" + ("A" * 43)
    fake_pat = "mfm_adm_efgh5678_" + ("B" * 43)
    custom_secret = "super-secret-value-123"
    text = f"tok={fake_client} pat={fake_pat} other={custom_secret}"
    scrubbed = scrub_secrets(text, [custom_secret])
    assert fake_client not in scrubbed
    assert fake_pat not in scrubbed
    assert custom_secret not in scrubbed
    assert scrubbed.count("***REDACTED***") == 3


def test_detection_absent_vs_dir_vs_config_vs_cli_across_platforms(tmp_path: Path) -> None:
    empty_roots = _make_roots(tmp_path / "empty")
    detected = [c for c in detect_clients(empty_roots) if c.detected]
    assert detected == []
    assert len(ALL_CLIENT_IDS) == 11

    # Detect every client via CLI on PATH (except claude-desktop which is dir/file based).
    cli_roots = _make_roots(
        tmp_path / "cli",
        path_bins=(
            "cursor",
            "claude",
            "codex",
            "opencode",
            "code",
            "windsurf",
            "cline",
            "roo",
            "gemini",
            "zed",
        ),
    )
    cli_detected = {c.spec.id: c for c in detect_clients(cli_roots) if c.detected}
    assert set(cli_detected) == set(ALL_CLIENT_IDS) - {"claude-desktop"}
    # PATH-only roo-code must target ~/.roo/mcp.json rather than project CWD.
    assert cli_detected["roo-code"].config_path == cli_roots.home_dir / ".roo" / "mcp.json"

    # Cross-platform paths: macOS and Windows.
    mac_roots = _make_roots(tmp_path / "mac", platform="darwin")
    assert detect_client(CLIENT_SPECS_BY_ID["claude-desktop"], mac_roots).config_path == (
        mac_roots.home_dir
        / "Library"
        / "Application Support"
        / "Claude"
        / "claude_desktop_config.json"
    )
    assert detect_client(CLIENT_SPECS_BY_ID["vscode"], mac_roots).config_path == (
        mac_roots.home_dir / "Library" / "Application Support" / "Code" / "User" / "mcp.json"
    )

    win_roots = _make_roots(tmp_path / "win", platform="win32")
    assert detect_client(CLIENT_SPECS_BY_ID["claude-desktop"], win_roots).config_path == (
        win_roots.appdata / "Claude" / "claude_desktop_config.json"
    )
    assert detect_client(CLIENT_SPECS_BY_ID["opencode"], win_roots).config_path == (
        win_roots.appdata / "opencode" / "opencode.json"
    )
    assert detect_client(CLIENT_SPECS_BY_ID["vscode"], win_roots).config_path == (
        win_roots.appdata / "Code" / "User" / "mcp.json"
    )

    # Linux XDG + CODEX_HOME + existing project .roo/mcp.json + VS Code Cline globalStorage.
    linux_roots = _make_roots(tmp_path / "linux", platform="linux", with_codex_home=True)
    assert linux_roots.xdg_config_home is not None
    assert linux_roots.codex_home is not None
    (linux_roots.xdg_config_home / "Claude").mkdir(parents=True)
    (linux_roots.home_dir / ".cursor").mkdir(parents=True)
    (linux_roots.home_dir / ".claude.json").write_text("{}", encoding="utf-8")
    (linux_roots.codex_home / "config.toml").parent.mkdir(parents=True)
    (linux_roots.codex_home / "config.toml").write_text("", encoding="utf-8")
    (linux_roots.xdg_config_home / "opencode").mkdir(parents=True)
    (linux_roots.xdg_config_home / "Code" / "User").mkdir(parents=True)
    (linux_roots.home_dir / ".codeium" / "windsurf").mkdir(parents=True)
    cline_vscode_cfg = (
        linux_roots.xdg_config_home
        / "Code"
        / "User"
        / "globalStorage"
        / "saoudrizwan.claude-dev"
        / "settings"
        / "cline_mcp_settings.json"
    )
    cline_vscode_cfg.parent.mkdir(parents=True)
    cline_vscode_cfg.write_text("{}", encoding="utf-8")
    roo_project_cfg = linux_roots.cwd / ".roo" / "mcp.json"
    roo_project_cfg.parent.mkdir(parents=True)
    roo_project_cfg.write_text("{}", encoding="utf-8")
    (linux_roots.home_dir / ".gemini").mkdir(parents=True)
    (linux_roots.xdg_config_home / "zed").mkdir(parents=True)

    found = {c.spec.id: c for c in detect_clients(linux_roots)}
    assert all(c.detected for c in found.values())
    assert found["cline"].config_path == cline_vscode_cfg
    assert found["roo-code"].config_path == roo_project_cfg
    assert found["codex"].config_path == linux_roots.codex_home / "config.toml"
    assert found["opencode"].config_path == (
        linux_roots.xdg_config_home / "opencode" / "opencode.json"
    )
    assert found["zed"].config_path == linux_roots.xdg_config_home / "zed" / "settings.json"


def test_json_merge_formats_backup_0600_and_idempotency(tmp_path: Path) -> None:
    roots = _make_roots(tmp_path)
    endpoint = "http://127.0.0.1:8765/p/box/agent/mcp"
    token = "mfm_test1234_secretvalue"

    expected_shapes = {
        "cursor": (
            "mcpServers",
            {"url": endpoint, "headers": {"Authorization": f"Bearer {token}"}},
        ),
        "claude-code": (
            "mcpServers",
            {"type": "http", "url": endpoint, "headers": {"Authorization": f"Bearer {token}"}},
        ),
        "claude-desktop": (
            "mcpServers",
            {
                "command": resolve_cli_command(),
                "args": ["connect", "--url", endpoint],
                "env": {"MFM_TOKEN": token},
            },
        ),
        "opencode": (
            "mcp",
            {
                "type": "remote",
                "url": endpoint,
                "headers": {"Authorization": f"Bearer {token}"},
                "enabled": True,
            },
        ),
        "vscode": (
            "servers",
            {"type": "http", "url": endpoint, "headers": {"Authorization": f"Bearer {token}"}},
        ),
        "windsurf": (
            "mcpServers",
            {"serverUrl": endpoint, "headers": {"Authorization": f"Bearer {token}"}},
        ),
        "cline": (
            "mcpServers",
            {
                "type": "streamableHttp",
                "url": endpoint,
                "headers": {"Authorization": f"Bearer {token}"},
            },
        ),
        "roo-code": (
            "mcpServers",
            {
                "type": "streamable-http",
                "url": endpoint,
                "headers": {"Authorization": f"Bearer {token}"},
            },
        ),
        "gemini-cli": (
            "mcpServers",
            {"httpUrl": endpoint, "headers": {"Authorization": f"Bearer {token}"}},
        ),
    }

    for client_id, (container_key, expected_entry) in expected_shapes.items():
        client = detect_client(CLIENT_SPECS_BY_ID[client_id], roots)
        client.config_path.parent.mkdir(parents=True, exist_ok=True)
        existing_payload = {
            "unrelatedKey": {"nested": [1, 2, 3]},
            container_key: {
                "existing-server": {"command": "echo", "args": ["hi"]},
            },
        }
        client.config_path.write_text(
            json.dumps(existing_payload, indent=2) + "\n",
            encoding="utf-8",
        )
        if os.name == "posix":
            os.chmod(client.config_path, 0o644)

        first = write_client_config(
            client,
            server_name="mcp-for-mcp",
            endpoint_url=endpoint,
            token=token,
        )
        assert first.changed is True
        assert first.backup_path is not None and first.backup_path.is_file()
        assert json.loads(first.backup_path.read_text(encoding="utf-8")) == existing_payload

        merged = json.loads(client.config_path.read_text(encoding="utf-8"))
        assert merged["unrelatedKey"] == {"nested": [1, 2, 3]}
        assert merged[container_key]["existing-server"] == {"command": "echo", "args": ["hi"]}
        assert merged[container_key]["mcp-for-mcp"] == expected_entry

        if os.name == "posix":
            assert stat.S_IMODE(client.config_path.stat().st_mode) == 0o600
            assert stat.S_IMODE(first.backup_path.stat().st_mode) == 0o600

        # Second run with same url & token is a strict no-op (no duplicate entry or backup).
        second = write_client_config(
            client,
            server_name="mcp-for-mcp",
            endpoint_url=endpoint,
            token=token,
        )
        assert second.changed is False
        assert second.backup_path is None
        backups = list(client.config_path.parent.glob(f"{client.config_path.name}.mfm.bak-*"))
        assert len(backups) == 1


def test_toml_merge_preserves_tables_escapes_strings_and_is_idempotent(tmp_path: Path) -> None:
    roots = _make_roots(tmp_path)
    codex = detect_client(CLIENT_SPECS_BY_ID["codex"], roots)
    codex.config_path.parent.mkdir(parents=True, exist_ok=True)
    initial_toml = (
        '# Top-level comment\n'
        'model = "o3"\n'
        'notes = """\n'
        '[mcp_servers.mcp_for_mcp]\n'
        'fake = true\n'
        '"""\n\n'
        '[mcp_servers.other]\n'
        'url = "https://other.example/mcp"\n\n'
        '[mcp_servers.other.http_headers]\n'
        'X-Test = "keep"\n\n'
        '[mcp_servers.mcp_for_mcp]\n'
        'url = "http://old.local/mcp"\n'
        'bearer_token_env_var = "OLD_TOKEN"\n'
    )
    codex.config_path.write_text(initial_toml, encoding="utf-8")

    # Include quotes, backslashes, and tab to verify TOML basic string escaping.
    weird_url = 'http://127.0.0.1:8765/p/a"b/codex\\x/mcp'
    weird_token = 'mfm_tok_"quoted"\\slash\ttab'

    first = write_client_config(
        codex,
        server_name="mcp-for-mcp",
        endpoint_url=weird_url,
        token=weird_token,
    )
    assert first.changed is True
    assert first.backup_path is not None and first.backup_path.is_file()
    raw_after = codex.config_path.read_text(encoding="utf-8")
    assert "# Top-level comment" in raw_after
    assert 'fake = true' in raw_after  # multiline string preserved intact!

    parsed = tomllib.loads(raw_after)
    assert parsed["model"] == "o3"
    assert parsed["mcp_servers"]["other"] == {
        "url": "https://other.example/mcp",
        "http_headers": {"X-Test": "keep"},
    }
    assert parsed["mcp_servers"]["mcp_for_mcp"] == {
        "url": weird_url,
        "http_headers": {"Authorization": f"Bearer {weird_token}"},
    }
    if os.name == "posix":
        assert stat.S_IMODE(codex.config_path.stat().st_mode) == 0o600

    # Idempotent re-run produces no change and no second backup.
    second = write_client_config(
        codex,
        server_name="mcp-for-mcp",
        endpoint_url=weird_url,
        token=weird_token,
    )
    assert second.changed is False
    assert second.backup_path is None

    # Inline table collision must fail safely without overwriting.
    conflict_path = tmp_path / "conflict" / "config.toml"
    conflict_path.parent.mkdir(parents=True)
    conflict_toml = 'mcp_servers = { other = { url = "https://x.test" } }\n'
    conflict_path.write_text(conflict_toml, encoding="utf-8")
    conflict_client = detect_client(
        CLIENT_SPECS_BY_ID["codex"],
        ClientRoots(
            home_dir=tmp_path,
            cwd=tmp_path,
            codex_home=conflict_path.parent,
            path_env="",
        ),
    )
    with pytest.raises(ConfigMergeError):
        write_client_config(
            conflict_client,
            server_name="mcp-for-mcp",
            endpoint_url="http://127.0.0.1:8765/mcp",
            token="mfm_x",
        )
    assert conflict_path.read_text(encoding="utf-8") == conflict_toml


def test_zed_jsonc_strip_merge_backup_and_errors(tmp_path: Path) -> None:
    sample_jsonc = """\
// Zed settings with comments and trailing commas
{
  /* block comment */
  "theme": "One Dark",
  "docs_url": "https://zed.dev/docs/*not-a-comment*/, // keep",
  "features": [
    "ai",
    "git",
  ],
  "context_servers": {
    "existing": {
      "url": "https://example.com/mcp",
    },
  },
}
"""
    stripped = strip_jsonc(sample_jsonc)
    parsed = json.loads(stripped)
    assert parsed["docs_url"] == "https://zed.dev/docs/*not-a-comment*/, // keep"
    assert parsed["features"] == ["ai", "git"]

    roots = _make_roots(tmp_path)
    zed = detect_client(CLIENT_SPECS_BY_ID["zed"], roots)
    zed.config_path.parent.mkdir(parents=True, exist_ok=True)
    zed.config_path.write_text(sample_jsonc, encoding="utf-8")

    res = write_client_config(
        zed,
        server_name="mcp-for-mcp",
        endpoint_url="http://127.0.0.1:8765/p/host/zed/mcp",
        token="mfm_zed_token",
    )
    assert res.changed is True
    assert res.backup_path is not None
    assert "// Zed settings" in res.backup_path.read_text(encoding="utf-8")
    merged = json.loads(zed.config_path.read_text(encoding="utf-8"))
    assert merged["theme"] == "One Dark"
    assert merged["docs_url"] == "https://zed.dev/docs/*not-a-comment*/, // keep"
    assert merged["context_servers"]["existing"] == {"url": "https://example.com/mcp"}
    assert merged["context_servers"]["mcp-for-mcp"] == {
        "url": "http://127.0.0.1:8765/p/host/zed/mcp",
        "headers": {"Authorization": "Bearer mfm_zed_token"},
    }
    if os.name == "posix":
        assert stat.S_IMODE(zed.config_path.stat().st_mode) == 0o600

    # Idempotent re-run does not rewrite and does not chmod an unchanged file.
    if os.name == "posix":
        os.chmod(zed.config_path, 0o644)
    second = write_client_config(
        zed,
        server_name="mcp-for-mcp",
        endpoint_url="http://127.0.0.1:8765/p/host/zed/mcp",
        token="mfm_zed_token",
    )
    assert second.changed is False
    assert second.backup_path is None
    if os.name == "posix":
        assert stat.S_IMODE(zed.config_path.stat().st_mode) == 0o644

    # Unterminated block comment raises ConfigMergeError.
    with pytest.raises(ConfigMergeError):
        strip_jsonc('{"a": 1 /* unterminated')


def test_list_clients_dry_run_client_filter_and_usage_errors(tmp_path: Path) -> None:
    roots = _make_roots(tmp_path)
    (roots.home_dir / ".cursor").mkdir(parents=True)
    (roots.home_dir / ".gemini").mkdir(parents=True)

    # --list-clients --json does not write anything.
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(["--list-clients", "--json"]),
        env={},
        roots=roots,
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    data = json.loads(out.getvalue())
    assert data["mode"] == "list_clients"
    assert set(data["detected_clients"]) == {"cursor", "gemini-cli"}
    assert not (roots.home_dir / ".cursor" / "mcp.json").exists()

    # --dry-run with --token and --client cursor masks token and writes zero files.
    secret_tok = "mfm_dryrun12_" + ("C" * 43)
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(
            ["--dry-run", "--json", "--client", "cursor", "--token", secret_tok]
        ),
        env={},
        roots=roots,
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
    raw_out = out.getvalue()
    assert secret_tok not in raw_out
    dry_data = json.loads(raw_out)
    assert dry_data["mode"] == "connect"
    assert dry_data["dry_run"] is True
    assert [c["id"] for c in dry_data["clients"]] == ["cursor"]
    assert "<REDACTED>" in dry_data["clients"][0]["config_preview"]
    assert not (roots.home_dir / ".cursor" / "mcp.json").exists()
    assert not (roots.home_dir / ".gemini" / "settings.json").exists()

    # Usage errors exit 2.
    bad_cases = [
        ["--url", "ftp://bad"],
        ["--server-name", "BAD_NAME"],
        ["--machine-slug", "Bad_Slug"],
        ["--client", "nonexistent"],
        ["--token", secret_tok, "--grant-all"],
    ]
    for argv in bad_cases:
        out, err = io.StringIO(), io.StringIO()
        rc = run_onboard(_parse_onboard_args(argv), env={}, roots=roots, stdout=out, stderr=err)
        assert rc == EXIT_CONFIG_ERROR, f"Expected exit 2 for {argv}, got {rc}: {err.getvalue()}"

    # Repeated --client flags work alongside multi-arg --client.
    parsed = _parse_onboard_args(["--client", "cursor", "--client", "codex", "zed"])
    assert parsed.clients == ["cursor", "codex", "zed"]

    # Invalid JSON in one client does not block configuring another client.
    cursor_cfg = roots.home_dir / ".cursor" / "mcp.json"
    cursor_cfg.write_text("{not valid json", encoding="utf-8")
    out, err = io.StringIO(), io.StringIO()
    with patch(
        "mcp_for_mcp.cli.onboard.verify_mcp_endpoint",
        return_value=(True, 2, None),
    ):
        rc = run_onboard(
            _parse_onboard_args(["--json", "--token", secret_tok]),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
    assert rc == EXIT_ERROR
    assert secret_tok not in out.getvalue()
    assert cursor_cfg.read_text(encoding="utf-8") == "{not valid json"
    res = json.loads(out.getvalue())
    by_id = {c["id"]: c for c in res["clients"]}
    assert by_id["cursor"]["status"] == "error"
    assert by_id["gemini-cli"]["status"] == "configured"
    assert by_id["gemini-cli"]["verification"]["status"] == "ok"
    assert by_id["gemini-cli"]["verification"]["tool_count"] == 2
    assert (roots.home_dir / ".gemini" / "settings.json").is_file()


def test_render_merged_config_opencode_new_file_includes_schema(tmp_path: Path) -> None:
    roots = _make_roots(tmp_path)
    opencode = detect_client(CLIENT_SPECS_BY_ID["opencode"], roots)
    rendered = render_merged_config(
        opencode,
        existing_text=None,
        server_name="mcp-for-mcp",
        endpoint_url="http://127.0.0.1:8765/mcp",
        token="mfm_tok",
    )
    parsed = json.loads(rendered)
    assert parsed["$schema"] == "https://opencode.ai/config.json"
    assert parsed["mcp"]["mcp-for-mcp"] == {
        "type": "remote",
        "url": "http://127.0.0.1:8765/mcp",
        "headers": {"Authorization": "Bearer mfm_tok"},
        "enabled": True,
    }


def test_onboard_agent_slug_validation_and_connect_only_route(tmp_path: Path) -> None:
    roots = _make_roots(tmp_path)
    (roots.home_dir / ".cursor").mkdir(parents=True)
    (roots.home_dir / ".codex").mkdir(parents=True)
    secret_tok = "mfm_12345678_" + ("x" * 43)

    # Invalid --agent-slug exits 2.
    for bad_slug in ["Bad_Slug", "a" * 33, "bad space"]:
        out, err = io.StringIO(), io.StringIO()
        rc = run_onboard(
            _parse_onboard_args(["--client", "cursor", "--agent-slug", bad_slug]),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_CONFIG_ERROR
        assert "Invalid --agent-slug" in err.getvalue()
    # Leading hyphen passed via --agent-slug=-leading also exits 2.
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(["--client", "cursor", "--agent-slug=-leading"]),
        env={},
        roots=roots,
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_CONFIG_ERROR
    assert "Invalid --agent-slug" in err.getvalue()

    # Multiple clients or omitted --client with >1 detected rejects --agent-slug (exit 2).
    for argv in [
        ["--agent-slug", "custom-agent"],
        ["--client", "cursor", "codex", "--agent-slug", "custom-agent"],
        ["--client", "cursor", "--token", secret_tok, "--agent-slug", "custom-agent"],
    ]:
        out, err = io.StringIO(), io.StringIO()
        rc = run_onboard(
            _parse_onboard_args(argv),
            env={},
            roots=roots,
            stdout=out,
            stderr=err,
        )
        assert rc == EXIT_CONFIG_ERROR, f"Expected exit 2 for {argv}, got {rc}: {err.getvalue()}"

    # Provisioning dry-run uses custom --agent-slug in endpoint URL.
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(
            [
                "--url",
                "http://127.0.0.1:8765",
                "--client",
                "cursor",
                "--machine-slug",
                "my-ws",
                "--agent-slug",
                "custom-agent",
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
    prov_report = json.loads(out.getvalue())
    assert prov_report["clients"][0]["agent_slug"] == "custom-agent"
    assert prov_report["clients"][0]["endpoint_url"] == (
        "http://127.0.0.1:8765/p/my-ws/custom-agent/mcp"
    )

    # Connect-only with both --machine-slug and --agent-slug writes explicit route.
    out, err = io.StringIO(), io.StringIO()
    with patch(
        "mcp_for_mcp.cli.onboard.verify_mcp_endpoint",
        return_value=(True, 1, None),
    ) as mock_verify:
        rc = run_onboard(
            _parse_onboard_args(
                [
                    "--url",
                    "http://127.0.0.1:8765",
                    "--client",
                    "cursor",
                    "--machine-slug",
                    "my-ws",
                    "--agent-slug",
                    "custom-agent",
                    "--json",
                ]
            ),
            env={"MFM_TOKEN": secret_tok},
            roots=roots,
            stdout=out,
            stderr=err,
        )
    assert rc == EXIT_OK
    conn_report = json.loads(out.getvalue())
    assert conn_report["clients"][0]["endpoint_url"] == (
        "http://127.0.0.1:8765/p/my-ws/custom-agent/mcp"
    )
    assert conn_report["clients"][0]["agent_slug"] == "custom-agent"
    assert mock_verify.call_args.kwargs["endpoint_url"] == (
        "http://127.0.0.1:8765/p/my-ws/custom-agent/mcp"
    )
    cursor_cfg = json.loads((roots.home_dir / ".cursor" / "mcp.json").read_text("utf-8"))
    assert cursor_cfg["mcpServers"]["mcp-for-mcp"]["url"] == (
        "http://127.0.0.1:8765/p/my-ws/custom-agent/mcp"
    )

    # Connect-only without --agent-slug still writes unified /mcp route.
    out, err = io.StringIO(), io.StringIO()
    with patch(
        "mcp_for_mcp.cli.onboard.verify_mcp_endpoint",
        return_value=(True, 1, None),
    ):
        rc = run_onboard(
            _parse_onboard_args(
                [
                    "--url",
                    "http://127.0.0.1:8765",
                    "--client",
                    "cursor",
                    "--json",
                ]
            ),
            env={"MFM_TOKEN": secret_tok},
            roots=roots,
            stdout=out,
            stderr=err,
        )
    assert rc == EXIT_OK
    default_report = json.loads(out.getvalue())
    assert default_report["clients"][0]["endpoint_url"] == "http://127.0.0.1:8765/mcp"

    # Connect-only with --machine-slug but no --agent-slug exits 2.
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(
            [
                "--url",
                "http://127.0.0.1:8765",
                "--client",
                "cursor",
                "--machine-slug",
                "my-ws",
            ]
        ),
        env={"MFM_TOKEN": secret_tok},
        roots=roots,
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_CONFIG_ERROR
    assert "--machine-slug in connect-only mode requires --agent-slug" in err.getvalue()

    # --list-clients ignores --machine-slug/--agent-slug target-count checks cleanly.
    out, err = io.StringIO(), io.StringIO()
    rc = run_onboard(
        _parse_onboard_args(["--list-clients", "--agent-slug", "custom-agent"]),
        env={},
        roots=roots,
        stdout=out,
        stderr=err,
    )
    assert rc == EXIT_OK
