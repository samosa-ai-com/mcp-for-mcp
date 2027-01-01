export const ADMIN_PAT_PLACEHOLDER = "<ADMIN_PAT>";
export const CLIENT_TOKEN_PLACEHOLDER = "<CLIENT_TOKEN>";
export const MFM_REPO_URL = "https://github.com/samosa-ai-com/mcp-for-mcp";

export const SUPPORTED_CLIENTS = [
  "cursor",
  "claude-code",
  "claude-desktop",
  "codex",
  "opencode",
  "vscode",
  "windsurf",
  "cline",
  "roo-code",
  "gemini-cli",
  "zed",
] as const;

export type BootstrapMode = "install-local" | "connect-existing" | "both";

export interface BootstrapPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  mode: BootstrapMode;
  serverName?: string | null;
  clientIds?: string[];
  grantAll?: boolean;
}

export interface AddServerDraft {
  id?: string | null;
  slug?: string | null;
  display_name?: string | null;
  transport?: "stdio" | "streamable_http" | "sse";
  enabled?: boolean;
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  env_refs?: Record<string, string>;
  url?: string | null;
  headers_refs?: Record<string, string>;
  accept_encoding_identity?: boolean;
  session_mode?: "shared_pool" | "per_session";
  startup_mode?: "eager" | "on_demand";
  restart_policy?: "always" | "on_failure" | "never";
  max_sessions?: number;
  ping_interval_s?: number;
  request_timeout_s?: number;
  tags?: string[];
}

export interface AddServerPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  server?: AddServerDraft | null;
}

export interface PermissionRuleDraft {
  server_id?: string | null;
  capability_type: "*" | "tool" | "resource" | "prompt";
  target_pattern: string;
  effect: "allow" | "deny";
}

export interface PermissionsPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  scopeType?: "machine" | "agent";
  machine?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
  } | null;
  agent?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
    client_type?: string | null;
  } | null;
  server?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
  } | null;
  rules?: PermissionRuleDraft[];
}

export interface ToolPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  toolName?: string | null;
  originalName?: string | null;
  serverSlug?: string | null;
  serverId?: string | null;
  description?: string | null;
  agent?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
    machine_display_name?: string | null;
  } | null;
}

export interface ClientConnectPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  machine?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
  } | null;
  agent?: {
    id?: string | null;
    slug?: string | null;
    display_name?: string | null;
    client_type?: string | null;
    discovery_mode?: string | null;
  } | null;
  grantAll?: boolean;
  clientIds?: string[];
}

const SECRET_REF_RE = /\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}/g;
const ANY_REF_RE = /\$\{(?:secret|env):[A-Za-z_][A-Za-z0-9_]*\}/;
const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|auth|bearer|cookie|credential|private[_-]?key/i;
const LIKELY_RAW_SECRET_RE =
  /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-|xox[baprs]-|AIza|mfm_|mfms_|Bearer\s+(?!<|\$\{))/i;

export function getDefaultGatewayUrl(): string {
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
  ) {
    return window.location.origin.replace(/\/+$/, "");
  }
  return "http://127.0.0.1:8765";
}

export function normalizeGatewayUrl(url?: string | null): string {
  const trimmed = url?.trim() ?? "";
  if (!trimmed) return getDefaultGatewayUrl();
  return trimmed.replace(/\/+$/, "");
}

function resolveAdminPat(adminPat?: string | null): {
  value: string;
  isPlaceholder: boolean;
} {
  const trimmed = adminPat?.trim() ?? "";
  if (!trimmed) {
    return { value: ADMIN_PAT_PLACEHOLDER, isPlaceholder: true };
  }
  return { value: trimmed, isPlaceholder: false };
}

function sanitizeSecretName(key: string): string {
  const cleaned = key.trim().replace(/[^A-Za-z0-9_]/g, "_");
  if (!cleaned) return "SECRET_NAME";
  return /^[A-Za-z_]/.test(cleaned) ? cleaned.slice(0, 64) : `S_${cleaned}`.slice(0, 64);
}

