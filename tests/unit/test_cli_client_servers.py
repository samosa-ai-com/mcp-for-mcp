"""Unit tests for finding client-side MCP servers and removing moved entries."""

from __future__ import annotations

import json
import tomllib
from pathlib import Path
from typing import Any

import pytest

from mcp_for_mcp.cli.client_servers import (
    discover_client_servers,
    find_existing_server,
    load_moved_entries,
    record_moved_entries,
    remote_gateway_url,
)
from mcp_for_mcp.cli.onboard_clients import (
    CLIENT_SPECS_BY_ID,
    ClientRoots,
    ConfigMergeError,
    DetectedClient,
    detect_client,
    edit_server_entries,
    read_server_entries,
    remove_server_entries,
    write_client_config,
)

TOKEN = "mfm_" + "a" * 8 + "_" + "b" * 43


def _roots(tmp_path: Path) -> ClientRoots:
    return ClientRoots(
        home_dir=tmp_path, cwd=tmp_path / "cwd", platform="linux", xdg_config_home=tmp_path / "xdg"
    )


def _client(tmp_path: Path, client_id: str, content: dict[str, Any] | str) -> DetectedClient:
    client = detect_client(CLIENT_SPECS_BY_ID[client_id], _roots(tmp_path))
    client.config_path.parent.mkdir(parents=True, exist_ok=True)
    text = content if isinstance(content, str) else json.dumps(content)
    client.config_path.write_text(text, encoding="utf-8")
    return client


def _discover(*clients: DetectedClient):
    return discover_client_servers(clients, server_name="mcp-for-mcp", gateway_port=8765)


def test_same_server_in_two_apps_is_planned_once_and_conflicts_get_a_new_name(
    tmp_path: Path,
) -> None:
    git = {"command": "uvx", "args": ["mcp-server-git"]}
    cursor = _client(
        tmp_path,
        "cursor",
        {"mcpServers": {"git": git, "db": {"command": "db", "env": {"API_KEY": "work-key-1"}}}},
    )
    claude = _client(
        tmp_path,
        "claude-code",
        {
            "mcpServers": {
                "git": {"type": "stdio", **git, "env": {}},
                "db": {"command": "db", "env": {"API_KEY": "home-key-2"}},
            },
            "projects": {"/a": {"mcpServers": {"x": {"command": "x"}}}},
        },
    )
    found = _discover(cursor, claude)
    assert {s.slug: s.client_names for s in found.planned} == {
        "git": ["Cursor", "Claude Code"],
        "db": ["Cursor"],
        "db-2": ["Claude Code"],
    }
    assert found.project_only_count == 1


@pytest.mark.parametrize(
    ("entry", "reason"),
    [
        ({"command": "x", "disabled": True}, "turned off"),
        ({"command": "x", "excludeTools": ["delete"]}, "limits which tools"),
        ({"command": "x", "env": {"K": "${input:key}"}}, "variables"),
        ({"command": "x", "env": {"K": "$GITHUB_TOKEN"}}, "variables"),
        ({"command": "x", "envFile": ".env"}, "envFile"),
        ({"settings": {}}, "no command or URL"),
        ("nonsense", "not readable"),
    ],
)
def test_entries_that_cannot_move_faithfully_are_left_alone(
    tmp_path: Path, entry: Any, reason: str
) -> None:
    found = _discover(_client(tmp_path, "cursor", {"mcpServers": {"x": entry}}))
    assert found.planned == []
    assert reason in found.left_alone[0].reason


def test_gateway_entries_are_never_imported(tmp_path: Path) -> None:
    entries = {
        "mcp-for-mcp": {"url": "http://127.0.0.1:9999/mcp"},
        "renamed": {"url": "http://localhost:8765/p/a/b/mcp"},
        "bridge": {"command": "/x/bin/mcp-for-mcp", "args": ["connect"]},
        "proxy": {"command": "uvx", "args": ["mcp-proxy"], "env": {"T": TOKEN}},
    }
    found = _discover(_client(tmp_path, "cursor", {"mcpServers": entries}))
    assert found.planned == [] and found.left_alone == []


def test_client_specific_layouts_are_understood(tmp_path: Path) -> None:
    clients = [
        _client(tmp_path, "gemini-cli", {"mcpServers": {"g": {"httpUrl": "https://g.dev/mcp"}}}),
        _client(tmp_path, "windsurf", {"mcpServers": {"w": {"serverUrl": "https://w.dev/mcp"}}}),
        _client(
            tmp_path, "zed", '{// c\n"context_servers": {"z": {"command": {"path": "z"}}},}'
        ),
        _client(tmp_path, "opencode", {"mcp": {"o": {"type": "local", "command": ["o", "-v"]}}}),
        _client(tmp_path, "vscode", {"servers": {"v": {"command": "v"}}}),
        _client(tmp_path, "codex", '[mcp_servers.c]\ncommand = "c"\n'),
    ]
    drafts = {s.slug: s.draft for s in _discover(*clients).planned}
    assert drafts["g"].url == "https://g.dev/mcp"
    assert drafts["w"].url == "https://w.dev/mcp"
    assert drafts["z"].command == "z"
    assert (drafts["o"].command, drafts["o"].args) == ("o", ["-v"])
    assert {"v", "c"} <= set(drafts)


