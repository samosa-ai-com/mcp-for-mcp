import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("renders audit filters, export buttons, and sends filter query params", async () => {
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
      screen.getByRole("button", { name: /export jsonl/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /export csv/i })
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Search audit logs")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by server")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by status")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter by MCP method")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter since date")).toBeInTheDocument();
    expect(screen.getByLabelText("Filter until date")).toBeInTheDocument();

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

    expect(screen.getByTestId("live-sse-terminal")).toBeInTheDocument();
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

    for (const label of [
      "Filter by server",
      "Filter by status",
      "Filter live stream by server",
    ]) {
      expect(screen.getByLabelText(label)).toHaveClass(
        "focus-visible:outline-none",
        "focus-visible:ring-2",
        "focus-visible:ring-ring"
      );
    }

    for (const label of [
      "Filter by MCP method",
      "Filter since date",
      "Filter until date",
    ]) {
      expect(screen.getByLabelText(label)).toHaveClass("min-w-0", "w-full");
    }
  });
});
