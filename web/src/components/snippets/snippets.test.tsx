import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import SnippetsPage, { SnippetDrawer, SnippetViewer } from "./index";
import * as clipboardLib from "@/lib/clipboard";
import type { ApiSchemas } from "@/lib/api";

type AgentListResponse = ApiSchemas["AgentListResponse"];
type AgentSnippetsResponseDTO = ApiSchemas["AgentSnippetsResponseDTO"];
type ServerTestResponseDTO = ApiSchemas["ServerTestResponseDTO"];

function makeSnippetsResponse(
  baseUrl = "http://127.0.0.1:8765",
  routeStyle: "unified" | "explicit" = "unified"
): AgentSnippetsResponseDTO {
  const endpointUrl =
    routeStyle === "explicit"
      ? `${baseUrl}/p/macbook-pro/cursor/mcp`
      : `${baseUrl}/mcp`;

  return {
    agent_id: "agent-1",
    agent_slug: "cursor",
    agent_display_name: "Cursor",
    machine_id: "machine-1",
    machine_slug: "macbook-pro",
    machine_display_name: "MacBook Pro",
    client_type: "cursor",
    base_url: baseUrl,
    endpoint_url: endpointUrl,
    explicit_endpoint_url: `${baseUrl}/p/macbook-pro/cursor/mcp`,
    sse_endpoint_url: `${baseUrl}/sse`,
    route_style: routeStyle,
    token_placeholder: "<YOUR_MFM_TOKEN>",
    active_token_prefix: "mfm_k8x2p9q1",
    candidate_base_urls: [
      {
        label: "LAN IP",
        url: "http://192.168.1.24:8765",
        kind: "lan_ip",
      },
      {
        label: "mDNS (.local)",
        url: "http://devbox.local:8765",
        kind: "mdns",
      },
      {
        label: "Localhost",
        url: "http://127.0.0.1:8765",
        kind: "loopback",
      },
    ],
    snippets: [
      {
        id: "cursor",
        client: "cursor",
        variant: "remote_http",
        title: "Cursor",
        file_path_hint: "~/.cursor/mcp.json or .cursor/mcp.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: null,
      },
      {
        id: "claude_code",
        client: "claude_code",
        variant: "cli",
        title: "Claude Code CLI",
        file_path_hint: "Run in terminal (stores in ~/.claude.json)",
        language: "bash",
        content: `claude mcp add --transport http mcp-for-mcp ${endpointUrl} --header "Authorization: Bearer <YOUR_MFM_TOKEN>"`,
        notes: null,
      },
      {
        id: "claude_desktop_remote",
        client: "claude_desktop",
        variant: "remote_http",
        title: "Claude Desktop (Remote HTTP)",
        file_path_hint: "claude_desktop_config.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: null,
      },
      {
        id: "claude_desktop_stdio",
        client: "claude_desktop",
        variant: "stdio_connect",
        title: "Claude Desktop (Stdio via mcp-for-mcp connect)",
        file_path_hint: "claude_desktop_config.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                command: "mcp-for-mcp",
                args: ["connect", "--url", endpointUrl],
                env: { MFM_TOKEN: "<YOUR_MFM_TOKEN>" },
              },
            },
          },
          null,
          2
        ),
        notes: "Pass MFM_TOKEN via env rather than --token in args.",
      },
      {
        id: "claude_desktop_uvx_proxy",
        client: "claude_desktop",
        variant: "stdio_uvx_proxy",
        title: "Claude Desktop (Stdio Fallback via uvx mcp-proxy)",
        file_path_hint: "claude_desktop_config.json (zero-install client machine fallback)",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                command: "uvx",
                args: ["mcp-proxy", "--transport", "streamablehttp", endpointUrl],
                env: { API_ACCESS_TOKEN: "<YOUR_MFM_TOKEN>" },
              },
            },
          },
          null,
          2
        ),
        notes: null,
      },
      {
        id: "windsurf",
        client: "windsurf",
        variant: "remote_http",
        title: "Windsurf",
        file_path_hint: "~/.codeium/windsurf/mcp_config.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                serverUrl: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Uses "serverUrl" for remote HTTP/SSE endpoints in ~/.codeium/windsurf/mcp_config.json.',
      },
      {
        id: "vscode",
        client: "vscode",
        variant: "remote_http",
        title: "VS Code / GitHub Copilot",
        file_path_hint: ".vscode/mcp.json (workspace) or User/mcp.json",
        language: "json",
        content: JSON.stringify(
          {
            servers: {
              "mcp-for-mcp": {
                type: "http",
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Uses top-level "servers" (not "mcpServers") with "type": "http".',
      },
      {
        id: "cline",
        client: "cline",
        variant: "cline",
        title: "Cline",
        file_path_hint: "~/.cline/data/settings/cline_mcp_settings.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                type: "streamableHttp",
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Cline requires "type": "streamableHttp" (camelCase).',
      },
      {
        id: "roo_code",
        client: "cline",
        variant: "roo_code",
        title: "Roo Code",
        file_path_hint: ".roo/mcp.json (project) or global mcp_settings.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                type: "streamable-http",
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Roo Code uses "type": "streamable-http" (kebab-case).',
      },
      {
        id: "gemini_cli",
        client: "gemini_cli",
        variant: "remote_http",
        title: "Gemini CLI",
        file_path_hint: "~/.gemini/settings.json or .gemini/settings.json",
        language: "json",
        content: JSON.stringify(
          {
            mcpServers: {
              "mcp-for-mcp": {
                httpUrl: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Gemini CLI uses "httpUrl" (not "url") for Streamable HTTP.',
      },
      {
        id: "zed",
        client: "zed",
        variant: "remote_http",
        title: "Zed",
        file_path_hint: "~/.config/zed/settings.json",
        language: "json",
        content: JSON.stringify(
          {
            context_servers: {
              "mcp-for-mcp": {
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
              },
            },
          },
          null,
          2
        ),
        notes: 'Uses top-level "context_servers" instead of "mcpServers".',
      },
      {
        id: "codex_env",
        client: "codex",
        variant: "env_var",
        title: "Codex CLI (Env Var)",
        file_path_hint: "~/.codex/config.toml",
        language: "toml",
        content: `# Set MFM_TOKEN="<YOUR_MFM_TOKEN>" in your shell profile.\n[mcp_servers.mcp_for_mcp]\nurl = "${endpointUrl}"\nbearer_token_env_var = "MFM_TOKEN"\n`,
        notes: 'Recommended: export MFM_TOKEN="<YOUR_MFM_TOKEN>" in your shell profile.',
      },
      {
        id: "codex_headers",
        client: "codex",
        variant: "inline_headers",
        title: "Codex CLI (Inline Header)",
        file_path_hint: "~/.codex/config.toml",
        language: "toml",
        content: `[mcp_servers.mcp_for_mcp]\nurl = "${endpointUrl}"\n\n[mcp_servers.mcp_for_mcp.http_headers]\nAuthorization = "Bearer <YOUR_MFM_TOKEN>"\n`,
        notes: "Inline Authorization header variant.",
      },
      {
        id: "opencode",
        client: "opencode",
        variant: "json",
        title: "OpenCode",
        file_path_hint: "opencode.json or ~/.config/opencode/opencode.json",
        language: "json",
        content: JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            mcp: {
              "mcp-for-mcp": {
                type: "remote",
                url: endpointUrl,
                headers: {
                  Authorization: "Bearer <YOUR_MFM_TOKEN>",
                },
                enabled: true,
              },
            },
          },
          null,
          2
        ),
        notes: null,
      },
      {
        id: "curl",
        client: "curl",
        variant: "smoke_test",
        title: "Verify Smoke Test (curl)",
        file_path_hint: "Run in terminal to verify token & trigger live connection pulse",
        language: "bash",
        content: `curl -sS -X POST "${endpointUrl}" -H "Authorization: Bearer <YOUR_MFM_TOKEN>"`,
        notes: null,
      },
    ],
  };
}

function makeAgentsResponse(): AgentListResponse {
  return {
    total: 1,
    items: [
      {
        id: "agent-1",
        machine_id: "machine-1",
        machine_slug: "macbook-pro",
        machine_display_name: "MacBook Pro",
        slug: "cursor",
        display_name: "Cursor",
        client_type: "cursor",
        discovery_mode: "direct",
        enabled: true,
        pinned_tools: [],
        active_token_count: 1,
        effective_server_count: 2,
        effective_tool_count: 8,
        last_seen_at: null,
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  );
}

function installSnippetsFetchMock() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();

      if (parsed.pathname === "/api/v1/agents" && method === "GET") {
        return jsonResponse(makeAgentsResponse());
      }

      if (
        parsed.pathname === "/api/v1/agents/agent-1/snippets" &&
        method === "GET"
      ) {
        const baseUrl =
          parsed.searchParams.get("base_url") ?? "http://127.0.0.1:8765";
        const routeStyle =
          parsed.searchParams.get("route_style") === "explicit"
            ? "explicit"
            : "unified";
        return jsonResponse(makeSnippetsResponse(baseUrl, routeStyle));
      }

      if (parsed.pathname === "/api/v1/servers/test" && method === "POST") {
        const result: ServerTestResponseDTO = {
          ok: true,
          transport_tested: "streamable_http",
          total_duration_ms: 38,
          stages: [
            {
              stage: "resolve",
              status: "passed",
              duration_ms: 2,
              summary: "URL resolved",
            },
            {
              stage: "connect",
              status: "passed",
              duration_ms: 12,
              summary: "Connected to gateway",
            },
            {
              stage: "initialize",
              status: "passed",
              duration_ms: 14,
              summary: "MCP initialize succeeded",
            },
            {
              stage: "discover",
              status: "passed",
              duration_ms: 10,
              summary: "Discovered 8 tools",
            },
          ],
        };
        return jsonResponse(result);
      }

      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });
}

describe("SnippetsPage & SnippetDrawer (Screen 7)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders all client tabs from mocked snippets API", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    await screen.findByRole("tab", { name: "Cursor" });
    expect(screen.getByRole("tab", { name: "Claude Code CLI" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Claude Desktop" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Windsurf" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "VS Code / Copilot" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Cline / Roo Code" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Gemini CLI" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Zed" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Codex TOML" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "OpenCode JSON" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "curl verify" })).toBeInTheDocument();

    const codePre = screen.getByLabelText("Cursor config snippet");
    expect(codePre.textContent).toContain("http://127.0.0.1:8765/mcp");
    expect(codePre.textContent).toContain("<YOUR_MFM_TOKEN>");
  });

  it("opens on the app the agent uses", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      jsonResponse(
        String(input).includes("/snippets")
          ? { ...makeSnippetsResponse(), client_type: "claude_code" }
          : makeAgentsResponse()
      )
    );
    renderWithQuery(<SnippetsPage />);
    expect(
      await screen.findByRole("tab", { name: "Claude Code CLI" })
    ).toHaveAttribute("aria-selected", "true");
  });

  it("changes rendered URL when selecting a gateway address preset or explicit route style", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    await screen.findByRole("tab", { name: "Cursor" });

    const lanPresetBtn = screen.getByRole("button", {
      name: /192\.168\.1\.24:8765/i,
    });
    fireEvent.click(lanPresetBtn);

    await waitFor(() => {
      const codePre = screen.getByLabelText("Cursor config snippet");
      expect(codePre.textContent).toContain("http://192.168.1.24:8765/mcp");
    });

    const explicitBtn = screen.getByRole("button", {
      name: /Explicit/i,
    });
    fireEvent.click(explicitBtn);

    await waitFor(() => {
      const codePre = screen.getByLabelText("Cursor config snippet");
      expect(codePre.textContent).toContain(
        "http://192.168.1.24:8765/p/macbook-pro/cursor/mcp"
      );
    });
  });

  it("substitutes token only in browser memory and never sends real token in snippets fetch calls", async () => {
    const fetchSpy = installSnippetsFetchMock();
    const copySpy = vi
      .spyOn(clipboardLib, "copyToClipboard")
      .mockResolvedValue({ ok: true, method: "clipboard" });

    renderWithQuery(<SnippetsPage />);
    await screen.findByLabelText("Client bearer token");

    const secretToken = "mfm_abc12345_supersecrettokenvalue";
    const tokenInput = screen.getByLabelText("Client bearer token");
    fireEvent.change(tokenInput, { target: { value: secretToken } });

    const codePre = screen.getByLabelText("Cursor config snippet");
    expect(codePre.textContent).toContain(secretToken);
    expect(codePre.textContent).not.toContain("<YOUR_MFM_TOKEN>");

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledTimes(1);
    });
    expect(copySpy.mock.calls[0][0]).toContain(secretToken);

    // Trigger another snippets fetch (preset change) and verify token is NEVER in any /snippets URL
    fireEvent.click(
      screen.getByRole("button", { name: /devbox\.local:8765/i })
    );
    await waitFor(() => {
      expect(
        screen.getByLabelText("Cursor config snippet").textContent
      ).toContain("http://devbox.local:8765/mcp");
    });

    for (const call of fetchSpy.mock.calls) {
      const url = typeof call[0] === "string" ? call[0] : call[0].toString();
      if (url.includes("/snippets")) {
        expect(url).not.toContain(secretToken);
      }
    }
  });

  it("switches Claude Desktop template across remote HTTP, mcp-for-mcp connect, and uvx mcp-proxy", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    const desktopTab = await screen.findByRole("tab", {
      name: "Claude Desktop",
    });
    fireEvent.click(desktopTab);

    expect(
      screen.getByLabelText("Claude Desktop (Remote HTTP) config snippet")
        .textContent
    ).toContain('"url": "http://127.0.0.1:8765/mcp"');

    fireEvent.click(
      screen.getByRole("button", { name: "mcp-for-mcp connect (stdio)" })
    );
    const stdioPre = screen.getByLabelText(
      "Claude Desktop (Stdio via mcp-for-mcp connect) config snippet"
    );
    expect(stdioPre.textContent).toContain('"command": "mcp-for-mcp"');
    expect(stdioPre.textContent).toContain("MFM_TOKEN");

    fireEvent.click(
      screen.getByRole("button", { name: "uvx mcp-proxy (fallback)" })
    );
    const uvxPre = screen.getByLabelText(
      "Claude Desktop (Stdio Fallback via uvx mcp-proxy) config snippet"
    );
    expect(uvxPre.textContent).toContain('"command": "uvx"');
    expect(uvxPre.textContent).toContain("mcp-proxy");
  });

  it("runs live handshake verify on curl tab and supports reusable SnippetDrawer", async () => {
    installSnippetsFetchMock();
    const onOpenChange = vi.fn();

    renderWithQuery(
      <SnippetDrawer
        agentId="agent-1"
        open={true}
        onOpenChange={onOpenChange}
      />
    );

    const curlTab = await screen.findByRole("tab", { name: "curl verify" });
    fireEvent.click(curlTab);

    fireEvent.click(
      screen.getByRole("button", { name: "Run test" })
    );

    await screen.findByText("Test passed");
    expect(screen.getByText("Discovered 8 tools")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Close snippets drawer" })
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders Claude Code CLI, Codex TOML, and OpenCode JSON tabs with expected content", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    const cliTab = await screen.findByRole("tab", { name: "Claude Code CLI" });
    fireEvent.click(cliTab);
    expect(
      screen.getByLabelText("Claude Code CLI config snippet").textContent
    ).toContain("claude mcp add --transport http mcp-for-mcp");

    fireEvent.click(screen.getByRole("tab", { name: "Codex TOML" }));
    const codexEnvPre = screen.getByLabelText("Codex CLI (Env Var) config snippet");
    expect(codexEnvPre.textContent).toContain("[mcp_servers.mcp_for_mcp]");
    expect(codexEnvPre.textContent).toContain('bearer_token_env_var = "MFM_TOKEN"');

    fireEvent.click(
      screen.getByRole("button", { name: "Inline header (http_headers)" })
    );
    const codexHeadersPre = screen.getByLabelText(
      "Codex CLI (Inline Header) config snippet"
    );
    expect(codexHeadersPre.textContent).toContain("[mcp_servers.mcp_for_mcp.http_headers]");
    expect(codexHeadersPre.textContent).toContain(
      'Authorization = "Bearer <YOUR_MFM_TOKEN>"'
    );

    fireEvent.click(screen.getByRole("tab", { name: "OpenCode JSON" }));
    const opencodePre = screen.getByLabelText("OpenCode config snippet");
    expect(opencodePre.textContent).toContain('"type": "remote"');
    expect(opencodePre.textContent).toContain('"enabled": true');
  });

  it("shows Connect an app, agent choice, app tabs, snippet, connection status and Address and token in order", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Connect an app" })
    ).toBeInTheDocument();
    expect(
      screen.getByText("Pick your app and paste this into its settings.")
    ).toBeInTheDocument();

    const tablist = await screen.findByRole("tablist", {
      name: "Client config formats",
    });
    const agentSelect = screen.getByLabelText("Select agent");
    expect(
      agentSelect.compareDocumentPosition(tablist) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const codePre = screen.getByLabelText("Cursor config snippet");
    const copyButton = screen.getByRole("button", { name: "Copy" });
    expect(copyButton).toHaveClass("bg-primary-action");
    expect(
      screen.getByText("Waiting for the client to connect…")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Connect this agent with AI" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Setup prompt" })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Setup prompt" }));
    const promptPreview = (await screen.findByLabelText(
      "Generated AI agent prompt"
    )) as HTMLTextAreaElement;
    expect(screen.queryByText("Setup options")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "cursor" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Grant all (--grant-all)" })
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy prompt" })).toBeInTheDocument();
    expect(promptPreview.value).toContain("Step 0 — Before you start: inspect & interview the user");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    const addressHeading = screen.getByRole("heading", {
      name: "Address and token",
    });
    expect(
      codePre.compareDocumentPosition(addressHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("renders Windsurf, VS Code / Copilot, Cline / Roo Code sub-tabs, Gemini CLI, and Zed snippets", async () => {
    installSnippetsFetchMock();
    renderWithQuery(<SnippetsPage />);

    const windsurfTab = await screen.findByRole("tab", { name: "Windsurf" });
    fireEvent.click(windsurfTab);
    expect(
      screen.getByLabelText("Windsurf config snippet").textContent
    ).toContain('"serverUrl": "http://127.0.0.1:8765/mcp"');

    fireEvent.click(screen.getByRole("tab", { name: "VS Code / Copilot" }));
    const vscodePre = screen.getByLabelText(
      "VS Code / GitHub Copilot config snippet"
    );
    expect(vscodePre.textContent).toContain('"servers"');
    expect(vscodePre.textContent).toContain('"type": "http"');

    fireEvent.click(screen.getByRole("tab", { name: "Cline / Roo Code" }));
    expect(
      screen.getByLabelText("Cline config snippet").textContent
    ).toContain('"type": "streamableHttp"');
    fireEvent.click(
      screen.getByRole("button", { name: "Roo Code (streamable-http)" })
    );
    expect(
      screen.getByLabelText("Roo Code config snippet").textContent
    ).toContain('"type": "streamable-http"');

    fireEvent.click(screen.getByRole("tab", { name: "Gemini CLI" }));
    expect(
      screen.getByLabelText("Gemini CLI config snippet").textContent
    ).toContain('"httpUrl": "http://127.0.0.1:8765/mcp"');

    fireEvent.click(screen.getByRole("tab", { name: "Zed" }));
    const zedPre = screen.getByLabelText("Zed config snippet");
    expect(zedPre.textContent).toContain('"context_servers"');
    expect(zedPre.textContent).toContain("<YOUR_MFM_TOKEN>");

    fireEvent.click(screen.getByRole("button", { name: /Explicit/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Zed config snippet").textContent).toContain(
        "http://127.0.0.1:8765/p/macbook-pro/cursor/mcp"
      );
    });
  });

  it("syncs selected agent with URL agent_id search param in both directions", async () => {
    const twoAgents: AgentListResponse = {
      total: 2,
      items: [
        makeAgentsResponse().items[0],
        {
          ...makeAgentsResponse().items[0],
          id: "agent-2",
          slug: "claude-code",
          display_name: "Claude Code",
          client_type: "claude_code",
        },
      ],
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr, "http://localhost");
      if (parsed.pathname === "/api/v1/agents") {
        return jsonResponse(twoAgents);
      }
      if (parsed.pathname === "/api/v1/agents/agent-1/snippets") {
        return jsonResponse(makeSnippetsResponse());
      }
      if (parsed.pathname === "/api/v1/agents/agent-2/snippets") {
        return jsonResponse({
          ...makeSnippetsResponse(),
          agent_id: "agent-2",
          agent_slug: "claude-code",
          agent_display_name: "Claude Code",
          client_type: "claude_code",
        });
      }
      return jsonResponse(
        { error: { code: "NOT_FOUND", message: "Not found" } },
        404
      );
    });

    function RouterHarness() {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <div data-testid="current-search">{location.search}</div>
          <button
            type="button"
            onClick={() => navigate("/snippets?agent_id=agent-1&keep=1")}
          >
            Go agent-1
          </button>
          <SnippetsPage />
        </>
      );
    }

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/snippets?agent_id=agent-2&keep=1"]}>
          <RouterHarness />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const select = await screen.findByLabelText("Select agent");
    expect(select).toHaveValue("agent-2");
    expect(
      await screen.findByRole("tab", { name: "Claude Code CLI" })
    ).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "Go agent-1" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Select agent")).toHaveValue("agent-1");
    });
    expect(
      await screen.findByRole("tab", { name: "Cursor" })
    ).toHaveAttribute("aria-selected", "true");

    fireEvent.change(screen.getByLabelText("Select agent"), {
      target: { value: "agent-2" },
    });
    await waitFor(() => {
      const params = new URLSearchParams(
        screen.getByTestId("current-search").textContent ?? ""
      );
      expect(params.get("agent_id")).toBe("agent-2");
      expect(params.get("keep")).toBe("1");
    });
  });

  it("displays Tailscale and interface labels on candidate preset buttons and switches base URL", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr, "http://localhost");
      if (parsed.pathname === "/api/v1/agents") {
        return jsonResponse(makeAgentsResponse());
      }
      if (parsed.pathname === "/api/v1/agents/agent-1/snippets") {
        const baseUrl =
          parsed.searchParams.get("base_url") ?? "http://127.0.0.1:8765";
        return jsonResponse({
          ...makeSnippetsResponse(baseUrl),
          candidate_base_urls: [
            {
              label: "LAN (eno1)",
              url: "http://192.168.1.24:8765",
              kind: "lan_ip",
            },
            {
              label: "Tailscale (tailscale0)",
              url: "http://100.64.12.34:8765",
              kind: "lan_ip",
            },
            {
              label: "Interface (wg0)",
              url: "http://10.8.0.2:8765",
              kind: "lan_ip",
            },
            {
              label: "Localhost (127.0.0.1)",
              url: "http://127.0.0.1:8765",
              kind: "loopback",
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<SnippetsPage />);
    const tsBtn = await screen.findByRole("button", {
      name: /Tailscale \(tailscale0\).*100\.64\.12\.34:8765/i,
    });
    expect(screen.getByText("LAN (eno1)")).toBeInTheDocument();
    expect(screen.getByText("Interface (wg0)")).toBeInTheDocument();

    fireEvent.click(tsBtn);
    await waitFor(() => {
      expect(
        screen.getByLabelText("Cursor config snippet").textContent
      ).toContain("http://100.64.12.34:8765/mcp");
    });
  });

  it("clears bearer token and selected base URL when switching agents and offers reset to detected address", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr, "http://localhost");
      const baseUrl =
        parsed.searchParams.get("base_url") ?? "http://127.0.0.1:8765";
      if (parsed.pathname === "/api/v1/agents/agent-1/snippets") {
        return jsonResponse(makeSnippetsResponse(baseUrl));
      }
      if (parsed.pathname === "/api/v1/agents/agent-2/snippets") {
        return jsonResponse({
          ...makeSnippetsResponse(baseUrl),
          agent_id: "agent-2",
          agent_slug: "claude-code",
          agent_display_name: "Claude Code",
          client_type: "claude_code",
        });
      }
      return jsonResponse({}, 404);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <SnippetViewer agentId="agent-1" />
      </QueryClientProvider>
    );

    const tokenInput = (await screen.findByLabelText(
      "Client bearer token"
    )) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "mfm_agent_one_secret" } });
    expect(tokenInput.value).toBe("mfm_agent_one_secret");

    fireEvent.click(screen.getByRole("button", { name: /192\.168\.1\.24:8765/i }));
    const resetBtn = await screen.findByRole("button", {
      name: "Reset to detected address",
    });
    fireEvent.click(resetBtn);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Reset to detected address" })
      ).not.toBeInTheDocument()
    );
    expect(
      screen.getByLabelText("Cursor config snippet").textContent
    ).toContain("http://127.0.0.1:8765/mcp");

    // Re-select preset and switch agentId -> both token and override clear
    fireEvent.click(screen.getByRole("button", { name: /192\.168\.1\.24:8765/i }));
    rerender(
      <QueryClientProvider client={client}>
        <SnippetViewer agentId="agent-2" />
      </QueryClientProvider>
    );

    await screen.findByRole("tab", { name: "Claude Code CLI" });
    expect(
      (screen.getByLabelText("Client bearer token") as HTMLInputElement).value
    ).toBe("");
    expect(
      screen.getByLabelText("Claude Code CLI config snippet").textContent
    ).toContain("<YOUR_MFM_TOKEN>");
    expect(
      screen.getByLabelText("Claude Code CLI config snippet").textContent
    ).not.toContain("mfm_agent_one_secret");
    expect(
      screen.getByLabelText("Claude Code CLI config snippet").textContent
    ).toContain("http://127.0.0.1:8765/mcp");
  });

  it("shows readable client labels in dropdown, warns when settings fail, and clarifies gateway-host test copy", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const parsed = new URL(urlStr, "http://localhost");
      if (parsed.pathname === "/api/v1/agents") {
        return jsonResponse({
          total: 1,
          items: [
            {
              ...makeAgentsResponse().items[0],
              client_type: "claude_code",
            },
          ],
        });
      }
      if (parsed.pathname === "/api/v1/settings") {
        return jsonResponse({ error: { code: "ERR", message: "down" } }, 500);
      }
      if (parsed.pathname === "/api/v1/agents/agent-1/snippets") {
        return jsonResponse(makeSnippetsResponse());
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<SnippetsPage />);
    const select = await screen.findByLabelText("Select agent");
    expect(select).toHaveTextContent("MacBook Pro / Cursor (Claude Code)");
    expect(select).not.toHaveTextContent("(claude_code)");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Couldn't load gateway network settings/i
    );

    fireEvent.click(screen.getByRole("tab", { name: "curl verify" }));
    expect(
      screen.getByText(/Test from the gateway host against/i)
    ).toBeInTheDocument();
  });
});
