import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import ServersPage from "./index";
import { LiveTesterPanel } from "./LiveTesterPanel";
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

const originalMatchMedia = window.matchMedia;

function setDesktopViewport(desktop: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: desktop ? query.includes("min-width: 768px") : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

describe("ServersPage (Screen 3)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (typeof window.matchMedia === "undefined") {
      // jsdom has no matchMedia by default
    } else if (originalMatchMedia === undefined) {
      delete (window as { matchMedia?: unknown }).matchMedia;
    } else {
      window.matchMedia = originalMatchMedia;
    }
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

  it("renders servers table from mocked list with names, slugs, custom prefixes, counts, and honest dashes", async () => {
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
      makeServer({
        id: "srv-3",
        slug: "custom",
        display_name: "Custom Prefix",
        namespace_prefix: "customp__",
        session_mode: "per_session",
        runtime: {
          ...makeServer().runtime,
          tool_count: 7,
          active_sessions: 1,
          p95_latency_ms: 1200,
        },
      }),
    ];

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/servers") {
        return Promise.resolve(jsonResponse({ items: servers, total: 3 }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    expect(await screen.findByText("GitHub MCP")).toBeInTheDocument();
    expect(screen.getByText("github")).toBeInTheDocument();
    expect(screen.queryByText("github__")).not.toBeInTheDocument();
    expect(screen.getByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("14")).toBeInTheDocument();
    expect(screen.getByText("Local command, shared")).toBeInTheDocument();

    expect(screen.getByText("Legacy Docs")).toBeInTheDocument();
    expect(screen.getByText("remote_sse")).toBeInTheDocument();
    expect(screen.getByText("Legacy SSE")).toBeInTheDocument();
    expect(screen.getByText("Remote, SSE, per session")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();

    expect(screen.getByText("Custom Prefix")).toBeInTheDocument();
    expect(screen.getByText("customp__")).toBeInTheDocument();
    expect(screen.getByText("1.20 s")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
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
      within(dialog).getByRole("radio", { name: "Streamable HTTP" })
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

  it("prevents namespace prefix and slug from wrapping mid-token while showing a custom prefix", async () => {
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
                  namespace_prefix: "remote-custom__",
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

    const prefixBadge = await screen.findByText("remote-custom__");
    expect(prefixBadge).toHaveClass("whitespace-nowrap", "truncate");
    expect(prefixBadge.parentElement).toHaveClass("shrink-0", "max-w-full");
    const slugSpan = screen.getByText("remote-http");
    expect(slugSpan).toHaveClass("whitespace-nowrap");
  });

  it("renders only the desktop table by default with one copy of each server name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [makeServer()], total: 1 }))
    );

    renderWithQuery(<ServersPage />);

    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Servers" })).not.toBeInTheDocument();
    expect(screen.getAllByText("GitHub MCP")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Test GitHub MCP" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "View log for GitHub MCP" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "More actions for GitHub MCP" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Enable GitHub MCP" })
    ).toBeInTheDocument();
    expect(screen.getByText("95% of calls under")).toBeInTheDocument();
    expect(screen.getByText("Runs as")).toBeInTheDocument();
  });

  it("moves Test and View log into the row menu on narrow tables", async () => {
    setDesktopViewport(true);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [makeServer()], total: 1 }))
    );

    renderWithQuery(<ServersPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "More actions for GitHub MCP" })
    );
    expect(screen.queryByRole("button", { name: "Test GitHub MCP" })).toBeNull();
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent)
    ).toEqual(["Test", "View log", "Restart", "Edit", "Delete"]);
  });

  it("renders a stacked list instead of a table below md with no scroll hint", async () => {
    setDesktopViewport(false);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [makeServer()], total: 1 }))
    );

    renderWithQuery(<ServersPage />);

    const list = await screen.findByRole("list", { name: "Servers" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(within(list).getByText("GitHub MCP")).toBeInTheDocument();
    expect(within(list).getByText("Healthy")).toBeInTheDocument();
    expect(within(list).getByText("14 tools")).toBeInTheDocument();
    expect(
      within(list).getByRole("button", { name: "Test GitHub MCP" })
    ).toBeInTheDocument();
    expect(
      within(list).getByRole("button", { name: "View log for GitHub MCP" })
    ).toBeInTheDocument();
    expect(
      within(list).getByRole("button", { name: "More actions for GitHub MCP" })
    ).toBeInTheDocument();
    expect(
      within(list).getByRole("switch", { name: "Enable GitHub MCP" })
    ).toBeInTheDocument();
    expect(screen.queryByText(/Scroll table/i)).not.toBeInTheDocument();
    expect(screen.getAllByText("GitHub MCP")).toHaveLength(1);
  });

  it("shows the page header summary, Import link, Add server and no Refresh button", async () => {
    const servers: UpstreamServerDTO[] = [
      ...Array.from({ length: 5 }, (_, index) =>
        makeServer({
          id: `healthy-${index}`,
          slug: `healthy-${index}`,
          display_name: `Healthy ${index}`,
          namespace_prefix: `healthy-${index}__`,
        })
      ),
      makeServer({
        id: "restarting-1",
        slug: "restarting",
        display_name: "Restarting One",
        namespace_prefix: "restarting__",
        runtime: {
          ...makeServer().runtime,
          health_state: "restarting",
        },
      }),
      makeServer({
        id: "off-1",
        slug: "off",
        display_name: "Off One",
        namespace_prefix: "off__",
        enabled: false,
        runtime: {
          ...makeServer().runtime,
          health_state: "disabled",
        },
      }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ items: servers, total: servers.length })
      )
    );

    renderWithQuery(<ServersPage />);

    expect(
      await screen.findByText("5 healthy, 1 restarting, 1 off")
    ).toBeInTheDocument();
    const importLink = screen.getByRole("link", { name: "Import" });
    expect(importLink).toHaveAttribute("href", "/import");
    expect(screen.getByRole("button", { name: /Add server/i })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Ask AI to add a server/i })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Refresh/i })
    ).not.toBeInTheDocument();
  });

  it("restarts a server from the row actions menu and disables restart when off", async () => {
    const onlineServer = makeServer({
      id: "srv-online",
      slug: "online",
      display_name: "Online Server",
      namespace_prefix: "online__",
    });
    const offServer = makeServer({
      id: "srv-off",
      slug: "off",
      display_name: "Off Server",
      namespace_prefix: "off__",
      enabled: false,
      runtime: {
        ...makeServer().runtime,
        health_state: "disabled",
      },
    });
    const fetchMock = vi
      .fn()
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/v1/servers") {
          return Promise.resolve(
            jsonResponse({ items: [onlineServer, offServer], total: 2 })
          );
        }
        if (url === "/api/v1/servers/srv-online/restart" && init?.method === "POST") {
          return Promise.resolve(jsonResponse(onlineServer));
        }
        return Promise.resolve(jsonResponse({}, 404));
      });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    fireEvent.click(
      await screen.findByRole("button", { name: "More actions for Off Server" })
    );
    expect(
      await screen.findByRole("menuitem", { name: "Restart" })
    ).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });

    const trigger = screen.getByRole("button", {
      name: "More actions for Online Server",
    });
    fireEvent.click(trigger);
    const restart = await screen.findByRole("menuitem", { name: "Restart" });
    expect(restart).toBeEnabled();
    fireEvent.click(restart);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/servers/srv-online/restart",
        expect.objectContaining({ method: "POST" })
      );
    });
  });

  it("asks before deleting, focuses Cancel, and handles Escape, cancel and confirm", async () => {
    const server = makeServer();
    const fetchMock = vi
      .fn()
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/v1/servers") {
          return Promise.resolve(jsonResponse({ items: [server], total: 1 }));
        }
        if (url === "/api/v1/servers/srv-1" && init?.method === "DELETE") {
          return Promise.resolve(
            jsonResponse({
              id: "srv-1",
              slug: "github",
              deleted: true,
              draining: true,
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<ServersPage />);

    const trigger = await screen.findByRole("button", {
      name: "More actions for GitHub MCP",
    });

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Delete GitHub MCP?",
    });
    expect(within(dialog).getByText(/access rules/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Delete GitHub MCP?" })
      ).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/v1/servers/srv-1",
      expect.objectContaining({ method: "DELETE" })
    );

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete server" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/servers/srv-1",
        expect.objectContaining({ method: "DELETE" })
      );
    });
  });

  it("ignores stale row connection test responses when testing another server", async () => {
    const srvA = makeServer({ id: "srv-a", slug: "alpha", display_name: "Alpha" });
    const srvB = makeServer({ id: "srv-b", slug: "beta", display_name: "Beta" });

    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    const promiseA = new Promise<Response>((r) => { resolveA = r; });
    const promiseB = new Promise<Response>((r) => { resolveB = r; });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/v1/servers") {
          return Promise.resolve(jsonResponse({ items: [srvA, srvB], total: 2 }));
        }
        if (url === "/api/v1/servers/test" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { server_id: string };
          return body.server_id === "srv-a" ? promiseA : promiseB;
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithQuery(<ServersPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Test Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Close connection test" }));
    fireEvent.click(screen.getByRole("button", { name: "Test Beta" }));

    resolveB(
      jsonResponse({
        ok: true,
        transport_tested: "stdio",
        total_duration_ms: 50,
        stages: [
          {
            stage: "resolve",
            status: "passed",
            duration_ms: 50,
            summary: "beta ok summary",
            diagnostics: [],
          },
        ],
        discovered: null,
      })
    );

    expect(await screen.findByText("beta ok summary")).toBeInTheDocument();

    // Now resolve the stale test for Alpha; it must NOT overwrite Beta's modal
    resolveA(
      jsonResponse({
        ok: false,
        transport_tested: "stdio",
        total_duration_ms: 99,
        stages: [
          {
            stage: "resolve",
            status: "failed",
            duration_ms: 99,
            summary: "stale alpha summary",
            diagnostics: [],
          },
        ],
        discovered: null,
      })
    );

    await act(async () => {
      await promiseA;
    });
    expect(screen.getByText("beta ok summary")).toBeInTheDocument();
    expect(screen.queryByText("stale alpha summary")).not.toBeInTheDocument();
  });

  it("subscribes StderrDrawer to scoped server.stderr SSE, buffers paused lines, and shows Retry on error", async () => {
    class MockEventSource {
      static instances: MockEventSource[] = [];
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private readonly listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
      constructor(url: string) {
        this.url = url;
        MockEventSource.instances.push(this);
      }
      addEventListener(type: string, listener: EventListener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener as (ev: MessageEvent<string>) => void);
        this.listeners.set(type, list);
      }
      emit(type: string, data: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn({ data: JSON.stringify(data), lastEventId: "1" } as MessageEvent<string>);
        }
      }
      close() {
        this.readyState = MockEventSource.CLOSED;
      }
    }
    vi.stubGlobal("EventSource", MockEventSource);

    const server = makeServer();
    let failStderr = true;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/servers") {
          return Promise.resolve(jsonResponse({ items: [server], total: 1 }));
        }
        if (url === `/api/v1/servers/${server.id}/stderr`) {
          if (failStderr) {
            return Promise.resolve(
              jsonResponse({ error: { code: "ERR", message: "boom" } }, 500)
            );
          }
          return Promise.resolve(
            jsonResponse({
              lines: ["initial line"],
              total_buffered: 1,
              buffer_capacity: 500,
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithQuery(<ServersPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "View log for GitHub MCP" })
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Log for GitHub MCP",
    });
    expect(
      await within(dialog).findByText("Failed to load the log for this server.")
    ).toBeInTheDocument();

    failStderr = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByText("initial line")).toBeInTheDocument();

    const scopedEs = MockEventSource.instances.find((es) =>
      es.url.includes("server_slug=github")
    );
    expect(scopedEs).toBeDefined();
    expect(scopedEs!.url).toContain("topics=server.stderr");
    expect(scopedEs!.url).not.toContain("include_stderr_history=true");

    // Pause, emit a line, confirm buffered, then Resume
    fireEvent.click(within(dialog).getByRole("button", { name: "Pause" }));
    act(() => {
      scopedEs!.emit("server.stderr", {
        ts: "2026-12-16T00:00:00Z",
        server_id: server.id,
        server_slug: server.slug,
        line: "buffered line",
        seq: 2,
      });
    });
    expect(within(dialog).queryByText("buffered line")).not.toBeInTheDocument();
    expect(within(dialog).getByText(/1 buffered/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: /Resume/ }));
    expect(await within(dialog).findByText("buffered line")).toBeInTheDocument();
  });

  it("keeps argument chip focus, validates number inputs with aria-describedby, and guards unsaved drawer close", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: [], total: 0 }))
    );

    renderWithQuery(<ServersPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Add server/i }));

    // Add arg and edit it — input DOM node & focus must stay identical
    const addArgInput = screen.getByPlaceholderText("Add argument...");
    fireEvent.change(addArgInput, { target: { value: "flag" } });
    fireEvent.keyDown(addArgInput, { key: "Enter" });

    const chip = screen.getByLabelText("Argument 1") as HTMLInputElement;
    chip.focus();
    fireEvent.change(chip, { target: { value: "flag-edited" } });
    expect(chip).toHaveFocus();
    expect(screen.getByLabelText("Argument 1")).toBe(chip);

    // Clear number input (must stay empty) and blur -> linked error via aria-describedby
    const maxInput = screen.getByLabelText("Max sessions") as HTMLInputElement;
    fireEvent.change(maxInput, { target: { value: "" } });
    expect(maxInput.value).toBe("");
    fireEvent.blur(maxInput);
    expect(maxInput).toHaveAttribute("aria-invalid", "true");
    const errId = maxInput.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    expect(document.getElementById(errId!)).toHaveTextContent(/required/i);

    // Closing a dirty drawer prompts for confirmation
    fireEvent.click(screen.getByRole("button", { name: "Close server drawer" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog", { name: "Add server" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close server drawer" }));
    const confirm2 = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(
      within(confirm2).getByRole("button", { name: "Discard changes" })
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Add server" })
      ).not.toBeInTheDocument();
    });
  });

  it("exposes aria-sort and orders Status column by health severity instead of alphabetically", async () => {
    const servers = [
      makeServer({
        id: "srv-healthy",
        slug: "h",
        display_name: "Healthy Srv",
        runtime: { ...makeServer().runtime, health_state: "healthy" },
      }),
      makeServer({
        id: "srv-failed",
        slug: "f",
        display_name: "Failed Srv",
        runtime: { ...makeServer().runtime, health_state: "failed" },
      }),
      makeServer({
        id: "srv-degraded",
        slug: "d",
        display_name: "Degraded Srv",
        runtime: { ...makeServer().runtime, health_state: "degraded" },
      }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: servers, total: 3 }))
    );

    renderWithQuery(<ServersPage />);
    await screen.findByText("Healthy Srv");

    const statusTh = screen.getByRole("columnheader", { name: "Status" });
    expect(statusTh).toHaveAttribute("aria-sort", "none");

    fireEvent.click(within(statusTh).getByRole("button", { name: "Status" }));
    expect(statusTh).toHaveAttribute("aria-sort", "ascending");

    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => r.textContent?.includes("Failed Srv"))).toEqual([
      true,
      false,
      false,
    ]);
    expect(rows[1].textContent).toContain("Degraded Srv");
    expect(rows[2].textContent).toContain("Healthy Srv");
  });

  it("omits role=listbox around plain buttons in SecretVaultPicker and shows exposed_name in LiveTesterPanel", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/servers") {
          return Promise.resolve(jsonResponse({ items: [], total: 0 }));
        }
        if (url === "/api/v1/secrets") {
          return Promise.resolve(
            jsonResponse({
              total: 1,
              vault_health: {
                active_backend: "encrypted_file",
                available: true,
                banner_title: "Vault",
                detail: "",
                env_file_available: true,
                env_file_detail: "",
              },
              items: [
                {
                  name: "MY_KEY",
                  backend: "encrypted_file",
                  description: null,
                  masked_indicator: "••••",
                  referenced_by: [],
                  created_at: "2026-12-16T00:00:00Z",
                  updated_at: "2026-12-16T00:00:00Z",
                },
              ],
            })
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      })
    );

    renderWithQuery(<ServersPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Add server/i }));
    fireEvent.click(screen.getByRole("button", { name: /Add env/i }));
    fireEvent.click(screen.getByRole("button", { name: "Pick a secret" }));
    expect(await screen.findByText("MY_KEY")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    cleanup();
    render(
      <LiveTesterPanel
        isTesting={false}
        result={{
          ok: true,
          transport_tested: "stdio",
          total_duration_ms: 10,
          stages: [],
          discovered: {
            tools: [
              {
                exposed_name: "github__short_alias",
                original_name: "very_long_original_name",
                is_aliased: true,
              },
            ],
            resources: [],
            prompts: [],
          },
        }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview tools" }));
    expect(screen.getByText("github__short_alias")).toBeInTheDocument();
    expect(
      screen.queryByText("very_long_original_name")
    ).not.toBeInTheDocument();
  });
});
