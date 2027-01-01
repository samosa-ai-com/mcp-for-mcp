import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

  it("renders the overview header, access map, calls panel and recent calls from mocked overview", async () => {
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

    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
    expect(screen.getByText("2 of 3 servers are healthy")).toBeInTheDocument();
    expect(screen.getByText("128 tool calls in the last 24 hours")).toBeInTheDocument();
    expect(screen.getByText("2 machines, 3 agents, 4 open connections to servers")).toBeInTheDocument();
    expect(screen.getByText("128 calls")).toBeInTheDocument();
    expect(screen.getByText("3 errors")).toBeInTheDocument();
    expect(screen.getByText("1 denied")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "1 server needs attention" })).toHaveAttribute(
      "href",
      "/"
    );
    expect(screen.getByRole("img", { name: /24-hour tool calls/i })).toBeInTheDocument();
    expect(screen.queryByText(/Local servers use the gateway computer's files/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refresh/i })).not.toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/ADR-\d+/i);
    expect(screen.getByText("MacBook Pro")).toBeInTheDocument();
    expect(screen.getByText("filesystem__read_file")).toBeInTheDocument();

    const addLink = screen.getByRole("link", { name: /Add server/i });
    expect(addLink).toHaveAttribute("href", "/servers?add=1");
  });

  it.each([
    {
      label: "all healthy",
      kpis: { upstreams_healthy: 6, upstreams_enabled: 6, upstreams_total: 6 },
      expected: "All 6 servers are healthy",
    },
    {
      label: "some unhealthy",
      kpis: { upstreams_healthy: 5, upstreams_enabled: 6, upstreams_total: 6 },
      expected: "5 of 6 servers are healthy",
    },
    {
      label: "no servers",
      kpis: { upstreams_healthy: 0, upstreams_enabled: 0, upstreams_total: 0 },
      expected: "No servers yet",
    },
    {
      label: "missing numbers",
      kpis: {
        upstreams_healthy: undefined,
        upstreams_enabled: undefined,
        upstreams_total: undefined,
      },
      expected: "Server health is not available",
    },
  ])("shows the health sentence for $label", async ({ kpis, expected }) => {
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
          return Promise.resolve(
            jsonResponse({
              ...BASE_OVERVIEW,
              kpis: { ...BASE_OVERVIEW.kpis, ...kpis },
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });

  it("does not count a disabled server as a problem and lists it last as off", async () => {
    const overview = {
      ...BASE_OVERVIEW,
      kpis: {
        ...BASE_OVERVIEW.kpis,
        upstreams_healthy: 1,
        upstreams_enabled: 1,
        upstreams_total: 2,
      },
      topology: {
        ...BASE_OVERVIEW.topology,
        servers: [
          {
            id: "s-off",
            slug: "paused",
            display_name: "Paused Server",
            transport: "stdio",
            enabled: false,
            health_state: "disabled",
            tool_count: 2,
          },
          {
            id: "s1",
            slug: "filesystem",
            display_name: "Local Filesystem",
            transport: "stdio",
            enabled: true,
            health_state: "healthy",
            tool_count: 11,
          },
        ],
      },
      attention_queue: [
        {
          kind: "lazy_discovery_recommended",
          severity: "warning" as const,
          title: "Cursor IDE sees many tools",
          message: "Search on demand sends it fewer tool descriptions.",
          target_type: "agent",
          target_id: "a1",
          action_hint: "enable_lazy_bm25",
        },
      ],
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
          return Promise.resolve(jsonResponse(overview));
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    expect(await screen.findByText("Your server is healthy")).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Cursor IDE sees many tools");
    expect(rows[1]).toHaveTextContent("Paused Server");
    expect(rows[1]).toHaveTextContent("Off");
    expect(rows[1].querySelector(".bg-status-disabled")).not.toBeNull();
    expect(
      within(rows[1]).getByRole("button", { name: "Turn on" })
    ).toBeInTheDocument();
  });

  it("links map rows, describes what they reach and highlights linked rows on focus", async () => {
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
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    const agentLink = await screen.findByRole("link", { name: /Cursor IDE/i });
    const serverLink = screen.getByRole("link", { name: /Local Filesystem/i });
    expect(agentLink).toHaveAttribute("href", "/clients");
    expect(serverLink).toHaveAttribute("href", "/servers");
    expect(screen.getByRole("link", { name: "Edit access" })).toHaveAttribute(
      "href",
      "/clients"
    );
    expect(agentLink).toHaveTextContent("1 server");
    expect(serverLink).toHaveTextContent("11 tools");

    expect(agentLink).toHaveAccessibleDescription(
      /Local Filesystem \(8 of 11 tools\)/
    );
    expect(serverLink).toHaveAccessibleDescription(
      /Cursor IDE \(8 of 11 tools\)/
    );

    const lines = screen.getByTestId("access-map-lines");
    expect(lines).toHaveAttribute("aria-hidden", "true");
    expect(lines.querySelectorAll("path")).toHaveLength(1);

    fireEvent.focus(agentLink);
    expect(serverLink).toHaveTextContent("8 of 11 tools");
    expect(serverLink).toHaveAttribute("data-state", "highlighted");
    expect(lines.querySelector("path")).toHaveAttribute(
      "data-state",
      "highlighted"
    );

    fireEvent.focus(serverLink);
    expect(agentLink).toHaveTextContent("8 of 11 tools");
    expect(agentLink).toHaveAttribute("data-state", "highlighted");
  });

  it("draws denied and error parts of the 24-hour chart separately", async () => {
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
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");

    const chart = await screen.findByRole("img", {
      name: /24-hour tool calls/i,
    });
    const denied = chart.querySelectorAll('rect[data-part="denied"]');
    const errors = chart.querySelectorAll('rect[data-part="errors"]');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toHaveClass("fill-status-degraded");
    expect(errors).toHaveLength(2);
    expect(errors[0]).toHaveClass("fill-status-failed");
    expect(chart.querySelectorAll("title")).toHaveLength(2);
    expect(chart.querySelector("title")?.textContent).toContain("40 calls");
  });

  it("shows em dashes when calls and session figures are absent", async () => {
    const partialOverview = {
      ...BASE_OVERVIEW,
      kpis: {
        ...BASE_OVERVIEW.kpis,
        active_sessions: undefined,
        calls_24h: undefined,
        errors_24h: undefined,
        denied_24h: undefined,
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

    expect(
      await screen.findByText("— tool calls in the last 24 hours")
    ).toBeInTheDocument();
    expect(screen.getByText("— calls")).toBeInTheDocument();
    expect(screen.getByText("— errors")).toBeInTheDocument();
    expect(screen.getByText("— denied")).toBeInTheDocument();
    expect(
      screen.getByText("2 machines, 3 agents, — open connections to servers")
    ).toBeInTheDocument();
  });

  it("adds a live audit event to the recent calls table", async () => {
    class MockEventSource {
      static instances: MockEventSource[] = [];
      static readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private listeners = new Map<
        string,
        Array<(ev: MessageEvent<string>) => void>
      >();

      constructor() {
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
    vi.stubGlobal("EventSource", MockEventSource);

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
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithShell("/");
    expect(await screen.findByText("filesystem__read_file")).toBeInTheDocument();

    await waitFor(() => {
      expect(MockEventSource.instances.length).toBeGreaterThan(0);
    });
    const es = MockEventSource.instances[MockEventSource.instances.length - 1];
    act(() => {
      es.emit("audit.entry", {
        id: 9001,
        ts: "2026-12-16T23:00:00Z",
        actor_type: "agent",
        agent_display_name: "Cursor IDE",
        server_slug: "github-mcp",
        tool_name: "list_issues",
        status: "ok",
        duration_ms: 42,
      });
    });

    expect(
      await screen.findByText("github-mcp__list_issues")
    ).toBeInTheDocument();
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
    expect(screen.queryByRole("region", { name: "First-run setup" })).not.toBeInTheDocument();
  });

  it("shows dismissible first-run setup banner when setup_completed is false", async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/v1/auth/status") {
          return jsonResponse({ ...BASE_AUTH_LOOPBACK, setup_completed: false });
        }
        if (url === "/readyz") {
          return jsonResponse(BASE_READYZ);
        }
        if (url === "/api/v1/overview") {
          return jsonResponse(BASE_OVERVIEW);
        }
        if (url === "/api/v1/settings" && method === "PATCH") {
          patchCalls.push(JSON.parse(String(init?.body ?? "{}")));
          return jsonResponse({ setup_completed: true });
        }
        return jsonResponse({}, 404);
      })
    );

    renderWithShell("/");
    const banner = await screen.findByRole("region", { name: "First-run setup" });
    expect(within(banner).getByRole("link", { name: "Open setup wizard" })).toHaveAttribute("href", "/setup");

    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(patchCalls).toEqual([{ setup_completed: true }]);
    });
    expect(screen.queryByRole("region", { name: "First-run setup" })).not.toBeInTheDocument();
  });
});
