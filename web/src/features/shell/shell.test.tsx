import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastViewport } from "@/components/ui/toast";
import AppShell from "./index";
import { LoginGate } from "./LoginGate";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const AUTH_LOOPBACK = {
  auth_mode: "loopback_unlocked",
  authenticated: true,
  lan_mode_enabled: false,
  password_set: false,
  password_updated_at: null,
  session: null,
  setup_completed: true,
};

function makeReadyz(upstreams: {
  healthy: number;
  degraded?: number;
  failed?: number;
  enabled: number;
}) {
  return {
    status: "ok",
    db: "ok",
    vault: "ok",
    upstreams: {
      degraded: 0,
      failed: 0,
      ...upstreams,
    },
  };
}

interface RenderShellOptions {
  readyz?: unknown;
  readyzStatus?: number;
  healthz?: unknown;
  healthzStatus?: number;
  overview?: unknown;
  auth?: unknown;
}

function renderShell(initialPath = "/", options: RenderShellOptions = {}) {
  Element.prototype.scrollIntoView = vi.fn();
  if (typeof window.ResizeObserver === "undefined") {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/v1/auth/status")) {
      return Promise.resolve(jsonResponse(options.auth ?? AUTH_LOOPBACK));
    }
    if (url.endsWith("/readyz")) {
      return Promise.resolve(
        jsonResponse(
          options.readyz ?? makeReadyz({ healthy: 2, enabled: 2 }),
          options.readyzStatus ?? 200
        )
      );
    }
    if (url.endsWith("/healthz")) {
      return Promise.resolve(
        jsonResponse(
          options.healthz ?? { status: "ok", uptime_s: 10, version: "1.0.0" },
          options.healthzStatus ?? 200
        )
      );
    }
    if (url.includes("/api/v1/overview")) {
      return Promise.resolve(jsonResponse(options.overview ?? {}, 404));
    }
    return Promise.resolve(jsonResponse({}, 404));
  });
  vi.stubGlobal("fetch", fetchMock);

  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  if (options.overview !== undefined) {
    client.setQueryData(["overview"], options.overview);
  }

  const result = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<AppShell />}>
            <Route index element={<div>Overview</div>} />
            <Route path="servers" element={<div>Servers</div>} />
            <Route path="import" element={<div>Import</div>} />
            <Route path="tools" element={<div>Tools</div>} />
            <Route path="clients" element={<div>Clients</div>} />
            <Route path="snippets" element={<div>Snippets</div>} />
            <Route path="logs" element={<div>Logs</div>} />
            <Route path="settings/*" element={<div>Settings</div>} />
            <Route path="setup" element={<div>Setup</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...result, fetchMock };
}