def test_remote_gateway_is_recognised(tmp_path: Path) -> None:
    remote = {"mcpServers": {"mcp-for-mcp": {"url": "http://192.168.1.5:8765/mcp"}}}
    client = _client(tmp_path, "cursor", remote)
    assert remote_gateway_url(client, "mcp-for-mcp") == "http://192.168.1.5:8765/mcp"
    assert remote_gateway_url(client, "mcp-for-mcp", own_host="192.168.1.5") is None
    local = {"mcpServers": {"mcp-for-mcp": {"url": "http://127.0.0.1:9000/mcp"}}}
    assert remote_gateway_url(_client(tmp_path, "cursor", local), "mcp-for-mcp") is None


def test_match_with_a_stored_secret_is_not_certain(tmp_path: Path) -> None:
    config = {"mcpServers": {"db": {"command": "db", "env": {"API_KEY": "some-secret-1"}}}}
    draft = _discover(_client(tmp_path, "cursor", config)).planned[0].draft
    server = {
        "slug": "db",
        "transport": "stdio",
        "command": "db",
        "env_refs": {"API_KEY": "${secret:db_api_key}"},
    }
    assert find_existing_server(draft, [server]) == (server, False)
    assert find_existing_server(draft, [{**server, "args": ["-x"]}]) == (None, False)


def test_remove_json_entries_only_when_unchanged(tmp_path: Path) -> None:
    original = {"theme": "dark", "mcpServers": {"a": {"command": "a"}, "b": {"command": "b"}}}
    client = _client(tmp_path, "cursor", original)
    result = remove_server_entries(client, {"a": {"command": "a"}, "b": {"command": "edited"}})
    assert result.changed and result.backup_path is not None
    assert json.loads(result.backup_path.read_text("utf-8")) == original
    assert json.loads(client.config_path.read_text("utf-8")) == {
        "theme": "dark",
        "mcpServers": {"b": {"command": "b"}},
    }


def test_remove_toml_entry_keeps_comments_and_neighbours(tmp_path: Path) -> None:
    text = (
        "# my notes\nmodel = \"x\"\n\n[mcp_servers.a]\ncommand = \"a\"\n"
        "[mcp_servers.a.env]\nK = \"v\"\n\n[mcp_servers.ab]\ncommand = \"ab\"\n"
    )
    client = _client(tmp_path, "codex", text)
    remove_server_entries(client, {"a": read_server_entries(client)["a"]})
    after = client.config_path.read_text("utf-8")
    assert "# my notes" in after
    assert tomllib.loads(after) == {"model": "x", "mcp_servers": {"ab": {"command": "ab"}}}


def test_remove_refuses_inline_toml_it_cannot_edit_safely(tmp_path: Path) -> None:
    text = 'mcp_servers = { a = { command = "a" } }\n'
    client = _client(tmp_path, "codex", text)
    with pytest.raises(ConfigMergeError):
        remove_server_entries(client, {"a": {"command": "a"}})
    assert client.config_path.read_text("utf-8") == text


def test_removing_a_toml_server_keeps_the_comment_of_the_next_one(tmp_path: Path) -> None:
    text = (
        '[mcp_servers.a]\ncommand = "a"\n\n# about b\n[mcp_servers.b]\ncommand = "b"\n'
        '\n# closing note\n'
    )
    client = _client(tmp_path, "codex", text)
    remove_server_entries(client, {"a": {"command": "a"}})
    after = client.config_path.read_text("utf-8")
    assert after == '# about b\n[mcp_servers.b]\ncommand = "b"\n\n# closing note\n'


@pytest.mark.parametrize("client_id", ["codex", "cursor", "zed", "opencode"])
def test_moved_entries_can_be_put_back_without_undoing_later_edits(
    tmp_path: Path, client_id: str
) -> None:
    server = {"command": "a", "env": {"API_KEY": "secret-value-1"}}
    if client_id == "codex":
        text = '[mcp_servers.a]\ncommand = "a"\n[mcp_servers.a.env]\nAPI_KEY = "secret-value-1"\n'
        client = _client(tmp_path, client_id, text)
    else:
        key = {"zed": "context_servers", "opencode": "mcp"}.get(client_id, "mcpServers")
        client = _client(tmp_path, client_id, {key: {"a": server}})
    backup = remove_server_entries(client, {"a": server}).backup_path
    assert backup is not None and read_server_entries(client) == {}

    # The user adds something of their own afterwards.
    if client_id == "codex":
        client.config_path.write_text('model = "new"\n', encoding="utf-8")
    result = edit_server_entries(client, remove={}, restore={backup: ["a", "unknown"]})
    assert result.changed
    assert read_server_entries(client) == {"a": server}
    if client_id == "codex":
        assert tomllib.loads(client.config_path.read_text("utf-8"))["model"] == "new"
    # A name that is in use again is never overwritten.
    assert not edit_server_entries(client, remove={}, restore={backup: ["a"]}).changed


