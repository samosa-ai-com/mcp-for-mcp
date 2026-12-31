import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "./index";
import type { ApiSchemas } from "@/lib/api";

type SecretListResponseDTO = ApiSchemas["SecretListResponseDTO"];
type SettingsResponseDTO = ApiSchemas["SettingsResponseDTO"];
type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];

function makeSecretsResponse(): SecretListResponseDTO {
  return {
    items: [
      {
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
      },
    ],
    total: 1,
    vault_health: {
      active_backend: "keychain",
      available: true,
      banner_title: "OS Keychain Active",
      detail: "Secrets are stored in the OS keychain.",
      env_file_available: true,
      env_file_detail: "Fallback .env file not required.",
    },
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

function makeAuthStatus(): AuthStatusResponse {
  return {
    auth_mode: "loopback_unlocked",
    authenticated: true,
    lan_mode_enabled: false,
    password_set: false,
    password_updated_at: null,
    session: null,
    setup_completed: true,
  };
}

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
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  );
}

describe("SettingsPage (Screen 9)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders masked secrets table, vault health banner, and clears secret value on submit", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/v1/secrets" && method === "GET") {
        return jsonResponse(makeSecretsResponse());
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

    renderWithQuery(<SettingsPage />);

    expect(await screen.findByText("OS Keychain Active")).toBeInTheDocument();
    expect(screen.getByText("GITHUB_TOKEN")).toBeInTheDocument();
    expect(screen.getByText("••••••••")).toBeInTheDocument();
    expect(screen.getByText("github")).toBeInTheDocument();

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

    renderWithQuery(<SettingsPage />);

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

  it("saves settings payload, shows restart_required badge, and renders export/import buttons", async () => {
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

    renderWithQuery(<SettingsPage />);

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

    expect(
      screen.getByRole("button", { name: /export yaml/i })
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
        return jsonResponse(makeSecretsResponse());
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

    renderWithQuery(<SettingsPage />);

    const deleteBtn = await screen.findByRole("button", {
      name: /delete secret github_token/i,
    });
    fireEvent.click(deleteBtn);

    expect(
      await screen.findByText(/secret github_token is referenced by github/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /delete anyway/i })
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/new password \(min 8/i), {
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
});
