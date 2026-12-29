"""Client Config Snippets router."""

from __future__ import annotations

import ipaddress
import json
import re
import socket
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Request
from pydantic import BaseModel

from mcp_for_mcp.api.deps import AdminAuthDep, get_db_conn
from mcp_for_mcp.api.errors import ApiError
from mcp_for_mcp.db.repositories import (
    AgentRepository,
    AppSettingsRepository,
    ClientTokenRepository,
    MachineRepository,
)
from mcp_for_mcp.http.security import detect_lan_hosts

router = APIRouter(prefix="/agents", tags=["snippets"])

TOKEN_PLACEHOLDER = "<YOUR_MFM_TOKEN>"
_SERVER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")


class CandidateBaseUrlDTO(BaseModel):
    label: str
    url: str
    kind: Literal["lan_ip", "mdns", "loopback", "https"]


class ClientSnippetDTO(BaseModel):
    id: str
    client: str
    variant: str
    title: str
    file_path_hint: str
    language: Literal["json", "bash", "toml"]
    content: str
    notes: str | None = None


class AgentSnippetsResponseDTO(BaseModel):
    agent_id: str
    agent_slug: str
    agent_display_name: str
    machine_id: str
    machine_slug: str
    machine_display_name: str
    client_type: str
    base_url: str
    endpoint_url: str
    explicit_endpoint_url: str
    sse_endpoint_url: str
    route_style: Literal["unified", "explicit"]
    token_placeholder: str
    active_token_prefix: str | None = None
    candidate_base_urls: list[CandidateBaseUrlDTO]
    snippets: list[ClientSnippetDTO]


def _validate_base_url(raw_url: str) -> str:
    cleaned = raw_url.strip()
    if not (cleaned.startswith("http://") or cleaned.startswith("https://")):
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "base_url must start with http:// or https://",
            details={"field": "base_url"},
        )
    parts = urlsplit(cleaned)
    if not parts.netloc:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "base_url must include a host",
            details={"field": "base_url"},
        )
    if parts.query or parts.fragment:
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            "base_url must not contain query parameters or fragments",
            details={"field": "base_url"},
        )
    return cleaned.rstrip("/")


def _discover_candidate_base_urls(request: Request) -> list[CandidateBaseUrlDTO]:
    bind_port = int(getattr(request.app.state, "bind_port", 8765))
    raw_scheme = str(getattr(request.app.state, "effective_scheme", "http"))
    scheme = "https" if raw_scheme == "https" else "http"

    candidates: list[CandidateBaseUrlDTO] = []
    detected_hosts = detect_lan_hosts()
    lan_ips: list[str] = []
    mdns_host: str | None = None

    for host in detected_hosts:
        if host.endswith(".local") and mdns_host is None:
            mdns_host = host
            continue
        try:
            addr = ipaddress.ip_address(host)
            if not addr.is_loopback:
                lan_ips.append(str(addr))
        except ValueError:
            continue

    if mdns_host is None:
        try:
            hostname = socket.gethostname().strip()
        except OSError:
            hostname = ""
        if hostname and "." not in hostname:
            mdns_host = f"{hostname.lower()}.local"

    for ip_str in lan_ips:
        host_fmt = f"[{ip_str}]" if ":" in ip_str else ip_str
        candidates.append(
            CandidateBaseUrlDTO(
                label="LAN IP",
                url=f"{scheme}://{host_fmt}:{bind_port}",
                kind="https" if scheme == "https" else "lan_ip",
            )
        )
    if mdns_host is not None:
        candidates.append(
            CandidateBaseUrlDTO(
                label="mDNS (.local)",
                url=f"{scheme}://{mdns_host}:{bind_port}",
                kind="https" if scheme == "https" else "mdns",
            )
        )
    candidates.append(
        CandidateBaseUrlDTO(
            label="Localhost",
            url=f"{scheme}://127.0.0.1:{bind_port}",
            kind="https" if scheme == "https" else "loopback",
        )
    )
    return candidates