def test_record_of_moved_entries_holds_no_secret(tmp_path: Path) -> None:
    config = {"mcpServers": {"a": {"command": "a", "env": {"API_KEY": "secret-value-1"}}}}
    client = _client(tmp_path, "cursor", config)
    data = tmp_path / "data"
    record_moved_entries(data, client, backup_path=tmp_path / "b1", keys=["a"])
    record_moved_entries(data, client, backup_path=tmp_path / "b2", keys=[])
    [item] = load_moved_entries(data)
    assert (item.client.config_path, item.keys) == (client.config_path, ("a",))
    stored = (data / "moved-entries.json").read_text("utf-8")
    assert "secret-value-1" not in stored
    (data / "moved-entries.json").write_text("{broken", encoding="utf-8")
    with pytest.raises(ValueError, match="damaged"):
        load_moved_entries(data)


OPENCODE_2 = {
    "mcp": {
        "timeout": {"startup": 5000},
        "servers": {
            "web": {"type": "remote", "url": "https://w.dev/mcp"},
            "off": {"type": "local", "command": ["off"], "disabled": True},
        },
        "old": {"type": "local", "command": ["old", "-v"], "enabled": True},
        "mcp-for-mcp": {"type": "remote", "url": "http://127.0.0.1:8765/mcp", "enabled": True},
    }
}


def test_opencode_2_servers_are_found_in_both_places(tmp_path: Path) -> None:
    found = _discover(_client(tmp_path, "opencode", OPENCODE_2))
    assert {server.slug for server in found.planned} == {"web", "old"}
    assert [(item.key, item.reason) for item in found.left_alone] == [("off", "it is turned off")]


def test_gateway_entry_follows_the_opencode_layout_in_use(tmp_path: Path) -> None:
    client = _client(tmp_path, "opencode", OPENCODE_2)
    url = "http://127.0.0.1:8765/p/laptop/opencode/mcp"
    result = write_client_config(client, server_name="mcp-for-mcp", endpoint_url=url, token="t")
    mcp = json.loads(client.config_path.read_text("utf-8"))["mcp"]
    # OpenCode 2 rejects "enabled", and a second copy would list every tool twice.
    assert mcp["servers"]["mcp-for-mcp"] == {
        "type": "remote",
        "url": url,
        "headers": {"Authorization": "Bearer t"},
    }
    assert "mcp-for-mcp" not in mcp
    assert mcp["old"] == OPENCODE_2["mcp"]["old"]
    assert result.changed
    again = write_client_config(client, server_name="mcp-for-mcp", endpoint_url=url, token="t")
    assert not again.changed

    # A server that happens to be called "servers" is still the OpenCode 1 layout.
    old = _client(
        tmp_path, "opencode", {"mcp": {"servers": {"type": "local", "command": ["s"]}}}
    )
    write_client_config(old, server_name="mcp-for-mcp", endpoint_url=url, token="t")
    mcp = json.loads(old.config_path.read_text("utf-8"))["mcp"]
    assert set(mcp) == {"servers", "mcp-for-mcp"} and mcp["mcp-for-mcp"]["enabled"] is True


def test_opencode_2_entries_go_back_to_where_they_were(tmp_path: Path) -> None:
    client = _client(tmp_path, "opencode", OPENCODE_2)
    entries = read_server_entries(client)
    moved = {key: entries[key] for key in ("web", "old")}
    backup = remove_server_entries(client, moved).backup_path
    assert backup is not None and not set(moved) & set(read_server_entries(client))
    edit_server_entries(client, remove={}, restore={backup: ["web", "old"]})
    assert json.loads(client.config_path.read_text("utf-8")) == OPENCODE_2


def test_opencode_1_entry_is_restored_to_a_config_that_moved_to_opencode_2(tmp_path: Path) -> None:
    old = {"type": "local", "command": ["a"], "enabled": True}
    client = _client(tmp_path, "opencode", {"mcp": {"a": old}})
    backup = remove_server_entries(client, {"a": old}).backup_path
    assert backup is not None
    client.config_path.write_text(json.dumps({"mcp": {"servers": {}}}), encoding="utf-8")
    edit_server_entries(client, remove={}, restore={backup: ["a"]})
    assert json.loads(client.config_path.read_text("utf-8")) == {"mcp": {"servers": {}, "a": old}}


def test_moved_local_servers_get_a_process_per_app(tmp_path: Path) -> None:
    config = {"mcpServers": {"b": {"command": "browser"}, "w": {"url": "https://w.dev/mcp"}}}
    drafts = {s.slug: s.draft for s in _discover(_client(tmp_path, "cursor", config)).planned}
    assert drafts["b"].session_mode == "per_session"
    assert drafts["w"].session_mode == "shared_pool"
