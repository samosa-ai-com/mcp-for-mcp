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
import { ToastViewport } from "@/components/ui/toast";
import type { ApiSchemas } from "@/lib/api";
import ToolsPage from "./index";

type ToolCatalogItemDTO = ApiSchemas["ToolCatalogItemDTO"];
type ToolCatalogListResponse = ApiSchemas["ToolCatalogListResponse"];
type ResourceCatalogListResponse = ApiSchemas["ResourceCatalogListResponse"];
type PromptCatalogListResponse = ApiSchemas["PromptCatalogListResponse"];
type AgentDTO = ApiSchemas["AgentDTO"];
type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];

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
    <QueryClientProvider client={client}>
      {ui}
      <ToastViewport />
    </QueryClientProvider>
  );
}

function makeServer(overrides: Partial<UpstreamServerDTO> = {}): UpstreamServerDTO {
  return {
    id: "srv-github",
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
      tool_count: 2,
      resource_count: 1,
      prompt_count: 1,
      aliased_tool_count: 1,
      restart_attempts: 0,
      session_dead: false,
      p95_latency_ms: 25,
      last_error: null,
      last_failure_at: null,
      last_success_at: "2026-12-16T00:00:00Z",
      last_transition_at: "2026-12-16T00:00:00Z",
    },
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentDTO> = {}): AgentDTO {
  return {
    id: "agent-cursor",
    machine_id: "mach-1",
    machine_slug: "macbook-pro",
    machine_display_name: "MacBook Pro",
    slug: "cursor",
    display_name: "Cursor",
    client_type: "cursor",
    discovery_mode: "direct",
    pinned_tools: [],
    enabled: true,
    active_token_count: 1,
    effective_server_count: 1,
    effective_tool_count: 1,
    last_seen_at: "2026-12-16T00:00:00Z",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolCatalogItemDTO> = {}): ToolCatalogItemDTO {
  return {
    server_id: "srv-github",
    server_slug: "github",
    server_display_name: "GitHub MCP",
    server_enabled: true,
    original_name: "create_issue",
    exposed_name: "github__create_issue",
    full_namespaced_name: "github__create_issue",
    is_aliased: false,
    description: "Create a GitHub issue",
    input_schema: {
      type: "object",
      required: ["repo", "count"],
      properties: {
        repo: { type: "string", description: "owner/repo" },
        count: { type: "integer", description: "Issue count" },
        draft: { type: "boolean", description: "Draft mode" },
        priority: {
          type: "string",
          enum: ["low", "high"],
          description: "Priority",
        },
        labels: { type: "object", description: "Extra metadata" },
      },
    },
    output_schema: null,
    annotations: { readOnlyHint: false },
    estimated_tokens: 120,
    last_seen_at: "2026-12-16T00:00:00Z",
    preview: null,
    ...overrides,
  };
}

describe("ToolsPage (Screen 5)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders grouped tools, filters by server and search, and switches Resources/Prompts tabs", async () => {
    const githubTool = makeTool();
    const longAliasedTool = makeTool({
      server_id: "srv-linear",
      server_slug: "linear",
      server_display_name: "Linear MCP",
      original_name:
        "very_long_linear_operation_name_that_exceeds_sixty_four_characters_total",
      exposed_name: "linear__very_long_linear_operation_na_1a2b3c",
      full_namespaced_name:
        "linear__very_long_linear_operation_name_that_exceeds_sixty_four_characters_total",
      is_aliased: true,
      description: "Delete linear workspace",
      annotations: { destructiveHint: true },
      estimated_tokens: 240,
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return Promise.resolve(
          jsonResponse({
            items: [
              makeServer(),
              makeServer({
                id: "srv-linear",
                slug: "linear",
                display_name: "Linear MCP",
              }),
            ],
            total: 2,
          })
        );
      }
      if (url.startsWith("/api/v1/agents")) {
        return Promise.resolve(jsonResponse({ items: [makeAgent()], total: 1 }));
      }
      if (url.startsWith("/api/v1/tools")) {
        const parsedUrl = new URL(url, "http://localhost");
        const serverId = parsedUrl.searchParams.get("server_id");
        const q = parsedUrl.searchParams.get("q")?.toLowerCase() ?? "";
        const all = [githubTool, longAliasedTool];
        const filtered = all.filter((t) => {
          if (serverId && t.server_id !== serverId) return false;
          if (q && !t.exposed_name.toLowerCase().includes(q)) return false;
          return true;
        });
        const body: ToolCatalogListResponse = {
          items: filtered,
          total: filtered.length,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        };
        return Promise.resolve(jsonResponse(body));
      }
      if (url.startsWith("/api/v1/resources")) {
        const body: ResourceCatalogListResponse = {
          items: [
            {
              server_id: "srv-github",
              server_slug: "github",
              server_display_name: "GitHub MCP",
              server_enabled: true,
              original_uri: "repo://readme",
              exposed_uri: "repo://github/readme",
              is_template: false,
              name: "README",
              title: "Repository README",
              description: "Main README",
              mime_type: "text/markdown",
              annotations: null,
              last_seen_at: "2026-12-16T00:00:00Z",
              preview: null,
            },
          ],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        };
        return Promise.resolve(jsonResponse(body));
      }
      if (url.startsWith("/api/v1/prompts")) {
        const body: PromptCatalogListResponse = {
          items: [
            {
              server_id: "srv-github",
              server_slug: "github",
              server_display_name: "GitHub MCP",
              server_enabled: true,
              original_name: "review_pr",
              exposed_name: "github__review_pr",
              title: "Review PR",
              description: "Generate PR review",
              arguments: [{ name: "pr_number", required: true }],
              last_seen_at: "2026-12-16T00:00:00Z",
              preview: null,
            },
          ],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        };
        return Promise.resolve(jsonResponse(body));
      }
      return Promise.resolve(jsonResponse({}));
    });

    renderWithQuery(<ToolsPage />);

    await waitFor(() => {
      expect(screen.getByText("github__create_issue")).toBeInTheDocument();
    });
    expect(
      screen.getByText("linear__very_long_linear_operation_na_1a2b3c")
    ).toBeInTheDocument();
    expect(screen.getByText("Name shortened")).toBeInTheDocument();
    expect(screen.getByText("Destructive")).toBeInTheDocument();

    // Filter by server
    fireEvent.change(screen.getByLabelText("Filter by server"), {
      target: { value: "srv-github" },
    });
    await screen.findByText("github__create_issue");
    expect(
      screen.queryByText("linear__very_long_linear_operation_na_1a2b3c")
    ).not.toBeInTheDocument();

    // Reset server filter and search
    fireEvent.change(screen.getByLabelText("Filter by server"), {
      target: { value: "" },
    });
    fireEvent.change(screen.getByLabelText("Search catalog"), {
      target: { value: "linear" },
    });
    await waitFor(() => {
      expect(
        screen.getByText("linear__very_long_linear_operation_na_1a2b3c")
      ).toBeInTheDocument();
      expect(
        screen.queryByText("github__create_issue")
      ).not.toBeInTheDocument();
    });

    // Switch to Resources tab
    fireEvent.click(screen.getByRole("tab", { name: "Resources" }));
    await waitFor(() => {
      expect(screen.getByText("repo://github/readme")).toBeInTheDocument();
    });

    // Switch to Prompts tab
    fireEvent.click(screen.getByRole("tab", { name: "Prompts" }));
    await waitFor(() => {
      expect(screen.getByText("github__review_pr")).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalled();
  });

  it("switches Preview as Agent, updates visible set & token estimate, and shows em-dash when summary absent", async () => {
    const visibleTool = makeTool({
      preview: {
        visible: true,
        machine_allowed: true,
        agent_allowed: true,
        locked_by_machine_ceiling: false,
        pinned: false,
        reason: "allowed",
      },
    });
    const hiddenTool = makeTool({
      original_name: "delete_repo",
      exposed_name: "github__delete_repo",
      full_namespaced_name: "github__delete_repo",
      annotations: { destructiveHint: true },
      preview: {
        visible: false,
        machine_allowed: true,
        agent_allowed: false,
        locked_by_machine_ceiling: false,
        pinned: false,
        reason: "denied",
      },
    });

    let returnNullSummary = false;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return Promise.resolve(jsonResponse({ items: [makeServer()], total: 1 }));
      }
      if (url.startsWith("/api/v1/agents")) {
        return Promise.resolve(
          jsonResponse({
            items: [
              makeAgent(),
              makeAgent({
                id: "agent-codex",
                slug: "codex",
                display_name: "Codex",
              }),
            ],
            total: 2,
          })
        );
      }
      if (url.startsWith("/api/v1/rules")) {
        return Promise.resolve(
          jsonResponse({ items: [], policy_version: 13, total: 0 })
        );
      }
      if (url.startsWith("/api/v1/tools")) {
        const parsedUrl = new URL(url, "http://localhost");
        const agentId = parsedUrl.searchParams.get("preview_agent_id");
        if (!agentId) {
          return Promise.resolve(
            jsonResponse({
              items: [makeTool(), makeTool({ original_name: "delete_repo", exposed_name: "github__delete_repo", full_namespaced_name: "github__delete_repo" })],
              total: 2,
              limit: 200,
              offset: 0,
              has_more: false,
              preview_summary: null,
            })
          );
        }
        return Promise.resolve(
          jsonResponse({
            items: [visibleTool, hiddenTool],
            total: 2,
            limit: 200,
            offset: 0,
            has_more: false,
            preview_summary: returnNullSummary
              ? null
              : {
                  agent_id: agentId,
                  agent_display_name: "Cursor",
                  machine_id: "mach-1",
                  machine_display_name: "MacBook Pro",
                  discovery_mode: "direct",
                  visible_tools_count: 1,
                  total_tools_count: 2,
                  estimated_schema_tokens: 3214,
                  direct_mode_estimated_tokens: 3214,
                  lazy_bm25_recommended: false,
                  policy_version: 13,
                },
          })
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    renderWithQuery(<ToolsPage />);

    await waitFor(() => {
      expect(screen.getByText("github__create_issue")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-cursor" },
    });

    const summaryBar = await screen.findByTestId("preview-summary-bar");
    expect(
      await within(summaryBar).findByText("1 of 2 tools visible")
    ).toBeInTheDocument();
    expect(within(summaryBar).getByText("MacBook Pro → Cursor")).toBeInTheDocument();
    expect(within(summaryBar).getByText("~3.2k schema tokens")).toBeInTheDocument();

    // Switch to second agent where preview_summary is null -> honest em-dash
    returnNullSummary = true;
    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-codex" },
    });

    await waitFor(() => {
      expect(within(summaryBar).getByText("— tools visible")).toBeInTheDocument();
    });
    expect(within(summaryBar).getByText("— schema tokens")).toBeInTheDocument();
  });

  it("submits typed schema form args, supports Raw JSON toggle, and renders error envelope", async () => {
    const tool = makeTool({
      annotations: { readOnlyHint: true },
    });

    const invokePayloads: unknown[] = [];
    let shouldFailInvoke = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.startsWith("/api/v1/agents")) {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url.startsWith("/api/v1/tools/invoke")) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        invokePayloads.push(body);
        if (shouldFailInvoke) {
          return jsonResponse(
            {
              error: {
                code: "SERVER_DISABLED",
                message: "Upstream server is disabled",
                details: { server_slug: "github" },
              },
            },
            409
          );
        }
        return jsonResponse({
          exposed_name: "github__create_issue",
          server_slug: "github",
          original_name: "create_issue",
          is_error: false,
          status: "ok",
          duration_ms: 142,
          content: [{ type: "text", text: '{"issue_number":42}' }],
          structured_content: { issue_number: 42 },
          error_code: null,
          error_message: null,
          audit_id: 1084,
        });
      }
      if (url.startsWith("/api/v1/tools")) {
        return jsonResponse({
          items: [tool],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(<ToolsPage />);

    const row = await screen.findByText("github__create_issue");
    fireEvent.click(row);

    // Detail panel shows readOnlyHint badge and inputSchema summary
    expect(screen.getByText("Input fields")).toBeInTheDocument();
    expect(screen.getAllByText("Read-only").length).toBeGreaterThanOrEqual(1);

    // Fill typed schema form fields
    fireEvent.change(screen.getByLabelText(/repo/), {
      target: { value: "acme/app" },
    });
    fireEvent.change(screen.getByLabelText(/count/), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByLabelText(/draft/));
    fireEvent.change(screen.getByLabelText(/priority/), {
      target: { value: "high" },
    });
    fireEvent.change(screen.getByLabelText(/labels/), {
      target: { value: '{"env":"prod"}' },
    });

    fireEvent.click(screen.getByRole("button", { name: /Run tool/i }));

    await waitFor(() => {
      expect(screen.getByText("142 ms")).toBeInTheDocument();
    });
    expect(screen.getByText("audit #1084")).toBeInTheDocument();
    expect(invokePayloads[0]).toEqual({
      exposed_name: "github__create_issue",
      arguments: {
        repo: "acme/app",
        count: 3,
        draft: true,
        priority: "high",
        labels: { env: "prod" },
      },
      simulate_agent_id: null,
    });

    // Switch to Raw JSON mode and trigger an error envelope
    fireEvent.click(screen.getByRole("radio", { name: /Raw JSON/i }));
    const rawTextarea = screen.getByLabelText("Arguments (JSON)");
    fireEvent.change(rawTextarea, {
      target: { value: '{"repo":"acme/raw","count":1}' },
    });

    shouldFailInvoke = true;
    fireEvent.click(screen.getByRole("button", { name: /Run tool/i }));

    await waitFor(() => {
      expect(screen.getByText("SERVER_DISABLED")).toBeInTheDocument();
    });
    expect(screen.getByText("HTTP 409")).toBeInTheDocument();
    expect(screen.getByText("Upstream server is disabled")).toBeInTheDocument();
    expect(invokePayloads[1]).toEqual({
      exposed_name: "github__create_issue",
      arguments: { repo: "acme/raw", count: 1 },
      simulate_agent_id: null,
    });
  });

  it("calls PUT /api/v1/rules/agent/{id} on Allow/Deny quick-toggle and rolls back with toast on error", async () => {
    const tool = makeTool({
      preview: {
        visible: true,
        machine_allowed: true,
        agent_allowed: true,
        locked_by_machine_ceiling: false,
        pinned: false,
        reason: "allowed",
      },
    });

    const putBodies: unknown[] = [];
    let failPut = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.startsWith("/api/v1/agents")) {
        return jsonResponse({ items: [makeAgent()], total: 1 });
      }
      if (url.startsWith("/api/v1/rules/agent/agent-cursor") && init?.method === "PUT") {
        putBodies.push(JSON.parse(String(init.body)));
        if (failPut) {
          return jsonResponse(
            {
              error: {
                code: "POLICY_VERSION_CONFLICT",
                message: "Policy version conflict",
              },
            },
            409
          );
        }
        return jsonResponse({
          scope_type: "agent",
          scope_id: "agent-cursor",
          server_id: "srv-github",
          policy_version: 14,
          rules: [],
          broadcast: {
            generation: 2,
            subscriptions_listen_notified: true,
            handshake_sessions_notified: 1,
            handshake_sessions_failed: 0,
          },
        });
      }
      if (url.startsWith("/api/v1/rules")) {
        return jsonResponse({
          items: [
            {
              id: "rule-1",
              scope_type: "agent",
              scope_id: "agent-cursor",
              server_id: "srv-github",
              capability_type: "tool",
              target_pattern: "other_tool",
              effect: "allow",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          policy_version: 13,
          total: 1,
        });
      }
      if (url.startsWith("/api/v1/tools")) {
        return jsonResponse({
          items: [tool],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: {
            agent_id: "agent-cursor",
            agent_display_name: "Cursor",
            machine_id: "mach-1",
            machine_display_name: "MacBook Pro",
            discovery_mode: "direct",
            visible_tools_count: 1,
            total_tools_count: 1,
            estimated_schema_tokens: 120,
            direct_mode_estimated_tokens: 120,
            lazy_bm25_recommended: false,
            policy_version: 13,
          },
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(<ToolsPage />);

    await waitFor(() => {
      expect(screen.getByText("github__create_issue")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-cursor" },
    });

    const toggleBtn = await screen.findByRole("button", {
      name: "Deny github__create_issue",
    });

    // First toggle succeeds
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({
      server_id: "srv-github",
      expected_policy_version: 13,
      rules: [
        {
          server_id: "srv-github",
          capability_type: "tool",
          target_pattern: "other_tool",
          effect: "allow",
        },
        {
          server_id: "srv-github",
          capability_type: "tool",
          target_pattern: "create_issue",
          effect: "deny",
        },
      ],
    });
    await waitFor(() => {
      expect(screen.getByText("Denied github__create_issue")).toBeInTheDocument();
    });

    // Second toggle fails -> rollback + destructive toast
    failPut = true;
    const toggleBtn2 = await screen.findByRole("button", {
      name: "Deny github__create_issue",
    });
    fireEvent.click(toggleBtn2);

    await waitFor(() => {
      expect(screen.getByText("Policy version conflict")).toBeInTheDocument();
    });
    // Rolled back to Allow state
    expect(
      screen.getByRole("button", { name: "Deny github__create_issue" })
    ).toBeInTheDocument();
  });

  describe("bringing the details to the reader", () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    const originalMatchMedia = window.matchMedia;

    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
      window.matchMedia = originalMatchMedia;
    });

    async function renderAtWidth(width: "desktop" | "phone") {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      window.matchMedia = vi.fn((query: string) => ({
        matches: query.includes("min-width") && width === "desktop",
        media: query,
      })) as unknown as typeof window.matchMedia;
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("/api/v1/tools")) {
          return Promise.resolve(
            jsonResponse({
              items: [makeTool()],
              total: 1,
              limit: 200,
              offset: 0,
              has_more: false,
              preview_summary: null,
            })
          );
        }
        return Promise.resolve(jsonResponse({ items: [], total: 0 }));
      });
      renderWithQuery(<ToolsPage />);
      const row = await screen.findByText("github__create_issue");
      return { row, scrollIntoView };
    }

    it("scrolls to the details on a narrow screen and offers a way back", async () => {
      const { row, scrollIntoView } = await renderAtWidth("phone");
      const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Back to list" })
      ).not.toBeInTheDocument();

      Object.defineProperty(window, "scrollY", { value: 840, configurable: true });
      fireEvent.click(row);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(
        screen.getByTestId("catalog-details")
      );

      fireEvent.click(screen.getByRole("button", { name: "Back to list" }));
      expect(scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 840 })
      );
      Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    });

    it("keeps the page still on a wide screen, where the details stay in view", async () => {
      const { row, scrollIntoView } = await renderAtWidth("desktop");
      const details = screen.getByTestId("catalog-details");
      expect(details).toHaveClass("lg:sticky");

      details.scrollTop = 300;
      fireEvent.click(row);
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(details.scrollTop).toBe(0);
    });
  });

  it("shows input fields as a list and toggles the raw JSON schema", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.startsWith("/api/v1/agents")) {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url.startsWith("/api/v1/tools")) {
        return jsonResponse({
          items: [makeTool()],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(<ToolsPage />);

    fireEvent.click(await screen.findByText("github__create_issue"));

    expect(screen.getByText("Input fields")).toBeInTheDocument();
    const fields = screen.getByTestId("tool-input-fields");
    expect(within(fields).getByText("repo")).toBeInTheDocument();
    expect(within(fields).getByText("owner/repo")).toBeInTheDocument();
    expect(within(fields).getByText("Issue count")).toBeInTheDocument();
    expect(within(fields).getAllByText("required").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/"type": "object"/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show JSON" }));
    expect(screen.getByRole("button", { name: "Hide JSON" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(screen.getByText(/"type": "object"/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hide JSON" }));
    expect(screen.queryByText(/"type": "object"/)).not.toBeInTheDocument();
  });

  it("keeps the tab and filters in the address and applies the visibility filter", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("/api/v1/servers")) {
          return jsonResponse({ items: [makeServer()], total: 1 });
        }
        if (url.startsWith("/api/v1/agents")) {
          return jsonResponse({ items: [makeAgent()], total: 1 });
        }
        if (url.startsWith("/api/v1/rules")) {
          return jsonResponse({ items: [], policy_version: 13, total: 0 });
        }
        if (url.startsWith("/api/v1/tools")) {
          return jsonResponse({
            items: [makeTool()],
            total: 1,
            limit: 200,
            offset: 0,
            has_more: false,
            preview_summary: {
              agent_id: "agent-cursor",
              agent_display_name: "Cursor",
              machine_id: "mach-1",
              machine_display_name: "MacBook Pro",
              discovery_mode: "direct",
              visible_tools_count: 1,
              total_tools_count: 1,
              estimated_schema_tokens: 120,
              direct_mode_estimated_tokens: 120,
              lazy_bm25_recommended: false,
              policy_version: 13,
            },
          });
        }
        if (url.startsWith("/api/v1/resources")) {
          return jsonResponse({
            items: [],
            total: 0,
            limit: 200,
            offset: 0,
            has_more: false,
            preview_summary: null,
          });
        }
        if (url.startsWith("/api/v1/prompts")) {
          return jsonResponse({
            items: [],
            total: 0,
            limit: 200,
            offset: 0,
            has_more: false,
            preview_summary: null,
          });
        }
        return jsonResponse({});
      }
    );

    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location-search">{location.search}</div>;
    }

    renderWithQuery(
      <MemoryRouter initialEntries={["/tools"]}>
        <Routes>
          <Route
            path="/tools"
            element={
              <>
                <ToolsPage />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    );

    await screen.findByText("github__create_issue");

    fireEvent.change(screen.getByLabelText("Filter by server"), {
      target: { value: "srv-github" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent(
        "server=srv-github"
      );
    });

    fireEvent.change(screen.getByLabelText("Search catalog"), {
      target: { value: "issue" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent("q=issue");
    });

    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-cursor" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent(
        "preview=agent-cursor"
      );
    });

    const visibility = await screen.findByLabelText("Filter by visibility");
    fireEvent.change(visibility, { target: { value: "visible" } });
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent(
        "visibility=visible"
      );
    });

    await waitFor(() => {
      const toolCall = fetchMock.mock.calls
        .map(([input]) => new URL(String(input), "http://localhost"))
        .filter((url) => url.pathname === "/api/v1/tools")
        .pop();
      expect(toolCall?.searchParams.get("visibility")).toBe("visible");
      expect(toolCall?.searchParams.get("preview_agent_id")).toBe(
        "agent-cursor"
      );
      expect(toolCall?.searchParams.get("q")).toBe("issue");
      expect(toolCall?.searchParams.get("server_id")).toBe("srv-github");
    });

    fireEvent.click(screen.getByRole("tab", { name: "Resources" }));
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent(
        "tab=resources"
      );
    });
  });

  it("shows catalog range and paginates with offset when has_more is true", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/servers") {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.pathname === "/api/v1/agents") {
        return jsonResponse({ items: [], total: 0 });
      }
      if (url.pathname === "/api/v1/tools") {
        const offset = Number(url.searchParams.get("offset") ?? "0");
        if (offset === 0) {
          return jsonResponse({
            items: [makeTool({ exposed_name: "github__page_one" })],
            total: 250,
            limit: 200,
            offset: 0,
            has_more: true,
            preview_summary: null,
          });
        }
        return jsonResponse({
          items: [makeTool({ exposed_name: "github__page_two" })],
          total: 250,
          limit: 200,
          offset: 200,
          has_more: false,
          preview_summary: null,
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(<ToolsPage />);

    expect(await screen.findByText("github__page_one")).toBeInTheDocument();
    const pagination = screen.getByTestId("catalog-pagination");
    expect(pagination).toHaveTextContent("Showing 1–1 of 250 tools");

    fireEvent.click(within(pagination).getByRole("button", { name: /Next/i }));
    expect(await screen.findByText("github__page_two")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([input]) =>
        String(input).includes("offset=200")
      )
    ).toBe(true);
  });

  it("keeps QuickToggle outside the row button with unambiguous action/state labels", async () => {
    const tool = makeTool({
      preview: {
        visible: true,
        machine_allowed: true,
        agent_allowed: true,
        locked_by_machine_ceiling: false,
        pinned: false,
        reason: "allowed",
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.startsWith("/api/v1/agents")) {
        return jsonResponse({ items: [makeAgent()], total: 1 });
      }
      if (url.startsWith("/api/v1/rules")) {
        return jsonResponse({ items: [], policy_version: 1, total: 0 });
      }
      if (url.startsWith("/api/v1/tools")) {
        return jsonResponse({
          items: [tool],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: {
            agent_id: "agent-cursor",
            agent_display_name: "Cursor",
            machine_id: "mach-1",
            machine_display_name: "MacBook Pro",
            discovery_mode: "direct",
            visible_tools_count: 1,
            total_tools_count: 1,
            estimated_schema_tokens: 120,
            direct_mode_estimated_tokens: 120,
            lazy_bm25_recommended: false,
            policy_version: 1,
          },
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(<ToolsPage />);
    await screen.findByText("github__create_issue");
    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-cursor" },
    });

    const toggleBtn = await screen.findByRole("button", {
      name: "Deny github__create_issue",
    });
    expect(toggleBtn).toHaveTextContent("Deny");
    expect(toggleBtn).not.toHaveAttribute("aria-pressed");
    expect(screen.getByText("Allowed")).toBeInTheDocument();

    // Must not be nested inside another interactive button
    expect(toggleBtn.parentElement?.closest("button,[role='button']")).toBeNull();

    // Keyboard activation on toggle must not select the row details panel
    fireEvent.keyDown(toggleBtn, { key: "Enter" });
    expect(
      screen.queryByRole("heading", { name: "Input fields" })
    ).not.toBeInTheDocument();
  });

  it("includes optional boolean false when toggled, confirms destructive runs, links audit id, and preserves unknown raw JSON keys", async () => {
    const destructiveTool = makeTool({
      original_name: "delete_issue",
      exposed_name: "github__delete_issue",
      full_namespaced_name: "github__delete_issue",
      annotations: { destructiveHint: true },
      input_schema: {
        type: "object",
        required: [],
        properties: {
          title: { type: "string" },
          force: { type: "boolean", default: false },
        },
      },
    });
    const invokeBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/servers")) {
        return jsonResponse({ items: [makeServer()], total: 1 });
      }
      if (url.startsWith("/api/v1/agents")) {
        return jsonResponse({ items: [makeAgent()], total: 1 });
      }
      if (url.startsWith("/api/v1/rules")) {
        return jsonResponse({ items: [], policy_version: 1, total: 0 });
      }
      if (url.startsWith("/api/v1/tools/invoke")) {
        invokeBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({
          exposed_name: "github__delete_issue",
          server_slug: "github",
          original_name: "delete_issue",
          is_error: false,
          status: "ok",
          duration_ms: 15,
          content: [{ type: "text", text: "ok" }],
          structured_content: null,
          error_code: null,
          error_message: null,
          audit_id: 77,
        });
      }
      if (url.startsWith("/api/v1/tools")) {
        return jsonResponse({
          items: [destructiveTool],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        });
      }
      return jsonResponse({});
    });

    renderWithQuery(
      <MemoryRouter initialEntries={["/tools"]}>
        <ToolsPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByText("github__delete_issue"));

    // Preview agent checkbox warns that execution is real
    fireEvent.change(screen.getByLabelText("Preview as agent"), {
      target: { value: "agent-cursor" },
    });
    const simCheckbox = await screen.findByLabelText(
      /real execution, not a dry run/i
    );
    expect(simCheckbox).toBeInTheDocument();

    // Toggle optional boolean true -> false so it is explicitly touched
    const forceCheckbox = screen.getByLabelText(/force/);
    fireEvent.click(forceCheckbox);
    fireEvent.click(forceCheckbox);

    // Switch raw -> add unknown key -> switch back to form
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/i }));
    fireEvent.change(screen.getByLabelText("Arguments (JSON)"), {
      target: { value: JSON.stringify({ title: "x", force: false, extra_flag: 9 }) },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Form$/i }));
    expect(screen.getByRole("status")).toHaveTextContent(/extra_flag/);

    // Wrap state updates in act / verify mock endpoint matches /api/v1/tools/invoke
    // Destructive tool must ask for confirmation before invoking
    fireEvent.click(screen.getByRole("button", { name: /Run tool/i }));
    expect(invokeBodies).toHaveLength(0);
    const dialog = await screen.findByRole("dialog", {
      name: /Run destructive tool github__delete_issue\?/i,
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Run tool" }));

    await waitFor(() => {
      expect(invokeBodies).toHaveLength(1);
    });
    expect(invokeBodies[0].arguments).toEqual({
      title: "x",
      force: false,
      extra_flag: 9,
    });

    // Audit link navigates to /logs?view=calls
    const auditLink = await screen.findByRole("link", { name: "audit #77" });
    expect(auditLink).toHaveAttribute("href", "/logs?view=calls");
  });

  it("debounces catalog search requests while keeping the input responsive", async () => {
    const toolSearchUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/tools")) {
        toolSearchUrls.push(url);
        return jsonResponse({
          items: [makeTool()],
          total: 1,
          limit: 200,
          offset: 0,
          has_more: false,
          preview_summary: null,
        });
      }
      return jsonResponse({ items: [], total: 0 });
    });

    renderWithQuery(<ToolsPage />);
    await screen.findByText("github__create_issue");
    const baseline = toolSearchUrls.length;

    const search = screen.getByLabelText("Search catalog");
    fireEvent.change(search, { target: { value: "a" } });
    fireEvent.change(search, { target: { value: "ab" } });
    fireEvent.change(search, { target: { value: "abc" } });

    expect(toolSearchUrls.length).toBe(baseline);
    await waitFor(() => {
      expect(toolSearchUrls.length).toBe(baseline + 1);
      expect(toolSearchUrls[toolSearchUrls.length - 1]).toContain("q=abc");
    });
  });
});
