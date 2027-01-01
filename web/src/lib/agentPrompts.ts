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
export type PromptShell = "posix" | "powershell" | "both";

export interface PromptServerRef {
  id: string;
  slug: string;
  display_name: string;
}

export interface BootstrapPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  clientToken?: string | null;
  mode: BootstrapMode;
  shell?: PromptShell;
  serverName?: string | null;
  clientIds?: string[];
  grantAll?: boolean;
  useSetupCommand?: boolean;
  installService?: boolean;
  importLocalServers?: boolean;
  keepOriginals?: boolean;
  lanMode?: boolean;
  bindHost?: string | null;
  bindPort?: number | null;
  tlsEnabled?: boolean;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  candidateUrls?: string[];
  passwordSet?: boolean;
  configuredServerSlugs?: string[];
  machineSlug?: string | null;
  agentSlug?: string | null;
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
  oauth_config?: Record<string, unknown> | null;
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
  shell?: PromptShell;
  server?: AddServerDraft | null;
}

export interface ImportServersPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  shell?: PromptShell;
  sourceLabel?: string | null;
  candidateCount?: number | null;
  keepOriginals?: boolean;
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
  shell?: PromptShell;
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
  servers?: PromptServerRef[];
  rules?: PermissionRuleDraft[];
  currentPolicyVersion?: number | null;
  machineAllowedCidrs?: string[] | null;
  machineEnabled?: boolean;
}

export interface ToolPromptOptions {
  gatewayUrl?: string | null;
  adminPat?: string | null;
  shell?: PromptShell;
  kind?: "tool" | "resource" | "prompt";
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
  clientToken?: string | null;
  shell?: PromptShell;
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
  selectedServers?: PromptServerRef[];
  allowedCidrs?: string[] | null;
  serverName?: string | null;
  alreadyProvisioned?: boolean;
}