def _is_token_active(revoked_at: str | None, expires_at: str | None) -> bool:
    if revoked_at is not None:
        return False
    if expires_at is None:
        return True
    try:
        exp_dt = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        return exp_dt > datetime.now(UTC)
    except ValueError:
        return False


def _render_snippets(
    *,
    endpoint_url: str,
    server_name: str,
) -> list[ClientSnippetDTO]:
    toml_key = server_name.replace("-", "_")

    cursor_json = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    claude_code_cmd = (
        f"claude mcp add --transport http {server_name} {endpoint_url} "
        f'--header "Authorization: Bearer {TOKEN_PLACEHOLDER}"'
    )

    claude_desktop_remote = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    claude_desktop_stdio = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "command": "mcp-for-mcp",
                    "args": ["connect", "--url", endpoint_url],
                    "env": {"MFM_TOKEN": TOKEN_PLACEHOLDER},
                }
            }
        },
        indent=2,
    )

    claude_desktop_uvx = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "command": "uvx",
                    "args": ["mcp-proxy", "--transport", "streamablehttp", endpoint_url],
                    "env": {"API_ACCESS_TOKEN": TOKEN_PLACEHOLDER},
                }
            }
        },
        indent=2,
    )

    codex_env_toml = (
        f'# Set MFM_TOKEN="{TOKEN_PLACEHOLDER}" in your shell profile (never commit tokens).\n'
        f"[mcp_servers.{toml_key}]\n"
        f'url = "{endpoint_url}"\n'
        'bearer_token_env_var = "MFM_TOKEN"\n'
    )

    codex_headers_toml = (
        f"[mcp_servers.{toml_key}]\n"
        f'url = "{endpoint_url}"\n\n'
        f"[mcp_servers.{toml_key}.http_headers]\n"
        f'Authorization = "Bearer {TOKEN_PLACEHOLDER}"\n'
    )

    opencode_json = json.dumps(
        {
            "$schema": "https://opencode.ai/config.json",
            "mcp": {
                server_name: {
                    "type": "remote",
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                    "enabled": True,
                }
            },
        },
        indent=2,
    )

    windsurf_json = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "serverUrl": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    vscode_json = json.dumps(
        {
            "servers": {
                server_name: {
                    "type": "http",
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    cline_json = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "type": "streamableHttp",
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    roo_code_json = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "type": "streamable-http",
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    gemini_cli_json = json.dumps(
        {
            "mcpServers": {
                server_name: {
                    "httpUrl": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    zed_json = json.dumps(
        {
            "context_servers": {
                server_name: {
                    "url": endpoint_url,
                    "headers": {
                        "Authorization": f"Bearer {TOKEN_PLACEHOLDER}",
                    },
                }
            }
        },
        indent=2,
    )

    curl_cmd = (
        f'curl -sS -X POST "{endpoint_url}" \\\n'
        f'  -H "Content-Type: application/json" \\\n'
        f'  -H "Accept: application/json, text/event-stream" \\\n'
        f'  -H "Authorization: Bearer {TOKEN_PLACEHOLDER}" \\\n'
        '  -d \'{"jsonrpc":"2.0","id":1,"method":"initialize",'
        '"params":{"protocolVersion":"2025-11-25","capabilities":{},'
        '"clientInfo":{"name":"curl-verify","version":"1.0.0"}}}\''
    )

    return [
        ClientSnippetDTO(
            id="cursor",
            client="cursor",
            variant="remote_http",
            title="Cursor",
            file_path_hint="~/.cursor/mcp.json or .cursor/mcp.json",
            language="json",
            content=cursor_json,
        ),
        ClientSnippetDTO(
            id="claude_code",
            client="claude_code",
            variant="cli",
            title="Claude Code CLI",
            file_path_hint="Run in terminal (stores in ~/.claude.json)",
            language="bash",
            content=claude_code_cmd,
        ),
        ClientSnippetDTO(
            id="claude_desktop_remote",
            client="claude_desktop",
            variant="remote_http",
            title="Claude Desktop (Remote HTTP)",
            file_path_hint=(
                "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) · "
                "%APPDATA%\\Claude\\claude_desktop_config.json (Windows)"
            ),
            language="json",
            content=claude_desktop_remote,
        ),
        ClientSnippetDTO(
            id="claude_desktop_stdio",
            client="claude_desktop",
            variant="stdio_connect",
            title="Claude Desktop (Stdio via mcp-for-mcp connect)",
            file_path_hint="claude_desktop_config.json",
            language="json",
            content=claude_desktop_stdio,
            notes="Pass MFM_TOKEN via env rather than --token in args so it never appears in ps.",
        ),
        ClientSnippetDTO(
            id="claude_desktop_uvx_proxy",
            client="claude_desktop",
            variant="stdio_uvx_proxy",
            title="Claude Desktop (Stdio Fallback via uvx mcp-proxy)",
            file_path_hint="claude_desktop_config.json (zero-install client machine fallback)",
            language="json",
            content=claude_desktop_uvx,
        ),
        ClientSnippetDTO(
            id="windsurf",
            client="windsurf",
            variant="remote_http",
            title="Windsurf",
            file_path_hint="~/.codeium/windsurf/mcp_config.json",
            language="json",
            content=windsurf_json,
            notes=(
                'Uses "serverUrl" for remote HTTP/SSE endpoints in '
                "~/.codeium/windsurf/mcp_config.json (newer builds also accept \"url\")."
            ),
        ),
        ClientSnippetDTO(
            id="vscode",
            client="vscode",
            variant="remote_http",
            title="VS Code / GitHub Copilot",
            file_path_hint=".vscode/mcp.json (workspace) or User/mcp.json",
            language="json",
            content=vscode_json,
            notes=(
                'Uses top-level "servers" (not "mcpServers") with "type": "http". '
                "Avoid committing literal tokens into workspace .vscode/mcp.json."
            ),
        ),
        ClientSnippetDTO(
            id="cline",
            client="cline",
            variant="cline",
            title="Cline",
            file_path_hint="~/.cline/data/settings/cline_mcp_settings.json",
            language="json",
            content=cline_json,
            notes=(
                'Cline requires "type": "streamableHttp" (camelCase) for Streamable HTTP. '
                "In VS Code, open MCP Servers -> Configure MCP Servers to edit "
                "cline_mcp_settings.json."
            ),
        ),
        ClientSnippetDTO(
            id="roo_code",
            client="cline",
            variant="roo_code",
            title="Roo Code",
            file_path_hint=".roo/mcp.json (project) or global mcp_settings.json",
            language="json",
            content=roo_code_json,
            notes=(
                'Roo Code uses "type": "streamable-http" (kebab-case), '
                'unlike Cline\'s "streamableHttp".'
            ),
        ),
        ClientSnippetDTO(
            id="gemini_cli",
            client="gemini_cli",
            variant="remote_http",
            title="Gemini CLI",
            file_path_hint="~/.gemini/settings.json or .gemini/settings.json",
            language="json",
            content=gemini_cli_json,
            notes=(
                'Gemini CLI uses "httpUrl" (not "url") for Streamable HTTP; '
                '"url" is reserved for legacy SSE.'
            ),
        ),
        ClientSnippetDTO(
            id="zed",
            client="zed",
            variant="remote_http",
            title="Zed",
            file_path_hint="~/.config/zed/settings.json",
            language="json",
            content=zed_json,
            notes=(
                'Uses top-level "context_servers" instead of "mcpServers". '
                'Omitting "headers" triggers OAuth, so keep Authorization for static tokens.'
            ),
        ),
        ClientSnippetDTO(
            id="codex_env",
            client="codex",
            variant="env_var",
            title="Codex CLI (Env Var)",
            file_path_hint="~/.codex/config.toml",
            language="toml",
            content=codex_env_toml,
            notes=(
                'Recommended: export MFM_TOKEN="<YOUR_MFM_TOKEN>" in your shell profile '
                "so the token is never written to config.toml."
            ),
        ),
        ClientSnippetDTO(
            id="codex_headers",
            client="codex",
            variant="inline_headers",
            title="Codex CLI (Inline Header)",
            file_path_hint="~/.codex/config.toml",
            language="toml",
            content=codex_headers_toml,
            notes=(
                "Inline Authorization header variant. Avoid committing "
                "~/.codex/config.toml if it contains a real token."
            ),
        ),
        ClientSnippetDTO(
            id="opencode",
            client="opencode",
            variant="json",
            title="OpenCode",
            file_path_hint="opencode.json or ~/.config/opencode/opencode.json",
            language="json",
            content=opencode_json,
        ),
        ClientSnippetDTO(
            id="curl",
            client="curl",
            variant="smoke_test",
            title="Verify Smoke Test (curl)",
            file_path_hint="Run in terminal to verify token & trigger live connection pulse",
            language="bash",
            content=curl_cmd,
        ),
    ]


@router.get(
    "/{agent_id}/snippets",
    response_model=AgentSnippetsResponseDTO,
    operation_id="get_agent_snippets",
)
async def get_agent_snippets(
    request: Request,
    agent_id: str,
    _admin: AdminAuthDep,
    base_url: str | None = None,
    route_style: Literal["unified", "explicit"] = "unified",
    server_name: str = "mcp-for-mcp",
) -> AgentSnippetsResponseDTO:
    """Render client config templates with `<YOUR_MFM_TOKEN>` placeholder."""
    if not _SERVER_NAME_RE.match(server_name):
        raise ApiError(
            400,
            "VALIDATION_ERROR",
            f"server_name must match ^[a-z0-9][a-z0-9_-]{{0,31}}$: {server_name!r}",
            details={"field": "server_name"},
        )

    conn = get_db_conn(request)
    agent = await AgentRepository(conn).get_by_id(agent_id)
    if agent is None:
        raise ApiError(404, "NOT_FOUND", f"Agent {agent_id!r} not found")
    machine = await MachineRepository(conn).get_by_id(agent.machine_id)
    if machine is None:
        raise ApiError(404, "NOT_FOUND", f"Machine {agent.machine_id!r} not found")

    settings = await AppSettingsRepository(conn).get()
    candidates = _discover_candidate_base_urls(request)

    if base_url is not None:
        resolved_base_url = _validate_base_url(base_url)
    elif settings.lan_mode_enabled and candidates:
        lan_or_mdns = [c for c in candidates if c.kind in ("lan_ip", "mdns", "https")]
        resolved_base_url = (lan_or_mdns[0] if lan_or_mdns else candidates[0]).url
    else:
        bind_port = int(getattr(request.app.state, "bind_port", 8765))
        raw_scheme = str(getattr(request.app.state, "effective_scheme", "http"))
        scheme = "https" if raw_scheme == "https" else "http"
        resolved_base_url = f"{scheme}://127.0.0.1:{bind_port}"

    explicit_endpoint_url = f"{resolved_base_url}/p/{machine.slug}/{agent.slug}/mcp"
    unified_endpoint_url = f"{resolved_base_url}/mcp"
    endpoint_url = explicit_endpoint_url if route_style == "explicit" else unified_endpoint_url
    sse_endpoint_url = f"{resolved_base_url}/sse"

    tokens = await ClientTokenRepository(conn).list_by_agent(agent.id)
    active_prefix: str | None = None
    for tok in tokens:
        if _is_token_active(tok.revoked_at, tok.expires_at):
            active_prefix = tok.token_prefix
            break

    snippets = _render_snippets(
        endpoint_url=endpoint_url,
        server_name=server_name,
    )

    return AgentSnippetsResponseDTO(
        agent_id=agent.id,
        agent_slug=agent.slug,
        agent_display_name=agent.display_name,
        machine_id=machine.id,
        machine_slug=machine.slug,
        machine_display_name=machine.display_name,
        client_type=agent.client_type.value,
        base_url=resolved_base_url,
        endpoint_url=endpoint_url,
        explicit_endpoint_url=explicit_endpoint_url,
        sse_endpoint_url=sse_endpoint_url,
        route_style=route_style,
        token_placeholder=TOKEN_PLACEHOLDER,
        active_token_prefix=active_prefix,
        candidate_base_urls=candidates,
        snippets=snippets,
    )
