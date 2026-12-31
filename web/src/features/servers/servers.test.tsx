import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import ServersPage from "./index";
import { DEFAULT_HOST_LOCALITY_NOTICE } from "./utils";
import { splitCommandLine } from "./utils";
import type { ApiSchemas } from "@/lib/api";

type UpstreamServerDTO = ApiSchemas["UpstreamServerDTO"];
type ServerTestResponseDTO = ApiSchemas["ServerTestResponseDTO"];
type SecretListResponseDTO = ApiSchemas["SecretListResponseDTO"];

function makeServer(overrides: Partial<UpstreamServerDTO> = {}): UpstreamServerDTO {
  return {
    id: "srv-1",
    slug: "github",
    display_name: "GitHub MCP",
    namespace_prefix: "github__",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    cwd: null,
    url: null,
    env_refs: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}" },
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
    tags: ["git"],
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    runtime: {
      health_state: "healthy",
      breaker_state: "closed",
      consecutive_failures: 0,
      crashes_in_window: 0,
      has_started: true,
      in_flight_calls: 0,
      active_sessions: 2,
      tool_count: 14,
      resource_count: 0,
      prompt_count: 0,
      aliased_tool_count: 0,
      restart_attempts: 0,
      session_dead: false,
      p95_latency_ms: 42.3,
      last_error: null,
      last_failure_at: null,
      last_success_at: "2026-12-16T00:00:00Z",
      last_transition_at: "2026-12-16T00:00:00Z",
    },
    ...overrides,
  };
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ServersPage (Screen 3)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("splits stdio command lines while respecting single quotes, double quotes, and escapes", () => {
    const parsed = splitCommandLine(
      `npx -y @modelcontextprotocol/server-filesystem "/Users/dev/My Docs" --tag 'alpha beta' path\\ with\\ space`
    );

    expect(parsed.command).toBe("npx");
    expect(parsed.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/Users/dev/My Docs",
      "--tag",
      "alpha beta",
      "path with space",
    ]);
  });

  it("renders servers table from mocked list with namespace prefix, pills, counts, and honest dashes", async () => {
    const servers: UpstreamServerDTO[] = [
      makeServer(),
      makeServer({
        id: "srv-2",
        slug: "remote_sse",
        display_name: "Legacy Docs",
        namespace_prefix: "remote_sse__",
        transport: "sse",
        command: null,
        args: [],
        url: "https://docs.example.com/sse",
        session_mode: "per_session",
        runtime: {
          ...makeServer().runtime,
          health_state: "degraded",
          tool_count: 3,
          active_sessions: 0,
          p95_latency_ms: null,
        },
      }),
    ];

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/servers") {
        return Promise.resolve(jsonResponse({ items: servers, total: 2 }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    expect(await screen.findByText("GitHub MCP")).toBeInTheDocument();
    expect(screen.getByText("github__")).toBeInTheDocument();
    expect(screen.getByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("14")).toBeInTheDocument();

    expect(screen.getByText("Legacy Docs")).toBeInTheDocument();
    expect(screen.getByText("remote_sse__")).toBeInTheDocument();
    expect(screen.getByText("Legacy SSE")).toBeInTheDocument();
    expect(screen.getByText("Per session")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("sends PATCH /api/v1/servers/{id} when toggling server enabled switch", async () => {
    const server = makeServer({ id: "srv-1", enabled: true });

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/servers" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ items: [server], total: 1 }));
      }
      if (url === "/api/v1/servers/srv-1" && init?.method === "PATCH") {
        return Promise.resolve(
          jsonResponse({
            ...server,
            enabled: false,
            runtime: { ...server.runtime, health_state: "disabled" },
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    const toggle = await screen.findByRole("switch", { name: "Enable GitHub MCP" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/servers/srv-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ enabled: false }),
        })
      );
    });

    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: "Enable GitHub MCP" })
      ).toHaveAttribute("aria-checked", "false");
    });
  });

  it("shows the local files notice in the server form only for stdio", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [], total: 0 }))
    );

    renderWithQuery(<ServersPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: /Add server/i })
    );
    const note = screen.getByRole("note", { name: "Local files notice" });
    expect(note).toHaveTextContent(DEFAULT_HOST_LOCALITY_NOTICE);
    expect(note).toHaveTextContent(
      "Local servers use the gateway computer's files"
    );

    const dialog = screen.getByRole("dialog", { name: "Add server" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Streamable HTTP" })
    );
    expect(
      screen.queryByRole("note", { name: "Local files notice" })
    ).not.toBeInTheDocument();
  });

  it("opens the add server form from the add=1 query param and removes it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [], total: 0 }))
    );
    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="location-search">{location.search}</div>;
    }

    renderWithQuery(
      <MemoryRouter initialEntries={["/servers?add=1"]}>
        <Routes>
          <Route
            path="/servers"
            element={
              <>
                <ServersPage />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    );

    expect(
      await screen.findByRole("dialog", { name: "Add server" })
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("location-search")).toHaveTextContent("");
    });
  });

  it("splits quoted stdio commands inside Add Server drawer into executable and arg chips", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [], total: 0 }));
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    const addBtn = await screen.findByRole("button", { name: /Add server/i });
    fireEvent.click(addBtn);

    const quickInput = screen.getByLabelText(/Paste a full command/i);
    fireEvent.change(quickInput, {
      target: {
        value:
          'uvx mcp-server-git --repository "/srv/my repo" --config "C:\\Program Files\\Tool\\config.json" --mode \'read only\'',
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Split" }));

    const cmdInput = screen.getByLabelText(/Command \(executable\)/i) as HTMLInputElement;
    expect(cmdInput.value).toBe("uvx");

    expect(screen.getByDisplayValue("mcp-server-git")).toBeInTheDocument();
    expect(screen.getByDisplayValue("--repository")).toBeInTheDocument();
    expect(screen.getByDisplayValue("/srv/my repo")).toBeInTheDocument();
    expect(screen.getByDisplayValue("--config")).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("C:\\Program Files\\Tool\\config.json")
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue("--mode")).toBeInTheDocument();
    expect(screen.getByDisplayValue("read only")).toBeInTheDocument();
  });

  it("renders 4-stage live tester pass and fail stages with expandable diagnostics", async () => {
    const server = makeServer();
    const testResult: ServerTestResponseDTO = {
      ok: false,
      transport_tested: "stdio",
      total_duration_ms: 145,
      stages: [
        {
          stage: "resolve",
          status: "passed",
          duration_ms: 12,
          summary: "npx found at /usr/local/bin/npx",
          diagnostics: ["resolved 1 secret ref"],
          detail: { binary: "/usr/local/bin/npx" },
        },
        {
          stage: "connect",
          status: "passed",
          duration_ms: 88,
          summary: "Spawned child process",
          diagnostics: [],
        },
        {
          stage: "initialize",
          status: "failed",
          duration_ms: 45,
          summary: "Handshake failed",
          error: "EOF while waiting for initialize response (token ***REDACTED***)",
          diagnostics: ["stderr: missing ***REDACTED***"],
        },
        {
          stage: "discover",
          status: "skipped",
          duration_ms: 0,
          summary: "Skipped due to earlier failure",
          diagnostics: [],
        },
      ],
      discovered: null,
    };

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/servers") {
        return Promise.resolve(jsonResponse({ items: [server], total: 1 }));
      }
      if (url === "/api/v1/servers/test" && init?.method === "POST") {
        return Promise.resolve(jsonResponse(testResult));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    const testBtn = await screen.findByRole("button", { name: "Test GitHub MCP" });
    fireEvent.click(testBtn);

    expect(await screen.findByText("Failed")).toBeInTheDocument();
    expect(screen.getByTestId("tester-stage-resolve")).toHaveTextContent("1. Resolve");
    expect(screen.getByTestId("tester-stage-connect")).toHaveTextContent("2. Connect");
    expect(screen.getByTestId("tester-stage-initialize")).toHaveTextContent("3. Initialize");
    expect(screen.getByTestId("tester-stage-discover")).toHaveTextContent("4. Discover");

    // Expand redacted diagnostics on failed initialize stage
    const diagBtn = screen.getByRole("button", {
      name: "Toggle diagnostics for initialize",
    });
    fireEvent.click(diagBtn);

    expect(
      screen.getByText(/EOF while waiting for initialize response \(token \*\*\*REDACTED\*\*\*\)/)
    ).toBeInTheDocument();
  });

  it("opens Secret Vault Picker, never shows values, and inserts ${secret:NAME} ref syntax", async () => {
    const secretsResp: SecretListResponseDTO = {
      total: 2,
      vault_health: {
        active_backend: "encrypted_file",
        available: true,
        banner_title: "Encrypted File Vault",
        detail: "AES-256-GCM vault active",
        env_file_available: true,
        env_file_detail: ".env fallback available",
      },
      items: [
        {
          name: "GITHUB_TOKEN",
          backend: "encrypted_file",
          description: "GitHub PAT",
          masked_indicator: "••••••••",
          referenced_by: [],
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        },
        {
          name: "OPENAI_API_KEY",
          backend: "encrypted_file",
          description: null,
          masked_indicator: "••••••••",
          referenced_by: [],
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        },
      ],
    };

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/servers") {
        return Promise.resolve(jsonResponse({ items: [], total: 0 }));
      }
      if (url === "/api/v1/secrets" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse(secretsResp));
      }
      if (url === "/api/v1/secrets/NEW_SECRET" && init?.method === "PUT") {
        return Promise.resolve(
          jsonResponse({
            reloaded_servers: [],
            secret: {
              name: "NEW_SECRET",
              backend: "encrypted_file",
              description: null,
              masked_indicator: "••••••••",
              referenced_by: [],
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:00:00Z",
            },
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Add server/i }));
    fireEvent.click(screen.getByRole("button", { name: /Add env/i }));

    const pickerBtn = screen.getByRole("button", { name: "Pick a secret" });
    fireEvent.click(pickerBtn);

    expect(await screen.findByText("GITHUB_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("OPENAI_API_KEY")).toBeInTheDocument();

    fireEvent.click(screen.getByText("GITHUB_TOKEN"));

    const envValueInput = screen.getByLabelText("Env value") as HTMLInputElement;
    expect(envValueInput.value).toBe("${secret:GITHUB_TOKEN}");

    // Also verify inline Create Secret modal inserts ${secret:NEW_SECRET}
    fireEvent.click(pickerBtn);
    fireEvent.click(screen.getByRole("button", { name: /Add secret/i }));

    fireEvent.change(screen.getByLabelText("Secret name"), {
      target: { value: "NEW_SECRET" },
    });
    fireEvent.change(screen.getByLabelText("Secret value"), {
      target: { value: "super-secret-value" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save and insert reference/i }));

    await waitFor(() => {
      expect(envValueInput.value).toBe("${secret:NEW_SECRET}");
    });
  });

  it("prevents namespace prefix badge and slug from wrapping mid-token on narrow screens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string) => {
        if (input === "/api/v1/servers") {
          return Promise.resolve(
            jsonResponse({
              items: [
                makeServer({
                  id: "srv-remote",
                  slug: "remote-http",
                  display_name: "Remote HTTP",
                  namespace_prefix: "remote-http__",
                  transport: "streamable_http",
                  command: null,
                  args: [],
                  url: "http://127.0.0.1:9000/mcp",
                }),
              ],
              total: 1,
            })
          );
        }
        return Promise.resolve(jsonResponse({ items: [], total: 0 }));
      })
    );

    renderWithQuery(<ServersPage />);

    const prefixBadge = await screen.findByText("remote-http__");
    expect(prefixBadge).toHaveClass("whitespace-nowrap", "truncate");
    expect(prefixBadge.parentElement).toHaveClass("shrink-0", "max-w-full");
    const slugSpan = screen.getByText("remote-http");
    expect(slugSpan).toHaveClass("whitespace-nowrap", "hidden", "sm:inline");
  });
});
