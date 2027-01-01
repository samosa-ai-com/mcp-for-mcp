import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as clipboardLib from "@/lib/clipboard";
import SettingsPage from "./index";
import type { ApiSchemas } from "@/lib/api";
import type {
  SecretListResponseDTO,
  SecretSummaryDTO,
  VaultHealthDTO,
} from "./utils";

type SettingsResponseDTO = ApiSchemas["SettingsResponseDTO"];
type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];

function makeSecret(
  overrides: Partial<SecretSummaryDTO> = {}
): SecretSummaryDTO {
  return {
    name: "GITHUB_TOKEN",
    backend: "keychain",
    masked_indicator: "••••••••",
    description: "GitHub PAT",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    referenced_by: [
      {
        server_id: "srv-1",
        server_slug: "github",
        server_display_name: "GitHub MCP",
        field: "env_refs",
        key: "GITHUB_PERSONAL_ACCESS_TOKEN",
      },
    ],
    ...overrides,
  };
}

function makeVaultHealth(
  overrides: Partial<VaultHealthDTO> = {}
): VaultHealthDTO {
  return {
    active_backend: "keychain",
    available: true,
    banner_title: "OS Keychain Active",
    detail: "Secrets are stored in the OS keychain.",
    env_file_available: true,
    env_file_detail: "Fallback .env file not required.",
    ...overrides,
  };
}

function makeSecretsResponse(
  items: SecretSummaryDTO[] = [makeSecret()],
  vaultHealth: VaultHealthDTO = makeVaultHealth()
): SecretListResponseDTO {
  return {
    items,
    total: items.length,
    vault_health: vaultHealth,
  };
}

function makeSettingsResponse(
  overrides: Partial<SettingsResponseDTO> = {}
): SettingsResponseDTO {
  return {
    bind_host: "127.0.0.1",
    bind_port: 8765,
    lan_mode_enabled: false,
    allowed_hosts: ["127.0.0.1", "localhost"],
    allowed_origins: ["http://localhost:8765"],
    tls_enabled: false,
    tls_cert_path: null,
    tls_key_path: null,
    admin_session_ttl_hours: 24,
    audit_max_rows: 100000,
    audit_retention_days: 90,
    global_max_sessions: 100,
    idle_session_timeout_s: 3600,
    setup_completed: true,
    theme_preference: "system",
    update_check_enabled: false,
    updated_at: "2026-12-16T00:00:00Z",
    network_info: {
      candidate_urls: [],
      data_dir: "/tmp/mfm",
      detected_hostname: "dev-host",
      detected_lan_ips: ["192.168.1.10"],
      detected_mdns_host: "dev-host.local",
      effective_bind_host: "127.0.0.1",
      effective_bind_port: 8765,
      effective_scheme: "http",
      in_container: false,
      password_set: false,
      restart_required: false,
      version: "1.0.0",
    },
    ...overrides,
  };
}