const SECRET_REF_RE = /\$\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}/g;
const ANY_REF_RE = /\$\{(?:secret|env):[A-Za-z_][A-Za-z0-9_]*\}/;
const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|auth|bearer|cookie|credential|private[_-]?key/i;
const LIKELY_RAW_SECRET_RE =
  /^(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-|xox[baprs]-|AIza|mfm_|mfms_|Bearer\s+(?!<|\$\{))/i;

const CLIENT_TYPE_TO_ONBOARD_ID: Record<string, string> = {
  claude_desktop: "claude-desktop",
  claude_code: "claude-code",
  cursor: "cursor",
  codex: "codex",
  opencode: "opencode",
  vscode: "vscode",
  windsurf: "windsurf",
  cline: "cline",
  roo_code: "roo-code",
  gemini_cli: "gemini-cli",
  zed: "zed",
};

export function mapClientTypeToOnboardClientId(
  clientType?: string | null
): string | null {
  if (!clientType) return null;
  const normalized = clientType.trim().toLowerCase();
  return CLIENT_TYPE_TO_ONBOARD_ID[normalized] ?? null;
}

export function detectDefaultPromptShell(): PromptShell {
  if (typeof navigator !== "undefined") {
    const platform = (navigator.platform || "").toLowerCase();
    const ua = (navigator.userAgent || "").toLowerCase();
    if (platform.includes("win") || ua.includes("windows")) {
      return "powershell";
    }
  }
  return "posix";
}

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

function resolveClientToken(clientToken?: string | null): {
  value: string;
  isPlaceholder: boolean;
} {
  const trimmed = clientToken?.trim() ?? "";
  if (!trimmed) {
    return { value: CLIENT_TOKEN_PLACEHOLDER, isPlaceholder: true };
  }
  return { value: trimmed, isPlaceholder: false };
}

function sanitizeSecretName(key: string): string {
  const cleaned = key.trim().replace(/[^A-Za-z0-9_]/g, "_");
  if (!cleaned) return "SECRET_NAME";
  return /^[A-Za-z_]/.test(cleaned)
    ? cleaned.slice(0, 64)
    : `S_${cleaned}`.slice(0, 64);
}

function sanitizeRefMap(input: Record<string, string> | undefined): {
  sanitized: Record<string, string>;
  secretNames: string[];
  redactedKeys: string[];
} {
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
    const isPlaceholder =
      val.trim().startsWith("<") && val.trim().endsWith(">");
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

export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function quotePowerShellArg(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteArg(value: string, shell: "posix" | "powershell"): string {
  return shell === "powershell"
    ? quotePowerShellArg(value)
    : quoteShellArg(value);
}

function formatEnvSet(
  name: string,
  value: string,
  shell: "posix" | "powershell"
): string {
  if (shell === "powershell") {
    return `$env:${name} = ${quotePowerShellArg(value)}`;
  }
  return `export ${name}=${quoteShellArg(value)}`;
}

function renderShellBlocks(
  shell: PromptShell,
  buildLines: (active: "posix" | "powershell") => string[],
  indent = ""
): string[] {
  if (shell === "posix") {
    return [
      `${indent}\`\`\`sh`,
      ...buildLines("posix").map((l) => `${indent}${l}`),
      `${indent}\`\`\``,
    ];
  }
  if (shell === "powershell") {
    return [
      `${indent}\`\`\`powershell`,
      ...buildLines("powershell").map((l) => `${indent}${l}`),
      `${indent}\`\`\``,
    ];
  }
  return [
    `${indent}macOS / Linux (\`sh\`):`,
    `${indent}\`\`\`sh`,
    ...buildLines("posix").map((l) => `${indent}${l}`),
    `${indent}\`\`\``,
    `${indent}Windows (\`PowerShell\`):`,
    `${indent}\`\`\`powershell`,
    ...buildLines("powershell").map((l) => `${indent}${l}`),
    `${indent}\`\`\``,
  ];
}

function renderRestCallBlocks(
  shell: PromptShell,
  opts: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    url: string;
    patValue: string;
    jsonBody?: string | null;
  },
  indent = ""
): string[] {
  return renderShellBlocks(
    shell,
    (active) => {
      if (active === "posix") {
        const lines = [
          `curl -fsS -X ${opts.method} ${quoteShellArg(opts.url)} \\`,
          `  -H ${quoteShellArg(`Authorization: Bearer ${opts.patValue}`)}${opts.jsonBody ? " \\" : ""}`,
        ];
        if (opts.jsonBody) {
          lines.push(`  -H "Content-Type: application/json" \\`);
          lines.push(`  -d ${quoteShellArg(opts.jsonBody)}`);
        }
        return lines;
      }
      const lines = [
        `$headers = @{ Authorization = ${quotePowerShellArg(`Bearer ${opts.patValue}`)} }`,
      ];
      if (opts.jsonBody) {
        lines.push(`$body = @'\n${opts.jsonBody}\n'@`);
        lines.push(
          `Invoke-RestMethod -Method ${opts.method} -Uri ${quotePowerShellArg(opts.url)} -Headers $headers -ContentType 'application/json' -Body $body`
        );
      } else {
        lines.push(
          `Invoke-RestMethod -Method ${opts.method} -Uri ${quotePowerShellArg(opts.url)} -Headers $headers`
        );
      }
      return lines;
    },
    indent
  );
}

function buildClientFlags(
  clientIds: string[] | undefined,
  shell: "posix" | "powershell"
): string {
  if (!clientIds || clientIds.length === 0) return "";
  return clientIds
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => ` --client ${quoteArg(id, shell)}`)
    .join("");
}

function buildSafetyConstraints(): string {
  return [
    "## Safety & Hard Constraints",
    "- Never print, log, echo, commit, or persist plaintext tokens (admin PATs or `mfm_...` client tokens) or admin passwords into git-tracked files, logs, or transcripts.",
    `- **Placeholder safety:** If authentication is required (HTTP 401/403, password-protected, or remote) and no real token was supplied, **STOP and ask the user** to create a short-lived admin PAT in **Settings → API tokens** (or provide a client token). Never run commands with literal \`${ADMIN_PAT_PLACEHOLDER}\` or \`${CLIENT_TOKEN_PLACEHOLDER}\`, and never invent a password or token.`,
    "- **Secrets are strictly write-only:** Admin API access can configure servers, machines, agents, tokens, and rules, and can write secrets — it **cannot read secret values** (`GET /api/v1/secrets` returns metadata only). Reference secrets as `${secret:NAME}` (or `${env:VAR}`), and only call `PUT /api/v1/secrets/{name}` if the user explicitly provides the value.",
    "- Do not run destructive actions (never delete unrelated MCP servers, reset databases, disable security/auth guards, or overwrite existing client config files). Always keep a timestamped backup before any manual edit, and confirm before removing original server entries.",
    "- Do not guess or overwrite unknown config schemas, and do not claim setup succeeded until verified.",
    "- Report back exactly what was configured (with backup paths and undo/revoke instructions) and include the verification output (with any tokens redacted).",
  ].join("\n");
}

function buildCustomAgentFallbackSection(
  gatewayUrl: string,
  patValue: string,
  patIsPlaceholder: boolean,
  shell: PromptShell,
  machineSlug?: string | null,
  agentSlug?: string | null
): string {
  const exampleMachine = machineSlug?.trim() || "my-workstation";
  const exampleAgent = agentSlug?.trim() || "my-custom-agent";
  const explicitUrl = `${gatewayUrl}/p/<machine_slug>/<agent_slug>/mcp`;
  const bridgeNote = renderShellBlocks(shell, (active) => [
    formatPlaceholderEnvComment("MFM_TOKEN", CLIENT_TOKEN_PLACEHOLDER, active),
    `mcp-for-mcp connect --url ${quoteArg(`${gatewayUrl}/p/${exampleMachine}/${exampleAgent}/mcp`, active)}`,
  ]);
  const patHint = patIsPlaceholder
    ? ` (if auth is required and no real PAT was supplied, STOP and ask the user — never send literal \`${ADMIN_PAT_PLACEHOLDER}\`)`
    : ` (use \`Authorization: Bearer ${patValue}\`)`;

  return [
    "## Custom / Other Agent Fallback (Not in the 11 Built-In CLIs)",
    `The 11 built-in \`mcp-for-mcp onboard\` client IDs (${SUPPORTED_CLIENTS.join(", ")}) are **NOT exhaustive**. For any other/custom MCP-capable app (forks, custom agents, OpenCode-style HTTP/SSE configs, or stdio-only clients):`,
    "",
    "1. **Ask the user for:** app/agent name, config file path, config format (`JSON`, `JSONC`, `TOML`, `YAML`, or other), protocol/transport support (`Streamable HTTP`, legacy `SSE`, or `stdio`-only), auth/header convention (e.g. `Authorization: Bearer <token>`, custom header key, or env var), and desired `machine_slug` + `agent_slug`.",
    `2. **Provision via the Admin API**${patHint}:`,
    `   - Find or create machine: \`GET ${gatewayUrl}/api/v1/machines\` or \`POST ${gatewayUrl}/api/v1/machines\` with \`{"slug": "${exampleMachine}", "display_name": "<Machine Name>", "enabled": true}\` (optional \`"allowed_cidrs": ["..."]\`).`,
    `   - Create agent with \`client_type: "custom"\`: \`POST ${gatewayUrl}/api/v1/machines/{machine_id}/agents\` with \`{"slug": "${exampleAgent}", "display_name": "<App Name>", "client_type": "custom", "discovery_mode": "direct", "enabled": true, "pinned_tools": []}\`.`,
    `   - Issue a one-time client token (shown once — never log, print, or commit): \`POST ${gatewayUrl}/api/v1/agents/{agent_id}/tokens\` with \`{"label": "${exampleAgent}"}\`.`,
    `   - Grant access rules (deny-by-default; both machine ceiling and agent scope must allow): read \`policy_version\` via \`GET ${gatewayUrl}/api/v1/rules/matrix?scope_type=<machine|agent>&scope_id=<id>\`, then call \`PUT ${gatewayUrl}/api/v1/rules/machine/{machine_id}\` and \`PUT ${gatewayUrl}/api/v1/rules/agent/{agent_id}\` with \`expected_policy_version\` and the user's chosen server/tool rules.`,
    `   - Fetch reference config snippets (returns \`<YOUR_MFM_TOKEN>\` placeholder, never plaintext): \`GET ${gatewayUrl}/api/v1/agents/{agent_id}/snippets?base_url=${encodeURIComponent(gatewayUrl)}\`.`,
    `     - Endpoint URLs: explicit \`${explicitUrl}\`, unscoped \`${gatewayUrl}/mcp\`, legacy SSE \`${gatewayUrl}/sse\`.`,
    "3. **Configure safely by transport:**",
    "   - **Streamable HTTP / SSE custom client:** adapt the returned snippet shape to the app's config format and auth/header convention. Create a timestamped backup first, merge only the new server entry, and never overwrite other entries. If the config format or schema is unclear, **do NOT guess or overwrite it** — present the exact snippet (with `<YOUR_MFM_TOKEN>` placeholder) for the user to place.",
    "   - **Stdio-only custom client:** configure the app to launch the stdio bridge, passing `MFM_TOKEN` via environment variable (never pass a token as a CLI flag in argv):",
    ...bridgeNote,
    "4. **Important constraints:** do **NOT** pass `--agent-slug` to `mcp-for-mcp onboard` for an unmapped `client_type: \"custom\"` agent (`onboard` only targets the 11 built-in IDs). Do **NOT** claim success until verified via live MCP `initialize` + `tools/list` (or confirmed working by the user).",
  ].join("\n");
}

function buildBootstrapInterviewSection(
  options: BootstrapPromptOptions,
  gatewayUrl: string
): string {
  const modeHint =
    options.mode === "both"
      ? `probe \`GET ${gatewayUrl}/healthz\` first, report whether a gateway answered, and confirm whether to connect or install locally`
      : options.mode === "connect-existing"
        ? "confirm you are connecting to the existing gateway (and NOT installing a second one)"
        : "confirm you are installing/configuring a gateway on this machine";

  return [
    "## Step 0 — Before you start: inspect & interview the user",
    "**Do NOT make any changes yet** (do not install, start services, modify network/auth settings, import/remove server entries, mint tokens, apply rules, or edit client configs) until you complete this step and receive answers/confirmation.",
    "",
    "### A. Inspect automatically first (read-only)",
    "- Check OS/shell and whether `mcp-for-mcp` (`mfm`) is installed (`mcp-for-mcp --version`).",
    `- Probe \`GET ${gatewayUrl}/healthz\` and \`GET ${gatewayUrl}/readyz\` (and run \`mcp-for-mcp status\` if a local gateway may be running).`,
    "- If the CLI is installed, run `mcp-for-mcp onboard --list-clients` to report which of the 11 built-in CLIs are detected and their config paths.",
    "- Check local network interfaces/IPs (LAN, Tailscale `100.x` / `.ts.net`, VPN, hostname) if remote or LAN access may be needed.",
    "",
    "### B. Ask only what you cannot infer (batch concisely, propose defaults, wait for answers)",
    "Treat header values as **starting context to confirm**, not locked-in defaults. Skip questions already answered by inspection or the user, and wait for replies before changing anything:",
    `1. **Mode & gateway URL:** ${modeHint}. Confirm gateway address/URL and port (loopback \`127.0.0.1\`, LAN IP, Tailscale \`100.x\` / MagicDNS \`.ts.net\`, VPN IP, or custom hostname).`,
    "2. **Exposure, TLS & service** (when installing/configuring a gateway):",
    "   - Local-only (`127.0.0.1`), LAN all interfaces (`0.0.0.0`), or a specific bind interface IP (e.g. Tailscale/VPN)?",
    "   - Plain HTTP, or HTTPS via reverse proxy (Tailscale Serve / Caddy) or built-in TLS (`tls_enabled` + cert/key paths — see `docs/LAN_HTTPS_GUIDE.md`)?",
    "   - Run as a background service (systemd / launchd; Windows uses `install.ps1 -Service` + `setup --no-service`) or manually via `mcp-for-mcp serve`?",
    "3. **Admin security & authentication:**",
    "   - Does an admin password already exist on the target gateway? Never invent, guess, print, or pass a password via CLI argv.",
    "   - If enabling LAN/non-loopback bind on a fresh gateway without a password, ask the user to run `mcp-for-mcp auth set-password` interactively (or set it in **Settings → Admin password**) first.",
    `   - If the gateway is auth-protected or remote, ask for a short-lived admin PAT (**Settings → API tokens**) for provisioning, or a pre-issued client token for connect-only mode. Never run commands with literal \`${ADMIN_PAT_PLACEHOLDER}\` or \`${CLIENT_TOKEN_PLACEHOLDER}\`.`,
    "4. **Servers & secrets:**",
    "   - Import existing local MCP server configs? If yes, keep original entries (`--keep-originals`) or remove duplicates after verification? **Confirm explicitly before removing originals.**",
    "   - Any new upstream MCP servers to add now? Ask for transport plus `command`/`args`/`cwd`/`env` (stdio) or `url`/`headers`/OAuth config (Streamable HTTP / SSE).",
    "   - Secrets are write-only (`GET /api/v1/secrets` returns metadata only). Reference them as `${secret:NAME}` or `${env:VAR}`; ask for values only when needed to call `PUT /api/v1/secrets/{name}`, and never print/echo them.",
    "5. **Target agents/clients (built-in + custom/other):**",
    "   - Report what `onboard --list-clients` detected and ask which to configure (all detected vs a subset via `--client <id>`).",
    "   - **Explicitly ask whether the user uses any OTHER / custom MCP-capable agent or app not in the 11 built-in clients** (e.g. custom apps/forks using Streamable HTTP/SSE like OpenCode-style configs, or stdio-only clients). If yes, ask for app name, config file path, config format (JSON/JSONC/TOML/YAML/other), protocol/transport support, auth/header convention, and desired machine/agent slug — then follow **Custom / Other Agent Fallback** below.",
    "6. **Permissions, naming & IP limits:**",
    "   - Ask **all servers (`--grant-all`) vs least privilege (deny-by-default; selected servers/tools/resources/prompts)** and explain the tradeoff: `--grant-all` is quicker for personal/trusted setups (only fills scopes with no rules yet), while least privilege limits blast radius on shared/production gateways by omitting `--grant-all` and granting explicit rules. Do **not** run `--grant-all` without explicit user approval.",
    "   - Ask preferred machine slug, agent slug(s), config entry name (default `mcp-for-mcp`), and optional `allowed_cidrs` to restrict which client IPs may use a machine's tokens.",
    "",
    "### C. Present the plan and confirm",
    "Summarize the exact planned commands, gateway URL, bind address/TLS choice, target clients (built-in + custom), permission scope, and whether original entries will be kept or removed. Wait for confirmation before making any changes.",
  ].join("\n");
}

function buildClientInterviewSection(
  options: ClientConnectPromptOptions,
  gatewayUrl: string
): string {
  const needsPermissionQuestion =
    !options.alreadyProvisioned &&
    !(options.selectedServers && options.selectedServers.length > 0);

  return [
    "## Step 0 — Before you start: inspect & interview the user",
    "**Do NOT edit client configs or create/modify entities yet.** First inspect read-only:",
    "- Check `mcp-for-mcp --version`, probe `GET " + gatewayUrl + "/healthz` and `/readyz`, and run `mcp-for-mcp onboard --list-clients` (if installed).",
    "- Treat the Starting context above as **assumptions to confirm**, not locked-in defaults. Batch only the questions you cannot infer, propose defaults, and wait for answers:",
    "  1. **Gateway URL & TLS:** Confirm the gateway URL/port (LAN IP, Tailscale `100.x` / `.ts.net`, VPN, custom hostname, HTTP vs HTTPS).",
    `  2. **Auth mode:** Provisioning (short-lived admin PAT from **Settings → API tokens**) vs connect-only (pre-issued client token). Never run commands with literal \`${ADMIN_PAT_PLACEHOLDER}\` or \`${CLIENT_TOKEN_PLACEHOLDER}\`.`,
    "  3. **Target clients (built-in + custom/other):** Report detected CLIs from `onboard --list-clients` and ask which to configure (all detected vs `--client <id>` subset). **Explicitly ask if the user uses any OTHER / custom MCP-capable agent/app not in the 11 built-in clients** (e.g. custom apps/forks using Streamable HTTP/SSE like OpenCode or stdio-only clients); if yes, ask app name, config file path, config format (JSON/JSONC/TOML/YAML/other), protocol/transport support, auth/header convention, and desired machine/agent slug, then follow **Custom / Other Agent Fallback** below.",
    needsPermissionQuestion
      ? "  4. **Permissions, naming & IP limits:** Ask **all servers (`--grant-all`) vs least privilege (deny-by-default; selected servers/tools/resources/prompts)** and explain the tradeoff before applying — do NOT run `--grant-all` without explicit OK. Confirm machine/agent slugs, entry name (default `mcp-for-mcp`), and optional `allowed_cidrs`."
      : "  4. **Naming, scope & IP limits:** Confirm the existing machine/agent target, selected servers/rules, config entry name (default `mcp-for-mcp`), and optional `allowed_cidrs`.",
    "- Summarize the exact plan (commands, endpoint URL, target clients, permission scope, backups) and confirm before executing.",
  ].join("\n");
}

function buildUndoSummarySection(localHost: boolean): string {
  return [
    "## Report Back & Undo / Revoke",
    "When finished, report exactly what changed (with all tokens/PATs/secrets redacted):",
    "- Files created/modified and their timestamped backup paths (`.mfm.bak-*`).",
    "- Machines, agents, servers, and access rules created or updated (token prefixes only — never plaintext).",
    "- Live verification output (`healthz`, `readyz`, `status`/`doctor` if local, onboarding report, and `tools/list`).",
    "- **How to undo / revoke:**",
    ...(localHost
      ? [
          "  - Undo local setup & remove background service: `mcp-for-mcp uninstall` (keeps gateway DB/data unless `--purge`).",
        ]
      : []),
    "  - Restore any manually edited client config from its `.mfm.bak-*` backup.",
    "  - Revoke client tokens in **Clients** (or `POST /api/v1/tokens/{token_id}/revoke`).",
    "  - Revoke admin PATs in **Settings → API tokens** (or `DELETE /api/v1/auth/pats/{id}`).",
  ].join("\n");
}

function buildAuthHeaderNote(
  gatewayUrl: string,
  patValue: string,
  isPlaceholder: boolean
): string {
  const placeholderHint = isPlaceholder
    ? ` (if auth is required, STOP and ask the user for an admin PAT from **Settings → API tokens** — never run with literal \`${ADMIN_PAT_PLACEHOLDER}\`)`
    : "";
  return [
    `- Gateway URL: \`${gatewayUrl}\``,
    `- Auth header: \`Authorization: Bearer ${patValue}\`${placeholderHint}`,
  ].join("\n");
}

function buildInstallInstructions(shell: PromptShell): string {
  const lines = [
    `Install \`mcp-for-mcp\` (alias \`mfm\`) from ${MFM_REPO_URL} if it is not already on PATH:`,
    "- **Any OS with `uv`:** `uv tool install mcp-for-mcp`",
  ];
  if (shell === "posix" || shell === "both") {
    lines.push(
      `- **macOS / Linux installer:** \`curl -fsSL ${MFM_REPO_URL}/releases/latest/download/install.sh | sh\``
    );
  }
  if (shell === "powershell" || shell === "both") {
    lines.push(
      `- **Windows PowerShell installer:** \`powershell -ExecutionPolicy Bypass -c "irm ${MFM_REPO_URL}/releases/latest/download/install.ps1 | iex"\``
    );
  }
  lines.push(
    `- **Source-build fallback** (requires network access and build dependencies unless already present): \`git clone ${MFM_REPO_URL}.git && cd mcp-for-mcp && bash scripts/build_dist.sh\`, then install the wheel with \`MFM_WHEEL=dist/mcp_for_mcp-*.whl ./install/install.sh\` (macOS/Linux) or \`./install/install.ps1 -WheelPath dist\\mcp_for_mcp-*.whl\` (Windows).`
  );
  return lines.join("\n");
}

function buildSetupCliCommand(
  options: BootstrapPromptOptions,
  shell: "posix" | "powershell"
): string {
  const parts = ["mcp-for-mcp setup"];
  if (options.bindPort && options.bindPort !== 8765) {
    parts.push(`--port ${options.bindPort}`);
  }
  if (options.installService === false) {
    parts.push("--no-service");
  }
  if (options.keepOriginals) {
    parts.push("--keep-originals");
  }
  if (options.machineSlug?.trim()) {
    parts.push(`--machine-slug ${quoteArg(options.machineSlug.trim(), shell)}`);
  }
  if (options.clientIds && options.clientIds.length > 0) {
    for (const cid of options.clientIds) {
      const trimmed = cid.trim();
      if (trimmed) {
        parts.push(`--client ${quoteArg(trimmed, shell)}`);
      }
    }
  }
  return parts.join(" ");
}

function buildOnboardCliCommand(
  gatewayUrl: string,
  options: {
    clientIds?: string[];
    grantAll?: boolean;
    machineSlug?: string | null;
    agentSlug?: string | null;
    serverName?: string | null;
  },
  shell: "posix" | "powershell"
): string {
  const parts = [`mcp-for-mcp onboard --url ${quoteArg(gatewayUrl, shell)}`];
  if (options.grantAll) {
    parts.push("--grant-all");
  }
  if (options.machineSlug?.trim()) {
    parts.push(`--machine-slug ${quoteArg(options.machineSlug.trim(), shell)}`);
  }
  if (options.agentSlug?.trim()) {
    parts.push(`--agent-slug ${quoteArg(options.agentSlug.trim(), shell)}`);
  }
  if (options.serverName?.trim()) {
    parts.push(`--server-name ${quoteArg(options.serverName.trim(), shell)}`);
  }
  const clientFlags = buildClientFlags(options.clientIds, shell);
  return `${parts.join(" ")}${clientFlags}`;
}

function isLoopbackHost(host?: string | null): boolean {
  if (!host) return true;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return !h || h === "127.0.0.1" || h === "::1" || h === "localhost";
}

function formatPlaceholderEnvComment(
  name: string,
  placeholder: string,
  shell: "posix" | "powershell"
): string {
  return `# ${formatEnvSet(name, placeholder, shell)}  # Replace with real value after asking the user`;
}

function buildLanConfigurationSteps(
  options: BootstrapPromptOptions,
  gatewayUrl: string,
  patValue: string,
  patIsPlaceholder: boolean,
  shell: PromptShell
): string[] {
  const rawBindHost = options.bindHost?.trim();
  const bindHost =
    !rawBindHost || isLoopbackHost(rawBindHost) ? "0.0.0.0" : rawBindHost;
  const bindPort = options.bindPort ?? 8765;
  const allowedHosts = options.allowedHosts ?? [];
  const allowedOrigins = options.allowedOrigins ?? [];
  const patchPayload = JSON.stringify(
    {
      lan_mode_enabled: true,
      bind_host: bindHost,
      bind_port: bindPort,
      ...(allowedHosts.length > 0 ? { allowed_hosts: allowedHosts } : {}),
      ...(allowedOrigins.length > 0 ? { allowed_origins: allowedOrigins } : {}),
    },
    null,
    2
  );

  const lines: string[] = [
    "",
    "### LAN Access Configuration (Required Order)",
    "1. **Set an admin password first (refuses to bind LAN without one):**",
  ];
  if (options.passwordSet) {
    lines.push("   - An admin password is already configured on this gateway.");
  } else {
    lines.push(
      "   - **STOP and ask the human** to set an admin password using `mcp-for-mcp auth set-password` (interactive, min 8 characters) or in the UI under **Settings → Admin password**. Never invent, pass in argv, or echo a password."
    );
  }
  lines.push(
    "2. **Enable LAN settings via the Admin API:**",
    ...(patIsPlaceholder
      ? [
          `   - If the gateway returns 401/403, STOP and ask the user for a short-lived admin PAT from **Settings → API tokens** — never send literal \`${ADMIN_PAT_PLACEHOLDER}\`.`,
        ]
      : []),
    ...renderRestCallBlocks(
      shell,
      {
        method: "PATCH",
        url: `${gatewayUrl}/api/v1/settings`,
        patValue,
        jsonBody: patchPayload,
      },
      "   "
    ),
    "3. **TLS / HTTPS recommendation:**",
    "   - Plain HTTP on a LAN sends tokens in cleartext. Prefer a reverse proxy with HTTPS (Tailscale Serve or Caddy) or configure `tls_enabled` + cert/key paths per `docs/LAN_HTTPS_GUIDE.md`.",
    "4. **Restart the gateway so the new bind address takes effect:**",
    "   - Background service (macOS/Linux): `mcp-for-mcp setup --refresh-service`",
    "   - Manual process (or Windows): stop and restart `mcp-for-mcp serve` (or restart the Windows scheduled task).",
  );
  if (options.candidateUrls && options.candidateUrls.length > 0) {
    lines.push(
      `   - Candidate URLs: ${options.candidateUrls.map((u) => `\`${u}\``).join(", ")}`
    );
  }
  return lines;
}

function buildVerificationLines(
  gatewayUrl: string,
  opts: {
    localHost: boolean;
    grantAll: boolean;
    configuredServerSlugs: string[];
  }
): string[] {
  const lines = [
    ...(opts.localHost ? ["- Run `mcp-for-mcp status` to check the gateway, background service, servers, and connected apps."] : []),
    "- Confirm the onboarding/setup report shows all target clients configured and verified.",
    `- Confirm \`GET ${gatewayUrl}/healthz\` and \`GET ${gatewayUrl}/readyz\` return HTTP 200 (\`status: "ok"\`).`,
  ];
  if (opts.configuredServerSlugs.length > 0 && opts.grantAll) {
    lines.push(
      `- Expect \`tools/list\` to expose tools from configured server(s): ${opts.configuredServerSlugs.map((s) => `\`${s}\``).join(", ")}. If \`0\` tools appear, investigate server startup/sync or missing access rules rather than treating it as success.`
    );
  } else if (opts.grantAll) {
    lines.push(
      "- Verify `tools/list` succeeds through the gateway (`0` tools is expected only when no upstream servers are configured yet, because access is deny-by-default)."
    );
  } else {
    lines.push(
      "- Verify `tools/list` succeeds through the gateway (`0` tools is expected under least-privilege deny-by-default until servers/tools are explicitly granted)."
    );
  }
  if (opts.localHost) {
    lines.push(
      "- Run `mcp-for-mcp doctor` (checks local CLI, env, database, vault, and port state only — never a remote gateway)."
    );
  } else {
    lines.push(
      "- Note: `mcp-for-mcp doctor` checks local CLI, env, database, vault, and port state only — never a remote gateway."
    );
  }
  return lines;
}