function sanitizeRefMap(
  input: Record<string, string> | undefined
): { sanitized: Record<string, string>; secretNames: string[]; redactedKeys: string[] } {
  const sanitized: Record<string, string> = {};
  const secretNames = new Set<string>();
  const redactedKeys: string[] = [];

  if (!input) {
    return { sanitized, secretNames: [], redactedKeys };
  }

  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = rawKey.trim();
    if (!key) continue;
    const val = rawVal ?? "";

    let match: RegExpExecArray | null;
    SECRET_REF_RE.lastIndex = 0;
    while ((match = SECRET_REF_RE.exec(val)) !== null) {
      secretNames.add(match[1]);
    }

    const hasRef = ANY_REF_RE.test(val);
    const isPlaceholder = val.trim().startsWith("<") && val.trim().endsWith(">");
    const looksSecret =
      !hasRef &&
      !isPlaceholder &&
      val.trim().length > 0 &&
      (SENSITIVE_KEY_RE.test(key) || LIKELY_RAW_SECRET_RE.test(val.trim()));

    if (looksSecret) {
      const refName = sanitizeSecretName(key);
      sanitized[key] =
        /^bearer\s+/i.test(val.trim()) && key.toLowerCase() === "authorization"
          ? `Bearer \${secret:${refName}}`
          : `\${secret:${refName}}`;
      secretNames.add(refName);
      redactedKeys.push(key);
    } else {
      sanitized[key] = val;
    }
  }

  return {
    sanitized,
    secretNames: Array.from(secretNames).sort(),
    redactedKeys,
  };
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildClientFlags(clientIds?: string[]): string {
  if (!clientIds || clientIds.length === 0) return "";
  return clientIds
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => ` --client ${quoteShellArg(id)}`)
    .join("");
}

function buildSafetyConstraints(): string {
  return [
    "## Safety & Hard Constraints",
    "- Never print, log, echo, commit, or persist plaintext tokens (admin PATs or `mfm_...` client tokens) into git-tracked files, logs, or transcripts.",
    "- **Secrets are strictly write-only:** Admin API access (`Authorization: Bearer <ADMIN_PAT>`) can configure servers, machines, agents, tokens, and rules, and can write secrets — it **cannot read secret values** (`GET /api/v1/secrets` returns metadata only). Reference secrets as `${secret:NAME}` (or `${env:VAR}`), and only call `PUT /api/v1/secrets/{name}` if the user explicitly provides the value.",
    "- Do not run destructive actions (never delete unrelated MCP servers, reset databases, disable security/auth guards, or overwrite existing client config files).",
    "- Report back exactly what was configured and include the verification output (with any tokens redacted).",
  ].join("\n");
}

function buildAuthHeaderNote(gatewayUrl: string, patValue: string, isPlaceholder: boolean): string {
  const placeholderHint = isPlaceholder
    ? ` (replace \`${ADMIN_PAT_PLACEHOLDER}\` with an admin PAT created in Settings → API tokens)`
    : "";
  return [
    `- Gateway URL: \`${gatewayUrl}\``,
    `- Auth header: \`Authorization: Bearer ${patValue}\`${placeholderHint}`,
  ].join("\n");
}