describe("AppShell navigation and footer", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("groups navigation, keeps Import and Setup Wizard out of the sidebar, and marks Servers on /import", async () => {
    renderShell("/import");

    await screen.findByRole("link", { name: "Servers" });

    const nav = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const links = Array.from(nav.querySelectorAll("a")).map(
      (link) => link.textContent
    );
    expect(links).toEqual([
      "Overview",
      "Servers",
      "Tools",
      "Clients",
      "Snippets",
      "Logs & Audit",
      "Settings",
    ]);
    expect(screen.getByText("Access")).toBeInTheDocument();
    expect(screen.getByText("System")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Access" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Import" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Setup Wizard" })).toBeNull();
    expect(screen.getByRole("link", { name: "Servers" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute(
      "aria-current"
    );
  });

  it("marks Settings on /setup and provides palette actions for Import and the wizard", async () => {
    renderShell("/setup");

    await screen.findByRole("link", { name: "Settings" });
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getByRole("link", { name: "Servers" })).not.toHaveAttribute(
      "aria-current"
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: "Open command palette" })[0]
    );
    const dialog = await screen.findByRole("dialog", {
      name: /Command palette/i,
    });
    expect(dialog).toHaveTextContent("Import servers");
    expect(dialog).toHaveTextContent("Open setup wizard");
  });

  it("links the sidebar health to / when all is well", async () => {
    renderShell("/", {
      readyz: makeReadyz({ healthy: 2, enabled: 2 }),
    });

    const healthLink = await screen.findByRole("link", {
      name: "Gateway healthy",
    });
    expect(healthLink).toHaveAttribute("href", "/");
    expect(screen.queryByRole("link", { name: /needs attention/i })).toBeNull();
    expect(screen.queryByText("v1")).toBeNull();
  });

  it("shows the number of servers needing attention as a link to /", async () => {
    renderShell("/", {
      readyz: makeReadyz({ healthy: 1, degraded: 1, failed: 1, enabled: 3 }),
    });

    const healthLink = await screen.findByRole("link", {
      name: "2 servers need attention",
    });
    expect(healthLink).toHaveAttribute("href", "/");
  });

  it("does not count servers that simply have not started yet", async () => {
    renderShell("/", { readyz: makeReadyz({ healthy: 1, enabled: 3 }) });
    expect(
      await screen.findByRole("link", { name: "Gateway healthy" })
    ).toBeInTheDocument();
  });

  it("uses the shared overview cache for attention count without fetching overview", async () => {
    const { fetchMock } = renderShell("/servers", {
      readyzStatus: 503,
      readyz: { error: { code: "UNAVAILABLE", message: "Down" } },
      healthz: { status: "ok", uptime_s: 10, version: "1.0.0" },
      overview: {
        kpis: {
          upstreams_healthy: 0,
          upstreams_enabled: 1,
          upstreams_total: 1,
        },
      },
    });

    expect(
      await screen.findByRole("link", { name: "1 server needs attention" })
    ).toHaveAttribute("href", "/");
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/api/v1/overview")
      )
    ).toBe(false);
  });

  it("falls back to the gateway health label when no server count is available", async () => {
    renderShell("/servers", {
      readyz: { ...makeReadyz({ healthy: 0, enabled: 0 }), status: "degraded" },
    });

    expect(
      await screen.findByRole("link", { name: "Gateway degraded" })
    ).toBeInTheDocument();
  });

  it("only shows live update status when the connection is not open", async () => {
    class MockEventSource {
      static instances: MockEventSource[] = [];
      static readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener() {}
      close() {
        this.readyState = MockEventSource.CLOSED;
      }
      constructor() {
        MockEventSource.instances.push(this);
      }
    }
    vi.stubGlobal("EventSource", MockEventSource);

    renderShell("/servers");
    await screen.findByRole("link", { name: "Servers" });

    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    await waitFor(() => {
      expect(MockEventSource.instances.length).toBeGreaterThan(0);
    });
    const source =
      MockEventSource.instances[MockEventSource.instances.length - 1];
    act(() => {
      source.onopen?.();
    });
    await waitFor(() => {
      expect(screen.queryByText("Connecting…")).toBeNull();
      expect(screen.queryByText("Live updates off")).toBeNull();
    });
  });

  it("shows sign out when the session is not loopback-unlocked", async () => {
    renderShell("/servers", {
      auth: {
        ...AUTH_LOOPBACK,
        auth_mode: "session",
      },
    });
    expect(
      await screen.findByRole("button", { name: "Sign out" })
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /^Theme:/ }).length
    ).toBeGreaterThan(0);
  });

  it("renders an explicit error card with Retry when auth status fails and does not poll /readyz", async () => {
    let authAttempts = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/auth/status")) {
        authAttempts += 1;
        if (authAttempts === 1) {
          return Promise.resolve(
            jsonResponse(
              { error: { code: "SERVER_ERROR", message: "Gateway unavailable" } },
              500
            )
          );
        }
        return Promise.resolve(jsonResponse(AUTH_LOOPBACK));
      }
      if (url.endsWith("/readyz")) {
        return Promise.resolve(jsonResponse(makeReadyz({ healthy: 1, enabled: 1 })));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route index element={<div>Overview</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(
      await screen.findByText("Unable to verify authentication")
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Gateway unavailable");
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/readyz"))
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("link", { name: "Overview" })
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).endsWith("/readyz"))
      ).toBe(true);
    });
  });

  it("does not poll /readyz while unauthenticated", async () => {
    const { fetchMock } = renderShell("/", {
      auth: {
        ...AUTH_LOOPBACK,
        auth_mode: "unauthenticated",
        authenticated: false,
        password_set: true,
      },
    });

    expect(await screen.findByLabelText("Admin password")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/readyz"))
    ).toBe(false);
  });

  it("includes server.stderr in the shell SSE subscription topics", async () => {
    class MockEventSource {
      static instances: MockEventSource[] = [];
      static readonly CLOSED = 2;
      readonly url: string;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener() {}
      close() {
        this.readyState = MockEventSource.CLOSED;
      }
      constructor(url: string) {
        this.url = url;
        MockEventSource.instances.push(this);
      }
    }
    vi.stubGlobal("EventSource", MockEventSource);

    renderShell("/");
    await screen.findByRole("link", { name: "Overview" });
    await waitFor(() => {
      expect(MockEventSource.instances.length).toBeGreaterThan(0);
    });
    const last = MockEventSource.instances[MockEventSource.instances.length - 1];
    expect(last.url).toContain("server.stderr");
  });

  it("gates CommandPalette server restart behind ConfirmDialog, respects editable Cmd+K targets, matches tool limit 30, shows loading state, and shows per-query errors", async () => {
    let resolveServers!: (res: Response) => void;
    let restartCalls = 0;
    let toolsUrl = "";
    const manyTools = Array.from({ length: 40 }, (_, i) => ({
      exposed_name: `fs__tool_${i}`,
      original_name: `tool_${i}`,
      full_namespaced_name: `fs__tool_${i}`,
      server_slug: "filesystem",
    }));

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/v1/auth/status")) {
        return Promise.resolve(jsonResponse(AUTH_LOOPBACK));
      }
      if (url.endsWith("/readyz")) {
        return Promise.resolve(jsonResponse(makeReadyz({ healthy: 1, enabled: 1 })));
      }
      if (url.includes("/api/v1/servers/") && url.endsWith("/restart") && method === "POST") {
        restartCalls += 1;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url.endsWith("/api/v1/servers")) {
        return new Promise<Response>((resolve) => {
          resolveServers = resolve;
        });
      }
      if (url.includes("/api/v1/tools")) {
        toolsUrl = url;
        return Promise.resolve(
          jsonResponse({ items: manyTools, total: 40, limit: 30, offset: 0, has_more: true })
        );
      }
      if (url.includes("/api/v1/machines")) {
        return Promise.resolve(
          jsonResponse({ error: { code: "SERVER_ERROR", message: "boom" } }, 500)
        );
      }
      if (url.includes("/api/v1/agents")) {
        return Promise.resolve(jsonResponse({ items: [], total: 0 }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route path="/" element={<AppShell />}>
              <Route
                index
                element={
                  <div>
                    <input aria-label="Text field" />
                    <textarea aria-label="Textarea field" />
                    <div data-testid="editable" contentEditable="true" />
                  </div>
                }
              />
            </Route>
          </Routes>
        </MemoryRouter>
        <ToastViewport />
      </QueryClientProvider>
    );

    const textInput = await screen.findByLabelText("Text field");
    const textarea = screen.getByLabelText("Textarea field");
    const editable = screen.getByTestId("editable");

    // Cmd/Ctrl+K inside editable elements should not preventDefault or open palette
    for (const el of [textInput, textarea, editable]) {
      const ev = new KeyboardEvent("keydown", {
        key: "k",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    }

    // Open palette outside editable targets
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });

    // Loading state visible while servers query is pending
    expect(within(palette).getByRole("status", { name: "Loading gateway items" })).toBeInTheDocument();

    // Per-query error visible for failed machines query
    expect(await within(palette).findByText("Failed to load machines.")).toBeInTheDocument();
    expect(within(palette).getByRole("button", { name: "Retry machines" })).toBeInTheDocument();

    // Fetch limit matches display cap of 30
    expect(toolsUrl).toContain("limit=30");
    expect(within(palette).getByText("fs__tool_29")).toBeInTheDocument();
    expect(within(palette).queryByText("fs__tool_30")).toBeNull();

    // Resolve servers query and trigger restart -> ConfirmDialog required
    await act(async () => {
      resolveServers(
        jsonResponse({
          items: [
            {
              id: "srv-1",
              slug: "filesystem",
              display_name: "Filesystem",
              transport: "stdio",
              enabled: true,
              runtime: { health_state: "healthy" },
            },
          ],
          total: 1,
        })
      );
    });
    await waitFor(() => {
      expect(within(palette).queryByRole("status", { name: "Loading gateway items" })).toBeNull();
    });

    const restartItem = await within(palette).findByText(/Restart/i);
    fireEvent.click(restartItem);

    await screen.findByRole("dialog", { name: "Restart filesystem?" });
    expect(restartCalls).toBe(0);

    // Escape closes only ConfirmDialog, leaving CommandPalette open
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Restart filesystem?" })).toBeNull();
    });
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
    expect(restartCalls).toBe(0);

    // Confirm restarts server
    fireEvent.click(within(palette).getByText(/Restart/i));
    const confirmAgain = await screen.findByRole("dialog", { name: "Restart filesystem?" });
    fireEvent.click(within(confirmAgain).getByRole("button", { name: "Restart server" }));
    await waitFor(() => {
      expect(restartCalls).toBe(1);
    });
  });

  it("disables LoginGate submit during rate limit with countdown, toggles password visibility, and gates autoFocus on fine pointer", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          media: query,
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });

      const fetchMock = vi.fn(() =>
        Promise.resolve(
          jsonResponse(
            {
              error: {
                code: "RATE_LIMITED",
                message: "Too many failed attempts",
                details: { retry_after_s: 2 },
              },
            },
            429
          )
        )
      );
      vi.stubGlobal("fetch", fetchMock);

      const { unmount } = render(<LoginGate lanModeEnabled onSuccess={vi.fn()} />);
      const passwordInput = screen.getByLabelText("Admin password");
      expect(passwordInput).not.toHaveFocus();
      expect(passwordInput).toHaveAttribute("type", "password");

      const toggleBtn = screen.getByRole("button", { name: "Show password" });
      fireEvent.click(toggleBtn);
      expect(passwordInput).toHaveAttribute("type", "text");
      expect(screen.getByRole("button", { name: "Hide password" })).toHaveAttribute(
        "aria-pressed",
        "true"
      );

      fireEvent.change(passwordInput, { target: { value: "wrong" } });
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("Too many failed attempts. Try again in 2s.");
      const submitBtn = screen.getByRole("button", { name: "Try again in 2s" });
      expect(submitBtn).toBeDisabled();

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Too many failed attempts. Try again in 1s."
      );
      expect(screen.getByRole("button", { name: "Try again in 1s" })).toBeDisabled();

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
      unmount();

      // Fine pointer enables autofocus
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          media: query,
          matches: query === "(pointer: fine)",
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });
      render(<LoginGate lanModeEnabled={false} onSuccess={vi.fn()} />);
      expect(screen.getByLabelText("Admin password")).toHaveFocus();
    } finally {
      vi.useRealTimers();
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
  });
});