export function buildBootstrapPrompt(options: BootstrapPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const { value: patValue, isPlaceholder: patIsPlaceholder } = resolveAdminPat(
    options.adminPat
  );
  const { value: clientTokValue, isPlaceholder: clientTokIsPlaceholder } =
    resolveClientToken(options.clientToken);

  const isHttps = Boolean(
    options.tlsEnabled || gatewayUrl.toLowerCase().startsWith("https://")
  );
  const grantAll = options.grantAll !== false;
  const useSetupCommand =
    !isHttps &&
    (options.useSetupCommand ?? options.mode !== "connect-existing");
  const installService = options.installService !== false;
  const importLocalServers = options.importLocalServers ?? useSetupCommand;
  const configuredServerSlugs = (options.configuredServerSlugs ?? [])
    .map((s) => s.trim())
    .filter(Boolean);
  const effectiveLanBindHost = isLoopbackHost(options.bindHost)
    ? "0.0.0.0"
    : (options.bindHost?.trim() ?? "0.0.0.0");
  const hasSingleClient = Boolean(
    options.clientIds && options.clientIds.length === 1
  );
  const safeAgentSlug = hasSingleClient ? options.agentSlug : null;
  const safeConnectMachineSlug = safeAgentSlug ? options.machineSlug : null;

  const policyLabel = grantAll
    ? "Grant all servers (`--grant-all`) — tradeoff: quicker personal setup vs least privilege (deny-by-default)"
    : "Least privilege (deny-by-default; no `--grant-all`) — tradeoff: tighter blast radius, requires explicit server/tool allow rules";
  const serverNote = options.serverName?.trim()
    ? `\n- Config entry name: \`${options.serverName.trim()}\``
    : "";
  const lanNote = options.lanMode
    ? `\n- Network exposure: **LAN** (\`${effectiveLanBindHost}:${options.bindPort ?? 8765}\`${isHttps ? ", TLS enabled" : ", plain HTTP — HTTPS recommended"})`
    : `\n- Network exposure: **Local only** (\`127.0.0.1:${options.bindPort ?? 8765}\`)`;
  const clientList = SUPPORTED_CLIENTS.join(", ");

  const header = [
    "# Set up MCP for MCP on this machine",
    "",
    "## Starting context (confirm with user; adjust based on answers)",
    `- Gateway URL: \`${gatewayUrl}\`${serverNote}${lanNote}`,
    `- Permission policy (starting assumption — confirm before applying): ${policyLabel}`,
    `- Admin PAT: ${patIsPlaceholder ? `\`${ADMIN_PAT_PLACEHOLDER}\` (optional for a fresh loopback-unlocked local gateway; required for auth-protected or remote gateways — STOP and ask user if needed)` : `\`${patValue}\``}`,
    `- Built-in supported coding-agent CLIs (11 known — **NOT exhaustive**): ${clientList}`,
    "- Custom / other MCP-capable apps not listed above: **ask the user** and use **Custom / Other Agent Fallback** below.",
    `- Useful flags: \`--dry-run\` (preview without writing), \`--yes\` (non-interactive setup), \`--list-clients\` (inspect detected CLIs), \`--client <id>\` (target specific clients)`,
  ].join("\n");

  const interviewSection = buildBootstrapInterviewSection(options, gatewayUrl);
  const permissionAdjustNote = grantAll
    ? "If the user chooses least privilege instead of all servers, **omit `--grant-all`** and grant only selected servers/tools/resources/prompts via `PUT /api/v1/rules/{machine|agent}/{scope_id}` or **Clients**. Adjust `--client <id>`, `--keep-originals`, `--port <port>`, `--no-service`, `--machine-slug`, `--agent-slug`, and `--server-name` to match the user's answers."
    : "If the user chooses all servers instead of least privilege, add `--grant-all` (provisioning mode only). Otherwise keep it omitted and grant selected servers/tools/resources/prompts via `PUT /api/v1/rules/{machine|agent}/{scope_id}` or **Clients**. Adjust `--client <id>`, `--keep-originals`, `--port <port>`, `--no-service`, `--machine-slug`, `--agent-slug`, and `--server-name` to match the user's answers.";

  const conditionalLanNote = options.lanMode
    ? []
    : [
        "",
        "### If the user chooses LAN, Tailscale/VPN bind IP, or TLS during the interview",
        "- Set an admin password first (LAN/non-loopback bind refuses to start without one): ask the user to run `mcp-for-mcp auth set-password` interactively or set it in **Settings → Admin password**.",
        `- Apply settings via \`PATCH ${gatewayUrl}/api/v1/settings\` with \`{"lan_mode_enabled": true, "bind_host": "0.0.0.0" /* or specific Tailscale/VPN IP */, "bind_port": ${options.bindPort ?? 8765}, "allowed_hosts": [...]}\`.`,
        "- Prefer HTTPS via Tailscale Serve, Caddy, or `tls_enabled` + cert/key paths (see `docs/LAN_HTTPS_GUIDE.md`), then restart via `mcp-for-mcp setup --refresh-service` (or restart `mcp-for-mcp serve`).",
      ];

  const renderProvisionCmds = (active: "posix" | "powershell"): string[] => {
    const lines: string[] = [];
    if (!patIsPlaceholder) {
      lines.push(formatEnvSet("MFM_ADMIN_PAT", patValue, active));
    }
    lines.push(
      buildOnboardCliCommand(
        gatewayUrl,
        {
          clientIds: options.clientIds,
          grantAll,
          machineSlug: options.machineSlug,
          agentSlug: safeAgentSlug,
          serverName: options.serverName,
        },
        active
      )
    );
    return lines;
  };

  const renderConnectOnlyCmds = (active: "posix" | "powershell"): string[] => {
    const lines: string[] = [];
    if (!clientTokIsPlaceholder) {
      lines.push(formatEnvSet("MFM_TOKEN", clientTokValue, active));
    } else {
      lines.push(
        formatPlaceholderEnvComment("MFM_TOKEN", CLIENT_TOKEN_PLACEHOLDER, active)
      );
    }
    lines.push(
      buildOnboardCliCommand(
        gatewayUrl,
        {
          clientIds: options.clientIds,
          grantAll: false,
          machineSlug: safeConnectMachineSlug,
          agentSlug: safeAgentSlug,
          serverName: options.serverName,
        },
        active
      )
    );
    return lines;
  };

  const renderSetupCmds = (active: "posix" | "powershell"): string[] => {
    const lines: string[] = [];
    if (!patIsPlaceholder) {
      lines.push(formatEnvSet("MFM_ADMIN_PAT", patValue, active));
    }
    const baseSetup = buildSetupCliCommand(options, active);
    lines.push(`${baseSetup} --dry-run`);
    lines.push(`${baseSetup} --yes`);
    return lines;
  };

  const localInstallBlock = (indent: string): string[] => {
    if (useSetupCommand && importLocalServers) {
      return [
        `${indent}Run guided setup (starts the ${installService ? "background service" : "gateway"}, imports existing local MCP servers & secrets, connects detected apps, and verifies):`,
        ...renderShellBlocks(shell, renderSetupCmds, indent),
        `${indent}- Preview first with \`--dry-run\`; use \`mcp-for-mcp status\` to inspect or \`mcp-for-mcp uninstall\` to undo (keeps DB unless \`--purge\`).`,
        ...(shell !== "posix"
          ? [
              `${indent}- **Windows service note:** use \`install.ps1 -Service\` to register a scheduled task, then run \`mcp-for-mcp setup --no-service --yes\` (or run \`mcp-for-mcp serve\` manually).`,
            ]
          : []),
        `${indent}- If the local gateway already has an admin password set, **STOP and ask the user** for a short-lived admin PAT from **Settings → API tokens** and set \`MFM_ADMIN_PAT\` before running \`setup\`.`,
      ];
    }
    return [
      `${indent}- Check \`GET ${gatewayUrl}/healthz\`. If unreachable, start \`mcp-for-mcp serve\`${installService ? " (or enable the background service)" : ""} and wait until \`/healthz\` returns HTTP 200.`,
      ...(isHttps
        ? [
            `${indent}- Note: \`mcp-for-mcp setup\` only handles local HTTP gateways, so this HTTPS/TLS configuration uses \`mcp-for-mcp serve\` + \`mcp-for-mcp onboard\`.`,
          ]
        : []),
      `${indent}- Run deterministic onboarding:`,
      ...renderShellBlocks(shell, renderProvisionCmds, indent),
      `${indent}- Works without \`MFM_ADMIN_PAT\` on a fresh loopback-unlocked local gateway. If an admin password is already set, **STOP and ask the user** for an admin PAT first.`,
    ];
  };

  let body: string;

  if (options.mode === "install-local") {
    body = [
      "## Mode: Install gateway on this machine",
      "",
      "1. **Install the CLI/gateway (if not already installed):**",
      buildInstallInstructions(shell)
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n"),
      "",
      "2. **Start the gateway and connect your apps (after Step 0 confirmation):**",
      ...localInstallBlock("   "),
      `   - ${permissionAdjustNote}`,
      ...(options.lanMode
        ? buildLanConfigurationSteps(
            options,
            gatewayUrl,
            patValue,
            patIsPlaceholder,
            shell
          )
        : conditionalLanNote),
      "",
      "3. **Verify:**",
      ...buildVerificationLines(gatewayUrl, {
        localHost: true,
        grantAll,
        configuredServerSlugs,
      }).map((l) => `   ${l}`),
    ].join("\n");
  } else if (options.mode === "connect-existing") {
    body = [
      "## Mode: Connect this machine to an existing gateway",
      "",
      "1. **Ensure the `mcp-for-mcp` CLI (`mfm`) is installed on this machine (do NOT start a new local gateway):**",
      buildInstallInstructions(shell)
        .split("\n")
        .map((line) => `   ${line}`)
        .join("\n"),
      "",
      "2. **Run deterministic onboarding against the existing gateway:**",
      ...(clientTokIsPlaceholder
        ? [
            "   Provisioning mode (set `MFM_ADMIN_PAT` via env var — never pass credentials as CLI args; if not provided, STOP and ask the user):",
            ...renderShellBlocks(
              shell,
              (active) => [
                ...(patIsPlaceholder
                  ? [
                      formatPlaceholderEnvComment(
                        "MFM_ADMIN_PAT",
                        ADMIN_PAT_PLACEHOLDER,
                        active
                      ),
                    ]
                  : [formatEnvSet("MFM_ADMIN_PAT", patValue, active)]),
                buildOnboardCliCommand(
                  gatewayUrl,
                  {
                    clientIds: options.clientIds,
                    grantAll,
                    machineSlug: options.machineSlug,
                    agentSlug: safeAgentSlug,
                    serverName: options.serverName,
                  },
                  active
                ),
              ],
              "   "
            ),
            "   Connect-only mode (with a pre-issued client token — do NOT pass `--grant-all`):",
            ...renderShellBlocks(shell, renderConnectOnlyCmds, "   "),
          ]
        : [
            "   Connect-only mode (using the supplied client token — do NOT pass `--grant-all`):",
            ...renderShellBlocks(shell, renderConnectOnlyCmds, "   "),
          ]),
      "   - Alias `mfm onboard` is equivalent.",
      `   - ${permissionAdjustNote}`,
      "",
      "3. **Verify:**",
      ...buildVerificationLines(gatewayUrl, {
        localHost: false,
        grantAll: clientTokIsPlaceholder ? grantAll : false,
        configuredServerSlugs,
      }).map((l) => `   ${l}`),
    ].join("\n");
  } else {
    body = [
      "## Mode: Connect to existing gateway if reachable, otherwise install locally",
      "",
      `1. **Check whether a gateway is already running at \`${gatewayUrl}\`:**`,
      `   - Probe \`GET ${gatewayUrl}/healthz\`.`,
      "   - **Branch A — Gateway is reachable (prefer connecting):**",
      "     - Ensure `mcp-for-mcp` CLI is installed (do NOT start a second gateway).",
      "     - Provisioning mode (requires real `MFM_ADMIN_PAT` if password-protected — STOP and ask user if needed):",
      ...renderShellBlocks(
        shell,
        (active) => [
          ...(patIsPlaceholder
            ? [
                formatPlaceholderEnvComment(
                  "MFM_ADMIN_PAT",
                  ADMIN_PAT_PLACEHOLDER,
                  active
                ),
              ]
            : [formatEnvSet("MFM_ADMIN_PAT", patValue, active)]),
          buildOnboardCliCommand(
            gatewayUrl,
            {
              clientIds: options.clientIds,
              grantAll,
              machineSlug: options.machineSlug,
              agentSlug: safeAgentSlug,
              serverName: options.serverName,
            },
            active
          ),
        ],
        "     "
      ),
      "     - Or connect-only mode with a client token (do NOT pass `--grant-all`):",
      ...renderShellBlocks(shell, renderConnectOnlyCmds, "     "),
      "   - **Branch B — Gateway is not reachable (install locally):**",
      ...buildInstallInstructions(shell)
        .split("\n")
        .map((l) => `     ${l}`),
      ...localInstallBlock("     "),
      `     - ${permissionAdjustNote}`,
      ...(options.lanMode
        ? buildLanConfigurationSteps(
            options,
            gatewayUrl,
            patValue,
            patIsPlaceholder,
            shell
          )
        : conditionalLanNote),
      "",
      "2. **Verify:**",
      ...buildVerificationLines(gatewayUrl, {
        localHost: true,
        grantAll,
        configuredServerSlugs,
      }).map((l) => `   ${l}`),
    ].join("\n");
  }

  const onboardRules = [
    "## Onboarding Rules",
    "- **Use deterministic `mcp-for-mcp setup` / `mcp-for-mcp onboard` commands** for the 11 built-in CLIs. Do NOT manually edit built-in client config files unless the CLI is genuinely unavailable.",
    "- If manual fallback is strictly required (or for a custom/other agent), create a timestamped backup first, **merge entries** into the existing config, and **never overwrite or remove other MCP servers**.",
    "- Note: `mcp-for-mcp status` checks health and pending restarts; `mcp-for-mcp uninstall` restores moved client configs and removes the background service.",
  ].join("\n");

  const customAgentFallback = buildCustomAgentFallbackSection(
    gatewayUrl,
    patValue,
    patIsPlaceholder,
    shell,
    options.machineSlug,
    options.agentSlug
  );

  return [
    header,
    "",
    interviewSection,
    "",
    body,
    "",
    customAgentFallback,
    "",
    onboardRules,
    "",
    buildUndoSummarySection(options.mode !== "connect-existing"),
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildAddServerPrompt(options: AddServerPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const srv = options.server ?? null;
  const transport = srv?.transport ?? "stdio";
  const isUpdate = Boolean(srv?.id);

  const envResult = sanitizeRefMap(srv?.env_refs);
  const headersResult = sanitizeRefMap(srv?.headers_refs);
  const allSecretNames = Array.from(
    new Set([...envResult.secretNames, ...headersResult.secretNames])
  ).sort();
  const allRedactedKeys = [
    ...envResult.redactedKeys,
    ...headersResult.redactedKeys,
  ];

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
    if (srv?.oauth_config != null) {
      payload.oauth_config = srv.oauth_config;
    }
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
    "1. **Inspect existing servers (for idempotency):**",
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
      "2. **Ensure referenced write-only secrets exist (do NOT attempt to read secret values):**",
      `   - Referenced secret name(s): ${allSecretNames.map((n) => `\`${n}\``).join(", ")}`,
      `   - Check metadata only via \`GET ${gatewayUrl}/api/v1/secrets\` (this never returns values).`,
      "   - Only if a secret is missing AND the user explicitly supplies its value, store it via:",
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
    ...renderRestCallBlocks(
      shell,
      {
        method,
        url: `${gatewayUrl}${endpointPath}`,
        patValue,
        jsonBody: payloadJson,
      },
      "   "
    ),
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