function formatShellEnvExport(name: string, value: string): string {
  const escaped = value.replace(/[\\"$`]/g, "\\$&");
  return `export ${name}="${escaped}"`;
}

function buildInstallInstructions(): string {
  return [
    `Install \`mcp-for-mcp\` (alias \`mfm\`) from ${MFM_REPO_URL} if it is not already on PATH:`,
    `- **macOS / Linux:** download the release wheel or run \`install.sh\` from ${MFM_REPO_URL}/releases`,
    `- **Windows (PowerShell):** download the release wheel or run \`install.ps1\` from ${MFM_REPO_URL}/releases`,
    "- **Fallback if GitHub repo or release asset is unavailable:** clone/build from source and install locally (e.g., `pip install .` or `uv tool install .`; cloning and building require network access and build dependencies unless already present).",
  ].join("\n");
}

export function buildBootstrapPrompt(options: BootstrapPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const grantAllFlag = options.grantAll !== false ? " --grant-all" : "";
  const clientFlags = buildClientFlags(options.clientIds);
  const serverNote = options.serverName?.trim()
    ? `\n- Config entry name: \`${options.serverName.trim()}\``
    : "";

  const clientList = SUPPORTED_CLIENTS.join(", ");
  const header = [
    "# Set up MCP for MCP on this machine",
    "",
    `- Gateway URL: \`${gatewayUrl}\`${serverNote}`,
    `- Admin PAT: ${isPlaceholder ? `\`${ADMIN_PAT_PLACEHOLDER}\` (optional for a fresh loopback-unlocked local gateway; required for auth-protected or remote gateways)` : `\`${patValue}\``}`,
    `- Supported coding-agent CLIs: ${clientList}`,
    `- Useful flags: \`--dry-run\` (preview without writing), \`--list-clients\` (inspect detected CLIs), \`--client <id>\` (target specific clients)`,
  ].join("\n");

  const onboardProvisionCmd = `mcp-for-mcp onboard --url ${quoteShellArg(gatewayUrl)}${grantAllFlag}${clientFlags}`;
  const onboardConnectOnlyCmd = `mcp-for-mcp onboard --url ${quoteShellArg(gatewayUrl)}${clientFlags}`;
  const adminPatExport = formatShellEnvExport("MFM_ADMIN_PAT", patValue);
  const clientTokenExport = formatShellEnvExport("MFM_TOKEN", CLIENT_TOKEN_PLACEHOLDER);

  let body: string;

  if (options.mode === "install-local") {
    body = [
      "## Mode: Install gateway on this machine",
      "",
      "1. **Install the CLI/gateway (if not already installed):**",
      buildInstallInstructions()
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n"),
      "",
      "2. **Start the local gateway if it is not already running:**",
      `   - Check \`GET ${gatewayUrl}/healthz\`.`,
      "   - If unreachable, start `mcp-for-mcp serve` (or enable/start the installed local service) and wait until `/healthz` returns `200`.",
      "",
      "3. **Run deterministic onboarding (provisions machine/agent/token and merges config into every detected CLI):**",
      "   ```sh",
      ...(isPlaceholder ? [] : [`   ${adminPatExport}`]),
      `   ${onboardProvisionCmd}`,
      "   ```",
      `   - Works without \`MFM_ADMIN_PAT\` on a fresh loopback-unlocked local gateway. If an admin password is already set, run \`${adminPatExport}\` before \`mcp-for-mcp onboard\`.`,
      "   - Preview first with `--dry-run` if desired.",
      "   - Alias `mfm onboard` is equivalent.",
      "",
      "4. **Verify:**",
      "   - Confirm the onboarding report shows all target clients configured and verified.",
      `   - Confirm \`GET ${gatewayUrl}/healthz\` and \`GET ${gatewayUrl}/readyz\`, and check \`tools/list\` succeeds through the gateway (\`0\` tools in \`tools/list\` is valid when no upstream servers or access rules are granted yet, because access is deny-by-default).`,
      "   - Run `mcp-for-mcp doctor` (checks local CLI, env, database, vault, and port state only — never a remote gateway).",
    ].join("\n");
  } else if (options.mode === "connect-existing") {
    body = [
      "## Mode: Connect this machine to an existing gateway",
      "",
      "1. **Ensure the `mcp-for-mcp` CLI (`mfm`) is installed on this machine (do NOT start a new local gateway):**",
      buildInstallInstructions()
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n"),
      "",
      "2. **Run deterministic onboarding against the existing gateway:**",
      "   Provisioning mode (using an admin PAT via env var — never pass credentials as CLI args):",
      "   ```sh",
      `   ${adminPatExport}`,
      `   ${onboardProvisionCmd}`,
      "   ```",
      "   - Connect-only mode (if the user already issued a client token instead of an admin PAT — do NOT pass `--grant-all`):",
      "     ```sh",
      `     ${clientTokenExport}`,
      `     ${onboardConnectOnlyCmd}`,
      "     ```",
      "   - Use `--dry-run` to preview changes or `--list-clients` to inspect detected CLIs.",
      "   - Alias `mfm onboard` is equivalent.",
      "",
      "3. **Verify:**",
      "   - Confirm the onboarding report shows all target clients configured and verified.",
      `   - Confirm \`GET ${gatewayUrl}/healthz\` (and \`GET ${gatewayUrl}/readyz\` if exposed) is reachable, and verify \`tools/list\` succeeds (\`0\` tools in \`tools/list\` is valid when no upstream servers or access rules are granted yet, because access is deny-by-default).`,
      "   - Note: `mcp-for-mcp doctor` checks local CLI, env, database, vault, and port state only — never a remote gateway.",
    ].join("\n");
  } else {
    body = [
      "## Mode: Connect to existing gateway if reachable, otherwise install locally",
      "",
      `1. **Check whether a gateway is already running at \`${gatewayUrl}\`:**`,
      `   - Probe \`GET ${gatewayUrl}/healthz\`.`,
      "   - **Branch A — Gateway is reachable (prefer connecting):**",
      "     - Install the `mcp-for-mcp` CLI if not present (see fallback instructions below), do NOT start a second gateway, and run (provisioning mode via env var):",
      "       ```sh",
      `       ${adminPatExport}`,
      `       ${onboardProvisionCmd}`,
      "       ```",
      "     - Or connect-only mode if the user supplied a client token (do NOT pass `--grant-all`):",
      "       ```sh",
      `       ${clientTokenExport}`,
      `       ${onboardConnectOnlyCmd}`,
      "       ```",
      "   - **Branch B — Gateway is not reachable (install locally):**",
      "     - " + buildInstallInstructions().replace(/\n/g, "\n     "),
      "     - Start `mcp-for-mcp serve` (if not already running) and wait for `/healthz` to return `200`.",
      "     - Run:",
      "       ```sh",
      ...(isPlaceholder ? [] : [`       ${adminPatExport}`]),
      `       ${onboardProvisionCmd}`,
      "       ```",
      `     - (Run \`${adminPatExport}\` first if the local gateway already has an admin password set.)`,
      "",
      "2. **Verify:**",
      "   - Confirm the onboarding report shows all target clients configured and verified.",
      `   - Confirm \`GET ${gatewayUrl}/healthz\` (and \`GET ${gatewayUrl}/readyz\` if exposed), and verify \`tools/list\` works from a configured client (\`0\` tools in \`tools/list\` is valid when no upstream servers or access rules are granted yet, because access is deny-by-default).`,
      "   - For local installs (Branch B), run `mcp-for-mcp doctor` (checks local CLI, env, database, vault, and port state only — never a remote gateway).",
    ].join("\n");
  }

  const onboardRules = [
    "## Onboarding Rules",
    "- **Use the deterministic `mcp-for-mcp onboard` command.** Do NOT manually edit client config files unless `mcp-for-mcp onboard` is genuinely unavailable.",
    "- If manual fallback is strictly required, **merge entries** into each client's existing MCP config and **never overwrite or remove other MCP servers**.",
  ].join("\n");

  return [header, "", body, "", onboardRules, "", buildSafetyConstraints()].join(
    "\n"
  );
}

export function buildAddServerPrompt(options: AddServerPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const srv = options.server ?? null;
  const transport = srv?.transport ?? "stdio";
  const isUpdate = Boolean(srv?.id);

  const envResult = sanitizeRefMap(srv?.env_refs);
  const headersResult = sanitizeRefMap(srv?.headers_refs);
  const allSecretNames = Array.from(
    new Set([...envResult.secretNames, ...headersResult.secretNames])
  ).sort();
  const allRedactedKeys = [...envResult.redactedKeys, ...headersResult.redactedKeys];

  const payload: Record<string, unknown> = {
    slug: srv?.slug?.trim() || "<server-slug>",
    display_name: srv?.display_name?.trim() || "<Server Display Name>",
    transport,
    enabled: srv?.enabled ?? true,
    session_mode: srv?.session_mode ?? "shared_pool",
    startup_mode: srv?.startup_mode ?? "eager",
    restart_policy: srv?.restart_policy ?? "on_failure",
    max_sessions: srv?.max_sessions ?? 3,
    ping_interval_s: srv?.ping_interval_s ?? 30,
    request_timeout_s: srv?.request_timeout_s ?? 60,
    tags: srv?.tags ?? [],
  };

  if (transport === "stdio") {
    payload.command = srv?.command?.trim() || "<executable>";
    payload.args = srv?.args ?? [];
    payload.cwd = srv?.cwd?.trim() || null;
    payload.env_refs = envResult.sanitized;
  } else {
    payload.url = srv?.url?.trim() || "https://mcp.example.com/mcp";
    payload.headers_refs = headersResult.sanitized;
    payload.accept_encoding_identity = srv?.accept_encoding_identity ?? false;
  }

  const endpointPath = isUpdate
    ? `/api/v1/servers/${srv!.id}`
    : "/api/v1/servers";
  const method = isUpdate ? "PATCH" : "POST";

  const payloadJson = JSON.stringify(payload, null, 2);

  const lines: string[] = [
    isUpdate
      ? `# Update upstream MCP server "${srv?.display_name || srv?.slug || srv?.id}"`
      : "# Add an upstream MCP server to MCP for MCP",
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    "",
    "## Steps",
    "",
    `1. **Inspect existing servers (for idempotency):**`,
    `   \`GET ${gatewayUrl}/api/v1/servers\` with header \`Authorization: Bearer ${patValue}\`.`,
    "",
  ];

  if (allRedactedKeys.length > 0) {
    lines.push(
      `> **Note:** Sensitive raw value(s) for \`${allRedactedKeys.join(", ")}\` were replaced with \`\${secret:...}\` references so no plaintext secret appears in this prompt.`,
      ""
    );
  }

  if (allSecretNames.length > 0) {
    lines.push(
      `2. **Ensure referenced write-only secrets exist (do NOT attempt to read secret values):**`,
      `   - Referenced secret name(s): ${allSecretNames.map((n) => `\`${n}\``).join(", ")}`,
      `   - Check metadata only via \`GET ${gatewayUrl}/api/v1/secrets\` (this never returns values).`,
      `   - Only if a secret is missing AND the user explicitly supplies its value, store it via:`,
      `     \`PUT ${gatewayUrl}/api/v1/secrets/{SECRET_NAME}\` with JSON body \`{"value":"<USER_PROVIDED_VALUE>"}\`.`,
      ""
    );
  } else {
    lines.push(
      "2. **Secrets (if required):**",
      `   - Secrets are write-only (\`GET ${gatewayUrl}/api/v1/secrets\` returns metadata only). Use \`\${secret:NAME}\` or \`\${env:VAR}\` references in \`env_refs\` / \`headers_refs\`, and only call \`PUT ${gatewayUrl}/api/v1/secrets/{name}\` if the user provides a value.`,
      ""
    );
  }

  lines.push(
    `3. **${isUpdate ? "Update" : "Create"} the upstream server (\`${method} ${endpointPath}\`):**`,
    "   ```json",
    payloadJson,
    "   ```",
    "   Example using `curl` (equivalent `Invoke-RestMethod` works in PowerShell):",
    "   ```sh",
    `   curl -fsS -X ${method} ${quoteShellArg(`${gatewayUrl}${endpointPath}`)} \\`,
    `     -H ${quoteShellArg(`Authorization: Bearer ${patValue}`)} \\`,
    `     -H "Content-Type: application/json" \\`,
    `     -d ${quoteShellArg(payloadJson)}`,
    "   ```",
    "",
    "4. **Verify discovery & gateway readiness:**",
    `   - Sync discovered tools/resources/prompts: \`POST ${gatewayUrl}/api/v1/servers/${srv?.id || "{SERVER_ID}"}/sync\``,
    `   - Optional 4-stage live test: \`POST ${gatewayUrl}/api/v1/servers/test\``,
    `   - Check gateway readiness: \`GET ${gatewayUrl}/readyz\``,
    "",
    "5. **Permissions reminder (deny-by-default):**",
    "   - Newly added servers start hidden from all machines and agents until explicitly allowed via `PUT /api/v1/rules/{machine|agent}/{scope_id}`.",
    "",
    buildSafetyConstraints()
  );

  return lines.join("\n");
}

