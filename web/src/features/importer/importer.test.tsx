import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import ImporterPage from "./index";
import { extractSecretValueFromContent } from "./utils";

const RAW_GITHUB_SECRET = "ghp_super_secret_raw_token_99999";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderImporter(client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ImporterPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("ImporterPage (Screen 4)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses pasted config, shows masked secret callout without raw secret in DOM, and sends collision rename/skip + create_secrets on commit", async () => {
    const pastedJson = JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: {
            GITHUB_PERSONAL_ACCESS_TOKEN: RAW_GITHUB_SECRET,
          },
        },
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
        "extra-http": {
          url: "https://mcp.example.com/mcp",
        },
      },
    });

    const parseResponse = {
      detected_format: "mcp_servers_json",
      warnings: [],
      candidates: [
        {
          source_key: "github",
          slug: "github",
          suggested_rename_slug: null,
          display_name: "GitHub",
          collision_status: "new",
          default_action: "create",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          cwd: null,
          env_refs: {
            GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}",
          },
          url: null,
          headers_refs: {},
          session_mode: "shared_pool",
          startup_mode: "eager",
          detected_secrets: [
            {
              secret_name: "GITHUB_TOKEN",
              field: "env_refs",
              key: "GITHUB_PERSONAL_ACCESS_TOKEN",
              masked_preview: "ghp_••••9999",
              already_in_vault: false,
              reason: "Looks like a GitHub personal access token",
            },
          ],
        },
        {
          source_key: "filesystem",
          slug: "filesystem",
          suggested_rename_slug: "filesystem-2",
          display_name: "Filesystem",
          collision_status: "collision",
          default_action: "skip",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          cwd: null,
          env_refs: {},
          url: null,
          headers_refs: {},
          session_mode: "shared_pool",
          startup_mode: "eager",
          detected_secrets: [],
        },
        {
          source_key: "extra-http",
          slug: "extra-http",
          suggested_rename_slug: null,
          display_name: "Extra HTTP",
          collision_status: "new",
          default_action: "create",
          transport: "streamable_http",
          command: null,
          args: [],
          cwd: null,
          env_refs: {},
          url: "https://mcp.example.com/mcp",
          headers_refs: {},
          session_mode: "shared_pool",
          startup_mode: "eager",
          detected_secrets: [],
        },
      ],
    };

    const commitResponse = {
      secrets_created: ["GITHUB_TOKEN"],
      imported_count: 2,
      skipped_count: 1,
      failed_count: 0,
      results: [
        { slug: "github", action: "create", status: "imported" },
        { slug: "filesystem-custom", action: "rename", status: "imported" },
        { slug: "extra-http", action: "skip", status: "skipped" },
      ],
    };

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/importers/parse") {
        return jsonResponse(parseResponse);
      }
      if (url === "/api/v1/importers/commit") {
        return jsonResponse(commitResponse);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient();
    client.setQueryData(["servers"], { items: [], total: 0 });
    renderImporter(client);

    const textarea = screen.getByLabelText("Config content");
    fireEvent.change(textarea, { target: { value: pastedJson } });

    expect(screen.getByTestId("format-auto-detect-hint")).toHaveTextContent(
      /MCP Servers JSON/i
    );

    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));

    await waitFor(() => {
      expect(screen.getByTestId("importer-row-github")).toBeInTheDocument();
    });

    // Secret callout shows masked preview and proposed name, NEVER raw secret
    const secretCallout = screen.getByTestId("secrets-callout-github");
    expect(within(secretCallout).getByText("ghp_••••9999")).toBeInTheDocument();
    expect(
      within(secretCallout).getByLabelText(
        "Secret name for GITHUB_PERSONAL_ACCESS_TOKEN"
      )
    ).toHaveValue("GITHUB_TOKEN");
    expect(document.body.textContent).not.toContain(RAW_GITHUB_SECRET);

    // Collision row: switch from Skip to Rename Slug and customize slug
    const fsGroup = screen.getByRole("radiogroup", {
      name: "Import action for filesystem",
    });
    fireEvent.click(within(fsGroup).getByRole("radio", { name: "Rename slug" }));
    const renameInput = screen.getByLabelText("Rename slug for filesystem");
    expect(renameInput).toHaveValue("filesystem-2");
    fireEvent.change(renameInput, { target: { value: "filesystem-custom" } });

    // Skip the extra-http row
    const extraGroup = screen.getByRole("radiogroup", {
      name: "Import action for extra-http",
    });
    fireEvent.click(within(extraGroup).getByRole("radio", { name: "Skip" }));

    // Commit with Test All & Import
    fireEvent.click(
      screen.getByRole("button", { name: /Test all and import \(2\)/i })
    );

    await waitFor(() => {
      expect(screen.getByTestId("importer-commit-summary")).toBeInTheDocument();
    });
    // The cached server list must not survive an import.
    expect(client.getQueryState(["servers"])?.isInvalidated).toBe(true);

    const commitCall = fetchMock.mock.calls.find(
      ([url]) => url === "/api/v1/importers/commit"
    );
    expect(commitCall).toBeDefined();
    const sentBody = JSON.parse(
      (commitCall?.[1] as RequestInit).body as string
    ) as {
      test_before_import: boolean;
      create_secrets: Array<{ name: string; value: string }>;
      items: Array<{ slug: string; action: string }>;
    };

    expect(sentBody.test_before_import).toBe(true);
    expect(sentBody.create_secrets).toEqual([
      { name: "GITHUB_TOKEN", value: RAW_GITHUB_SECRET },
    ]);
    expect(sentBody.items).toEqual([
      expect.objectContaining({ slug: "github", action: "create" }),
      expect.objectContaining({ slug: "filesystem-custom", action: "rename" }),
      expect.objectContaining({ slug: "extra-http", action: "skip" }),
    ]);

    // Summary links to /servers
    const serversLink = screen.getByRole("link", {
      name: /Go to servers/i,
    });
    expect(serversLink).toHaveAttribute("href", "/servers");
  });

  it("shows per-row spinners during Test All & Import and surfaces partial failures", async () => {
    let resolveCommit!: (res: Response) => void;
    const commitPromise = new Promise<Response>((resolve) => {
      resolveCommit = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/importers/parse") {
        return jsonResponse({
          detected_format: "codex_toml",
          warnings: [],
          candidates: [
            {
              source_key: "good",
              slug: "good-srv",
              display_name: "Good Server",
              collision_status: "new",
              default_action: "create",
              transport: "stdio",
              command: "node",
              args: ["server.js"],
              env_refs: {},
              headers_refs: {},
              session_mode: "shared_pool",
              startup_mode: "eager",
              detected_secrets: [],
            },
            {
              source_key: "bad",
              slug: "bad-srv",
              display_name: "Bad Server",
              collision_status: "new",
              default_action: "create",
              transport: "sse",
              url: "http://127.0.0.1:9999/sse",
              env_refs: {},
              headers_refs: {},
              session_mode: "shared_pool",
              startup_mode: "eager",
              detected_secrets: [],
            },
          ],
        });
      }
      if (url === "/api/v1/importers/commit") {
        return commitPromise;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderImporter();

    fireEvent.change(screen.getByLabelText("Config content"), {
      target: { value: '[mcp_servers.good]\ncommand = "node"' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));

    await waitFor(() => {
      expect(screen.getByTestId("importer-row-good")).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Test all and import \(2\)/i })
    );

    // Per-row spinners visible while commit is pending
    expect(screen.getByTestId("row-spinner-good")).toBeInTheDocument();
    expect(screen.getByTestId("row-spinner-bad")).toBeInTheDocument();

    // Resolve with partial failure
    resolveCommit(
      jsonResponse({
        secrets_created: [],
        imported_count: 1,
        skipped_count: 0,
        failed_count: 1,
        results: [
          {
            slug: "good-srv",
            action: "create",
            status: "imported",
            test_result: {
              ok: true,
              total_duration_ms: 42,
              transport_tested: "stdio",
              stages: [
                {
                  stage: "resolve",
                  status: "passed",
                  duration_ms: 2,
                  summary: "ok",
                },
                {
                  stage: "connect",
                  status: "passed",
                  duration_ms: 40,
                  summary: "ok",
                },
              ],
            },
          },
          {
            slug: "bad-srv",
            action: "create",
            status: "failed",
            error: "Connection refused on 127.0.0.1:9999",
            test_result: {
              ok: false,
              total_duration_ms: 15,
              transport_tested: "sse",
              stages: [
                {
                  stage: "connect",
                  status: "failed",
                  duration_ms: 15,
                  summary: "refused",
                  error: "Connection refused",
                },
              ],
            },
          },
        ],
      })
    );

    await waitFor(() => {
      expect(screen.getByTestId("importer-commit-summary")).toBeInTheDocument();
    });

    expect(
      screen.getByText("Import completed with some failures")
    ).toBeInTheDocument();
    expect(
      screen.getByText("Connection refused on 127.0.0.1:9999")
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("importer-row-good")).getByText("Imported")
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("importer-row-bad")).getByText("Failed")
    ).toBeInTheDocument();
  });

  it("supports Local Scan and inline parse error envelopes", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/importers/local-scan") {
        return jsonResponse({
          sources: [
            {
              source_id: "claude_desktop",
              client_type: "claude_desktop",
              display_name: "Claude Desktop",
              path: "/home/user/.config/Claude/claude_desktop_config.json",
              exists: true,
              readable: true,
              server_count: 1,
              error: null,
            },
          ],
        });
      }
      if (url === "/api/v1/importers/parse") {
        return jsonResponse(
          {
            error: {
              code: "IMPORT_PARSE_ERROR",
              message: "Invalid JSON syntax at line 1",
              details: {},
            },
          },
          400
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderImporter();

    fireEvent.click(screen.getByRole("button", { name: "Scan local configs" }));
    await waitFor(() => {
      expect(screen.getByText("Claude Desktop")).toBeInTheDocument();
    });

    // Trigger inline parse error
    fireEvent.change(screen.getByLabelText("Config content"), {
      target: { value: "{bad json" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /IMPORT_PARSE_ERROR: Invalid JSON syntax at line 1/
      );
    });
  });

  it("supports collision badges, custom vault secret name editing, and Import Without Testing", async () => {
    const rawKey = "sk-dummy-test-key-abcdef123456";
    const pastedJson = JSON.stringify({
      mcpServers: {
        existing: {
          command: "npx",
          args: ["-y", "existing-mcp"],
          env: { API_KEY: rawKey },
        },
      },
    });

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/importers/parse") {
        return jsonResponse({
          detected_format: "mcp_servers_json",
          warnings: ["Deprecated field ignored"],
          candidates: [
            {
              source_key: "existing",
              slug: "existing",
              suggested_rename_slug: "existing-2",
              display_name: "Existing Server",
              collision_status: "collision",
              default_action: "skip",
              transport: "stdio",
              command: "npx",
              args: ["-y", "existing-mcp"],
              cwd: null,
              env_refs: { API_KEY: "${secret:EXISTING_API_KEY}" },
              url: null,
              headers_refs: {},
              session_mode: "shared_pool",
              startup_mode: "eager",
              detected_secrets: [
                {
                  secret_name: "EXISTING_API_KEY",
                  field: "env_refs",
                  key: "API_KEY",
                  masked_preview: "sk-d••••3456",
                  already_in_vault: false,
                  reason: "Looks like an API key",
                },
              ],
            },
          ],
        });
      }
      if (url === "/api/v1/importers/commit") {
        return jsonResponse({
          secrets_created: ["CUSTOM_API_KEY"],
          imported_count: 1,
          skipped_count: 0,
          failed_count: 0,
          results: [{ slug: "existing-2", action: "rename", status: "imported" }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderImporter();

    fireEvent.change(screen.getByLabelText("Config content"), {
      target: { value: pastedJson },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));

    const row = await screen.findByTestId("importer-row-existing");
    expect(within(row).getByText("Collision")).toBeInTheDocument();
    expect(screen.getByText("Parser warnings")).toBeInTheDocument();
    expect(screen.getByText("Deprecated field ignored")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(rawKey);

    // Rename secret name before importing
    const secretNameInput = within(row).getByLabelText(
      "Secret name for API_KEY"
    );
    fireEvent.change(secretNameInput, { target: { value: "CUSTOM_API_KEY" } });

    // Switch collision from Skip to Rename Slug
    const actionGroup = within(row).getByRole("radiogroup", {
      name: "Import action for existing",
    });
    fireEvent.click(within(actionGroup).getByRole("radio", { name: "Rename slug" }));

    fireEvent.click(
      screen.getByRole("button", { name: /Import without testing/i })
    );

    await waitFor(() => {
      expect(screen.getByTestId("importer-commit-summary")).toBeInTheDocument();
    });

    const commitCall = fetchMock.mock.calls.find(
      ([url]) => url === "/api/v1/importers/commit"
    );
    const sentBody = JSON.parse(
      (commitCall?.[1] as RequestInit).body as string
    ) as {
      test_before_import: boolean;
      create_secrets: Array<{ name: string; value: string }>;
      items: Array<{ slug: string; action: string; env_refs: Record<string, string> }>;
    };
    expect(sentBody.test_before_import).toBe(false);
    expect(sentBody.create_secrets).toEqual([
      { name: "CUSTOM_API_KEY", value: rawKey },
    ]);
    expect(sentBody.items[0].env_refs.API_KEY).toBe("${secret:CUSTOM_API_KEY}");

    // Post-commit buttons are disabled to prevent duplicate re-import
    expect(
      screen.getByRole("button", { name: /Import without testing/i })
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Test all and import/i })
    ).toBeDisabled();

    // CommitSummary Go to servers link must not nest a <button> inside <a>
    const goLink = screen.getByRole("link", { name: /Go to servers/i });
    expect(goLink.querySelector("button")).toBeNull();

    // Start new import resets review state cleanly
    fireEvent.click(
      within(screen.getByTestId("importer-commit-summary")).getByRole("button", {
        name: /Start new import/i,
      })
    );
    expect(screen.queryByTestId("importer-commit-summary")).not.toBeInTheDocument();
    expect(screen.queryByTestId("importer-row-existing")).not.toBeInTheDocument();
  });

  it("strips leading Bearer case-insensitively when candidate ref uses Bearer prefix", () => {
    const jsonCfg = JSON.stringify({
      mcpServers: {
        api: {
          url: "https://example.com/mcp",
          headers: {
            Authorization: "Bearer tok_json_123",
            Other: "Bearer kept_456",
          },
        },
      },
    });
    expect(
      extractSecretValueFromContent(
        jsonCfg,
        "mcp_servers_json",
        "api",
        "headers_refs",
        "Authorization",
        "Bearer ${secret:API_TOKEN}"
      )
    ).toBe("tok_json_123");
    expect(
      extractSecretValueFromContent(
        jsonCfg,
        "mcp_servers_json",
        "api",
        "headers_refs",
        "Authorization",
        "bearer ${secret:API_TOKEN}"
      )
    ).toBe("tok_json_123");
    expect(
      extractSecretValueFromContent(
        jsonCfg,
        "mcp_servers_json",
        "api",
        "headers_refs",
        "Other",
        "${secret:OTHER_HEADER}"
      )
    ).toBe("Bearer kept_456");

    const tomlCfg = `[mcp_servers.api.headers]\nAuthorization = "bEaReR tok_toml_789"`;
    expect(
      extractSecretValueFromContent(
        tomlCfg,
        "codex_toml",
        "api",
        "headers_refs",
        "Authorization",
        "Bearer ${secret:API_TOKEN}"
      )
    ).toBe("tok_toml_789");
  });

  it("clears stale review table on failed re-parse and blocks missing secret extraction, empty rename slug, and skipped secret toggles", async () => {
    let parseCallCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/importers/parse") {
        parseCallCount += 1;
        if (parseCallCount === 1) {
          return jsonResponse({
            detected_format: "mcp_servers_json",
            warnings: [],
            candidates: [
              {
                source_key: "broken",
                slug: "broken",
                suggested_rename_slug: "broken-2",
                display_name: "Broken Server",
                collision_status: "collision",
                default_action: "create",
                transport: "streamable_http",
                url: "https://example.com/mcp",
                env_refs: {},
                headers_refs: {
                  Authorization: "Bearer ${secret:MISSING_KEY}",
                },
                session_mode: "shared_pool",
                startup_mode: "eager",
                detected_secrets: [
                  {
                    secret_name: "MISSING_KEY",
                    field: "headers_refs",
                    key: "Authorization",
                    masked_preview: "••••",
                    already_in_vault: false,
                    reason: "Detected token",
                  },
                ],
              },
            ],
          });
        }
        return jsonResponse(
          { error: { code: "BAD", message: "Second parse failed" } },
          400
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderImporter();

    // Parse config whose raw content does NOT contain the Authorization key -> extraction returns null
    fireEvent.change(screen.getByLabelText("Config content"), {
      target: { value: JSON.stringify({ mcpServers: { broken: {} } }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));

    const row = await screen.findByTestId("importer-row-broken");
    fireEvent.click(
      screen.getByRole("button", { name: /Import without testing/i })
    );
    expect(
      await within(row).findByText(/Could not extract secret value/i)
    ).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([u]) => u === "/api/v1/importers/commit")
    ).toBe(false);

    // Empty rename slug disables commit and displays error
    fireEvent.click(
      within(
        within(row).getByRole("radiogroup", { name: "Import action for broken" })
      ).getByRole("radio", { name: "Rename slug" })
    );
    const renameInput = within(row).getByLabelText("Rename slug for broken");
    fireEvent.change(renameInput, { target: { value: "   " } });
    expect(
      within(row).getByText("Slug is required when renaming.")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Import without testing/i })
    ).toBeDisabled();

    // Skip row disables Save in Secrets checkbox and secret name input
    fireEvent.click(
      within(
        within(row).getByRole("radiogroup", { name: "Import action for broken" })
      ).getByRole("radio", { name: "Skip" })
    );
    expect(
      within(row).getByRole("checkbox", { name: /Save in Secrets/i })
    ).toBeDisabled();
    expect(
      within(row).getByLabelText("Secret name for Authorization")
    ).toBeDisabled();

    // Failed re-parse clears stale review table
    fireEvent.change(screen.getByLabelText("Config content"), {
      target: { value: "{invalid" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse config" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /BAD: Second parse failed/
      );
    });
    expect(screen.queryByTestId("importer-row-broken")).not.toBeInTheDocument();
  });
});
