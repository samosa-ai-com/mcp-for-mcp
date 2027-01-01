import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as clipboardLib from "@/lib/clipboard";
import { sseStore } from "@/lib/sse";
import SetupPage from "./index";

class MockEventSource {
  static instances: MockEventSource[] = [];
  static readonly CLOSED = 2;
  readonly url: string;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent<string>) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  emit(type: string, payload: unknown) {
    const list = this.listeners.get(type) ?? [];
    const ev = new MessageEvent("message", {
      data: JSON.stringify(payload),
      lastEventId: "evt-1",
    });
    for (const cb of list) cb(ev);
  }

  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMockSettings(overrides: Record<string, unknown> = {}) {
  return {
    admin_session_ttl_hours: 24,
    allowed_hosts: [],
    allowed_origins: [],
    audit_max_rows: 10000,
    audit_retention_days: 30,
    bind_host: "127.0.0.1",
    bind_port: 8765,
    global_max_sessions: 32,
    idle_session_timeout_s: 300,
    lan_mode_enabled: false,
    network_info: {
      candidate_urls: [
        { kind: "loopback", label: "Localhost", url: "http://127.0.0.1:8765" },
        { kind: "lan_ip", label: "LAN IPv4", url: "http://192.168.1.42:8765" },
        { kind: "mdns", label: "mDNS", url: "http://my-host.local:8765" },
      ],
      data_dir: "/tmp/mfm",
      detected_hostname: "my-host",
      detected_lan_ips: ["192.168.1.42"],
      detected_mdns_host: "my-host.local",
      effective_bind_host: "127.0.0.1",
      effective_bind_port: 8765,
      effective_scheme: "http",
      in_container: false,
      password_set: false,
      restart_required: false,
      version: "1.0.0",
    },
    setup_completed: false,
    theme_preference: "system",
    tls_cert_path: null,
    tls_enabled: false,
    tls_key_path: null,
    update_check_enabled: false,
    updated_at: "2026-12-16T00:00:00Z",
    ...overrides,
  };
}

function createMockServer(id = "srv-1", slug = "github", displayName = "GitHub") {
  return {
    id,
    slug,
    display_name: displayName,
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    cwd: null,
    url: null,
    env_refs: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:github_personal_access_token}" },
    headers_refs: {},
    enabled: true,
    accept_encoding_identity: false,
    max_sessions: 8,
    ping_interval_s: 30,
    request_timeout_s: 60,
    restart_policy: "on_failure",
    session_mode: "shared_pool",
    startup_mode: "eager",
    namespace_prefix: slug,
    oauth_config: null,
    tags: [],
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    runtime: {
      health_state: "healthy",
      breaker_state: "closed",
      active_sessions: 0,
      aliased_tool_count: 2,
      consecutive_failures: 0,
      crashes_in_window: 0,
      has_started: true,
      in_flight_calls: 0,
    },
  };
}

