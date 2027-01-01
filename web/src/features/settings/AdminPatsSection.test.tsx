import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastViewport } from "@/components/ui/toast";
import * as clipboardLib from "@/lib/clipboard";
import { ADMIN_PATS_CHANGED_EVENT } from "@/components/agent/AgentPromptModal";
import { AdminPatsSection } from "./AdminPatsSection";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderSection() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <AdminPatsSection />
      <ToastViewport />
    </QueryClientProvider>
  );
}

describe("AdminPatsSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists PATs, creates a new PAT with one-time modal, and revokes an active PAT", async () => {
    const activePat = {
      id: "pat-active",
      session_type: "pat",
      label: "cursor-cli",
      token_prefix: "mfm_adm_11112222",
      expires_at: "2027-01-01T00:00:00Z",
      revoked_at: null,
      last_used_at: null,
      last_ip: null,
      user_agent: null,
      created_at: "2026-12-20T00:00:00Z",
      status: "active",
      is_current: false,
    };

    const revokedPat = {
      ...activePat,
      id: "pat-revoked",
      label: "old-bot",
      token_prefix: "mfm_adm_deadbeef",
      revoked_at: "2026-12-21T00:00:00Z",
      status: "revoked",
    };

    let pats = [activePat];
    let getCount = 0;

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";

        if (url.startsWith("/api/v1/auth/pats?") && method === "GET") {
          getCount += 1;
          const includeRevoked = url.includes("include_revoked=true");
          const items = includeRevoked ? [...pats, revokedPat] : pats;
          return jsonResponse({ items, total: items.length });
        }

        if (url === "/api/v1/auth/pats" && method === "POST") {
          const body = JSON.parse(String(init?.body)) as {
            label: string;
            ttl_hours: number | null;
          };
          const created = {
            ...activePat,
            id: "pat-new",
            label: body.label,
            token_prefix: "mfm_adm_33334444",
          };
          pats = [...pats, created];
          return jsonResponse(
            {
              pat: created,
              token: "mfm_adm_33334444_PlaintextOnceOnly",
              warning:
                "Copy this admin PAT now. It is stored hashed and will never be shown again.",
            },
            201
          );
        }

        if (url === "/api/v1/auth/pats/pat-active" && method === "DELETE") {
          pats = pats.filter((p) => p.id !== "pat-active");
          return jsonResponse({
            id: "pat-active",
            revoked: true,
            revoked_at: "2026-12-28T00:00:00Z",
          });
        }

        return jsonResponse({}, 404);
      });

    renderSection();

    expect(await screen.findByText("cursor-cli")).toBeInTheDocument();
    expect(screen.getByText("mfm_adm_11112222")).toBeInTheDocument();
    // TTL starts empty (optional / No expiry)
    expect(
      (screen.getByLabelText("TTL hours (optional)") as HTMLInputElement).value
    ).toBe("");
    // Responsive expiry/last-used metadata is present below xl
    expect(screen.getAllByText(/Last used:/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Expires:/).length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByRole("button", { name: "Agent setup prompt" })
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Agent setup prompt" })
    );
    const promptPreview = (await screen.findByLabelText(
      "Generated AI agent prompt"
    )) as HTMLTextAreaElement;
    expect(screen.queryByText("Setup options")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "cursor" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Grant all (--grant-all)" })
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy prompt" })).toBeInTheDocument();
    expect(promptPreview.value).toContain("Step 0 — Before you start: inspect & interview the user");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Create PAT
    fireEvent.change(screen.getByLabelText("Token label"), {
      target: { value: "codex-setup" },
    });
    fireEvent.change(screen.getByLabelText("TTL hours (optional)"), {
      target: { value: "48" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create PAT" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Admin PAT created");
    expect(dialog).toHaveTextContent("This admin PAT is only shown once.");
    const tokenInput = screen.getByLabelText(
      "Plaintext admin PAT"
    ) as HTMLInputElement;
    expect(tokenInput.value).toBe("mfm_adm_33334444_PlaintextOnceOnly");

    const postCall = fetchMock.mock.calls.find(
      ([u, i]) => u === "/api/v1/auth/pats" && i?.method === "POST"
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      label: "codex-setup",
      ttl_hours: 48,
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Done, I saved this PAT/i })
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("codex-setup")).toBeInTheDocument();

    // Revoke active PAT requires inline confirmation (Cancel aborts, Confirm Revoke executes)
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke PAT cursor-cli" })
    );
    expect(
      screen.getByRole("button", { name: "Confirm revoke PAT cursor-cli" })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("cursor-cli")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(
        ([u, i]) => u === "/api/v1/auth/pats/pat-active" && i?.method === "DELETE"
      )
    ).toBe(false);

    fireEvent.click(
      screen.getByRole("button", { name: "Revoke PAT cursor-cli" })
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm revoke PAT cursor-cli" })
    );
    await waitFor(() => {
      expect(screen.queryByText("cursor-cli")).not.toBeInTheDocument();
    });

    // Show revoked
    fireEvent.click(screen.getByLabelText("Show revoked"));
    expect(await screen.findByText("old-bot")).toBeInTheDocument();

    // External PAT change event triggers refetch
    const beforeCount = getCount;
    act(() => {
      window.dispatchEvent(new CustomEvent(ADMIN_PATS_CHANGED_EVENT));
    });
    await waitFor(() => {
      expect(getCount).toBeGreaterThan(beforeCount);
    });
  });

  it("guards AdminPatOneTimeModal against Escape/backdrop close without copying and submits null ttl_hours when blank", async () => {
    vi.spyOn(clipboardLib, "copyToClipboard").mockResolvedValue({
      ok: true,
      method: "clipboard",
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (url.startsWith("/api/v1/auth/pats?") && method === "GET") {
          return jsonResponse({ items: [], total: 0 });
        }
        if (url === "/api/v1/auth/pats" && method === "POST") {
          return jsonResponse(
            {
              pat: {
                id: "pat-new",
                session_type: "pat",
                label: "blank-ttl",
                token_prefix: "mfm_adm_55556666",
                expires_at: null,
                revoked_at: null,
                last_used_at: null,
                last_ip: null,
                user_agent: null,
                created_at: "2026-12-20T00:00:00Z",
                status: "active",
                is_current: false,
              },
              token: "mfm_adm_55556666_SecretValue",
              warning: "Copy now.",
            },
            201
          );
        }
        return jsonResponse({}, 404);
      });

    renderSection();
    fireEvent.change(await screen.findByLabelText("Token label"), {
      target: { value: "blank-ttl" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create PAT" }));

    const dialog = await screen.findByRole("dialog");
    const postCall = fetchMock.mock.calls.find(
      ([u, i]) => u === "/api/v1/auth/pats" && i?.method === "POST"
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      label: "blank-ttl",
      ttl_hours: null,
    });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(dialog).toHaveTextContent(/haven't copied this admin PAT yet/i);

    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close without copying" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