export function buildImportServersPrompt(
  options: ImportServersPromptOptions
): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const keepFlag = options.keepOriginals ? " --keep-originals" : "";
  const sourceNote = options.sourceLabel?.trim()
    ? `\n- Source hint: ${options.sourceLabel.trim()}`
    : "";
  const countNote =
    typeof options.candidateCount === "number"
      ? `\n- Detected candidate servers: ${options.candidateCount}`
      : "";

  const commitPayload = JSON.stringify(
    {
      items: [
        {
          action: "create",
          slug: "<server-slug>",
          display_name: "<Server Display Name>",
          transport: "stdio",
          command: "<executable>",
          args: [],
          env_refs: {},
          headers_refs: {},
          enabled: true,
        },
      ],
      promote_local_secrets: [
        {
          source_id: "<source_id>",
          source_key: "<source_key>",
          field: "env_refs",
          key: "API_KEY",
          secret_name: "api_key",
        },
      ],
      create_secrets: [],
      test_before_import: false,
      commit_on_test_failure: true,
    },
    null,
    2
  );

  return [
    "# Import existing MCP servers into MCP for MCP",
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder) +
      sourceNote +
      countNote,
    "",
    "## Recommended: Automatic Local Migration (`mcp-for-mcp setup`)",
    "On the same machine as the gateway, `mcp-for-mcp setup` detects local app configs, moves servers and secrets into the encrypted vault, connects apps, and verifies tools:",
    ...renderShellBlocks(shell, (active) => [
      ...(isPlaceholder ? [] : [formatEnvSet("MFM_ADMIN_PAT", patValue, active)]),
      `mcp-for-mcp setup${keepFlag} --dry-run`,
      `mcp-for-mcp setup${keepFlag} --yes`,
    ]),
    "- Omit `--keep-originals` to remove duplicate direct entries from local apps after verification.",
    "",
    "## Alternative: Admin API Importer Workflow",
    `1. **Scan local config files:** \`GET ${gatewayUrl}/api/v1/importers/local-scan\``,
    `2. **Parse a discovered source or pasted JSON/TOML:** \`POST ${gatewayUrl}/api/v1/importers/parse\` with \`{"source_id": "<source_id>", "format": "auto"}\` or \`{"content": "<config>", "format": "auto"}\`.`,
    `3. **Commit selected servers and promote detected secrets into the vault (\`POST /api/v1/importers/commit\`):**`,
    "   - Always populate `promote_local_secrets` (for local scans) or `create_secrets` (for pasted configs) so `${secret:...}` references resolve on startup. Secrets are write-only and never printed.",
    "   ```json",
    commitPayload,
    "   ```",
    ...renderRestCallBlocks(shell, {
      method: "POST",
      url: `${gatewayUrl}/api/v1/importers/commit`,
      patValue,
      jsonBody: commitPayload,
    }),
    "",
    "## Verify",
    `- Confirm imported servers appear in \`GET ${gatewayUrl}/api/v1/servers\` and check \`GET ${gatewayUrl}/readyz\`.`,
    "- Remember access is deny-by-default: grant the imported servers to your machine/agent in **Clients** (or via `PUT /api/v1/rules/...`).",
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildPermissionsPrompt(
  options: PermissionsPromptOptions
): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const scopeType =
    options.scopeType ?? (options.agent?.id ? "agent" : "machine");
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

  const expectedVersion =
    typeof options.currentPolicyVersion === "number"
      ? options.currentPolicyVersion
      : "<POLICY_VERSION_FROM_MATRIX_GET>";

  const requestBody: Record<string, unknown> = {
    server_id: serverId,
    expected_policy_version: expectedVersion,
    rules: rulesPayload,
  };

  const contextLines: string[] = [];
  if (options.machine) {
    const cidrsText =
      options.machineAllowedCidrs && options.machineAllowedCidrs.length > 0
        ? `, allowed_cidrs: \`${options.machineAllowedCidrs.join(", ")}\``
        : "";
    const enabledText =
      typeof options.machineEnabled === "boolean"
        ? `, enabled: \`${options.machineEnabled}\``
        : "";
    contextLines.push(
      `- Machine: ${options.machine.display_name || "<machine>"} (slug: \`${options.machine.slug || "<machine-slug>"}\`, id: \`${options.machine.id || "<MACHINE_ID>"}\`${enabledText}${cidrsText})`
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
  if (options.servers && options.servers.length > 0) {
    contextLines.push(
      `- Available servers: ${options.servers.map((s) => `\`${s.slug}\` (id: \`${s.id}\`)`).join(", ")}`
    );
  }
  if (typeof options.currentPolicyVersion === "number") {
    contextLines.push(`- Current \`policy_version\`: \`${options.currentPolicyVersion}\``);
  }

  const bodyJson = JSON.stringify(requestBody, null, 2);

  const machineOpsNote =
    scopeType === "machine" && options.machine?.id
      ? [
          "",
          "## Optional Machine / Agent Management",
          `- Update machine CIDRs or kill-switch: \`PATCH ${gatewayUrl}/api/v1/machines/${options.machine.id}\` (e.g. \`{"allowed_cidrs": ["192.168.1.0/24"], "enabled": true}\`)`,
          `- Add an agent on this machine: \`POST ${gatewayUrl}/api/v1/machines/${options.machine.id}/agents\``,
        ]
      : scopeType === "agent" && options.agent?.id
        ? [
            "",
            "## Optional Agent Management",
            `- Update agent settings/discovery mode: \`PATCH ${gatewayUrl}/api/v1/agents/${options.agent.id}\``,
          ]
        : [];

  return [
    "# Configure access rules (permissions) in MCP for MCP",
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    ...(contextLines.length > 0
      ? ["", "## Current Context", ...contextLines]
      : []),
    "",
    "## How Permissions Work",
    "- Access is **deny-by-default** at both the machine ceiling and agent scope.",
    "- An agent can never call a capability denied by its parent **machine** ceiling — grant at `machine` scope first if `machine_ceiling_blocked` is true.",
    '- Allowed `capability_type` values: `"*"`, `"tool"`, `"resource"`, `"prompt"` (`target_pattern` must be `"*"` when `capability_type` is `"*"`).',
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
    ...renderRestCallBlocks(
      shell,
      {
        method: "PUT",
        url: `${gatewayUrl}/api/v1/rules/${scopeType}/${scopeId}`,
        patValue,
        jsonBody: bodyJson,
      },
      "   "
    ),
    "",
    "3. **Verify effective access with dry-run preview:**",
    `   \`POST ${gatewayUrl}/api/v1/rules/preview\` with \`{"agent_id": "${options.agent?.id || "<AGENT_ID>"}"}\`.`,
    ...machineOpsNote,
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildToolPrompt(options: ToolPromptOptions): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const kind = options.kind ?? "tool";
  const kindLabel = kind === "resource" ? "resource" : kind === "prompt" ? "prompt" : "tool";
  const { value: patValue, isPlaceholder } = resolveAdminPat(options.adminPat);
  const exposedName = options.toolName?.trim() || `<server__${kindLabel}_name>`;
  const originalName = options.originalName?.trim() || `<original_${kindLabel}_name>`;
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
          capability_type: kind,
          target_pattern: originalName,
          effect: "allow",
        },
      ],
    },
    null,
    2
  );

  const contextLines = [
    `- Exposed ${kindLabel} name: \`${exposedName}\``,
    `- Original upstream name: \`${originalName}\``,
    `- Server: \`${serverSlug}\` (id: \`${serverId}\`)`,
    ...(options.description ? [`- Description: ${options.description}`] : []),
    ...(options.agent
      ? [
          `- Preview agent context: ${options.agent.machine_display_name ? `${options.agent.machine_display_name} → ` : ""}${options.agent.display_name || options.agent.slug || agentId} (id: \`${agentId}\`)`,
        ]
      : []),
  ];

  const listEndpoint =
    kind === "resource"
      ? "resources"
      : kind === "prompt"
        ? "prompts"
        : "tools";

  return [
    `# Inspect, grant, or test ${kindLabel} \`${exposedName}\``,
    "",
    buildAuthHeaderNote(gatewayUrl, patValue, isPlaceholder),
    "",
    `## ${kindLabel.charAt(0).toUpperCase()}${kindLabel.slice(1)} Context`,
    ...contextLines,
    "",
    "## Common Actions",
    "",
    `### 1. Inspect ${kindLabel} metadata & visibility`,
    `- \`GET ${gatewayUrl}/api/v1/${listEndpoint}?server_slug=${encodeURIComponent(serverSlug)}&q=${encodeURIComponent(originalName)}${options.agent?.id ? `&preview_agent_id=${encodeURIComponent(options.agent.id)}` : ""}\``,
    "",
    "### 2. Grant or deny visibility (preserves machine ceiling)",
    `- Read current matrix and \`policy_version\`: \`GET ${gatewayUrl}/api/v1/rules/matrix?scope_type=agent&scope_id=${agentId}\``,
    `- Update rules (keep existing allowed rules for server \`${serverId}\` when replacing; set \`"effect": "allow"\` or \`"deny"\`):`,
    "  ```json",
    rulePayload,
    "  ```",
    `- Endpoint: \`PUT ${gatewayUrl}/api/v1/rules/agent/${agentId}\` (and ensure parent machine scope allows this server/${kindLabel}).`,
    ...(kind === "tool"
      ? [
          "",
          "### 3. Invoke / test via the gateway playground",
          "- **Confirm with the user before invoking any write, mutating, or destructive tool.**",
          `- \`POST ${gatewayUrl}/api/v1/tools/invoke\``,
          "  ```json",
          invokePayload,
          "  ```",
          ...renderRestCallBlocks(
            shell,
            {
              method: "POST",
              url: `${gatewayUrl}/api/v1/tools/invoke`,
              patValue,
              jsonBody: invokePayload,
            },
            "  "
          ),
        ]
      : []),
    "",
    buildSafetyConstraints(),
  ].join("\n");
}