function renderSetup() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={["/setup"]}>
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/" element={<div data-testid="dashboard-page">Dashboard</div>} />
        <Route path="/snippets" element={<div data-testid="snippets-page">Snippets</div>} />
      </Routes>
    </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("SetupPage wizard", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("validates mandatory admin password in LAN mode, shows candidate URLs & honest TLS badge, and saves Step 1", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/auth/status" && method === "GET") {
        return jsonResponse({
          auth_mode: "loopback_unlocked",
          authenticated: true,
          lan_mode_enabled: false,
          password_set: false,
          password_updated_at: null,
          setup_completed: false,
        });
      }
      if (url === "/api/v1/settings" && method === "GET") {
        return jsonResponse(createMockSettings());
      }
      if (url === "/api/v1/servers" && method === "GET") {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === "/api/v1/servers/templates" && method === "GET") {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === "/api/v1/auth/password" && method === "POST") {
        return jsonResponse({
          password_set: true,
          password_updated_at: "2026-12-16T00:00:00Z",
          session_issued: true,
        });
      }
      if (url === "/api/v1/settings" && method === "PATCH") {
        return jsonResponse(
          createMockSettings({ lan_mode_enabled: true, bind_host: "0.0.0.0" })
        );
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSetup();

    expect(
      await screen.findByText(/Step 1: Network and security/i)
    ).toBeInTheDocument();
    expect(screen.getByTestId("tls-badge")).toHaveTextContent("Plain HTTP (no TLS)");

    // Select LAN mode
    fireEvent.click(screen.getByRole("radio", { name: /LAN \(All interfaces\)/i }));

    expect(screen.getByText("http://192.168.1.42:8765")).toBeInTheDocument();
    expect(screen.getByText("http://my-host.local:8765")).toBeInTheDocument();

    // Submit without password -> validation alert
    fireEvent.click(screen.getByRole("button", { name: /Save and continue/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /at least 8 characters/i
    );

    // Fill matching password and submit
    fireEvent.change(screen.getByLabelText(/Admin password \(min 8 characters\)/i), {
      target: { value: "supersecret123" },
    });
    fireEvent.change(screen.getByLabelText(/Confirm admin password/i), {
      target: { value: "supersecret123" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save and continue/i }));

    expect(
      await screen.findByText(/Step 2: Add servers/i)
    ).toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/password",
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/settings",
      expect.objectContaining({ method: "PATCH" })
    );
  });

  it("prefills template in Step 2, supports importer local-scan/parse, and creates server", async () => {
    const servers: ReturnType<typeof createMockServer>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/auth/status") {
        return jsonResponse({
          auth_mode: "loopback_unlocked",
          authenticated: true,
          lan_mode_enabled: false,
          password_set: false,
          password_updated_at: null,
          setup_completed: true,
        });
      }
      if (url === "/api/v1/settings" && method === "GET") {
        return jsonResponse(createMockSettings({ setup_completed: true }));
      }
      if (url === "/api/v1/servers" && method === "GET") {
        return jsonResponse({ items: servers, total: servers.length });
      }
      if (url === "/api/v1/servers/templates" && method === "GET") {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url === "/api/v1/servers" && method === "POST") {
        const srv = createMockServer("srv-gh", "github", "GitHub");
        servers.push(srv);
        return jsonResponse(srv, 201);
      }
      if (url === "/api/v1/importers/local-scan" && method === "GET") {
        return jsonResponse({
          sources: [
            {
              source_id: "claude_desktop",
              client_type: "claude_desktop",
              display_name: "Claude Desktop",
              path: "/home/user/.config/Claude/claude_desktop_config.json",
              exists: true,
              readable: true,
              server_count: 1,
            },
          ],
        });
      }
      if (url === "/api/v1/importers/parse" && method === "POST") {
        return jsonResponse({
          detected_format: "mcp_servers_json",
          candidates: [
            {
              source_key: "fetch",
              slug: "fetch",
              display_name: "Fetch",
              transport: "stdio",
              command: "uvx",
              args: ["mcp-server-fetch"],
              collision_status: "new",
              default_action: "create",
              session_mode: "shared_pool",
              startup_mode: "eager",
              detected_secrets: [],
            },
          ],
          warnings: [],
        });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);

    // Jump to Step 2 via stepper
    fireEvent.click(screen.getByRole("button", { name: /Servers/i }));
    expect(
      await screen.findByText(/Step 2: Add servers/i)
    ).toBeInTheDocument();

    // Select GitHub template and verify prefill
    fireEvent.click(screen.getByRole("button", { name: /GitHub/i }));
    expect(screen.getByLabelText("Slug")).toHaveValue("github");
    expect(screen.getByLabelText("Command")).toHaveValue("npx");
    expect(screen.getByLabelText("Env key 1")).toHaveValue(
      "GITHUB_PERSONAL_ACCESS_TOKEN"
    );
    expect(screen.getByLabelText("Secret placeholder 1")).toHaveValue(
      "${secret:github_personal_access_token}"
    );

    // Verify quoted stdio arguments (including Windows backslash paths) are preserved intact
    fireEvent.change(screen.getByLabelText(/Arguments/i), {
      target: {
        value:
          '-y @modelcontextprotocol/server-github "/tmp/my docs" "C:\\Program Files\\Tool\\config.json"',
      },
    });

    // Add Server from template
    fireEvent.click(screen.getByRole("button", { name: /Add server/i }));
    await waitFor(() => {
      expect(screen.getByText(/Configured Servers \(1\)/i)).toBeInTheDocument();
    });
    const postCall = fetchMock.mock.calls.find(
      ([u, init]) =>
        String(u) === "/api/v1/servers" && (init?.method ?? "GET") === "POST"
    );
    expect(postCall).toBeDefined();
    const submittedBody = JSON.parse(String(postCall?.[1]?.body)) as {
      args: string[];
      env_refs: Record<string, string>;
    };
    expect(submittedBody.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
      "/tmp/my docs",
      "C:\\Program Files\\Tool\\config.json",
    ]);
    expect(submittedBody.env_refs).toEqual({
      GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:github_personal_access_token}",
    });

    // Switch to Import Existing Config tab and test local-scan + parse
    fireEvent.click(screen.getByRole("tab", { name: /Import config/i }));
    fireEvent.click(screen.getByRole("button", { name: /Scan local configs/i }));
    expect(await screen.findByText("Claude Desktop")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Parse$/i }));
    expect(await screen.findByText(/Parsed preview \(1 server\)/i)).toBeInTheDocument();
  });

  it("creates machine + agent, displays snippet & server tool counts, updates SSE connected pulse, and finishes setup", async () => {
    const srv = createMockServer("srv-1", "github", "GitHub");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/auth/status") {
        return jsonResponse({
          auth_mode: "loopback_unlocked",
          authenticated: true,
          lan_mode_enabled: false,
          password_set: false,
          password_updated_at: null,
          setup_completed: true,
        });
      }
      if (url === "/api/v1/settings" && method === "GET") {
        return jsonResponse(createMockSettings({ setup_completed: true }));
      }
      if (url === "/api/v1/servers" && method === "GET") {
        return jsonResponse({ items: [srv], total: 1 });
      }
      if (url.startsWith("/api/v1/tools") && method === "GET") {
        return jsonResponse({
          items: [
            {
              server_id: "srv-1",
              server_slug: "github",
              server_display_name: "GitHub",
              server_enabled: true,
              original_name: "search_code",
              exposed_name: "github__search_code",
              full_namespaced_name: "github__search_code",
              estimated_tokens: 120,
              is_aliased: false,
              last_seen_at: "2026-12-16T00:00:00Z",
            },
            {
              server_id: "srv-1",
              server_slug: "github",
              server_display_name: "GitHub",
              server_enabled: true,
              original_name: "create_issue",
              exposed_name: "github__create_issue",
              full_namespaced_name: "github__create_issue",
              estimated_tokens: 140,
              is_aliased: false,
              last_seen_at: "2026-12-16T00:00:00Z",
            },
          ],
          total: 2,
          limit: 500,
          offset: 0,
          has_more: false,
        });
      }
      if (url === "/api/v1/machines" && method === "POST") {
        return jsonResponse(
          {
            id: "mach-1",
            slug: "my-workstation",
            display_name: "My Workstation",
            allowed_cidrs: null,
            enabled: true,
            os_hint: null,
            agent_count: 0,
            allowed_server_count: 0,
            last_seen_at: null,
            created_at: "2026-12-16T00:00:00Z",
            updated_at: "2026-12-16T00:00:00Z",
          },
          201
        );
      }
      if (url === "/api/v1/machines/mach-1/agents" && method === "POST") {
        return jsonResponse(
          {
            id: "agent-1",
            machine_id: "mach-1",
            machine_slug: "my-workstation",
            machine_display_name: "My Workstation",
            slug: "claude-desktop",
            display_name: "Claude Desktop",
            client_type: "claude_desktop",
            discovery_mode: "direct",
            enabled: true,
            pinned_tools: [],
            active_token_count: 0,
            effective_server_count: 1,
            effective_tool_count: 2,
            last_seen_at: null,
            created_at: "2026-12-16T00:00:00Z",
            updated_at: "2026-12-16T00:00:00Z",
          },
          201
        );
      }
      if (url.startsWith("/api/v1/rules/") && method === "PUT") {
        return jsonResponse({
          policy_version: 2,
          rules: [],
          scope_id: "agent-1",
          scope_type: "agent",
          server_id: null,
          broadcast: {
            generation: 1,
            handshake_sessions_failed: 0,
            handshake_sessions_notified: 0,
            subscriptions_listen_notified: true,
          },
        });
      }
      if (url === "/api/v1/agents/agent-1/tokens" && method === "POST") {
        return jsonResponse(
          {
            token: "mfm_wiz12345_plaintextskeletonvalue",
            token_prefix: "mfm_wiz12345",
          },
          201
        );
      }
      if (url === "/api/v1/agents/agent-1/snippets" && method === "GET") {
        return jsonResponse({
          agent_id: "agent-1",
          agent_slug: "claude-desktop",
          agent_display_name: "Claude Desktop",
          machine_id: "mach-1",
          machine_slug: "my-workstation",
          machine_display_name: "My Workstation",
          base_url: "http://127.0.0.1:8765",
          candidate_base_urls: [],
          client_type: "claude_desktop",
          endpoint_url: "http://127.0.0.1:8765/mcp",
          explicit_endpoint_url: "http://127.0.0.1:8765/mcp/my-workstation/claude-desktop",
          sse_endpoint_url: "http://127.0.0.1:8765/sse",
          route_style: "unified",
          token_placeholder: "<MFM_TOKEN>",
          snippets: [
            {
              id: "claude-json",
              client: "claude_desktop",
              title: "Claude Desktop JSON",
              variant: "unified",
              language: "json",
              file_path_hint: "~/.config/Claude/claude_desktop_config.json",
              content: '{\n  "mcpServers": {\n    "gateway": { "url": "http://127.0.0.1:8765/mcp", "headers": { "Authorization": "Bearer <MFM_TOKEN>" } }\n  }\n}',
            },
          ],
        });
      }
      if (url === "/api/v1/settings" && method === "PATCH") {
        return jsonResponse(createMockSettings({ setup_completed: true }));
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: url } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);

    // Jump to Step 3
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    expect(
      await screen.findByText(/Step 3: First machine, agent, and connection/i)
    ).toBeInTheDocument();

    // Live tool count badge should appear
    expect(await screen.findByText("2 tools")).toBeInTheDocument();
    expect(screen.getByTestId("connection-pulse")).toHaveTextContent(
      "Waiting to connect…"
    );

    // Create Machine & Agent
    fireEvent.click(
      screen.getByRole("button", { name: /Create machine, agent, and snippet/i })
    );

    expect(await screen.findByText("Client config snippet")).toBeInTheDocument();
    expect(screen.getAllByText(/<MFM_TOKEN>/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Merge carefully:/i)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Copy config for Claude Desktop JSON/i })
    ).toBeInTheDocument();

    // Issue one-time token and confirm in-memory substitution without sending token to /snippets
    fireEvent.click(
      screen.getByRole("button", { name: /Issue one-time token/i })
    );
    await waitFor(() => {
      expect(
        screen.getByText(/mfm_wiz12345_plaintextskeletonvalue/)
      ).toBeInTheDocument();
    });
    for (const [u] of fetchMock.mock.calls) {
      if (String(u).includes("/snippets")) {
        expect(String(u)).not.toContain("mfm_wiz12345_plaintextskeletonvalue");
      }
    }

    // Emit SSE client.connected event
    act(() => {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1];
      es.emit("client.connected", {
        ts: "2026-12-16T00:01:00Z",
        machine_id: "mach-1",
        machine_slug: "my-workstation",
        machine_display_name: "My Workstation",
        agent_id: "agent-1",
        agent_slug: "claude-desktop",
        agent_display_name: "Claude Desktop",
        token_prefix: "mfm_1234",
        transport: "streamable_http",
        client_ip: "127.0.0.1",
        client_name: "Claude Desktop",
        client_version: "1.0.0",
        protocol_version: "2025-03-26",
      });
    });

    expect(screen.getByTestId("connection-pulse")).toHaveTextContent("Connected ✓");

    // Finish setup -> navigates to /
    fireEvent.click(screen.getByRole("button", { name: /Finish setup/i }));
    expect(await screen.findByTestId("dashboard-page")).toBeInTheDocument();
  });

  it("renders LoginGate when /api/v1/auth/status returns unauthenticated", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "unauthenticated",
            authenticated: false,
            lan_mode_enabled: true,
            password_set: true,
            password_updated_at: "2026-12-16T00:00:00Z",
            session: null,
            setup_completed: false,
          });
        }
        return jsonResponse({}, 401);
      })
    );

    renderSetup();
    expect(await screen.findByLabelText("Admin password")).toBeInTheDocument();
    expect(screen.queryByText(/Unable to load setup/i)).not.toBeInTheDocument();
  });

  it("sends current_password when changing an existing admin password in Step 1 and shows restart banner", async () => {
    let passwordBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "cookie",
            authenticated: true,
            lan_mode_enabled: true,
            password_set: true,
            password_updated_at: "2026-12-16T00:00:00Z",
            session: null,
            setup_completed: false,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(
            createMockSettings({
              lan_mode_enabled: true,
              bind_host: "0.0.0.0",
              network_info: {
                ...createMockSettings().network_info,
                password_set: true,
                restart_required: true,
              },
            })
          );
        }
        if (url === "/api/v1/servers" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/auth/password" && method === "POST") {
          passwordBody = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse({ password_set: true });
        }
        if (url === "/api/v1/settings" && method === "PATCH") {
          return jsonResponse(createMockSettings({ lan_mode_enabled: true }));
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    expect(await screen.findByText(/Gateway restart required/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    fireEvent.change(screen.getByLabelText("Current admin password"), {
      target: { value: "old-pass-123" },
    });
    fireEvent.change(screen.getByLabelText("Admin password (min 8 characters)"), {
      target: { value: "new-pass-456" },
    });
    fireEvent.change(screen.getByLabelText("Confirm admin password"), {
      target: { value: "new-pass-456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));

    await waitFor(() => {
      expect(passwordBody).toEqual({
        current_password: "old-pass-123",
        new_password: "new-pass-456",
        revoke_other_sessions: true,
      });
    });
  });

  it("ignores SSE client.connected events from other agent IDs in Step 3", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(createMockSettings({ setup_completed: true }));
        }
        if (url === "/api/v1/servers" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url.startsWith("/api/v1/tools")) {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "POST") {
          return jsonResponse({ id: "m-1", slug: "my-workstation", display_name: "My Workstation", enabled: true }, 201);
        }
        if (url === "/api/v1/machines/m-1/agents" && method === "POST") {
          return jsonResponse({ id: "agent-target", slug: "claude-desktop", display_name: "Claude Desktop", client_type: "claude_desktop", discovery_mode: "direct", enabled: true }, 201);
        }
        if (url.startsWith("/api/v1/agents/agent-target/snippets")) {
          return jsonResponse({
            agent_id: "agent-target",
            selected_base_url: "http://127.0.0.1:8765",
            token_placeholder: "<MFM_TOKEN>",
            candidate_base_urls: [],
            snippets: [
              { id: "cursor", title: "Cursor", file_path_hint: "~/.cursor/mcp.json", content: "{}" },
              { id: "claude-desktop", title: "Claude Desktop", file_path_hint: "claude_desktop_config.json", content: "{}" },
            ],
          });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    fireEvent.click(screen.getByRole("button", { name: /Create machine, agent, and snippet/i }));
    expect(await screen.findByRole("button", { name: "Copy config for Claude Desktop" })).toBeInTheDocument();

    act(() => {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1];
      es.emit("client.connected", {
        ts: "2026-12-16T00:01:00Z",
        machine_id: "m-other",
        machine_slug: "other",
        machine_display_name: "Other",
        agent_id: "agent-other",
        agent_slug: "other",
        agent_display_name: "Other",
        token_prefix: "mfm_9999",
        transport: "streamable_http",
        client_ip: "127.0.0.1",
        client_name: "Other",
        client_version: "1.0.0",
        protocol_version: "2025-03-26",
      });
    });
    expect(screen.getByTestId("connection-pulse")).toHaveTextContent("Waiting to connect…");

    act(() => {
      const es = MockEventSource.instances[MockEventSource.instances.length - 1];
      es.emit("client.connected", {
        ts: "2026-12-16T00:01:01Z",
        machine_id: "m-1",
        machine_slug: "my-workstation",
        machine_display_name: "My Workstation",
        agent_id: "agent-target",
        agent_slug: "claude-desktop",
        agent_display_name: "Claude Desktop",
        token_prefix: "mfm_1234",
        transport: "streamable_http",
        client_ip: "127.0.0.1",
        client_name: "Claude Desktop",
        client_version: "1.0.0",
        protocol_version: "2025-03-26",
      });
    });
    expect(screen.getByTestId("connection-pulse")).toHaveTextContent("Connected ✓");
  });

  it("promotes secrets on Step 2 inline paste import, supports HTTP headers_refs with max_sessions=3, and reuses existing machine safely in Step 3", async () => {
    let commitBody: Record<string, unknown> | null = null;
    let createServerBody: Record<string, unknown> | null = null;
    const rulePuts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const rawSecret = "ghp_superSecretInlineValue987654";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(createMockSettings({ setup_completed: true }));
        }
        if (url === "/api/v1/servers" && method === "GET") {
          return jsonResponse({ items: [createMockServer("srv-1", "github", "GitHub")], total: 1 });
        }
        if (url === "/api/v1/servers/templates") {
          return jsonResponse({ items: [] });
        }
        if (url === "/api/v1/servers" && method === "POST") {
          createServerBody = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse(createMockServer("srv-2", "linear", "Linear"), 201);
        }
        if (url === "/api/v1/importers/parse" && method === "POST") {
          return jsonResponse({
            detected_format: "mcp_servers_json",
            candidates: [
              {
                source_key: "gh-inline",
                slug: "gh-inline",
                display_name: "GH Inline",
                transport: "stdio",
                command: "npx",
                args: ["-y", "@modelcontextprotocol/server-github"],
                env_refs: { GITHUB_TOKEN: "${secret:github_token}" },
                headers_refs: {},
                session_mode: "shared_pool",
                startup_mode: "eager",
                collision_status: "none",
                default_action: "create",
                detected_secrets: [
                  {
                    field: "env_refs",
                    key: "GITHUB_TOKEN",
                    secret_name: "github_token",
                    masked_preview: "ghp_***",
                    already_in_vault: false,
                    reason: "looks_like_secret",
                  },
                ],
              },
            ],
            warnings: [],
          });
        }
        if (url === "/api/v1/importers/commit" && method === "POST") {
          commitBody = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse({ imported_count: 1, skipped_count: 0, results: [] });
        }
        if (url.startsWith("/api/v1/tools")) {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "GET") {
          return jsonResponse({
            items: [{ id: "m-existing", slug: "existing-box", display_name: "Existing Box", enabled: true }],
            total: 1,
          });
        }
        if (url === "/api/v1/machines/m-existing/agents" && method === "POST") {
          return jsonResponse(
            {
              id: "agent-new",
              slug: "cursor",
              display_name: "Cursor",
              client_type: "cursor",
              discovery_mode: "direct",
              enabled: true,
            },
            201
          );
        }
        if (url.startsWith("/api/v1/rules/") && method === "PUT") {
          rulePuts.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
          return jsonResponse({ updated: 1 });
        }
        if (url.startsWith("/api/v1/agents/agent-new/snippets")) {
          return jsonResponse({
            agent_id: "agent-new",
            selected_base_url: "http://127.0.0.1:8765",
            token_placeholder: "<MFM_TOKEN>",
            candidate_base_urls: [],
            snippets: [
              { id: "cursor", title: "Cursor", file_path_hint: "~/.cursor/mcp.json", content: "{}" },
            ],
          });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: /Servers/i }));
    await screen.findByText(/Step 2: Add servers/i);

    // HTTP template headers_refs + max_sessions=3
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Linear" } });
    fireEvent.change(screen.getByLabelText("Transport"), { target: { value: "streamable_http" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), {
      target: { value: "https://mcp.linear.app/mcp" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add header" }));
    fireEvent.click(screen.getByRole("button", { name: "Add server" }));
    await waitFor(() => {
      expect(createServerBody).toMatchObject({
        transport: "streamable_http",
        max_sessions: 3,
        headers_refs: { Authorization: "Bearer ${secret:api_token}" },
      });
    });

    // Inline paste import populates create_secrets and never leaks raw value in DOM
    fireEvent.click(screen.getByRole("tab", { name: "Import config" }));
    fireEvent.change(screen.getByLabelText(/Or paste a config/i), {
      target: {
        value: JSON.stringify({
          mcpServers: {
            "gh-inline": {
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-github"],
              env: { GITHUB_TOKEN: rawSecret },
            },
          },
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));
    expect(await screen.findByText(/Encrypt and store 1 detected secret/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import selected servers" }));
    await waitFor(() => {
      expect(commitBody).toMatchObject({
        create_secrets: [{ name: "github_token", value: rawSecret }],
        items: [
          {
            slug: "gh-inline",
            env_refs: { GITHUB_TOKEN: "${secret:github_token}" },
          },
        ],
      });
    });
    expect(document.body.textContent).not.toContain(rawSecret);

    // Step 3 reuses existing machine and scopes rule PUTs per server_id
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    fireEvent.click(await screen.findByRole("radio", { name: "Use existing" }));
    fireEvent.click(
      screen.getByRole("button", { name: /Create machine, agent, and snippet/i })
    );
    await waitFor(() => {
      expect(rulePuts.some((p) => p.url.includes("m-existing") && p.body.server_id === "srv-1")).toBe(true);
    });
  });

  it("surfaces per-item failures from /api/v1/importers/commit in Step 2 instead of clearing preview", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings") return jsonResponse(createMockSettings({ setup_completed: true }));
        if (url === "/api/v1/servers") return jsonResponse({ items: [], total: 0 });
        if (url === "/api/v1/servers/templates") return jsonResponse({ items: [] });
        if (url === "/api/v1/importers/parse" && method === "POST") {
          return jsonResponse({
            detected_format: "mcp_servers_json",
            candidates: [
              {
                source_key: "broken",
                slug: "broken",
                display_name: "Broken Server",
                transport: "stdio",
                command: "npx",
                args: ["bad"],
                env_refs: {},
                headers_refs: {},
                session_mode: "shared_pool",
                startup_mode: "eager",
                collision_status: "none",
                default_action: "create",
                detected_secrets: [],
              },
            ],
            warnings: [],
          });
        }
        if (url === "/api/v1/importers/commit" && method === "POST") {
          return jsonResponse({
            imported_count: 0,
            skipped_count: 0,
            failed_count: 1,
            results: [
              {
                slug: "broken",
                action: "create",
                status: "failed",
                error: "INVALID_SECRET_REF",
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: /Servers/i }));
    fireEvent.click(await screen.findByRole("tab", { name: "Import config" }));
    fireEvent.change(screen.getByLabelText(/Or paste a config/i), {
      target: { value: '{"mcpServers":{"broken":{"command":"npx","args":["bad"]}}}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));
    expect(await screen.findByText("Broken Server")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import selected servers" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /broken \(INVALID_SECRET_REF\)/i
    );
    expect(screen.getByText("Broken Server")).toBeInTheDocument();
  });

  it("resets Step 1 password editor after change and recovers Step 3 partial failure via retry button", async () => {
    let snippetAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "cookie",
            authenticated: true,
            lan_mode_enabled: true,
            password_set: true,
            password_updated_at: "2026-12-16T00:00:00Z",
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(
            createMockSettings({
              setup_completed: true,
              lan_mode_enabled: true,
              bind_host: "0.0.0.0",
              network_info: {
                ...createMockSettings().network_info,
                password_set: true,
              },
            })
          );
        }
        if (url === "/api/v1/servers" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/auth/password" && method === "POST") {
          return jsonResponse({ password_set: true });
        }
        if (url === "/api/v1/settings" && method === "PATCH") {
          return jsonResponse(
            createMockSettings({
              setup_completed: true,
              lan_mode_enabled: true,
              bind_host: "0.0.0.0",
              network_info: {
                ...createMockSettings().network_info,
                password_set: true,
              },
            })
          );
        }
        if (url.startsWith("/api/v1/tools")) return jsonResponse({ items: [], total: 0 });
        if (url === "/api/v1/machines" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "POST") {
          return jsonResponse({ id: "m-1", slug: "my-workstation", display_name: "My Workstation", enabled: true }, 201);
        }
        if (url === "/api/v1/machines/m-1/agents" && method === "POST") {
          return jsonResponse({ id: "a-1", slug: "claude-desktop", display_name: "Claude Desktop", client_type: "claude_desktop", discovery_mode: "direct", enabled: true }, 201);
        }
        if (url.startsWith("/api/v1/agents/a-1/snippets")) {
          snippetAttempts += 1;
          if (snippetAttempts === 1) {
            return jsonResponse({ error: { code: "SERVER_ERROR", message: "boom" } }, 500);
          }
          return jsonResponse({
            agent_id: "a-1",
            base_url: "http://127.0.0.1:8765",
            token_placeholder: "<MFM_TOKEN>",
            candidate_base_urls: [],
            snippets: [
              { id: "claude-desktop", title: "Claude Desktop", file_path_hint: "claude_desktop_config.json", content: "{}" },
            ],
          });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    fireEvent.change(screen.getByLabelText("Current admin password"), {
      target: { value: "old-pass-123" },
    });
    fireEvent.change(screen.getByLabelText("Admin password (min 8 characters)"), {
      target: { value: "new-pass-456" },
    });
    fireEvent.change(screen.getByLabelText("Confirm admin password"), {
      target: { value: "new-pass-456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await screen.findByText(/Step 2: Add servers/i);

    // Go back to Step 1 and verify password editor is closed.
    fireEvent.click(screen.getByRole("button", { name: /Network and security/i }));
    await screen.findByText(/Step 1: Network and security/i);
    expect(screen.queryByLabelText("Current admin password")).not.toBeInTheDocument();

    // Jump to Step 3 and trigger snippet failure then retry recovery.
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Create machine, agent, and snippet/i })
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Agent created, but loading snippets failed/i
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Retry permissions & snippet" })
    );
    expect(
      await screen.findByRole("button", { name: "Copy config for Claude Desktop" })
    ).toBeInTheDocument();
  });

  it("supports Copy and Use as bind address (stripping IPv6 brackets) for Tailscale candidates in Step 1", async () => {
    const copySpy = vi
      .spyOn(clipboardLib, "copyToClipboard")
      .mockResolvedValue({ ok: true, method: "clipboard" });
    let patchBody: Record<string, unknown> | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "cookie",
            authenticated: true,
            lan_mode_enabled: true,
            password_set: true,
            password_updated_at: "2026-12-16T00:00:00Z",
            session: null,
            setup_completed: false,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(
            createMockSettings({
              lan_mode_enabled: true,
              bind_host: "0.0.0.0",
              network_info: {
                ...createMockSettings().network_info,
                password_set: true,
                candidate_urls: [
                  { kind: "loopback", label: "Localhost (127.0.0.1)", url: "http://127.0.0.1:8765" },
                  { kind: "lan_ip", label: "LAN (eno1)", url: "http://192.168.1.42:8765" },
                  { kind: "lan_ip", label: "Tailscale (tailscale0)", url: "http://[fd7a:115c:a1e0::34]:8765" },
                ],
              },
            })
          );
        }
        if (url === "/api/v1/settings" && method === "PATCH") {
          patchBody = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse(
            createMockSettings({
              lan_mode_enabled: true,
              bind_host: "fd7a:115c:a1e0::34",
              network_info: { ...createMockSettings().network_info, password_set: true },
            })
          );
        }
        if (url === "/api/v1/servers") {
          return jsonResponse({ items: [], total: 0 });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    expect(screen.getByText(/Includes LAN, Tailscale, VPN/i)).toBeInTheDocument();
    expect(screen.getByText("Tailscale (tailscale0)")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy Tailscale (tailscale0) URL" })
    );
    expect(copySpy).toHaveBeenCalledWith("http://[fd7a:115c:a1e0::34]:8765", {
      label: "Tailscale (tailscale0)",
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Use Tailscale (tailscale0) as bind address",
      })
    );

    const bindHostInput = (await screen.findByLabelText("Bind host")) as HTMLInputElement;
    expect(bindHostInput.value).toBe("fd7a:115c:a1e0::34");

    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => {
      expect(patchBody).toMatchObject({
        lan_mode_enabled: true,
        bind_host: "fd7a:115c:a1e0::34",
      });
    });
  });

  it("validates custom gateway URL in Step 3, fetches snippets with base_url, and passes it into AI prompt", async () => {
    const snippetUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings") return jsonResponse(createMockSettings({ setup_completed: true }));
        if (url === "/api/v1/servers") return jsonResponse({ items: [], total: 0 });
        if (url.startsWith("/api/v1/tools")) return jsonResponse({ items: [], total: 0 });
        if (url === "/api/v1/machines" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "POST") {
          return jsonResponse({ id: "m-1", slug: "my-workstation", display_name: "My Workstation", enabled: true }, 201);
        }
        if (url === "/api/v1/machines/m-1/agents" && method === "POST") {
          return jsonResponse({ id: "a-1", slug: "claude-desktop", display_name: "Claude Desktop", client_type: "claude_desktop", discovery_mode: "direct", enabled: true }, 201);
        }
        if (url.startsWith("/api/v1/agents/a-1/snippets")) {
          snippetUrls.push(url);
          const parsed = new URL(url, "http://localhost");
          const base = parsed.searchParams.get("base_url") ?? "http://127.0.0.1:8765";
          return jsonResponse({
            agent_id: "a-1",
            base_url: base,
            token_placeholder: "<MFM_TOKEN>",
            candidate_base_urls: [
              { kind: "lan_ip", label: "Tailscale (tailscale0)", url: "http://100.64.12.34:8765" },
              { kind: "loopback", label: "Localhost (127.0.0.1)", url: "http://127.0.0.1:8765" },
            ],
            snippets: [
              {
                id: "claude-desktop",
                title: "Claude Desktop",
                file_path_hint: "claude_desktop_config.json",
                content: `{"url":"${base}/mcp"}`,
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Create machine, agent, and snippet/i })
    );

    const gatewaySelect = await screen.findByLabelText("Gateway URL");
    fireEvent.change(gatewaySelect, { target: { value: "__custom__" } });
    const customInput = screen.getByLabelText("Custom gateway URL");

    // Reject missing scheme
    fireEvent.change(customInput, { target: { value: "my-box.ts.net" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply URL" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/http:\/\/ or https:\/\//i);

    // Reject query parameter
    fireEvent.change(customInput, { target: { value: "https://my-box.ts.net?foo=bar" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply URL" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/query parameters or fragments/i);

    // Reject fragment
    fireEvent.change(customInput, { target: { value: "https://my-box.ts.net#frag" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply URL" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/query parameters or fragments/i);
    expect(snippetUrls).toHaveLength(1);

    // Accept valid URL and strip trailing slash
    fireEvent.change(customInput, { target: { value: "https://my-box.ts.net/" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply URL" }));

    await waitFor(() => {
      expect(snippetUrls.some((u) => u.includes("base_url=https%3A%2F%2Fmy-box.ts.net"))).toBe(true);
    });
    expect(screen.getByText('{"url":"https://my-box.ts.net/mcp"}')).toBeInTheDocument();

    // Open AI prompt modal -> custom URL is default and listed as candidate chip
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt for AI" }));
    expect(
      await screen.findByRole("button", { name: "Custom: https://my-box.ts.net" })
    ).toBeInTheDocument();
    const promptArea = screen.getByLabelText("Generated AI agent prompt") as HTMLTextAreaElement;
    expect(promptArea.value).toContain("https://my-box.ts.net");
  });

  it("opens minimal AI setup prompt modals without Setup options wall while keeping wizard context defaults", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "cookie",
            authenticated: true,
            lan_mode_enabled: true,
            password_set: true,
            password_updated_at: "2026-12-16T00:00:00Z",
            session: null,
            setup_completed: false,
          });
        }
        if (url === "/api/v1/settings") {
          return jsonResponse(
            createMockSettings({
              lan_mode_enabled: true,
              bind_host: "0.0.0.0",
              bind_port: 9009,
              network_info: {
                ...createMockSettings().network_info,
                password_set: true,
                candidate_urls: [
                  { kind: "loopback", label: "Localhost", url: "http://127.0.0.1:9009" },
                  { kind: "lan_ip", label: "Tailscale (tailscale0)", url: "http://100.64.12.34:9009" },
                ],
              },
            })
          );
        }
        if (url === "/api/v1/servers") {
          return jsonResponse({ items: [createMockServer("srv-1", "github", "GitHub")], total: 1 });
        }
        return jsonResponse({}, 404);
      })
    );

    renderSetup();
    await screen.findByText(/Step 1: Network and security/i);

    for (const buttonName of ["Ask AI to run setup", "Copy network & install prompt"]) {
      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      const preview = (await screen.findByLabelText(
        "Generated AI agent prompt"
      )) as HTMLTextAreaElement;
      expect(screen.queryByText("Setup options")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "cursor" })).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Grant all (--grant-all)" })
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy prompt" })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Tailscale (tailscale0): http://100.64.12.34:9009" })
      ).toBeInTheDocument();
      expect(preview.value).toContain("Step 0 — Before you start: inspect & interview the user");
      expect(preview.value).toContain("LAN Access Configuration");
      expect(preview.value).toContain("9009");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }
  });

  it("blocks jumping ahead on first run until prior steps complete, supports Step 1 radio arrow keys and integer port validation, and notifies on template fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: false,
          });
        }
        if (url === "/api/v1/settings" && method === "GET") {
          return jsonResponse(createMockSettings({ setup_completed: false }));
        }
        if (url === "/api/v1/settings" && method === "PATCH") {
          return jsonResponse(createMockSettings({ setup_completed: false }));
        }
        if (url === "/api/v1/servers" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/servers/templates" && method === "GET") {
          return jsonResponse({ error: { code: "SERVER_ERROR", message: "down" } }, 500);
        }
        if (url.startsWith("/api/v1/tools")) {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/machines" && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        return jsonResponse({}, 404);
      })
    );

    const { unmount } = renderSetup();
    await screen.findByText(/Step 1: Network and security/i);

    // First-run: Steps 2 and 3 cannot be skipped to before Step 1 completes
    const step2Btn = screen.getByRole("button", { name: /Servers/i });
    const step3Btn = screen.getByRole("button", { name: /Client and connection/i });
    expect(step2Btn).toBeDisabled();
    expect(step3Btn).toBeDisabled();

    // Radio group arrow-key navigation in Step 1
    const localRadio = screen.getByRole("radio", { name: /Local only/i });
    const lanRadio = screen.getByRole("radio", { name: /LAN \(all interfaces\)/i });
    expect(localRadio).toHaveAttribute("tabindex", "0");
    expect(lanRadio).toHaveAttribute("tabindex", "-1");
    localRadio.focus();
    fireEvent.keyDown(localRadio, { key: "ArrowRight" });
    expect(lanRadio).toHaveAttribute("aria-checked", "true");
    expect(lanRadio).toHaveFocus();
    fireEvent.keyDown(lanRadio, { key: "ArrowLeft" });
    expect(localRadio).toHaveAttribute("aria-checked", "true");
    expect(localRadio).toHaveFocus();

    // Reject decimal port instead of silently truncating
    fireEvent.click(screen.getByRole("button", { name: /Advanced network/i }));
    const portInput = screen.getByLabelText("Bind port");
    fireEvent.change(portInput, { target: { value: "8765.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /whole number between 1 and 65535/i
    );
    expect(screen.getByText(/Step 1: Network and security/i)).toBeInTheDocument();

    fireEvent.change(portInput, { target: { value: "8765.0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /whole number between 1 and 65535/i
    );

    // Valid integer port completes Step 1 and unlocks Step 2 (Step 3 stays locked)
    fireEvent.change(portInput, { target: { value: "8765" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    expect(await screen.findByText(/Step 2: Add servers/i)).toBeInTheDocument();
    expect(
      await screen.findByText(/using built-in templates/i)
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Client and connection/i })).toBeDisabled();

    // Going back keeps Step 2 unlocked
    fireEvent.click(screen.getByRole("button", { name: /Network and security/i }));
    await screen.findByText(/Step 1: Network and security/i);
    expect(screen.getByRole("button", { name: /Servers/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Client and connection/i })).toBeDisabled();

    // Advancing through Step 2 unlocks Step 3 and connects SSE strictly to client.connected
    fireEvent.click(screen.getByRole("button", { name: /Servers/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Continue to client setup/i }));
    await screen.findByText(/Step 3: First machine, agent, and connection/i);
    expect(screen.getByRole("button", { name: /Client and connection/i })).toBeEnabled();

    const step3Source = MockEventSource.instances[MockEventSource.instances.length - 1];
    expect(step3Source.url).toBe("/api/v1/events/sse?topics=client.connected");
    unmount();
    expect(step3Source.readyState).toBe(MockEventSource.CLOSED);
    sseStore.disconnect();
  });

  it("does not disconnect a pre-existing SSE connection when Step 3 unmounts", async () => {
    sseStore.connect({ topics: ["server.health", "client.connected"] });
    const sharedSource = MockEventSource.instances[MockEventSource.instances.length - 1];
    const countBefore = MockEventSource.instances.length;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/auth/status") {
          return jsonResponse({
            auth_mode: "loopback_unlocked",
            authenticated: true,
            lan_mode_enabled: false,
            password_set: false,
            password_updated_at: null,
            session: null,
            setup_completed: true,
          });
        }
        if (url === "/api/v1/settings") {
          return jsonResponse(createMockSettings({ setup_completed: true }));
        }
        if (url === "/api/v1/servers" || url.startsWith("/api/v1/tools") || url === "/api/v1/machines") {
          return jsonResponse({ items: [], total: 0 });
        }
        return jsonResponse({}, 404);
      })
    );

    const { unmount } = renderSetup();
    await screen.findByText(/Step 1: Network and security/i);
    fireEvent.click(screen.getByRole("button", { name: /Client and connection/i }));
    await screen.findByText(/Step 3: First machine, agent, and connection/i);

    expect(MockEventSource.instances.length).toBe(countBefore);
    unmount();
    expect(sharedSource.readyState).not.toBe(MockEventSource.CLOSED);
    sseStore.disconnect();
  });
});