function makeAuthStatus(
  overrides: Partial<AuthStatusResponse> = {}
): AuthStatusResponse {
  return {
    auth_mode: "loopback_unlocked",
    authenticated: true,
    lan_mode_enabled: false,
    password_set: false,
    password_updated_at: null,
    session: null,
    setup_completed: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderSettings(initialPath = "/settings/secrets") {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <LocationDisplay />
        <Routes>
          <Route path="/settings/*" element={<SettingsPage />} />
          <Route path="/setup" element={<div>Setup Page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("SettingsPage (Screen 9)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders masked secrets table, vault health line, and clears secret value on submit", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/v1/secrets" && method === "GET") {
        return jsonResponse(
          makeSecretsResponse(
            [makeSecret()],
            makeVaultHealth({
              detail: "AES-256-GCM File (/home/user/.mcp-for-mcp/secrets.enc)",
              env_file_detail:
                "Fallback .env (/home/user/.mcp-for-mcp/.env) available",
            })
          )
        );
      }
      if (url === "/api/v1/secrets/OPENAI_KEY" && method === "PUT") {
        return jsonResponse({
          reloaded_servers: ["openai"],
          secret: {
            name: "OPENAI_KEY",
            backend: "keychain",
            masked_indicator: "••••••••",
            description: null,
            created_at: "2026-12-16T00:00:00Z",
            updated_at: "2026-12-16T00:00:00Z",
            referenced_by: [],
          },
        });
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus());
      }
      return jsonResponse({}, 404);
    });

    renderSettings();

    expect(
      await screen.findByText("Stored in this computer's keychain")
    ).toBeInTheDocument();
    expect(
      screen.getByText("/home/user/.mcp-for-mcp/secrets.enc")
    ).toBeInTheDocument();
    expect(screen.getByText("GITHUB_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("github")).toBeInTheDocument();
    expect(screen.getByText("GitHub PAT")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Name" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Used by" })).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: "Description" })
    ).toBeInTheDocument();
    expect(screen.queryByText("••••••••")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: /storage|backend/i })
    ).not.toBeInTheDocument();

    const nameInput = screen.getByLabelText("Secret name") as HTMLInputElement;
    const valueInput = screen.getByLabelText("Secret value") as HTMLInputElement;
    expect(valueInput.type).toBe("password");

    fireEvent.change(nameInput, { target: { value: "OPENAI_KEY" } });
    fireEvent.change(valueInput, { target: { value: "sk-super-secret-value" } });
    fireEvent.click(screen.getByRole("button", { name: /save secret/i }));

    await waitFor(() => {
      expect(valueInput.value).toBe("");
    });

    const putCall = fetchMock.mock.calls.find(
      ([u, i]) => u === "/api/v1/secrets/OPENAI_KEY" && i?.method === "PUT"
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
      value: "sk-super-secret-value",
      description: null,
    });
  });

  it("previews bulk-env secret count and submits bulk-env payload", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/v1/secrets" && method === "GET") {
        return jsonResponse(makeSecretsResponse());
      }
      if (url === "/api/v1/secrets/bulk-env" && method === "POST") {
        return jsonResponse({
          created: ["ALPHA_KEY", "BETA_KEY"],
          updated: [],
          skipped: [],
          errors: [],
          reloaded_servers: [],
        });
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus());
      }
      return jsonResponse({}, 404);
    });

    renderSettings();

    const textarea = await screen.findByLabelText("Paste .env lines");
    fireEvent.change(textarea, {
      target: {
        value: "# comment\nALPHA_KEY=val1\nexport BETA_KEY=val2\nbadline",
      },
    });

    expect(screen.getByTestId("bulk-env-preview-count")).toHaveTextContent(
      "2 secrets detected · 1 invalid"
    );

    fireEvent.click(
      screen.getByRole("button", { name: /import \.env secrets/i })
    );

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) => u === "/api/v1/secrets/bulk-env" && i?.method === "POST"
        )
      ).toBe(true);
    });
  });

  it("saves network settings, shows restart_required badge, and renders backup buttons", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse());
      }
      if (url === "/api/v1/settings" && method === "GET") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/settings" && method === "PATCH") {
        const current = makeSettingsResponse({
          bind_host: "0.0.0.0",
          lan_mode_enabled: true,
        });
        current.network_info.restart_required = true;
        return jsonResponse(current);
      }
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus());
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/network");

    const bindHostInput = (await screen.findByLabelText(
      "Bind host"
    )) as HTMLInputElement;
    fireEvent.change(bindHostInput, { target: { value: "0.0.0.0" } });
    fireEvent.click(screen.getByRole("button", { name: /save settings/i }));

    await waitFor(() => {
      expect(screen.getByText(/restart required/i)).toBeInTheDocument();
    });

    const patchCall = fetchMock.mock.calls.find(
      ([u, i]) => u === "/api/v1/settings" && i?.method === "PATCH"
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      bind_host: "0.0.0.0",
      bind_port: 8765,
    });

    fireEvent.click(screen.getByRole("link", { name: "Backup" }));
    expect(
      await screen.findByRole("button", { name: /export yaml/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /export json/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /download sqlite backup/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /validate import \(dry run\)/i })
    ).toBeInTheDocument();
  });

  it("displays rate-limit error on admin password endpoint and in-use error on secret delete", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/v1/secrets" && method === "GET") {
        // Unused when listed; a server starts to use it before the delete.
        return jsonResponse(
          makeSecretsResponse([makeSecret({ referenced_by: [] })])
        );
      }
      if (url === "/api/v1/secrets/GITHUB_TOKEN" && method === "DELETE") {
        return jsonResponse(
          {
            error: {
              code: "SECRET_IN_USE",
              message: "Secret GITHUB_TOKEN is referenced by github",
            },
          },
          409
        );
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus());
      }
      if (url === "/api/v1/auth/password" && method === "POST") {
        return jsonResponse(
          {
            error: {
              code: "RATE_LIMITED",
              message: "Too many attempts",
              details: { retry_after_s: 30 },
            },
          },
          429
        );
      }
      return jsonResponse({}, 404);
    });

    renderSettings();

    const deleteBtn = await screen.findByRole("button", {
      name: /delete secret github_token/i,
    });
    fireEvent.click(deleteBtn);
    fireEvent.click(screen.getByRole("button", { name: "Delete secret" }));

    expect(
      await screen.findByText(/secret github_token is referenced by github/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /delete anyway/i })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Admin password" }));
    fireEvent.change(await screen.findByLabelText(/new password \(min 8/i), {
      target: { value: "correct-horse-battery" },
    });
    fireEvent.change(screen.getByLabelText(/confirm new password/i), {
      target: { value: "correct-horse-battery" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^set password$/i }));

    expect(
      await screen.findByText(/rate limited: too many attempts \(retry in 30s\)/i)
    ).toBeInTheDocument();
  });

  it("redirects /settings to secrets and unknown sections to secrets", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse());
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus());
      }
      return jsonResponse({}, 404);
    });

    const first = renderSettings("/settings");
    expect(
      await screen.findByText("Stored in this computer's keychain")
    ).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/settings/secrets"
    );
    first.unmount();

    renderSettings("/settings/unknown");
    expect(
      await screen.findByText("Stored in this computer's keychain")
    ).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/settings/secrets"
    );
  });

  it("renders section links, section headings, and the setup wizard link", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/network");

    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Network" })
    ).toBeInTheDocument();

    const nav = screen.getByRole("navigation", {
      name: "Settings sections",
    });
    expect(nav).toBeInTheDocument();
    const sections = [
      ["Secrets", "/settings/secrets"],
      ["Network", "/settings/network"],
      ["Admin password", "/settings/password"],
      ["API tokens", "/settings/api-tokens"],
      ["Backup", "/settings/backup"],
    ];
    for (const [label, href] of sections) {
      expect(
        screen.getByRole("link", { name: label })
      ).toHaveAttribute("href", href);
    }
    expect(
      screen.getByRole("link", { name: "Open the setup wizard" })
    ).toHaveAttribute("href", "/setup");
    expect(
      fetchMock.mock.calls.some(([u]) => String(u) === "/api/v1/secrets")
    ).toBe(false);
  });

  it("keeps an unsaved network draft when switching sections", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse());
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/network");

    const bindHostInput = (await screen.findByLabelText(
      "Bind host"
    )) as HTMLInputElement;
    fireEvent.change(bindHostInput, {
      target: { value: "192.168.1.50" },
    });

    fireEvent.click(screen.getByRole("link", { name: "Secrets" }));
    await screen.findByText("Stored in this computer's keychain");

    fireEvent.click(screen.getByRole("link", { name: "Network" }));
    const restored = (await screen.findByLabelText(
      "Bind host"
    )) as HTMLInputElement;
    expect(restored.value).toBe("192.168.1.50");
  });

  it("keeps typed form values when switching away and back", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse());
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/secrets");

    const nameInput = (await screen.findByLabelText(
      "Secret name"
    )) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "DRAFT_SECRET" } });

    fireEvent.click(screen.getByRole("link", { name: "Network" }));
    await screen.findByLabelText("Bind host");
    fireEvent.click(screen.getByRole("link", { name: "Secrets" }));

    const restored = (await screen.findByLabelText(
      "Secret name"
    )) as HTMLInputElement;
    expect(restored.value).toBe("DRAFT_SECRET");
  });

  it("names the storage that is really in use", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse(
        makeSecretsResponse(
          [],
          makeVaultHealth({ active_backend: "encrypted_file" })
        )
      )
    );
    renderSettings();
    expect(
      await screen.findByText("Stored encrypted on this computer")
    ).toBeInTheDocument();
  });

  it("asks before deleting a secret and names the servers that use it", async () => {
    const deleted: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        deleted.push(url);
        if (url === "/api/v1/secrets/GITHUB_TOKEN") {
          return jsonResponse(
            {
              error: {
                code: "SECRET_IN_USE",
                message: "Secret GITHUB_TOKEN is referenced by github",
              },
            },
            409
          );
        }
        return jsonResponse({ name: url.split("/").pop()?.split("?")[0], deleted: true });
      }
      return jsonResponse(
        makeSecretsResponse([
          makeSecret(),
          makeSecret({ name: "OLD", referenced_by: [] }),
        ])
      );
    });
    renderSettings();

    fireEvent.click(
      await screen.findByRole("button", { name: "Delete secret OLD" })
    );
    expect(
      screen.getByRole("dialog", { name: "Delete OLD?" })
    ).toHaveTextContent(
      "No server uses this secret. The value cannot be recovered."
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleted).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Delete secret OLD" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete secret" }));
    await waitFor(() => expect(deleted).toEqual(["/api/v1/secrets/OLD"]));

    const inUse = screen.getByRole("button", {
      name: "Delete secret GITHUB_TOKEN",
    });
    await waitFor(() => expect(inUse).toBeEnabled());
    fireEvent.click(inUse);
    expect(
      screen.getByRole("dialog", { name: "Delete GITHUB_TOKEN?" })
    ).toHaveTextContent(
      "GitHub MCP uses this secret and can stop working without it."
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete secret" }));
    await waitFor(() =>
      expect(deleted[1]).toBe("/api/v1/secrets/GITHUB_TOKEN")
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() =>
      expect(deleted[2]).toBe("/api/v1/secrets/GITHUB_TOKEN?force=true")
    );
  });

  it("lists secrets without a table on phones", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse(makeSecretsResponse())
    );
    renderSettings();
    const list = await screen.findByRole("list", { name: "Secrets" });
    expect(list).toHaveTextContent("GITHUB_TOKEN");
    expect(list).toHaveTextContent("Used bygithub");
    expect(
      screen.getByRole("button", { name: "Delete secret GITHUB_TOKEN" })
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("shows the storage column only when secrets use different storage backends", async () => {
    let items = [
      makeSecret({ name: "A", backend: "keychain" }),
      makeSecret({ name: "B", backend: "keychain" }),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse(items));
      }
      return jsonResponse({}, 404);
    });

    const first = renderSettings();
    expect(await screen.findByText("A")).toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: /storage/i })
    ).not.toBeInTheDocument();
    first.unmount();

    items = [
      makeSecret({ name: "A", backend: "keychain" }),
      makeSecret({ name: "B", backend: "encrypted_file" }),
    ];

    renderSettings();
    expect(await screen.findByText("A")).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: /storage/i })
    ).toBeInTheDocument();
    expect(screen.getByText("encrypted_file")).toBeInTheDocument();
  });

  it("keeps the vault problem state prominent when storage is unavailable", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/secrets") {
        return jsonResponse(
          makeSecretsResponse(
            [],
            makeVaultHealth({
              available: false,
              active_backend: "keychain",
              banner_title: "Vault unavailable",
              detail: "OS Keychain unavailable (no backend)",
              env_file_detail: "Fallback .env file not found.",
            })
          )
        );
      }
      return jsonResponse({}, 404);
    });

    renderSettings();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Vault unavailable");
    expect(alert).toHaveTextContent("OS Keychain unavailable (no backend)");
  });

  it("shows only the forms that apply to the current admin password state", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus({ password_set: true }));
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/password");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Admin password" })
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "Change admin password" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Remove admin password" })
    ).toBeInTheDocument();
    expect(screen.getAllByLabelText("Current password")).toHaveLength(2);
  });

  it("shows LAN-requires-password warning link, restart callout, and LAN candidate URLs in Network settings", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/settings") {
        return jsonResponse(
          makeSettingsResponse({
            lan_mode_enabled: false,
            bind_host: "127.0.0.1",
            bind_port: 8765,
            network_info: {
              ...makeSettingsResponse().network_info,
              password_set: false,
              restart_required: true,
              effective_bind_host: "127.0.0.1",
              effective_bind_port: 9000,
              effective_scheme: "http",
              candidate_urls: [
                { kind: "loopback", label: "Localhost", url: "http://127.0.0.1:8765" },
                { kind: "lan_ip", label: "LAN IPv4", url: "http://192.168.1.99:8765" },
              ],
            },
          })
        );
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/network");
    expect(
      await screen.findByText(/Saved network settings require a gateway restart/i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/mcp-for-mcp setup --refresh-service/i)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Local network" }));
    expect(
      await screen.findByRole("link", { name: "Set an admin password first" })
    ).toHaveAttribute("href", "/settings/password");
    expect(screen.getByText("http://192.168.1.99:8765")).toBeInTheDocument();
  });

  it("blocks removing admin password when effective_bind_host is non-loopback", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/status") {
        return jsonResponse(
          makeAuthStatus({ password_set: true, lan_mode_enabled: false })
        );
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(
          makeSettingsResponse({
            lan_mode_enabled: false,
            network_info: {
              ...makeSettingsResponse().network_info,
              effective_bind_host: "0.0.0.0",
              password_set: true,
            },
          })
        );
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/password");
    expect(
      await screen.findByText(/blocked while the gateway is bound to non-loopback host 0.0.0.0/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Remove password" })
    ).toBeDisabled();
  });

  it("clears sensitive password and secret values when switching settings tabs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/status") {
        return jsonResponse(makeAuthStatus({ password_set: false }));
      }
      if (url === "/api/v1/secrets") {
        return jsonResponse({ items: [], vault_health: makeVaultHealth() });
      }
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/password");
    const pwInput = (await screen.findByLabelText(
      "New password (min 8 characters)"
    )) as HTMLInputElement;
    fireEvent.change(pwInput, { target: { value: "super-secret-pw" } });
    expect(pwInput.value).toBe("super-secret-pw");

    fireEvent.click(screen.getByRole("link", { name: "Secrets" }));
    const secInput = (await screen.findByLabelText(
      /Secret value/i
    )) as HTMLInputElement;
    fireEvent.change(secInput, { target: { value: "sk-live-secret" } });
    expect(secInput.value).toBe("sk-live-secret");

    fireEvent.click(screen.getByRole("link", { name: "Admin password" }));
    const pwReopened = (await screen.findByLabelText(
      "New password (min 8 characters)"
    )) as HTMLInputElement;
    expect(pwReopened.value).toBe("");

    fireEvent.click(screen.getByRole("link", { name: "Secrets" }));
    const secReopened = (await screen.findByLabelText(
      /Secret value/i
    )) as HTMLInputElement;
    expect(secReopened.value).toBe("");
  });

  it("fails closed and disables Remove password when /api/v1/settings cannot be loaded", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/auth/status") {
        return jsonResponse(
          makeAuthStatus({ password_set: true, lan_mode_enabled: false })
        );
      }
      if (url === "/api/v1/settings") {
        return jsonResponse({ error: { code: "SERVER_ERROR", message: "down" } }, 500);
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/password");
    expect(
      await screen.findByText(/Unable to verify active bind host/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Remove password" })
    ).toBeDisabled();
  });

  it("shows Tailscale/interface labels and supports Copy and Use as bind host in Network settings", async () => {
    const copySpy = vi
      .spyOn(clipboardLib, "copyToClipboard")
      .mockResolvedValue({ ok: true, method: "clipboard" });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/settings") {
        return jsonResponse(
          makeSettingsResponse({
            lan_mode_enabled: true,
            bind_host: "0.0.0.0",
            bind_port: 8765,
            network_info: {
              ...makeSettingsResponse().network_info,
              password_set: true,
              candidate_urls: [
                { kind: "loopback", label: "Localhost (127.0.0.1)", url: "http://127.0.0.1:8765" },
                { kind: "lan_ip", label: "LAN (eno1)", url: "http://192.168.1.99:8765" },
                { kind: "lan_ip", label: "Tailscale (tailscale0)", url: "http://[fd7a:115c:a1e0::12]:8765" },
              ],
            },
          })
        );
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/network");
    expect(await screen.findByText("Tailscale (tailscale0)")).toBeInTheDocument();
    expect(screen.getByText("LAN (eno1)")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy Tailscale (tailscale0) URL" })
    );
    expect(copySpy).toHaveBeenCalledWith("http://[fd7a:115c:a1e0::12]:8765", {
      label: "Tailscale (tailscale0)",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Use Tailscale (tailscale0) as bind host" })
    );
    const bindHostInput = screen.getByLabelText("Bind host") as HTMLInputElement;
    expect(bindHostInput.value).toBe("fd7a:115c:a1e0::12");

    // Custom bind host remains editable
    fireEvent.change(bindHostInput, { target: { value: "0.0.0.0" } });
    expect(bindHostInput.value).toBe("0.0.0.0");
  });

  it("displays per-key error details from bulk .env import response", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/secrets" && (init?.method ?? "GET") === "GET") {
        return jsonResponse(makeSecretsResponse());
      }
      if (url === "/api/v1/secrets/bulk-env" && init?.method === "POST") {
        return jsonResponse({
          created: ["GOOD_KEY"],
          updated: [],
          skipped: [],
          errors: [{ key: "BAD_KEY", message: "Key name is reserved" }],
          reloaded_servers: [],
        });
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/secrets");
    fireEvent.change(await screen.findByLabelText("Paste .env lines"), {
      target: { value: "GOOD_KEY=1\nBAD_KEY=2" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /import \.env secrets/i })
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("BAD_KEY");
    expect(alert).toHaveTextContent("Key name is reserved");
  });

  it("requires confirmation before applying a destructive replace backup import", async () => {
    const importCalls: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/backup/import" && init?.method === "POST") {
        importCalls.push(JSON.parse(String(init.body)));
        return jsonResponse({
          dry_run: false,
          mode: "replace",
          servers_added: 1,
          servers_updated: 0,
          machines_added: 0,
          machines_updated: 0,
          agents_added: 0,
          agents_updated: 0,
          rules_applied: 0,
          missing_secrets: [],
        });
      }
      return jsonResponse({}, 404);
    });

    renderSettings("/settings/backup");
    const fileInput = await screen.findByLabelText(/Config file/i);
    const file = new File(["servers: []\n"], "backup.yaml", {
      type: "application/x-yaml",
    });
    Object.defineProperty(file, "text", {
      value: async () => "servers: []\n",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    await screen.findByText("Loaded: backup.yaml");

    fireEvent.change(screen.getByLabelText("Mode"), {
      target: { value: "replace" },
    });
    fireEvent.click(screen.getByLabelText(/Dry-run/i));
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Replace current configuration?",
    });
    expect(importCalls).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(importCalls).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));
    expect(
      screen.getByRole("dialog", { name: "Replace current configuration?" })
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Replace configuration" })
    );
    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]).toMatchObject({ mode: "replace", dry_run: false });
    expect(dialog).not.toBeInTheDocument();
  });

  it("shows unsaved indicator, supports Discard, and guards leaving Settings in a data router", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/settings") {
        return jsonResponse(makeSettingsResponse());
      }
      if (url === "/api/v1/secrets") {
        return jsonResponse(makeSecretsResponse());
      }
      return jsonResponse({}, 404);
    });

    function LeaveButton() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/servers")}>
          Go servers
        </button>
      );
    }

    const router = createMemoryRouter(
      [
        {
          path: "/settings/*",
          element: (
            <>
              <LeaveButton />
              <SettingsPage />
            </>
          ),
        },
        { path: "/servers", element: <div>Servers Page</div> },
      ],
      { initialEntries: ["/settings/network"] }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    );

    const bindHostInput = (await screen.findByLabelText(
      "Bind host"
    )) as HTMLInputElement;
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    fireEvent.change(bindHostInput, { target: { value: "192.168.1.50" } });
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Discard changes" })
    ).toBeInTheDocument();

    // Discard restores saved value and clears dirty state
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(bindHostInput.value).toBe("127.0.0.1");
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();

    // Re-dirty, switch to Secrets (still inside /settings -> allowed), then leave /settings -> blocked
    fireEvent.change(bindHostInput, { target: { value: "192.168.1.99" } });
    fireEvent.click(screen.getByRole("link", { name: "Secrets" }));
    await screen.findByText("Stored in this computer's keychain");

    fireEvent.click(screen.getByRole("button", { name: "Go servers" }));
    expect(
      await screen.findByRole("dialog", { name: "Discard unsaved settings?" })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Servers Page")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Go servers" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Leave without saving" })
    );
    expect(await screen.findByText("Servers Page")).toBeInTheDocument();
  });
});