export function buildPermissionsPrompt(
  options: PermissionsPromptOptions
): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const scopeType = options.scopeType ?? (options.agent?.id ? "agent" : "machine");
  const scopeId =
    scopeType === "agent"
      ? options.agent?.id || "<AGENT_ID>"
      : options.machine?.id || "<MACHINE_ID>";
  const serverId = options.server?.id || null;

  const rulesPayload =
    options.rules && options.rules.length > 0
      ? options.rules.map((r) => ({
          server_id: r.server_id || serverId || "<SERVER_ID>",
          capability_type: r.capability_type,
          target_pattern: r.target_pattern,
          effect: r.effect,
        }))
      : [
          {
            server_id: serverId || "<SERVER_ID>",
            capability_type: "tool",
            target_pattern: "<tool_original_name_or_*>",
            effect: "allow",
          },
        ];

  const requestBody: Record<string, unknown> = {
    server_id: serverId,
    expected_policy_version: "<POLICY_VERSION_FROM_MATRIX_GET>",
    rules: rulesPayload,
  };

  const contextLines: string[] = [];
  if (options.machine) {
    contextLines.push(
      `- Machine: ${options.machine.display_name || "<machine>"} (slug: \`${options.machine.slug || "<machine-slug>"}\`, id: \`${options.machine.id || "<MACHINE_ID>"}\`)`
    );
  }
  if (options.agent) {
    contextLines.push(
      `- Agent: ${options.agent.display_name || "<agent>"} (slug: \`${options.agent.slug || "<agent-slug>"}\`, id: \`${options.agent.id || "<AGENT_ID>"}\`${options.agent.client_type ? `, type: \`${options.agent.client_type}\`` : ""})`
    );
  }
  if (options.server) {
    contextLines.push(
      `- Server: ${options.server.display_name || "<server>"} (slug: \`${options.server.slug || "<server-slug>"}\`, id: \`${options.server.id || "<SERVER_ID>"}\`)`
    );
  }

  const bodyJson = JSON.stringify(requestBody, null, 2);

  return [
    "# Configure access rules (permissions) in MCP for MCP",
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    ...(contextLines.length > 0 ? ["", "## Current Context", ...contextLines] : []),
    "",
    "## How Permissions Work",
    "- Access is **deny-by-default** at both the machine ceiling and agent scope.",
    "- An agent can never call a capability denied by its parent **machine** ceiling — grant at `machine` scope first if `machine_ceiling_blocked` is true.",
    "- Allowed `capability_type` values: `\"*\"`, `\"tool\"`, `\"resource\"`, `\"prompt\"` (`target_pattern` must be `\"*\"` when `capability_type` is `\"*\"`).",
    "",
    "## Steps",
    "",
    "1. **Inspect the current permission matrix & `policy_version`:**",
    `   \`GET ${gatewayUrl}/api/v1/rules/matrix?scope_type=${scopeType}&scope_id=${scopeId}\``,
    `   with header \`Authorization: Bearer ${patValue}\`.`,
    "   (List servers via `GET /api/v1/servers` and machines/agents via `GET /api/v1/machines?include_agents=true` if any IDs are placeholders.)",
    "",
    `2. **Replace rules atomically for this scope (\`PUT /api/v1/rules/${scopeType}/${scopeId}\`):**`,
    "   - When `server_id` is non-null, only rules for that server are replaced; when `null`, all rules for the scope are replaced.",
    "   - Pass `expected_policy_version` from step 1 to avoid overwriting concurrent edits.",
    "   ```json",
    bodyJson,
    "   ```",
    "   Example using `curl` (equivalent `Invoke-RestMethod` works in PowerShell):",
    "   ```sh",
    `   curl -fsS -X PUT ${quoteShellArg(`${gatewayUrl}/api/v1/rules/${scopeType}/${scopeId}`)} \\`,
    `     -H ${quoteShellArg(`Authorization: Bearer ${patValue}`)} \\`,
    `     -H "Content-Type: application/json" \\`,
    `     -d ${quoteShellArg(bodyJson)}`,
    "   ```",
    "",
    "3. **Verify effective access with dry-run preview:**",
    `   \`POST ${gatewayUrl}/api/v1/rules/preview\` with \`{"agent_id": "${options.agent?.id || "<AGENT_ID>"}"}\`.`,
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildToolPrompt(options: ToolPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const exposedName = options.toolName?.trim() || "<server__tool_name>";
  const originalName = options.originalName?.trim() || "<original_tool_name>";
  const serverSlug = options.serverSlug?.trim() || "<server-slug>";
  const serverId = options.serverId?.trim() || "<SERVER_ID>";
  const agentId = options.agent?.id?.trim() || "<AGENT_ID>";

  const invokePayload = JSON.stringify(
    {
      exposed_name: exposedName,
      arguments: {},
      simulate_agent_id: options.agent?.id ?? null,
    },
    null,
    2
  );

  const rulePayload = JSON.stringify(
    {
      server_id: serverId,
      expected_policy_version: "<POLICY_VERSION_FROM_MATRIX_GET>",
      rules: [
        {
          server_id: serverId,
          capability_type: "tool",
          target_pattern: originalName,
          effect: "allow",
        },
      ],
    },
    null,
    2
  );

  const contextLines = [
    `- Exposed tool name: \`${exposedName}\``,
    `- Original upstream name: \`${originalName}\``,
    `- Server: \`${serverSlug}\` (id: \`${serverId}\`)`,
    ...(options.description ? [`- Description: ${options.description}`] : []),
    ...(options.agent
      ? [
          `- Preview agent context: ${options.agent.machine_display_name ? `${options.agent.machine_display_name} → ` : ""}${options.agent.display_name || options.agent.slug || agentId} (id: \`${agentId}\`)`,
        ]
      : []),
  ];

  return [
    `# Inspect, grant, or test tool \`${exposedName}\``,
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    "",
    "## Tool Context",
    ...contextLines,
    "",
    "## Common Actions",
    "",
    "### 1. Inspect tool schema & visibility",
    `- \`GET ${gatewayUrl}/api/v1/tools?server_slug=${encodeURIComponent(serverSlug)}&q=${encodeURIComponent(originalName)}${options.agent?.id ? `&preview_agent_id=${encodeURIComponent(options.agent.id)}` : ""}\``,
    "",
    "### 2. Grant or deny visibility (preserves machine ceiling)",
    `- Read current matrix and \`policy_version\`: \`GET ${gatewayUrl}/api/v1/rules/matrix?scope_type=agent&scope_id=${agentId}\``,
    `- Update rules (keep existing allowed rules for server \`${serverId}\` when replacing; set \`"effect": "allow"\` or \`"deny"\`):`,
    "  ```json",
    rulePayload,
    "  ```",
    `- Endpoint: \`PUT ${gatewayUrl}/api/v1/rules/agent/${agentId}\` (and ensure parent machine scope allows this server/tool).`,
    "",
    "### 3. Invoke / test via the gateway playground",
    "- **Confirm with the user before invoking any write, mutating, or destructive tool.**",
    `- \`POST ${gatewayUrl}/api/v1/tools/invoke\``,
    "  ```json",
    invokePayload,
    "  ```",
    "  Example using `curl` (equivalent `Invoke-RestMethod` works in PowerShell):",
    "  ```sh",
    `  curl -fsS -X POST ${quoteShellArg(`${gatewayUrl}/api/v1/tools/invoke`)} \\`,
    `    -H ${quoteShellArg(`Authorization: Bearer ${patValue}`)} \\`,
    `    -H "Content-Type: application/json" \\`,
    `    -d ${quoteShellArg(invokePayload)}`,
    "  ```",
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildClientConnectPrompt(
  options: ClientConnectPromptOptions
): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const grantAllFlag = options.grantAll !== false ? " --grant-all" : "";
  const clientFlags = buildClientFlags(options.clientIds);

  const contextLines: string[] = [];
  if (options.machine) {
    contextLines.push(
      `- Machine: ${options.machine.display_name || "<machine>"} (slug: \`${options.machine.slug || "<machine-slug>"}\`, id: \`${options.machine.id || "<MACHINE_ID>"}\`)`
    );
  }
  if (options.agent) {
    contextLines.push(
      `- Agent: ${options.agent.display_name || "<agent>"} (slug: \`${options.agent.slug || "<agent-slug>"}\`, id: \`${options.agent.id || "<AGENT_ID>"}\`${options.agent.client_type ? `, type: \`${options.agent.client_type}\`` : ""}${options.agent.discovery_mode ? `, discovery: \`${options.agent.discovery_mode}\`` : ""})`
    );
  }

  const machineId = options.machine?.id || "<MACHINE_ID>";
  const agentId = options.agent?.id || "<AGENT_ID>";

  const adminPatExport = formatShellEnvExport("MFM_ADMIN_PAT", patValue);
  const clientTokenExport = formatShellEnvExport("MFM_TOKEN", CLIENT_TOKEN_PLACEHOLDER);

  return [
    "# Connect a client machine / coding agent to MCP for MCP",
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    ...(contextLines.length > 0 ? ["", "## Target Context", ...contextLines] : []),
    "",
    "## Recommended: Deterministic CLI Onboarding",
    `Use \`mcp-for-mcp onboard\` (alias \`mfm onboard\`) to provision the machine/agent/token (when given \`MFM_ADMIN_PAT\` or a loopback-unlocked local gateway), merge config into every detected CLI (${SUPPORTED_CLIENTS.join(", ")}), and verify via MCP:`,
    "```sh",
    adminPatExport,
    `mcp-for-mcp onboard --url ${quoteShellArg(gatewayUrl)}${grantAllFlag}${clientFlags}`,
    "```",
    "Connect-only alternative with a pre-issued client token (do NOT pass `--grant-all`):",
    "```sh",
    clientTokenExport,
    `mcp-for-mcp onboard --url ${quoteShellArg(gatewayUrl)}${clientFlags}`,
    "```",
    `- Use \`--dry-run\` to preview or \`--list-clients\` to list detected CLIs.`,
    `- Keep credentials in \`MFM_ADMIN_PAT\` / \`MFM_TOKEN\` environment variables rather than CLI arguments. Do NOT pass \`--grant-all\` with a client token.`,
    `- Do NOT edit client configs manually unless \`mcp-for-mcp onboard\` is unavailable. Always merge entries and never overwrite other MCP servers.`,
    "",
    "## Alternative: Admin API Provisioning & Snippet",
    `1. Create/list machine: \`GET ${gatewayUrl}/api/v1/machines\` or \`POST ${gatewayUrl}/api/v1/machines\``,
    `2. Create agent under machine: \`POST ${gatewayUrl}/api/v1/machines/${machineId}/agents\``,
    `3. Issue a one-time client token (shown once — never log or commit): \`POST ${gatewayUrl}/api/v1/agents/${agentId}/tokens\``,
    `4. Grant access rules (deny-by-default): \`PUT ${gatewayUrl}/api/v1/rules/machine/${machineId}\` and \`PUT ${gatewayUrl}/api/v1/rules/agent/${agentId}\``,
    `5. Fetch ready-to-merge config snippet (returns \`<YOUR_MFM_TOKEN>\` placeholder, never real token): \`GET ${gatewayUrl}/api/v1/agents/${agentId}/snippets?base_url=${encodeURIComponent(gatewayUrl)}\``,
    "",
    "## Verify",
    "- Confirm the onboarding report shows all target clients configured and verified.",
    `- Confirm \`GET ${gatewayUrl}/healthz\` (and \`GET ${gatewayUrl}/readyz\` if exposed), and verify \`tools/list\` succeeds with the configured client (\`0\` tools in \`tools/list\` is valid when no upstream servers or access rules are granted yet, because access is deny-by-default).`,
    "- `mcp-for-mcp doctor` checks local CLI, env, database, vault, and port state only — never a remote gateway.",
    "",
    buildSafetyConstraints(),
  ].join("\n");
}
