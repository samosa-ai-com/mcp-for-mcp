import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppShell from "./index";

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
});
