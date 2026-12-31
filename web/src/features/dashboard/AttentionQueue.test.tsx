import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionQueue } from "./AttentionQueue";
import { formatActionHint, formatFreeTextHint } from "./attention";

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

  it("renders nothing when nothing needs attention", () => {
    const { container } = renderQueue({ items: [], servers: [] });
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText("Needs attention")).not.toBeInTheDocument();
  });

  it("lists disabled servers last as off, not as a failure, with a quiet action", () => {
    renderQueue({
      items: [
        {
          kind: "server_failed",
          severity: "error",
          title: "GitHub MCP is not working",
          message: "Check its log, then restart it.",
          target_type: "server",
          target_id: "srv-failed",
          action_hint: "restart_server",
        },
      ],
      servers: [
        {
          id: "srv-off",
          slug: "paused",
          display_name: "Paused Server",
          enabled: false,
          health_state: "disabled",
          tool_count: 2,
          transport: "stdio",
        },
        {
          id: "srv-failed",
          slug: "github",
          display_name: "GitHub MCP",
          enabled: true,
          health_state: "failed",
          tool_count: 4,
          transport: "stdio",
        },
      ],
    });

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("GitHub MCP is not working");
    expect(rows[1]).toHaveTextContent("Paused Server");
    expect(rows[1]).toHaveTextContent("Off");
    expect(rows[1].querySelector(".bg-status-disabled")).not.toBeNull();
    expect(rows[1].querySelector(".bg-status-failed")).toBeNull();
    expect(
      screen.queryByText("Hint: Restart the server.")
    ).not.toBeInTheDocument();
  });

  it("shows free-text hints without a Hint prefix", () => {
    renderQueue({
      items: [
        {
          kind: "server_degraded",
          severity: "warning",
          title: "Server is slow",
          message: "It does not answer reliably.",
          target_type: "server",
          target_id: "srv-1",
          action_hint: "The token expires soon; rotate it.",
        },
      ],
      servers: [],
    });

    expect(
      screen.getByText("The token expires soon; rotate it.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Hint:/)).not.toBeInTheDocument();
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
    expect(formatFreeTextHint("restart_server")).toBeNull();
    expect(formatFreeTextHint("enable_lazy_bm25")).toBeNull();
    expect(formatFreeTextHint("some_unknown_hint")).toBeNull();
    expect(formatFreeTextHint("The token expires soon; rotate it.")).toBe(
      "The token expires soon; rotate it."
    );
  });
});
