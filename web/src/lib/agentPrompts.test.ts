import { describe, expect, it } from "vitest";
import {
  ADMIN_PAT_PLACEHOLDER,
  MFM_REPO_URL,
  SUPPORTED_CLIENTS,
  buildAddServerPrompt,
  buildBootstrapPrompt,
  buildClientConnectPrompt,
  buildPermissionsPrompt,
  buildToolPrompt,
} from "./agentPrompts";

describe("agentPrompts", () => {
  describe("buildBootstrapPrompt", () => {
    it("renders install-local mode with repo URL, serve step, onboard command, and placeholder fallback", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://127.0.0.1:8765/",
        mode: "install-local",
      });

      expect(prompt).toContain("Gateway URL: `http://127.0.0.1:8765`");
      expect(prompt).not.toContain("http://127.0.0.1:8765//");
      expect(prompt).toContain(MFM_REPO_URL);
      expect(prompt).toContain("install.sh");
      expect(prompt).toContain("install.ps1");
      expect(prompt).toContain("mcp-for-mcp serve");
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'http://127.0.0.1:8765' --grant-all"
      );
      expect(prompt).toContain('export MFM_ADMIN_PAT="<ADMIN_PAT>"');
      expect(prompt).not.toContain("--admin-pat");
      expect(prompt).not.toContain("--token");
      expect(prompt).toContain("clone/build from source");
      expect(prompt).toContain("require network access and build dependencies unless already present");
      expect(prompt).not.toMatch(/\boffline\b/i);
      expect(prompt).toContain(ADMIN_PAT_PLACEHOLDER);
      expect(prompt).toContain("mcp-for-mcp doctor");
      expect(prompt).toContain("local CLI, env, database, vault, and port state only");
      expect(prompt).toContain("deny-by-default");
      expect(prompt).toContain("write-only");
      expect(prompt).toContain("never overwrite");
      expect(prompt).toContain("Never print, log, echo, commit");
      for (const client of SUPPORTED_CLIENTS) {
        expect(prompt).toContain(client);
      }
    });

    it("renders connect-existing mode with provided admin PAT via env var, connect-only MFM_TOKEN without --grant-all, and client filter", () => {
      const pat = "mfm_adm_12345678_secretbodyvalue";
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "https://mcp.lan.local:8765",
        adminPat: pat,
        mode: "connect-existing",
        clientIds: ["cursor", "claude-code"],
        serverName: "work-mcp",
      });

      expect(prompt).toContain("https://mcp.lan.local:8765");
      expect(prompt).toContain(`export MFM_ADMIN_PAT="${pat}"`);
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'https://mcp.lan.local:8765' --grant-all --client 'cursor' --client 'claude-code'"
      );
      expect(prompt).toContain('export MFM_TOKEN="<CLIENT_TOKEN>"');
      expect(prompt).toContain(
        "export MFM_TOKEN=\"<CLIENT_TOKEN>\"\n     mcp-for-mcp onboard --url 'https://mcp.lan.local:8765' --client 'cursor' --client 'claude-code'"
      );
      expect(prompt).not.toContain("--admin-pat");
      expect(prompt).not.toContain("--token");
      expect(prompt).toContain("do NOT pass `--grant-all`");
      expect(prompt).toContain("work-mcp");
      expect(prompt).toContain("do NOT start a new local gateway");
      expect(prompt).toContain("--dry-run");
      expect(prompt).toContain("--list-clients");
      expect(prompt).toContain("onboarding report shows all target clients configured and verified");
      expect(prompt).toContain("https://mcp.lan.local:8765/healthz");
      expect(prompt).toContain("never a remote gateway");
      expect(prompt).toContain("`0` tools in `tools/list` is valid");
      expect(prompt).toContain("clone/build from source");
      expect(prompt).not.toMatch(/\boffline\b/i);
      expect(prompt).toContain("write-only");
    });

    it("renders both mode with branching for reachable vs unreachable gateway", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://192.168.1.24:8765",
        mode: "both",
      });

      expect(prompt).toContain("Branch A — Gateway is reachable");
      expect(prompt).toContain("Branch B — Gateway is not reachable");
      expect(prompt).toContain("http://192.168.1.24:8765/healthz");
      expect(prompt).toContain('export MFM_ADMIN_PAT="<ADMIN_PAT>"');
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'http://192.168.1.24:8765' --grant-all"
      );
      expect(prompt).toContain('export MFM_TOKEN="<CLIENT_TOKEN>"');
      expect(prompt).toContain(
        "export MFM_TOKEN=\"<CLIENT_TOKEN>\"\n       mcp-for-mcp onboard --url 'http://192.168.1.24:8765'\n"
      );
      expect(prompt).not.toContain("--admin-pat");
      expect(prompt).not.toContain("--token");
      expect(prompt).toContain("mcp-for-mcp doctor");
      expect(prompt).toContain("never a remote gateway");
      expect(prompt).toContain("`0` tools in `tools/list` is valid");
      expect(prompt).toContain("tools/list");
      expect(prompt).toContain("clone/build from source");
      expect(prompt).not.toMatch(/\boffline\b/i);
      expect(prompt).toContain(ADMIN_PAT_PLACEHOLDER);
    });
  });

  describe("buildAddServerPrompt", () => {
    it("builds stdio POST payload preserving secret refs and redacting raw secret values", () => {
      const prompt = buildAddServerPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        server: {
          slug: "github",
          display_name: "GitHub MCP",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          cwd: "/srv/gh",
          env_refs: {
            GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:github_pat}",
            RAW_LEAKED_TOKEN: "ghp_superSecretValue12345",
            LOG_LEVEL: "info",
          },
          session_mode: "shared_pool",
          startup_mode: "eager",
          restart_policy: "on_failure",
          max_sessions: 4,
          ping_interval_s: 30,
          request_timeout_s: 60,
          tags: ["git", "dev"],
        },
      });

      expect(prompt).toContain("POST /api/v1/servers");
      expect(prompt).toContain('"slug": "github"');
      expect(prompt).toContain('"command": "npx"');
      expect(prompt).toContain("${secret:github_pat}");
      expect(prompt).toContain('"LOG_LEVEL": "info"');
      expect(prompt).not.toContain("ghp_superSecretValue12345");
      expect(prompt).toContain("${secret:RAW_LEAKED_TOKEN}");
      expect(prompt).toContain("PUT http://127.0.0.1:8765/api/v1/secrets/{SECRET_NAME}");
      expect(prompt).toContain("GET http://127.0.0.1:8765/api/v1/secrets");
      expect(prompt).toContain("/api/v1/servers/{SERVER_ID}/sync");
      expect(prompt).toContain("/readyz");
      expect(prompt).toContain(`Authorization: Bearer ${ADMIN_PAT_PLACEHOLDER}`);
    });

    it("builds PATCH payload for existing remote HTTP server without stdio fields", () => {
      const prompt = buildAddServerPrompt({
        gatewayUrl: "https://gw.example.com",
        adminPat: "mfm_adm_abcd1234_token",
        server: {
          id: "srv-42",
          slug: "linear",
          display_name: "Linear",
          transport: "streamable_http",
          url: "https://mcp.linear.app/mcp",
          headers_refs: {
            Authorization: "Bearer sk-raw-should-not-appear",
            "X-Org-Key": "${secret:linear_org}",
          },
          accept_encoding_identity: true,
        },
      });

      expect(prompt).toContain("PATCH /api/v1/servers/srv-42");
      expect(prompt).toContain('"url": "https://mcp.linear.app/mcp"');
      expect(prompt).toContain('"accept_encoding_identity": true');
      expect(prompt).toContain("${secret:linear_org}");
      expect(prompt).not.toContain("sk-raw-should-not-appear");
      expect(prompt).toContain("Bearer ${secret:Authorization}");
      expect(prompt).not.toContain('"command":');
      expect(prompt).toContain("Authorization: Bearer mfm_adm_abcd1234_token");
      expect(prompt).toContain("/api/v1/servers/srv-42/sync");
    });
  });

  describe("buildPermissionsPrompt", () => {
    it("includes exact PUT /api/v1/rules/agent/{id} payload and machine ceiling notes", () => {
      const prompt = buildPermissionsPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        scopeType: "agent",
        machine: { id: "m-1", slug: "laptop", display_name: "Laptop" },
        agent: {
          id: "a-1",
          slug: "cursor",
          display_name: "Cursor",
          client_type: "cursor",
        },
        server: { id: "s-1", slug: "github", display_name: "GitHub" },
        rules: [
          {
            server_id: "s-1",
            capability_type: "tool",
            target_pattern: "list_issues",
            effect: "allow",
          },
        ],
      });

      expect(prompt).toContain(
        "GET http://127.0.0.1:8765/api/v1/rules/matrix?scope_type=agent&scope_id=a-1"
      );
      expect(prompt).toContain("PUT /api/v1/rules/agent/a-1");
      expect(prompt).toContain('"server_id": "s-1"');
      expect(prompt).toContain('"target_pattern": "list_issues"');
      expect(prompt).toContain("expected_policy_version");
      expect(prompt).toContain("machine_ceiling_blocked");
      expect(prompt).toContain("POST http://127.0.0.1:8765/api/v1/rules/preview");
      expect(prompt).toContain("write-only");
    });

    it("falls back to machine scope placeholders when ids omitted", () => {
      const prompt = buildPermissionsPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        scopeType: "machine",
      });

      expect(prompt).toContain("PUT /api/v1/rules/machine/<MACHINE_ID>");
      expect(prompt).toContain("<ADMIN_PAT>");
    });
  });

  describe("buildToolPrompt", () => {
    it("includes tool names, server context, agent preview, and invoke endpoint", () => {
      const prompt = buildToolPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        adminPat: "mfm_adm_test1234_xyz",
        toolName: "github__create_issue",
        originalName: "create_issue",
        serverSlug: "github",
        serverId: "srv-gh",
        description: "Create an issue",
        agent: {
          id: "agent-9",
          slug: "codex",
          display_name: "Codex",
          machine_display_name: "Workstation",
        },
      });

      expect(prompt).toContain("github__create_issue");
      expect(prompt).toContain("create_issue");
      expect(prompt).toContain("srv-gh");
      expect(prompt).toContain("Workstation → Codex");
      expect(prompt).toContain("preview_agent_id=agent-9");
      expect(prompt).toContain("PUT http://127.0.0.1:8765/api/v1/rules/agent/agent-9");
      expect(prompt).toContain("POST http://127.0.0.1:8765/api/v1/tools/invoke");
      expect(prompt).toContain('"simulate_agent_id": "agent-9"');
      expect(prompt).toContain("Confirm with the user before invoking");
      expect(prompt).toContain("Authorization: Bearer mfm_adm_test1234_xyz");
      expect(prompt).toContain("write-only");
    });
  });

  describe("buildClientConnectPrompt", () => {
    it("references mcp-for-mcp onboard, Admin API provisioning, and snippets endpoint", () => {
      const prompt = buildClientConnectPrompt({
        gatewayUrl: "http://10.0.0.5:8765",
        machine: { id: "m-2", slug: "desktop", display_name: "Desktop" },
        agent: {
          id: "a-2",
          slug: "opencode",
          display_name: "OpenCode",
          client_type: "opencode",
          discovery_mode: "lazy_bm25",
        },
      });

      expect(prompt).toContain('export MFM_ADMIN_PAT="<ADMIN_PAT>"');
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'http://10.0.0.5:8765' --grant-all"
      );
      expect(prompt).toContain(
        "export MFM_TOKEN=\"<CLIENT_TOKEN>\"\nmcp-for-mcp onboard --url 'http://10.0.0.5:8765'\n"
      );
      expect(prompt).not.toContain("--admin-pat");
      expect(prompt).not.toContain("--token");
      expect(prompt).toContain("/api/v1/machines/m-2/agents");
      expect(prompt).toContain("/api/v1/agents/a-2/tokens");
      expect(prompt).toContain("/api/v1/agents/a-2/snippets");
      expect(prompt).toContain("lazy_bm25");
      expect(prompt).toContain("onboarding report shows all target clients configured and verified");
      expect(prompt).toContain("http://10.0.0.5:8765/healthz");
      expect(prompt).toContain("`0` tools in `tools/list` is valid");
      expect(prompt).toContain("mcp-for-mcp doctor");
      expect(prompt).toContain("never a remote gateway");
      expect(prompt).toContain("write-only");
    });

    it("shell-quotes gateway URL, client IDs, and curl arguments safely", () => {
      const evilUrl = "https://gw.example.com/$(id)'`whoami`;echo pwned";
      const evilClient = "cursor; rm -rf / 'quoted' $(evil)";
      const evilPat = "mfm_adm_$(id)'`x`\"\\";

      const bootstrap = buildBootstrapPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
        mode: "connect-existing",
        clientIds: [evilClient],
      });
      expect(bootstrap).toContain(
        "mcp-for-mcp onboard --url 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned' --grant-all --client 'cursor; rm -rf / '\\''quoted'\\'' $(evil)'"
      );
      expect(bootstrap).toContain(
        'export MFM_ADMIN_PAT="mfm_adm_\\$(id)\'\\`x\\`\\"\\\\"'
      );

      const connect = buildClientConnectPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
        clientIds: [evilClient],
      });
      expect(connect).toContain(
        "mcp-for-mcp onboard --url 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned' --client 'cursor; rm -rf / '\\''quoted'\\'' $(evil)'"
      );

      const addServer = buildAddServerPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
      });
      expect(addServer).toContain(
        "curl -fsS -X POST 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned/api/v1/servers'"
      );
      expect(addServer).toContain(
        "-H 'Authorization: Bearer mfm_adm_$(id)'\\''`x`\"\\'"
      );

      const perms = buildPermissionsPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
        scopeType: "agent",
        agent: { id: "a-1'$(id)" },
      });
      expect(perms).toContain(
        "curl -fsS -X PUT 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned/api/v1/rules/agent/a-1'\\''$(id)'"
      );
      expect(perms).toContain(
        "-H 'Authorization: Bearer mfm_adm_$(id)'\\''`x`\"\\'"
      );

      const tool = buildToolPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
      });
      expect(tool).toContain(
        "curl -fsS -X POST 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned/api/v1/tools/invoke'"
      );
      expect(tool).toContain(
        "-H 'Authorization: Bearer mfm_adm_$(id)'\\''`x`\"\\'"
      );
    });
  });
});