export function buildClientConnectPrompt(
  options: ClientConnectPromptOptions
): string {
  const gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
  const shell: PromptShell = options.shell ?? "posix";
  const { value: patValue, isPlaceholder: patIsPlaceholder } = resolveAdminPat(
    options.adminPat
  );
  const { value: clientTokValue, isPlaceholder: clientTokIsPlaceholder } =
    resolveClientToken(options.clientToken);

  const mappedClientId = mapClientTypeToOnboardClientId(
    options.agent?.client_type
  );
  const effectiveClientIds =
    options.clientIds && options.clientIds.length > 0
      ? options.clientIds
      : mappedClientId
        ? [mappedClientId]
        : undefined;

  const selectedServers = options.selectedServers ?? [];
  const hasScopedServers = selectedServers.length > 0;
  const alreadyProvisioned = Boolean(options.alreadyProvisioned);
  const allowGrantAll =
    !alreadyProvisioned && !hasScopedServers && options.grantAll !== false;

  const machineSlug = options.machine?.slug?.trim() || null;
  const agentSlug = options.agent?.slug?.trim() || null;
  const hasExactlyOneClient = Boolean(
    effectiveClientIds && effectiveClientIds.length === 1
  );
  const canTargetExplicitRoute = Boolean(
    machineSlug && agentSlug && hasExactlyOneClient
  );
  const safeProvisionAgentSlug =
    agentSlug && hasExactlyOneClient ? agentSlug : null;

  const contextLines: string[] = [];
  if (options.machine) {
    const cidrText =
      options.allowedCidrs && options.allowedCidrs.length > 0
        ? `, allowed_cidrs: \`${options.allowedCidrs.join(", ")}\``
        : "";
    contextLines.push(
      `- Machine: ${options.machine.display_name || "<machine>"} (slug: \`${machineSlug || "<machine-slug>"}\`, id: \`${options.machine?.id || "<MACHINE_ID>"}\`${cidrText})`
    );
  }
  if (options.agent) {
    contextLines.push(
      `- Agent: ${options.agent.display_name || "<agent>"} (slug: \`${agentSlug || "<agent-slug>"}\`, id: \`${options.agent?.id || "<AGENT_ID>"}\`${options.agent.client_type ? `, type: \`${options.agent.client_type}\`` : ""}${options.agent.discovery_mode ? `, discovery: \`${options.agent.discovery_mode}\`` : ""})`
    );
  }
  if (hasScopedServers) {
    contextLines.push(
      `- Selected servers (${selectedServers.length}): ${selectedServers.map((s) => `\`${s.slug}\` (id: \`${s.id}\`)`).join(", ")}`
    );
  }

  const machineId = options.machine?.id || "<MACHINE_ID>";
  const agentId = options.agent?.id || "<AGENT_ID>";

  const renderConnectCmds = (active: "posix" | "powershell"): string[] => {
    const lines: string[] = [];
    if (clientTokIsPlaceholder) {
      lines.push(
        formatPlaceholderEnvComment("MFM_TOKEN", CLIENT_TOKEN_PLACEHOLDER, active)
      );
    } else {
      lines.push(formatEnvSet("MFM_TOKEN", clientTokValue, active));
    }
    lines.push(
      buildOnboardCliCommand(
        gatewayUrl,
        {
          clientIds: effectiveClientIds,
          grantAll: false,
          machineSlug: canTargetExplicitRoute ? machineSlug : null,
          agentSlug: canTargetExplicitRoute ? agentSlug : null,
          serverName: options.serverName,
        },
        active
      )
    );
    return lines;
  };

  const renderProvisionCmds = (active: "posix" | "powershell"): string[] => {
    const lines: string[] = [];
    if (patIsPlaceholder) {
      lines.push(
        formatPlaceholderEnvComment("MFM_ADMIN_PAT", ADMIN_PAT_PLACEHOLDER, active)
      );
    } else {
      lines.push(formatEnvSet("MFM_ADMIN_PAT", patValue, active));
    }
    lines.push(
      buildOnboardCliCommand(
        gatewayUrl,
        {
          clientIds: effectiveClientIds,
          grantAll: allowGrantAll,
          machineSlug,
          agentSlug: safeProvisionAgentSlug,
          serverName: options.serverName,
        },
        active
      )
    );
    return lines;
  };

  const rulePayloadLines = hasScopedServers
    ? selectedServers.map((s) =>
        JSON.stringify({
          server_id: s.id,
          rules: [
            {
              server_id: s.id,
              capability_type: "*",
              target_pattern: "*",
              effect: "allow",
            },
          ],
        })
      )
    : [];

  const apiSteps: string[] = [];
  if (!alreadyProvisioned) {
    const machinePayload = JSON.stringify({
      slug: machineSlug || "my-workstation",
      display_name: options.machine?.display_name || "My Workstation",
      ...(options.allowedCidrs && options.allowedCidrs.length > 0
        ? { allowed_cidrs: options.allowedCidrs }
        : {}),
      enabled: true,
    });
    const agentPayload = JSON.stringify({
      slug: agentSlug || mappedClientId || "my-agent",
      display_name: options.agent?.display_name || "My Agent",
      client_type: options.agent?.client_type || "custom",
      discovery_mode: options.agent?.discovery_mode || "direct",
      enabled: true,
      pinned_tools: [],
    });
    apiSteps.push(
      `1. Create/list machine: \`GET ${gatewayUrl}/api/v1/machines\` or \`POST ${gatewayUrl}/api/v1/machines\` with \`${machinePayload}\``,
      `2. Create agent under machine: \`POST ${gatewayUrl}/api/v1/machines/${machineId}/agents\` with \`${agentPayload}\``
    );
  } else {
    apiSteps.push(
      `1. Machine (\`${machineSlug || machineId}\`) and agent (\`${agentSlug || agentId}\`) are already provisioned — do NOT recreate them.`
    );
  }
  apiSteps.push(
    `2. Issue a one-time client token (shown once — never log or commit): \`POST ${gatewayUrl}/api/v1/agents/${agentId}/tokens\` with \`{"label": "agent-connect"}\``
  );
  if (hasScopedServers) {
    apiSteps.push(
      `3. Ensure scoped access rules exist for the selected servers (deny-by-default; use per-server \`server_id\` so unrelated servers are untouched):`,
      ...rulePayloadLines.map(
        (p) =>
          `   - \`PUT ${gatewayUrl}/api/v1/rules/machine/${machineId}\` and \`PUT ${gatewayUrl}/api/v1/rules/agent/${agentId}\` with \`${p}\``
      )
    );
  } else {
    apiSteps.push(
      `3. Grant access rules (deny-by-default): \`PUT ${gatewayUrl}/api/v1/rules/machine/${machineId}\` and \`PUT ${gatewayUrl}/api/v1/rules/agent/${agentId}\``
    );
  }
  apiSteps.push(
    `4. Fetch ready-to-merge config snippet (returns \`<YOUR_MFM_TOKEN>\` placeholder, never real token): \`GET ${gatewayUrl}/api/v1/agents/${agentId}/snippets?base_url=${encodeURIComponent(gatewayUrl)}\``
  );

  const primarySection = alreadyProvisioned
    ? [
        "## Recommended: Connect-Only CLI Onboarding (Preserves Existing Machine, Agent & Rules)",
        canTargetExplicitRoute
          ? `This targets the exact route \`${gatewayUrl}/p/${machineSlug}/${agentSlug}/mcp\` without creating duplicate entities or widening existing permissions (no \`--grant-all\`, no admin PAT needed when a client token is supplied):`
          : "This connects with your client token without creating duplicate entities or widening permissions (do NOT pass `--grant-all`):",
        ...renderShellBlocks(shell, renderConnectCmds),
        ...(clientTokIsPlaceholder
          ? [
              `If you do not have a client token yet, mint one via \`POST ${gatewayUrl}/api/v1/agents/${agentId}/tokens\` (requires admin PAT), or use targeted provisioning below (omits \`--grant-all\` so existing rules stay intact):`,
              ...renderShellBlocks(shell, renderProvisionCmds),
            ]
          : []),
      ]
    : [
        "## Recommended: Deterministic CLI Onboarding",
        `Use \`mcp-for-mcp onboard\` (alias \`mfm onboard\`) to provision the machine/agent/token (when given \`MFM_ADMIN_PAT\` or a loopback-unlocked local gateway), merge config into target CLI(s) (${SUPPORTED_CLIENTS.join(", ")}), and verify via MCP:`,
        ...renderShellBlocks(shell, renderProvisionCmds),
        "Connect-only alternative with a pre-issued client token (do NOT pass `--grant-all`):",
        ...renderShellBlocks(shell, renderConnectCmds),
      ];

  const clientInterview = buildClientInterviewSection(options, gatewayUrl);
  const customAgentFallback = buildCustomAgentFallbackSection(
    gatewayUrl,
    patValue,
    patIsPlaceholder,
    shell,
    machineSlug,
    agentSlug
  );
  const clientPermNote = allowGrantAll
    ? "- If the user chooses least privilege instead of all servers, **omit `--grant-all`** and grant only selected servers/tools/resources/prompts via `PUT /api/v1/rules/{machine|agent}/{scope_id}` or **Clients**. Do NOT run `--grant-all` without explicit confirmation."
    : "- Omit `--grant-all` to preserve existing/scoped permissions (or in connect-only mode).";

  return [
    "# Connect a client machine / coding agent to MCP for MCP",
    "",
    "## Starting context (confirm with user; adjust based on answers)",
    buildAuthHeaderNote(gatewayUrl, patValue, patIsPlaceholder),
    ...(contextLines.length > 0 ? contextLines : []),
    `- Built-in supported CLIs (11 known — **NOT exhaustive**): ${SUPPORTED_CLIENTS.join(", ")}. Ask about custom/other apps and use **Custom / Other Agent Fallback** below.`,
    "",
    clientInterview,
    "",
    ...primarySection,
    `- Use \`--dry-run\` to preview or \`--list-clients\` to list detected CLIs.`,
    clientPermNote,
    `- Keep credentials in \`MFM_ADMIN_PAT\` / \`MFM_TOKEN\` environment variables rather than CLI arguments. Do NOT pass \`--grant-all\` with a client token.`,
    `- Do NOT edit built-in client configs manually unless \`mcp-for-mcp onboard\` is unavailable. Always back up, merge entries, and never overwrite other MCP servers.`,
    "",
    customAgentFallback,
    "",
    "## Alternative: Admin API Provisioning & Snippet",
    ...apiSteps,
    "",
    "## Verify",
    ...buildVerificationLines(gatewayUrl, {
      localHost: false,
      grantAll: allowGrantAll || hasScopedServers,
      configuredServerSlugs: selectedServers.map((s) => s.slug),
    }),
    "",
    buildUndoSummarySection(false),
    "",
    buildSafetyConstraints(),
  ].join("\n");
}
