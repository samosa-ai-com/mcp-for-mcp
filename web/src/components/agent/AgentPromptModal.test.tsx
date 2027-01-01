import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastViewport } from "@/components/ui/toast";
import * as clipboardLib from "@/lib/clipboard";
import { buildBootstrapPrompt } from "@/lib/agentPrompts";
import {
  ADMIN_PATS_CHANGED_EVENT,
  AgentPromptButton,
} from "./AgentPromptModal";
import { ServerFormDrawer } from "@/features/servers/ServerFormDrawer";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("AgentPromptButton & AgentPromptModal", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("opens modal, switches bootstrap modes, copies prompt with placeholder and toast", async () => {
    const copySpy = vi
      .spyOn(clipboardLib, "copyToClipboard")
      .mockResolvedValue({ ok: true, method: "clipboard" });

    render(
      <>
        <AgentPromptButton
          label="Open AI agent prompt"
          showBootstrapModes
          initialBootstrapMode="both"
          buildPrompt={({ gatewayUrl, adminPat, bootstrapMode }) =>
            buildBootstrapPrompt({ gatewayUrl, adminPat, mode: bootstrapMode })
          }
        />
        <ToastViewport />
      </>
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open AI agent prompt" })
    );

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();

    const gatewayInput = screen.getByLabelText("Gateway URL") as HTMLInputElement;
    expect(gatewayInput.value).toBe(window.location.origin);

    const preview = screen.getByLabelText(
      "Generated AI agent prompt"
    ) as HTMLTextAreaElement;
    expect(preview.value).toContain("Branch A — Gateway is reachable");
    expect(preview.value).toContain("<ADMIN_PAT>");

    fireEvent.click(
      screen.getByRole("tab", { name: "Install gateway on this machine" })
    );
    expect(preview.value).toContain("Mode: Install gateway on this machine");

    fireEvent.click(
      screen.getByRole("tab", {
        name: "Connect this machine to an existing gateway",
      })
    );
    expect(preview.value).toContain(
      "Mode: Connect this machine to an existing gateway"
    );

    fireEvent.change(gatewayInput, {
      target: { value: "http://192.168.1.50:8765" },
    });
    expect(preview.value).toContain("http://192.168.1.50:8765");

    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));

    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledTimes(1);
    });
    expect(copySpy.mock.calls[0][0]).toContain("http://192.168.1.50:8765");
    expect(copySpy.mock.calls[0][0]).toContain("<ADMIN_PAT>");
    const matches = await screen.findAllByText("Prompt copied");
    expect(matches.length).toBeGreaterThanOrEqual(2);

    // Dismiss on Escape
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("creates an admin PAT via POST /api/v1/auth/pats, fills memory-only field, never persists, and clears on close", async () => {
    const token = "mfm_adm_99887766_OneTimeCreatedPatSecret";
    const changedHandler = vi.fn();
    window.addEventListener(ADMIN_PATS_CHANGED_EVENT, changedHandler);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "/api/v1/auth/pats" && init?.method === "POST") {
          return jsonResponse(
            {
              pat: {
                id: "pat-1",
                session_type: "pat",
                label: "agent-prompt",
                token_prefix: "mfm_adm_99887766",
                expires_at: "2026-12-29T00:00:00Z",
                revoked_at: null,
                last_used_at: null,
                last_ip: null,
                user_agent: null,
                created_at: "2026-12-28T00:00:00Z",
                status: "active",
                is_current: false,
              },
              token,
              warning: "Copy this admin PAT now.",
            },
            201
          );
        }
        return jsonResponse({}, 404);
      });

    try {
      render(
        <>
          <AgentPromptButton
            label="Ask AI"
            showBootstrapModes
            buildPrompt={({ gatewayUrl, adminPat, bootstrapMode }) =>
              buildBootstrapPrompt({ gatewayUrl, adminPat, mode: bootstrapMode })
            }
          />
          <ToastViewport />
        </>
      );

      fireEvent.click(screen.getByRole("button", { name: "Ask AI" }));

      const patInput = (await screen.findByLabelText(
        /^Admin PAT/i
      )) as HTMLInputElement;
      expect(patInput.type).toBe("password");

      fireEvent.click(
        screen.getByRole("button", { name: "Create admin PAT" })
      );

      await waitFor(() => {
        expect(patInput.value).toBe(token);
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/auth/pats",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ label: "agent-prompt", ttl_hours: 24 }),
        })
      );
      expect(changedHandler).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(/PAT created \(mfm_adm_99887766\)\. Shown once only/i)
      ).toBeInTheDocument();
      expect(
        screen.getByText(/Revoke it anytime under/i)
      ).toBeInTheDocument();

      // Toggle show/hide
      fireEvent.click(screen.getByRole("button", { name: "Show admin PAT" }));
      expect(patInput.type).toBe("text");

      const preview = screen.getByLabelText(
        "Generated AI agent prompt"
      ) as HTMLTextAreaElement;
      expect(preview.value).toContain(`export MFM_ADMIN_PAT='${token}'`);
      expect(preview.value).not.toContain("--admin-pat");
      expect(preview.value).not.toContain("--token");

      // Must never persist in browser storage
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);

      // Close and reopen -> PAT must be cleared, toast points to Settings -> API tokens
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        await screen.findByText(/Closed without copying prompt/i)
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Ask AI" }));
      const reopenedInput = (await screen.findByLabelText(
        /^Admin PAT/i
      )) as HTMLInputElement;
      expect(reopenedInput.value).toBe("");
    } finally {
      window.removeEventListener(ADMIN_PATS_CHANGED_EVENT, changedHandler);
    }
  });

  it("builds add-server prompt from unsaved ServerFormDrawer values", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={client}>
        <ServerFormDrawer open={true} editingServer={null} onClose={vi.fn()} />
        <ToastViewport />
      </QueryClientProvider>
    );

    fireEvent.change(screen.getByLabelText("Display name"), {
      target: { value: "My Fetch Server" },
    });
    fireEvent.change(screen.getByLabelText("Command (executable)"), {
      target: { value: "uvx" },
    });
    fireEvent.change(screen.getByPlaceholderText("Add argument..."), {
      target: { value: "mcp-server-fetch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add argument" }));

    fireEvent.click(
      screen.getByRole("button", { name: "Copy prompt for AI" })
    );

    const preview = (await screen.findByLabelText(
      "Generated AI agent prompt"
    )) as HTMLTextAreaElement;
    expect(preview.value).toContain("POST /api/v1/servers");
    expect(preview.value).toContain('"display_name": "My Fetch Server"');
    expect(preview.value).toContain('"slug": "my-fetch-server"');
    expect(preview.value).toContain('"command": "uvx"');
    expect(preview.value).toContain('"mcp-server-fetch"');
    // Same default and range as the API.
    expect(preview.value).toContain('"max_sessions": 3');
    expect(screen.getByLabelText("Max sessions")).toHaveAttribute("max", "64");
  });

  it("supports arrow-key navigation across bootstrap mode tabs", async () => {
    render(
      <AgentPromptButton
        label="Open AI agent prompt"
        showBootstrapModes
        initialBootstrapMode="install-local"
        buildPrompt={({ gatewayUrl, adminPat, bootstrapMode }) =>
          buildBootstrapPrompt({ gatewayUrl, adminPat, mode: bootstrapMode })
        }
      />
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open AI agent prompt" })
    );
    const firstTab = await screen.findByRole("tab", {
      name: "Install gateway on this machine",
    });
    const secondTab = screen.getByRole("tab", {
      name: "Connect this machine to an existing gateway",
    });
    const thirdTab = screen.getByRole("tab", { name: "Both" });

    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: "ArrowRight" });
    expect(secondTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(secondTab);

    fireEvent.keyDown(secondTab, { key: "End" });
    expect(thirdTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(thirdTab);

    fireEvent.keyDown(thirdTab, { key: "Home" });
    expect(firstTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(firstTab);
  });

  it("keeps the modal minimal (ignores deprecated showSetupOptions), supports compact shell selector, candidate URL pills, initialOptions defaults, and memory-only clientToken", async () => {
    const clientTok = "mfm_12345678_OneTimeClientTokenMemoryOnly";
    render(
      <AgentPromptButton
        label="Open setup AI"
        showBootstrapModes
        showSetupOptions
        defaultSetupOptionsExpanded
        showClientTokenField
        initialClientToken={clientTok}
        initialOptions={{
          lanMode: true,
          bindPort: 9001,
          clientIds: ["cursor"],
          grantAll: false,
          keepOriginals: true,
        }}
        candidateGatewayUrls={[
          { label: "Loopback", url: "http://127.0.0.1:8765", kind: "loopback" },
          { label: "LAN (eno1)", url: "http://192.168.1.42:8765", kind: "lan_ip" },
          { label: "Tailscale (tailscale0)", url: "http://100.64.12.34:8765", kind: "lan_ip" },
        ]}
        buildPrompt={(ctx) =>
          buildBootstrapPrompt({
            gatewayUrl: ctx.gatewayUrl,
            adminPat: ctx.adminPat,
            clientToken: ctx.clientToken,
            mode: ctx.bootstrapMode,
            shell: ctx.shell,
            useSetupCommand: ctx.useSetupCommand,
            installService: ctx.installService,
            importLocalServers: ctx.importLocalServers,
            keepOriginals: ctx.keepOriginals,
            lanMode: ctx.lanMode,
            bindPort: ctx.bindPort,
            clientIds: ctx.clientIds,
            grantAll: ctx.grantAll,
          })
        }
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open setup AI" }));
    const preview = (await screen.findByLabelText(
      "Generated AI agent prompt"
    )) as HTMLTextAreaElement;

    // Deprecated Setup options panel, client chips, LAN/port controls, and permission toggles must NOT render.
    expect(screen.queryByText("Setup options")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "cursor" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "LAN (0.0.0.0)" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Port")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Grant all (--grant-all)" })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Least privilege (deny-by-default)" })
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy prompt" })
    ).toBeInTheDocument();

    // initialOptions still flow into prompt context silently without forcing UI choices.
    expect(preview.value).toContain("Step 0 — Before you start: inspect & interview the user");
    expect(preview.value).toContain("LAN Access Configuration");
    expect(preview.value).toContain("--port 9001");
    expect(preview.value).toContain("--keep-originals");
    expect(preview.value).toContain("--client 'cursor'");
    expect(preview.value).toContain("Least privilege");

    // Compact secondary shell selector switches shell syntax
    const shellSelect = screen.getByLabelText("Shell syntax") as HTMLSelectElement;
    fireEvent.change(shellSelect, { target: { value: "powershell" } });
    expect(preview.value).toContain("install.ps1 | iex");

    // Pick Tailscale candidate URL chip, then verify custom URL input remains editable
    fireEvent.click(
      screen.getByRole("button", { name: "Tailscale (tailscale0): http://100.64.12.34:8765" })
    );
    expect(preview.value).toContain("http://100.64.12.34:8765");

    // Pick LAN candidate URL chip
    fireEvent.click(
      screen.getByRole("button", { name: "LAN (eno1): http://192.168.1.42:8765" })
    );
    expect(preview.value).toContain("http://192.168.1.42:8765");

    const gatewayInput = screen.getByLabelText("Gateway URL") as HTMLInputElement;
    fireEvent.change(gatewayInput, { target: { value: "https://custom.ts.net" } });
    expect(preview.value).toContain("https://custom.ts.net");
    fireEvent.click(
      screen.getByRole("button", { name: "LAN (eno1): http://192.168.1.42:8765" })
    );

    // Switch to connect-existing to verify clientToken is injected and never stored
    fireEvent.click(
      screen.getByRole("tab", {
        name: "Connect this machine to an existing gateway",
      })
    );
    expect(preview.value).toContain(`$env:MFM_TOKEN = '${clientTok}'`);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Close and reopen -> clientToken must still be safe (re-initializes cleanly without storage)
    fireEvent.change(screen.getByLabelText(/^Client token/i), {
      target: { value: "mfm_typed_manual_token" },
    });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("forces serve+onboard on HTTPS URLs without showing setup checkboxes or port input", async () => {
    render(
      <AgentPromptButton
        label="Open HTTPS prompt"
        showBootstrapModes
        initialBootstrapMode="install-local"
        showSetupOptions
        defaultSetupOptionsExpanded
        defaultGatewayUrl="https://gateway.ts.net"
        buildPrompt={(ctx) =>
          buildBootstrapPrompt({
            gatewayUrl: ctx.gatewayUrl,
            adminPat: ctx.adminPat,
            mode: ctx.bootstrapMode,
            shell: ctx.shell,
            useSetupCommand: ctx.useSetupCommand,
            bindPort: ctx.bindPort,
          })
        }
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Open HTTPS prompt" }));
    const preview = (await screen.findByLabelText(
      "Generated AI agent prompt"
    )) as HTMLTextAreaElement;
    expect(screen.queryByText("Setup options")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Port")).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/Install as background service/i)
    ).not.toBeInTheDocument();
    expect(preview.value).toContain("mcp-for-mcp serve");
    expect(preview.value).not.toContain("mcp-for-mcp setup --dry-run");
  });
});
