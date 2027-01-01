import { describe, expect, it } from "vitest";
import {
  ADMIN_PAT_PLACEHOLDER,
  MFM_REPO_URL,
  SUPPORTED_CLIENTS,
  buildAddServerPrompt,
  buildBootstrapPrompt,
  buildClientConnectPrompt,
  buildImportServersPrompt,
  buildPermissionsPrompt,
  buildToolPrompt,
  mapClientTypeToOnboardClientId,
} from "./agentPrompts";

describe("agentPrompts", () => {
  describe("buildBootstrapPrompt", () => {
    it("renders install-local mode with setup CLI primary, exact installs, status/uninstall, and placeholder safety", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://127.0.0.1:8765/",
        mode: "install-local",
      });

      expect(prompt).toContain("Gateway URL: `http://127.0.0.1:8765`");
      expect(prompt).not.toContain("http://127.0.0.1:8765//");
      expect(prompt).toContain(MFM_REPO_URL);
      expect(prompt).toContain("uv tool install mcp-for-mcp");
      expect(prompt).toContain(
        `curl -fsSL ${MFM_REPO_URL}/releases/latest/download/install.sh | sh`
      );
      expect(prompt).toContain("bash scripts/build_dist.sh");
      expect(prompt).toContain("mcp-for-mcp setup --dry-run");
      expect(prompt).toContain("mcp-for-mcp setup --yes");
      expect(prompt).toContain("mcp-for-mcp status");
      expect(prompt).toContain("mcp-for-mcp uninstall");
      expect(prompt).toContain("STOP and ask the user");
      expect(prompt).not.toContain("--admin-pat");
      expect(prompt).not.toContain("--token");
      expect(prompt).toContain(ADMIN_PAT_PLACEHOLDER);
      expect(prompt).toContain("mcp-for-mcp doctor");
      expect(prompt).toContain("local CLI, env, database, vault, and port state only");
      expect(prompt).toContain("deny-by-default");
      expect(prompt).toContain("write-only");
      expect(prompt).toContain("never overwrite");
      for (const client of SUPPORTED_CLIENTS) {
        expect(prompt).toContain(client);
      }
    });

    it("supports setup flags, least-privilege mode, PowerShell, and server-aware verification", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://192.168.1.10:9000",
        mode: "install-local",
        shell: "both",
        bindPort: 9000,
        keepOriginals: true,
        installService: false,
        clientIds: ["cursor", "claude-code"],
        machineSlug: "my-box",
        grantAll: true,
        configuredServerSlugs: ["github", "fetch"],
        lanMode: true,
        bindHost: "0.0.0.0",
        allowedHosts: ["gateway.local"],
        passwordSet: false,
      });

      expect(prompt).toContain("install.ps1 | iex");
      expect(prompt).toContain("mcp-for-mcp setup --port 9000 --no-service --keep-originals");
      expect(prompt).toContain("--machine-slug 'my-box'");
      expect(prompt).toContain("--client 'cursor' --client 'claude-code'");
      expect(prompt).toContain("mcp-for-mcp auth set-password");
      expect(prompt).toContain("PATCH");
      expect(prompt).toContain("/api/v1/settings");
      expect(prompt).toContain("Invoke-RestMethod");
      expect(prompt).toContain("docs/LAN_HTTPS_GUIDE.md");
      expect(prompt).toContain("mcp-for-mcp setup --refresh-service");
      expect(prompt).toContain("`github`, `fetch`");
      expect(prompt).toContain("If `0` tools appear, investigate");
      expect(prompt).toContain("Windows service note");
    });

    it("coerces loopback bindHost to 0.0.0.0 in LAN mode and forces serve+onboard for HTTPS/TLS", () => {
      const lan = buildBootstrapPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        mode: "install-local",
        lanMode: true,
        bindHost: "127.0.0.1",
        bindPort: 8765,
      });
      expect(lan).toContain('"bind_host": "0.0.0.0"');
      expect(lan).not.toContain('"bind_host": "127.0.0.1"');

      const tlsPrompt = buildBootstrapPrompt({
        gatewayUrl: "https://gateway.ts.net",
        mode: "install-local",
        useSetupCommand: true,
      });
      expect(tlsPrompt).toContain("mcp-for-mcp serve");
      expect(tlsPrompt).toContain("only handles local HTTP gateways");
      expect(tlsPrompt).not.toContain("mcp-for-mcp setup --dry-run");
    });

    it("comments out placeholder tokens instead of emitting runnable literal exports", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://192.168.1.24:8765",
        mode: "connect-existing",
        shell: "both",
      });
      expect(prompt).toContain("# export MFM_ADMIN_PAT='<ADMIN_PAT>'");
      expect(prompt).toContain("# $env:MFM_TOKEN = '<CLIENT_TOKEN>'");
      expect(prompt).not.toMatch(/^export MFM_ADMIN_PAT=/m);
      expect(prompt).not.toMatch(/^\$env:MFM_TOKEN =/m);
    });

    it("renders manual serve + onboard when useSetupCommand is false and honors grantAll=false", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        mode: "install-local",
        useSetupCommand: false,
        grantAll: false,
      });

      expect(prompt).toContain("mcp-for-mcp serve");
      expect(prompt).toContain("mcp-for-mcp onboard --url 'http://127.0.0.1:8765'\n");
      expect(prompt).toContain("Least privilege");
      expect(prompt).not.toContain("mcp-for-mcp onboard --url 'http://127.0.0.1:8765' --grant-all");
    });

    it("renders connect-existing mode with single-quoted PowerShell or POSIX env vars and client filter", () => {
      const pat = "mfm_adm_12345678_secretbodyvalue";
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "https://mcp.lan.local:8765",
        adminPat: pat,
        mode: "connect-existing",
        shell: "powershell",
        clientIds: ["cursor", "claude-code"],
        serverName: "work-mcp",
      });

      expect(prompt).toContain(`$env:MFM_ADMIN_PAT = '${pat}'`);
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'https://mcp.lan.local:8765' --grant-all --server-name 'work-mcp' --client 'cursor' --client 'claude-code'"
      );
      expect(prompt).toContain("# $env:MFM_TOKEN = '<CLIENT_TOKEN>'");
      expect(prompt).toContain("do NOT pass `--grant-all`");
      expect(prompt).toContain("do NOT start a new local gateway");
      expect(prompt).toContain("never a remote gateway");
    });

    it("renders both mode with branching for reachable vs unreachable gateway", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://192.168.1.24:8765",
        mode: "both",
      });

      expect(prompt).toContain("Branch A — Gateway is reachable");
      expect(prompt).toContain("Branch B — Gateway is not reachable");
      expect(prompt).toContain("http://192.168.1.24:8765/healthz");
      expect(prompt).toContain("# export MFM_ADMIN_PAT='<ADMIN_PAT>'");
      expect(prompt).toContain("mcp-for-mcp setup --dry-run");
      expect(prompt).toContain("never a remote gateway");
    });

    it("includes adaptive Step 0 interview, Starting context framing, custom-agent fallback, and undo guidance", () => {
      const prompt = buildBootstrapPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        mode: "both",
        shell: "both",
      });

      // Header treated as starting context, not rigid declarations
      expect(prompt).toContain(
        "Starting context (confirm with user; adjust based on answers)"
      );
      expect(prompt).toContain("Step 0 — Before you start: inspect & interview the user");
      expect(prompt).toContain("onboard --list-clients");
      expect(prompt).toContain("Do NOT make any changes yet");
      expect(prompt).toContain("wait for answers");

      // Variability interview checklist
      expect(prompt).toContain("Tailscale");
      expect(prompt).toContain("specific bind interface IP");
      expect(prompt).toContain("docs/LAN_HTTPS_GUIDE.md");
      expect(prompt).toContain("mcp-for-mcp auth set-password");
      expect(prompt).toContain("Settings → API tokens");
      expect(prompt).toContain("--keep-originals");
      expect(prompt).toContain("Confirm explicitly before removing originals");
      expect(prompt).toContain("allowed_cidrs");
      expect(prompt).toContain("all servers (`--grant-all`) vs least privilege");
      expect(prompt).toContain("omit `--grant-all`");
      expect(prompt).toContain("Do **not** run `--grant-all` without explicit user approval");

      // Conditional LAN/Tailscale/TLS note appears even when starting in local mode
      expect(prompt).toContain(
        "If the user chooses LAN, Tailscale/VPN bind IP, or TLS during the interview"
      );

      // Non-exhaustive built-in client list + actionable custom/other agent fallback
      expect(prompt).toContain("NOT exhaustive");
      expect(prompt).toContain("OTHER / custom MCP-capable agent");
      expect(prompt).toContain("config file path");
      expect(prompt).toContain("config format");
      expect(prompt).toContain("protocol/transport support");
      expect(prompt).toContain("auth/header convention");
      expect(prompt).toContain("Custom / Other Agent Fallback");
      expect(prompt).toContain("POST http://127.0.0.1:8765/api/v1/machines");
      expect(prompt).toContain("/api/v1/machines/{machine_id}/agents");
      expect(prompt).toContain('"client_type": "custom"');
      expect(prompt).toContain("/api/v1/agents/{agent_id}/tokens");
      expect(prompt).toContain("/api/v1/rules/machine/{machine_id}");
      expect(prompt).toContain("/api/v1/rules/agent/{agent_id}");
      expect(prompt).toContain("/api/v1/agents/{agent_id}/snippets");
      expect(prompt).toContain("mcp-for-mcp connect --url");
      expect(prompt).toContain("do **NOT** pass `--agent-slug`");
      expect(prompt).toContain("do NOT guess or overwrite");
      expect(prompt).toContain("Do **NOT** claim success until verified");

      // Report back and undo/revoke guidance
      expect(prompt).toContain("Report Back & Undo / Revoke");
      expect(prompt).toContain("mcp-for-mcp uninstall");
      expect(prompt).toContain(".mfm.bak-*");
      expect(prompt).toContain("POST /api/v1/tokens/{token_id}/revoke");
      expect(prompt).toContain("DELETE /api/v1/auth/pats/{id}");
    });
  });

  describe("buildAddServerPrompt & buildImportServersPrompt", () => {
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
          max_sessions: 3,
        },
      });

      expect(prompt).toContain("POST /api/v1/servers");
      expect(prompt).toContain('"slug": "github"');
      expect(prompt).toContain("${secret:github_pat}");
      expect(prompt).not.toContain("ghp_superSecretValue12345");
      expect(prompt).toContain("${secret:RAW_LEAKED_TOKEN}");
    });

    it("includes oauth_config for remote HTTP servers and supports PowerShell Invoke-RestMethod", () => {
      const prompt = buildAddServerPrompt({
        gatewayUrl: "https://gw.example.com",
        adminPat: "mfm_adm_abcd1234_token",
        shell: "powershell",
        server: {
          id: "srv-42",
          slug: "linear",
          display_name: "Linear",
          transport: "streamable_http",
          url: "https://mcp.linear.app/mcp",
          headers_refs: {
            Authorization: "Bearer sk-raw-should-not-appear",
          },
          oauth_config: { client_id: "oauth-123" },
        },
      });

      expect(prompt).toContain("PATCH /api/v1/servers/srv-42");
      expect(prompt).toContain('"oauth_config"');
      expect(prompt).toContain('"client_id": "oauth-123"');
      expect(prompt).not.toContain("sk-raw-should-not-appear");
      expect(prompt).toContain("Invoke-RestMethod");
    });

    it("builds import servers prompt with setup CLI and importer API workflow", () => {
      const prompt = buildImportServersPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        shell: "posix",
        candidateCount: 3,
        keepOriginals: true,
      });

      expect(prompt).toContain("mcp-for-mcp setup --keep-originals --dry-run");
      expect(prompt).toContain("/api/v1/importers/local-scan");
      expect(prompt).toContain("/api/v1/importers/parse");
      expect(prompt).toContain("/api/v1/importers/commit");
      expect(prompt).toContain("promote_local_secrets");
      expect(prompt).toContain("create_secrets");
      expect(prompt).toContain("Detected candidate servers: 3");
    });
  });

  describe("buildPermissionsPrompt", () => {
    it("renders concrete server, rules, policy_version, CIDR, and machine management context", () => {
      const prompt = buildPermissionsPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        scopeType: "machine",
        machine: { id: "m-1", slug: "laptop", display_name: "Laptop" },
        servers: [{ id: "s-1", slug: "github", display_name: "GitHub" }],
        currentPolicyVersion: 7,
        machineAllowedCidrs: ["192.168.1.0/24"],
        machineEnabled: true,
        rules: [
          {
            server_id: "s-1",
            capability_type: "tool",
            target_pattern: "list_issues",
            effect: "allow",
          },
        ],
      });

      expect(prompt).toContain('"expected_policy_version": 7');
      expect(prompt).not.toContain("<POLICY_VERSION_FROM_MATRIX_GET>");
      expect(prompt).toContain("192.168.1.0/24");
      expect(prompt).toContain("`github` (id: `s-1`)");
      expect(prompt).toContain("PATCH http://127.0.0.1:8765/api/v1/machines/m-1");
    });
  });

  describe("buildToolPrompt", () => {
    it("supports tool and resource kinds and shell selection", () => {
      const toolPrompt = buildToolPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        toolName: "github__create_issue",
        originalName: "create_issue",
        serverSlug: "github",
        serverId: "srv-gh",
        shell: "powershell",
      });
      expect(toolPrompt).toContain("Invoke-RestMethod");
      expect(toolPrompt).toContain("/api/v1/tools/invoke");

      const resPrompt = buildToolPrompt({
        gatewayUrl: "http://127.0.0.1:8765",
        kind: "resource",
        toolName: "fs__readme",
        originalName: "file:///readme.md",
        serverSlug: "fs",
        serverId: "srv-fs",
      });
      expect(resPrompt).toContain("/api/v1/resources?");
      expect(resPrompt).toContain('"capability_type": "resource"');
    });
  });

  describe("buildClientConnectPrompt", () => {
    it("maps client_type and emits connect-only targeted command when alreadyProvisioned", () => {
      expect(mapClientTypeToOnboardClientId("claude_desktop")).toBe("claude-desktop");
      expect(mapClientTypeToOnboardClientId("claude_code")).toBe("claude-code");
      expect(mapClientTypeToOnboardClientId("custom")).toBeNull();

      const tok = "mfm_abcd1234_oneTimeTokenValue";
      const prompt = buildClientConnectPrompt({
        gatewayUrl: "http://10.0.0.5:8765",
        alreadyProvisioned: true,
        clientToken: tok,
        machine: { id: "m-2", slug: "desktop", display_name: "Desktop" },
        agent: {
          id: "a-2",
          slug: "my-claude",
          display_name: "My Claude",
          client_type: "claude_desktop",
          discovery_mode: "lazy_bm25",
        },
        selectedServers: [{ id: "srv-1", slug: "echo", display_name: "Echo" }],
        allowedCidrs: ["10.0.0.0/24"],
      });

      expect(prompt).toContain(`export MFM_TOKEN='${tok}'`);
      expect(prompt).toContain(
        "mcp-for-mcp onboard --url 'http://10.0.0.5:8765' --machine-slug 'desktop' --agent-slug 'my-claude' --client 'claude-desktop'"
      );
      expect(prompt).toContain("http://10.0.0.5:8765/p/desktop/my-claude/mcp");
      expect(prompt).not.toContain(
        "mcp-for-mcp onboard --url 'http://10.0.0.5:8765' --grant-all"
      );
      expect(prompt).toContain("no `--grant-all`");
      expect(prompt).toContain("already provisioned — do NOT recreate them");
      expect(prompt).toContain("10.0.0.0/24");

      // Unmapped client_type (custom) must NOT emit --agent-slug or lone connect-only --machine-slug.
      const customPrompt = buildClientConnectPrompt({
        gatewayUrl: "http://10.0.0.5:8765",
        alreadyProvisioned: true,
        clientToken: tok,
        machine: { id: "m-2", slug: "desktop", display_name: "Desktop" },
        agent: {
          id: "a-3",
          slug: "custom-agent",
          display_name: "Custom",
          client_type: "custom",
        },
      });
      expect(customPrompt).not.toMatch(/mcp-for-mcp onboard[^\n]*--agent-slug/);
      expect(customPrompt).not.toContain("--machine-slug 'desktop'");
      expect(customPrompt).toContain("do **NOT** pass `--agent-slug`");

      // Interview, custom-agent fallback, and undo guidance in client connect prompt
      expect(customPrompt).toContain(
        "Starting context (confirm with user; adjust based on answers)"
      );
      expect(customPrompt).toContain("Step 0 — Before you start: inspect & interview the user");
      expect(customPrompt).toContain("Starting context above");
      expect(customPrompt).toContain("NOT exhaustive");
      expect(customPrompt).toContain("Custom / Other Agent Fallback");
      expect(customPrompt).toContain("config file path");
      expect(customPrompt).toContain("protocol/transport support");
      expect(customPrompt).toContain("mcp-for-mcp connect --url");
      expect(customPrompt).toContain("POST /api/v1/tokens/{token_id}/revoke");

      // Unprovisioned client connect prompt asks grant-all vs least privilege
      const unprovisionedPrompt = buildClientConnectPrompt({
        gatewayUrl: "http://10.0.0.5:8765",
      });
      expect(unprovisionedPrompt).toContain(
        "all servers (`--grant-all`) vs least privilege"
      );
      expect(unprovisionedPrompt).toContain("Do NOT run `--grant-all` without explicit confirmation");
    });

    it("safely quotes shell metacharacters in both POSIX and PowerShell", () => {
      const evilUrl = "https://gw.example.com/$(id)'`whoami`;echo pwned";
      const evilClient = "cursor; rm -rf / 'quoted' $(evil)";
      const evilPat = "mfm_adm_$(id)'`x`\"\\";

      const posix = buildBootstrapPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
        mode: "connect-existing",
        shell: "posix",
        clientIds: [evilClient],
      });
      expect(posix).toContain(
        "mcp-for-mcp onboard --url 'https://gw.example.com/$(id)'\\''`whoami`;echo pwned' --grant-all --client 'cursor; rm -rf / '\\''quoted'\\'' $(evil)'"
      );
      expect(posix).toContain("export MFM_ADMIN_PAT='mfm_adm_$(id)'\\''`x`\"\\'");

      const ps = buildBootstrapPrompt({
        gatewayUrl: evilUrl,
        adminPat: evilPat,
        mode: "connect-existing",
        shell: "powershell",
        clientIds: [evilClient],
      });
      expect(ps).toContain("$env:MFM_ADMIN_PAT = 'mfm_adm_$(id)''`x`\"\\'");
      expect(ps).toContain(
        "--url 'https://gw.example.com/$(id)''`whoami`;echo pwned'"
      );
      expect(ps).toContain("--client 'cursor; rm -rf / ''quoted'' $(evil)'");
    });
  });
});
