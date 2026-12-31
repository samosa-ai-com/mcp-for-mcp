import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppShell from "@/features/shell";
import DashboardPage from "./index";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

function renderWithShell(initialPath = "/") {
  const queryClient = makeQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<DashboardPage />} />
            <Route path="servers" element={<div>Servers Page</div>} />
            <Route path="tools" element={<div>Tools Page</div>} />
            <Route path="clients" element={<div>Clients Page</div>} />
            <Route path="snippets" element={<div>Snippets Page</div>} />
            <Route path="logs" element={<div>Logs Page</div>} />
            <Route path="settings" element={<div>Settings Page</div>} />
            <Route path="import" element={<div>Import Page</div>} />
            <Route path="setup" element={<div>Setup Page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const BASE_AUTH_LOOPBACK = {
  auth_mode: "loopback_unlocked",
  authenticated: true,
  lan_mode_enabled: false,
  password_set: false,
  password_updated_at: null,
  session: null,
  setup_completed: true,
};

const BASE_READYZ = {
  status: "ok",
  db: "ok",
  vault: "ok",
  upstreams: {
    healthy: 2,
    degraded: 0,
    failed: 1,
    enabled: 3,
  },
};

const BASE_OVERVIEW = {
  kpis: {
    upstreams_healthy: 2,
    upstreams_enabled: 3,
    upstreams_total: 3,
    active_sessions: 4,
    machines_total: 2,
    agents_total: 3,
    calls_24h: 128,
    errors_24h: 3,
    denied_24h: 1,
    error_rate_24h: 0.0234,
  },
  sparkline_24h: [
    { hour_utc: "2026-12-16T21:00:00Z", total: 40, errors: 1, denied: 0, error_rate: 0.025 },
    { hour_utc: "2026-12-16T22:00:00Z", total: 88, errors: 2, denied: 1, error_rate: 0.022 },
  ],
  host_locality_notice:
    "Filesystem-type MCP servers run on the gateway host and operate on the gateway host's files.",
  topology: {
    machines: [
      {
        id: "m1",
        slug: "macbook-pro",
        display_name: "MacBook Pro",
        enabled: true,
        agents: [
          {
            id: "a1",
            slug: "cursor",
            display_name: "Cursor IDE",
            client_type: "cursor",
            discovery_mode: "direct",
            enabled: true,
            last_seen_at: "2026-12-16T22:30:00Z",
          },
        ],
      },
    ],
    servers: [
      {
        id: "s1",
        slug: "filesystem",
        display_name: "Local Filesystem",
        transport: "stdio",
        enabled: true,
        health_state: "healthy",
        tool_count: 11,
      },
      {
        id: "s2",
        slug: "github-mcp",
        display_name: "GitHub MCP",
        transport: "streamable_http",
        enabled: true,
        health_state: "failed",
        tool_count: 14,
      },
    ],
    edges: [
      {
        agent_id: "a1",
        server_id: "s1",
        allowed_tool_count: 8,
      },
    ],
  },
  attention_queue: [
    {
      kind: "server_failed",
      severity: "error",
      title: "GitHub MCP circuit open",
      message: "Upstream crashed 5 times in 60s.",
      target_type: "server",
      target_id: "s2",
      action_hint: "Check token secret and restart server",
    },
  ],
  recent_calls: [
    {
      id: 101,
      ts: "2026-12-16T22:45:00Z",
      actor_type: "agent",
      agent_id: "a1",
      agent_display_name: "Cursor IDE",
      machine_id: "m1",
      machine_display_name: "MacBook Pro",
      mcp_method: "tools/call",
      server_slug: "filesystem",
      tool_name: "read_file",
      status: "ok",
      duration_ms: 19,
      error_code: null,
      redacted_args: '{"path":"/srv/app/README.md"}',
      token_prefix: "mfm_abcd",
      client_ip: "127.0.0.1",
    },
  ],
};

describe("Dashboard & AppShell", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    if (typeof window.ResizeObserver === "undefined") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders KPI strip, sparkline, host locality notice, topology, and recent calls from mocked overview", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/auth/status")) {
        return Promise.resolve(jsonResponse(BASE_AUTH_LOOPBACK));
      }
      if (url.includes("/readyz")) {
        return Promise.resolve(jsonResponse(BASE_READYZ));
      }
      if (url.includes("/api/v1/overview")) {
        return Promise.resolve(jsonResponse(BASE_OVERVIEW));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithShell("/");

    expect(await screen.findByText("128")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.getByText("Gateway healthy")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /24-hour tool calls/i })).toBeInTheDocument();
    expect(screen.getByText(/Local servers use the gateway computer's files/i)).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/ADR-\d+/i);
    expect(screen.getByText("MacBook Pro")).toBeInTheDocument();
    expect(screen.getByText("filesystem__read_file")).toBeInTheDocument();
  });

  it("renders em dash when a KPI field is absent in overview response", async () => {
    const partialOverview = {
      ...BASE_OVERVIEW,
      kpis: {
        ...BASE_OVERVIEW.kpis,
        active_sessions: undefined,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/auth/status")) {
          return Promise.resolve(jsonResponse(BASE_AUTH_LOOPBACK));
        }
        if (url.includes("/readyz")) {
          return Promise.resolve(jsonResponse(BASE_READYZ));
        }
        if (url.includes("/api/v1/overview")) {
          return Promise.resolve(jsonResponse(partialOverview));
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    expect(await screen.findByText("Active sessions")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("renders attention queue items from unhealthy servers", async () => {
    const overviewWithDerivedUnhealthy = {
      ...BASE_OVERVIEW,
      attention_queue: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/auth/status")) {
          return Promise.resolve(jsonResponse(BASE_AUTH_LOOPBACK));
        }
        if (url.includes("/readyz")) {
          return Promise.resolve(jsonResponse(BASE_READYZ));
        }
        if (url.includes("/api/v1/overview")) {
          return Promise.resolve(jsonResponse(overviewWithDerivedUnhealthy));
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    expect(await screen.findByText("GitHub MCP (github-mcp)")).toBeInTheDocument();
    expect(screen.getByText("Server health is failed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Restart/i })).toBeInTheDocument();
  });

  it("renders Admin Login gate when unauthenticated and surfaces rate-limit error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/auth/status")) {
          return Promise.resolve(
            jsonResponse({
              auth_mode: "unauthenticated",
              authenticated: false,
              lan_mode_enabled: true,
              password_set: true,
              password_updated_at: "2026-12-16T20:00:00Z",
              session: null,
              setup_completed: true,
            })
          );
        }
        if (url.includes("/api/v1/auth/login")) {
          return Promise.resolve(
            jsonResponse(
              {
                error: {
                  code: "RATE_LIMITED",
                  message: "Too many failed attempts",
                  details: { retry_after_s: 42 },
                },
              },
              429
            )
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    const passwordInput = await screen.findByLabelText(/Admin Password/i);
    expect(screen.getByText("Sign in to manage your gateway")).toBeInTheDocument();

    fireEvent.change(passwordInput, { target: { value: "wrong-pass" } });
    fireEvent.click(screen.getByRole("button", { name: /Sign In/i }));

    expect(
      await screen.findByText(/Too many failed attempts\. Try again in 42s\./i)
    ).toBeInTheDocument();
  });

  it("opens Cmd+K palette and filters mocked server, tool, machine, and agent lists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/auth/status")) {
          return Promise.resolve(jsonResponse(BASE_AUTH_LOOPBACK));
        }
        if (url.includes("/readyz")) {
          return Promise.resolve(jsonResponse(BASE_READYZ));
        }
        if (url.includes("/api/v1/overview")) {
          return Promise.resolve(jsonResponse(BASE_OVERVIEW));
        }
        if (url.includes("/api/v1/servers")) {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  id: "s1",
                  slug: "filesystem",
                  display_name: "Local Filesystem",
                  transport: "stdio",
                  enabled: true,
                  runtime: { health_state: "healthy" },
                },
                {
                  id: "s2",
                  slug: "github-mcp",
                  display_name: "GitHub MCP",
                  transport: "streamable_http",
                  enabled: true,
                  runtime: { health_state: "failed" },
                },
              ],
              total: 2,
            })
          );
        }
        if (url.includes("/api/v1/tools")) {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  exposed_name: "filesystem__read_file",
                  original_name: "read_file",
                  full_namespaced_name: "filesystem__read_file",
                  server_slug: "filesystem",
                },
              ],
              total: 1,
              limit: 100,
              offset: 0,
              has_more: false,
            })
          );
        }
        if (url.includes("/api/v1/machines")) {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  id: "m1",
                  slug: "macbook-pro",
                  display_name: "MacBook Pro",
                  agent_count: 1,
                },
              ],
              total: 1,
            })
          );
        }
        if (url.includes("/api/v1/agents")) {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  id: "a1",
                  slug: "cursor",
                  display_name: "Cursor IDE",
                  machine_slug: "macbook-pro",
                  client_type: "cursor",
                  effective_tool_count: 8,
                },
              ],
              total: 1,
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    await screen.findByText("Overview");

    fireEvent.keyDown(window, { key: "k", metaKey: true });

    const dialog = await screen.findByRole("dialog", { name: /Command palette/i });
    const searchInput = within(dialog).getByPlaceholderText(
      /Jump to server, tool, machine, agent, or action/i
    );
    expect(searchInput).toBeInTheDocument();

    await waitFor(() => {
      expect(within(dialog).getByText("Local Filesystem")).toBeInTheDocument();
      expect(within(dialog).getByText("Cursor IDE")).toBeInTheDocument();
    });

    fireEvent.change(searchInput, { target: { value: "github" } });

    await waitFor(() => {
      expect(within(dialog).getByText("GitHub MCP")).toBeInTheDocument();
      expect(within(dialog).queryByText("Local Filesystem")).not.toBeInTheDocument();
    });
  });
});
