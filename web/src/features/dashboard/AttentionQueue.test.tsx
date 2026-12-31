import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionQueue } from "./AttentionQueue";
import { formatActionHint } from "./attention";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderQueue(
  props: React.ComponentProps<typeof AttentionQueue>,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
) {
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AttentionQueue {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    ),
  };
}

describe("AttentionQueue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("turns on a disabled server with PATCH enabled:true and refreshes overview and servers", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(jsonResponse({ id: "srv-1", enabled: true }));
    const { queryClient } = renderQueue({
      items: [],
      servers: [
        {
          id: "srv-1",
          slug: "github",
          display_name: "GitHub MCP",
          enabled: false,
          health_state: "disabled",
          tool_count: 2,
          transport: "stdio",
        },
      ],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    expect(screen.getByText("GitHub MCP")).toBeInTheDocument();
    expect(screen.getByText("This server is turned off.")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Restart" })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/servers/srv-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ enabled: true }),
        })
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["overview"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["servers"] });
    });
  });

  it("shows the empty state when nothing needs attention", () => {
    renderQueue({ items: [], servers: [] });
    expect(screen.getByText("Nothing needs attention.")).toBeInTheDocument();
  });

  it("maps known action hints, keeps free text, and hides unknown snake_case values", () => {
    expect(formatActionHint("restart_server")).toBe("Restart the server.");
    expect(formatActionHint("inspect_server")).toBe("Check the server log.");
    expect(formatActionHint("enable_lazy_bm25")).toBe(
      "Turn on search on demand for this agent."
    );
    expect(formatActionHint("Check the token and restart")).toBe(
      "Check the token and restart"
    );
    expect(formatActionHint("some_unknown_hint")).toBeNull();
    expect(formatActionHint("")).toBeNull();
    expect(formatActionHint(null)).toBeNull();
  });
});
