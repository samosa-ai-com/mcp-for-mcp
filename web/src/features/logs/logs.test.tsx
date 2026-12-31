import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import LogsPage from "./index";
import type { ApiSchemas } from "@/lib/api";

type AuditLogDTO = ApiSchemas["AuditLogDTO"];
type AuditLogListResponse = ApiSchemas["AuditLogListResponse"];
type UpstreamServerListResponse = ApiSchemas["UpstreamServerListResponse"];

function makeAuditEntry(overrides: Partial<AuditLogDTO> = {}): AuditLogDTO {
  return {
    id: 101,
    ts: "2026-12-16T12:00:00Z",
    actor_type: "agent",
    machine_id: "m-1",
    machine_display_name: "MacBook Pro",
    agent_id: "a-1",
    agent_display_name: "Cursor",
    token_prefix: "mfm_abcd",
    client_ip: "127.0.0.1",
    server_slug: "github",
    mcp_method: "tools/call",
    tool_name: "github__create_issue",
    redacted_args: '{"repo":"acme/app","token":"[REDACTED]"}',
    status: "ok",
    error_code: null,
    duration_ms: 48.5,
    ...overrides,
  };
}

function makeServersResponse(): UpstreamServerListResponse {
  return {
    items: [
      {
        id: "srv-1",
        slug: "github",
        display_name: "GitHub MCP",
        namespace_prefix: "github__",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        cwd: null,
        url: null,
        env_refs: {},
        headers_refs: {},
        accept_encoding_identity: false,
        oauth_config: null,
        enabled: true,
        session_mode: "shared_pool",
        startup_mode: "eager",
        restart_policy: "on_failure",
        max_sessions: 8,
        ping_interval_s: 30,
        request_timeout_s: 60,
        tags: [],
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
        runtime: {
          health_state: "healthy",
          breaker_state: "closed",
          consecutive_failures: 0,
          crashes_in_window: 0,
          has_started: true,
          in_flight_calls: 0,
          active_sessions: 1,
          tool_count: 5,
          resource_count: 0,
          prompt_count: 0,
          aliased_tool_count: 0,
          restart_attempts: 0,
          session_dead: false,
          p95_latency_ms: 42,
          last_error: null,
          last_failure_at: null,
          last_success_at: "2026-12-16T00:00:00Z",
          last_transition_at: "2026-12-16T00:00:00Z",
        },
      },
    ],
    total: 1,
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

describe("LogsPage (Screen 8)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders audit filters, export menu, and sends filter query params", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [makeAuditEntry()],
      total: 1,
      limit: 25,
      offset: 0,
      has_more: false,
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit/export")) {
        return new Response('{"id":101}\n', {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson",
            "content-disposition": 'attachment; filename="audit.jsonl"',
          },
        });
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<LogsPage />);

    expect(
      screen.getByRole("heading", { name: "Logs & Audit" })
    ).toBeInTheDocument();
    expect(
      screen.getByText("Calls made through the gateway. Values of stored secrets are hidden.")
    ).toBeInTheDocument();

    const exportTrigger = screen.getByRole("button", { name: "Export" });
    fireEvent.click(exportTrigger);
    expect(screen.getByRole("menuitem", { name: "JSONL" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "CSV" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    expect(
      screen.queryByRole("button", { name: /^Refresh$/i })
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Search audit logs")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by server")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by status")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter since date")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter until date")).toBeInTheDocument();
    expect(
      screen.queryByLabelText("Filter by MCP method")
    ).not.toBeInTheDocument();

    for (const label of [
      "Filter by server",
      "Filter by status",
    ]) {
      expect(screen.getByLabelText(label)).toHaveClass(
        "focus-visible:outline-none",
        "focus-visible:ring-2",
        "focus-visible:ring-ring"
      );
    }

    for (const label of ["Filter since date", "Filter until date"]) {
      expect(screen.getByLabelText(label)).toHaveClass("min-w-0", "w-full");
    }

    await waitFor(() => {
      expect(screen.getByText("github__create_issue")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("Filter by status"), {
      target: { value: "denied" },
    });

    await waitFor(() => {
      const calls = fetchMock.mock.calls.map(([u]) =>
        typeof u === "string" ? u : u.toString()
      );
      expect(calls.some((u) => u.includes("/api/v1/audit") && u.includes("status=denied"))).toBe(true);
    });
  });

  it("hides the method filter behind More filters and marks it active", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
      has_more: false,
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<LogsPage />);

    const moreFilters = screen.getByRole("button", { name: /More filters/i });
    expect(moreFilters).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(moreFilters);
    expect(moreFilters).toHaveAttribute("aria-expanded", "true");

    const methodInput = screen.getByLabelText("Filter by MCP method");
    expect(methodInput).toHaveClass("min-w-0", "w-full");
    fireEvent.change(methodInput, { target: { value: "resources/read" } });

    await waitFor(() => {
      const auditCalls = fetchMock.mock.calls
        .map(([input]) => new URL(String(input), "http://localhost"))
        .filter((url) => url.pathname === "/api/v1/audit");
      expect(auditCalls.at(-1)?.searchParams.get("mcp_method")).toBe(
        "resources/read"
      );
    });
    expect(screen.getByRole("button", { name: /More filters/i })).toHaveTextContent(
      "(1)"
    );

    fireEvent.click(screen.getByRole("button", { name: /More filters/i }));
    expect(
      screen.queryByLabelText("Filter by MCP method")
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /More filters/i })).toHaveTextContent(
      "(1)"
    );
  });

  it("exports JSONL and CSV from one Export menu", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
      has_more: false,
    };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit/export")) {
        return new Response('{"id":101}\n', {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson",
            "content-disposition": 'attachment; filename="audit.jsonl"',
          },
        });
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    renderWithQuery(<LogsPage />);

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "JSONL" }));
    await waitFor(() => {
      const exports = fetchMock.mock.calls
        .map(([input]) => String(input))
        .filter((url) => url.startsWith("/api/v1/audit/export"));
      expect(exports.some((url) => url.includes("format=jsonl"))).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "CSV" }));
    await waitFor(() => {
      const exports = fetchMock.mock.calls
        .map(([input]) => String(input))
        .filter((url) => url.startsWith("/api/v1/audit/export"));
      expect(exports.some((url) => url.includes("format=csv"))).toBe(true);
    });
  });

  it("shows duration for ok calls and a dot plus words for problems", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [
        makeAuditEntry(),
        makeAuditEntry({
          id: 102,
          status: "denied",
          tool_name: "github__delete_issue",
        }),
        makeAuditEntry({
          id: 103,
          status: "error",
          mcp_method: "resources/read",
          tool_name: "file:///repo/readme.md",
        }),
        makeAuditEntry({
          id: 104,
          status: "timeout",
          tool_name: "github__slow_op",
        }),
      ],
      total: 4,
      limit: 25,
      offset: 0,
      has_more: false,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<LogsPage />);

    const okRow = await screen.findByRole("row", {
      name: /github__create_issue/,
    });
    expect(within(okRow).getByText("49 ms")).toBeInTheDocument();
    expect(within(okRow).queryByText("tools/call")).not.toBeInTheDocument();

    const deniedRow = screen.getByRole("row", {
      name: /github__delete_issue/,
    });
    expect(within(deniedRow).getByText("Denied")).toBeInTheDocument();
    expect(
      within(deniedRow).getByText("Denied").previousElementSibling
    ).toHaveClass("bg-status-degraded");

    const errorRow = screen.getByRole("row", {
      name: /file:\/\/\/repo\/readme\.md/,
    });
    expect(within(errorRow).getByText("Error")).toBeInTheDocument();
    expect(within(errorRow).getByText("resources/read")).toBeInTheDocument();

    const timeoutRow = screen.getByRole("row", {
      name: /Timed out/,
    });
    expect(
      within(timeoutRow).getByText("Timed out").previousElementSibling
    ).toHaveClass("bg-status-failed");
  });

  it("uses a stacked list below md and opens details from a keyboard-accessible row", async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("/api/v1/servers")) {
          return jsonResponse(makeServersResponse());
        }
        if (url.startsWith("/api/v1/audit")) {
          return jsonResponse({
            items: [makeAuditEntry()],
            total: 1,
            limit: 25,
            offset: 0,
            has_more: false,
          });
        }
        return jsonResponse({}, 404);
      });

      renderWithQuery(<LogsPage />);

      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      const list = await screen.findByRole("list", { name: "Calls" });
      const rowButton = within(list).getByRole("button", {
        name: /github__create_issue/,
      });
      rowButton.focus();
      fireEvent.click(rowButton);
      expect(
        await screen.findByRole("dialog", { name: /audit entry #101/i })
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("keeps the Calls and Live output view in the address", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse({
          items: [],
          total: 0,
          limit: 25,
          offset: 0,
          has_more: false,
        });
      }
      return jsonResponse({}, 404);
    });

    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location-search">{location.search}</div>;
    }

    renderWithQuery(
      <MemoryRouter initialEntries={["/logs?view=live"]}>
        <Routes>
          <Route
            path="/logs"
            element={
              <>
                <LogsPage />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("tab", { name: "Live output" })
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("live-sse-terminal")).toBeInTheDocument();
    expect(screen.getByTestId("location-search")).toHaveTextContent("view=live");

    fireEvent.click(screen.getByRole("tab", { name: "Calls" }));
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).not.toHaveTextContent(
        "view=live"
      );
    });
    expect(screen.getByRole("tab", { name: "Calls" })).toHaveAttribute(
      "aria-selected",
      "true"
    );

    fireEvent.click(screen.getByRole("tab", { name: "Live output" }));
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent(
        "view=live"
      );
    });
  });

  it("opens row detail drawer and pretty-prints redacted args JSON", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [makeAuditEntry()],
      total: 1,
      limit: 25,
      offset: 0,
      has_more: false,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<LogsPage />);

    const rowTool = await screen.findByText("github__create_issue");
    fireEvent.click(rowTool);

    const dialog = await screen.findByRole("dialog", {
      name: /audit entry #101/i,
    });
    expect(dialog).toBeInTheDocument();

    const pre = screen.getByTestId("redacted-args-json");
    expect(pre.textContent).toBe(
      JSON.stringify({ repo: "acme/app", token: "[REDACTED]" }, null, 2)
    );
  });

  it("renders live SSE terminal controls (pause, auto-scroll, search, server filter, clear)", async () => {
    const auditResponse: AuditLogListResponse = {
      items: [],
      total: 0,
      limit: 25,
      offset: 0,
      has_more: false,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse(makeServersResponse());
      }
      if (url.startsWith("/api/v1/audit")) {
        return jsonResponse(auditResponse);
      }
      return jsonResponse({}, 404);
    });

    renderWithQuery(<LogsPage />);

    fireEvent.click(screen.getByRole("tab", { name: "Live output" }));

    const terminal = screen.getByTestId("live-sse-terminal");
    expect(terminal).toBeInTheDocument();
    expect(terminal).toHaveClass(
      "bg-zinc-950",
      "min-h-64",
      "h-[calc(100dvh-36rem)]",
      "sm:h-[calc(100dvh-26rem)]",
      "md:h-[calc(100dvh-24rem)]"
    );
    expect(
      screen.getByLabelText("Filter live stream output")
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Filter live stream by server")
    ).toBeInTheDocument();

    const pauseBtn = screen.getByRole("button", { name: /pause stream/i });
    fireEvent.click(pauseBtn);
    expect(
      screen.getByRole("button", { name: /resume stream/i })
    ).toBeInTheDocument();

    const autoScrollBtn = screen.getByRole("button", {
      name: /auto-scroll/i,
    });
    expect(autoScrollBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(autoScrollBtn);
    expect(autoScrollBtn).toHaveAttribute("aria-pressed", "false");

    const ssePill = screen.getByText(/^Live updates/);
    expect(ssePill).toHaveClass("whitespace-nowrap", "shrink-0");

    expect(screen.getByLabelText("Filter live stream by server")).toHaveClass(
      "focus-visible:outline-none",
      "focus-visible:ring-2",
      "focus-visible:ring-ring"
    );

    // Switching to Calls keeps the live stream mounted so events are not lost.
    fireEvent.click(screen.getByRole("tab", { name: "Calls" }));
    expect(screen.getByTestId("live-sse-terminal")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Live output" }));
    expect(
      screen.getByRole("button", { name: /resume stream/i })
    ).toBeInTheDocument();
  });
});
