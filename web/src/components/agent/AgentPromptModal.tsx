import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  X,
} from "lucide-react";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import {
  ADMIN_PAT_PLACEHOLDER,
  CLIENT_TOKEN_PLACEHOLDER,
  SUPPORTED_CLIENTS,
  detectDefaultPromptShell,
  getDefaultGatewayUrl,
  type BootstrapMode,
  type PromptShell,
} from "@/lib/agentPrompts";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Checkbox, Input, Label, Select, Textarea } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Tabs } from "@/components/ui/tabs";
import { pushToast } from "@/components/ui/toast";

type AdminPatCreateResponse = ApiSchemas["AdminPatCreateResponse"];

export const ADMIN_PATS_CHANGED_EVENT = "mfm:admin-pats-changed";

const BOOTSTRAP_MODE_OPTIONS: Array<{ value: BootstrapMode; label: string }> = [
  { value: "install-local", label: "Install gateway on this machine" },
  { value: "connect-existing", label: "Connect this machine to an existing gateway" },
  { value: "both", label: "Both" },
];

const SHELL_OPTIONS: Array<{ value: PromptShell; label: string }> = [
  { value: "posix", label: "macOS / Linux (sh)" },
  { value: "powershell", label: "Windows (PowerShell)" },
  { value: "both", label: "Both" },
];

const TTL_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 24, label: "24 hours" },
  { value: 168, label: "7 days (168h)" },
  { value: 720, label: "30 days (720h)" },
];

export interface CandidateGatewayUrl {
  label: string;
  url: string;
  kind: string;
}

export interface AgentPromptBuildContext {
  gatewayUrl: string;
  adminPat: string;
  clientToken: string;
  bootstrapMode: BootstrapMode;
  shell: PromptShell;
  useSetupCommand: boolean;
  installService: boolean;
  importLocalServers: boolean;
  keepOriginals: boolean;
  lanMode: boolean;
  bindPort: number;
  clientIds: string[];
  grantAll: boolean;
  serverName: string;
  machineSlug: string;
  agentSlug: string;
}

export interface AgentPromptModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  buildPrompt: (ctx: AgentPromptBuildContext) => string;
  defaultGatewayUrl?: string;
  candidateGatewayUrls?: CandidateGatewayUrl[];
  showBootstrapModes?: boolean;
  initialBootstrapMode?: BootstrapMode;
  showSetupOptions?: boolean;
  defaultSetupOptionsExpanded?: boolean;
  showShellSelector?: boolean;
  showClientTokenField?: boolean;
  initialClientToken?: string;
  initialOptions?: Partial<AgentPromptBuildContext>;
  authRequired?: boolean;
  patLabel?: string;
  defaultTtlHours?: number;
  onPatCreated?: (response: AdminPatCreateResponse) => void;
}

interface CreatedPatMeta {
  prefix: string;
  label: string;
  expiresAt: string | null;
}

function getDefaultPort(url: string): number {
  try {
    const parsed = new URL(url);
    if (parsed.port) {
      const n = Number.parseInt(parsed.port, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 65535) return n;
    }
    return 8765;
  } catch {
    return 8765;
  }
}

export function AgentPromptModal({
  open,
  onClose,
  title = "Prompt for your AI agent",
  description = "Copy this prompt into Claude Code, Codex, Cursor, OpenCode, or another coding agent.",
  buildPrompt,
  defaultGatewayUrl,
  candidateGatewayUrls,
  showBootstrapModes = false,
  initialBootstrapMode = "both",
  showSetupOptions = false,
  defaultSetupOptionsExpanded = false,
  showShellSelector = true,
  showClientTokenField = false,
  initialClientToken = "",
  initialOptions,
  authRequired,
  patLabel = "agent-prompt",
  defaultTtlHours = 24,
  onPatCreated,
}: AgentPromptModalProps) {
  const titleId = useId();
  const gatewayUrlId = useId();
  const patInputId = useId();
  const clientTokenInputId = useId();
  const ttlSelectId = useId();
  const previewId = useId();
  const portInputId = useId();
  const serverNameId = useId();
  const machineSlugId = useId();
  const agentSlugId = useId();

  const resolvedDefaultUrl =
    initialOptions?.gatewayUrl ?? defaultGatewayUrl ?? getDefaultGatewayUrl();

  const [gatewayUrl, setGatewayUrl] = useState(resolvedDefaultUrl);
  // Strictly in-memory only — never persisted to localStorage/sessionStorage.
  const [adminPat, setAdminPat] = useState("");
  const [clientToken, setClientToken] = useState("");
  const [includeInitialClientToken, setIncludeInitialClientToken] = useState(
    Boolean(initialClientToken)
  );
  const [showPat, setShowPat] = useState(false);
  const [showClientToken, setShowClientToken] = useState(false);
  const [ttlHours, setTtlHours] = useState(defaultTtlHours);
  const [bootstrapMode, setBootstrapMode] = useState<BootstrapMode>(
    initialOptions?.bootstrapMode ?? initialBootstrapMode
  );
  const [shell, setShell] = useState<PromptShell>(
    () => initialOptions?.shell ?? detectDefaultPromptShell()
  );
  const [useSetupCommand, setUseSetupCommand] = useState(
    initialOptions?.useSetupCommand ?? true
  );
  const [installService, setInstallService] = useState(
    initialOptions?.installService ?? true
  );
  const [importLocalServers, setImportLocalServers] = useState(
    initialOptions?.importLocalServers ?? true
  );
  const [keepOriginals, setKeepOriginals] = useState(
    initialOptions?.keepOriginals ?? false
  );
  const [lanMode, setLanMode] = useState(initialOptions?.lanMode ?? false);
  const [bindPort, setBindPort] = useState(
    initialOptions?.bindPort ?? getDefaultPort(resolvedDefaultUrl)
  );
  const [clientIds, setClientIds] = useState<string[]>(
    initialOptions?.clientIds ?? []
  );
  const [grantAll, setGrantAll] = useState(initialOptions?.grantAll ?? true);
  const [serverName, setServerName] = useState(
    initialOptions?.serverName ?? ""
  );
  const [machineSlug, setMachineSlug] = useState(
    initialOptions?.machineSlug ?? ""
  );
  const [agentSlug, setAgentSlug] = useState(initialOptions?.agentSlug ?? "");
  const [setupExpanded, setSetupExpanded] = useState(
    defaultSetupOptionsExpanded
  );
  const [advancedExpanded, setAdvancedExpanded] = useState(
    Boolean(
      initialOptions?.serverName ||
        initialOptions?.machineSlug ||
        initialOptions?.agentSlug
    )
  );

  const [creatingPat, setCreatingPat] = useState(false);
  const [createdPatMeta, setCreatedPatMeta] = useState<CreatedPatMeta | null>(
    null
  );
  const [patError, setPatError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initRef = useRef({
    defaultGatewayUrl,
    initialBootstrapMode,
    defaultTtlHours,
    defaultSetupOptionsExpanded,
    initialClientToken,
    initialOptions,
  });
  const dialogRef = useDialogFocus({ open, onClose });

  useEffect(() => {
    initRef.current = {
      defaultGatewayUrl,
      initialBootstrapMode,
      defaultTtlHours,
      defaultSetupOptionsExpanded,
      initialClientToken,
      initialOptions,
    };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      setAdminPat("");
      setClientToken("");
      setShowPat(false);
      setShowClientToken(false);
      setCreatedPatMeta(null);
      setPatError(null);
    };
  }, []);

  useEffect(() => {
    if (open) {
      const latest = initRef.current;
      const nextUrl =
        latest.initialOptions?.gatewayUrl ??
        latest.defaultGatewayUrl ??
        getDefaultGatewayUrl();
      setGatewayUrl(nextUrl);
      setBootstrapMode(
        latest.initialOptions?.bootstrapMode ?? latest.initialBootstrapMode
      );
      setShell(latest.initialOptions?.shell ?? detectDefaultPromptShell());
      setUseSetupCommand(latest.initialOptions?.useSetupCommand ?? true);
      setInstallService(latest.initialOptions?.installService ?? true);
      setImportLocalServers(latest.initialOptions?.importLocalServers ?? true);
      setKeepOriginals(latest.initialOptions?.keepOriginals ?? false);
      setLanMode(latest.initialOptions?.lanMode ?? false);
      setBindPort(latest.initialOptions?.bindPort ?? getDefaultPort(nextUrl));
      setClientIds(latest.initialOptions?.clientIds ?? []);
      setGrantAll(latest.initialOptions?.grantAll ?? true);
      setServerName(latest.initialOptions?.serverName ?? "");
      setMachineSlug(latest.initialOptions?.machineSlug ?? "");
      setAgentSlug(latest.initialOptions?.agentSlug ?? "");
      setSetupExpanded(latest.defaultSetupOptionsExpanded);
      setAdvancedExpanded(
        Boolean(
          latest.initialOptions?.serverName ||
            latest.initialOptions?.machineSlug ||
            latest.initialOptions?.agentSlug
        )
      );
      setIncludeInitialClientToken(Boolean(latest.initialClientToken));
      setClientToken(latest.initialClientToken || "");
      setTtlHours(latest.defaultTtlHours);
      setCopied(false);
      setPatError(null);
    } else {
      setAdminPat("");
      setClientToken("");
      setShowPat(false);
      setShowClientToken(false);
      setCreatedPatMeta(null);
      setPatError(null);
      setCopied(false);
    }
  }, [open]);

  const isHttpsUrl = gatewayUrl.trim().toLowerCase().startsWith("https://");
  const effectiveUseSetupCommand = isHttpsUrl ? false : useSetupCommand;

  const promptText = useMemo(
    () =>
      buildPrompt({
        gatewayUrl,
        adminPat,
        clientToken: showClientTokenField ? clientToken : "",
        bootstrapMode,
        shell,
        useSetupCommand: effectiveUseSetupCommand,
        installService,
        importLocalServers,
        keepOriginals,
        lanMode,
        bindPort,
        clientIds,
        grantAll,
        serverName,
        machineSlug,
        agentSlug,
      }),
    [
      buildPrompt,
      gatewayUrl,
      adminPat,
      showClientTokenField,
      clientToken,
      bootstrapMode,
      shell,
      effectiveUseSetupCommand,
      installService,
      importLocalServers,
      keepOriginals,
      lanMode,
      bindPort,
      clientIds,
      grantAll,
      serverName,
      machineSlug,
      agentSlug,
    ]
  );

  if (!open) return null;

  function toggleClientId(id: string) {
    setClientIds((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]
    );
  }

  async function handleCreatePat() {
    if (creatingPat) return;
    setCreatingPat(true);
    setPatError(null);
    try {
      const response = await api.post<AdminPatCreateResponse>(
        "/api/v1/auth/pats",
        {
          label: patLabel,
          ttl_hours: ttlHours,
        }
      );
      if (!mountedRef.current) return;
      setAdminPat(response.token);
      setCreatedPatMeta({
        prefix: response.pat.token_prefix,
        label: response.pat.label,
        expiresAt: response.pat.expires_at,
      });
      pushToast("Admin PAT created (shown once)");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(ADMIN_PATS_CHANGED_EVENT));
      }
      onPatCreated?.(response);
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Failed to create admin PAT.";
      setPatError(message);
      pushToast(message, "destructive");
    } finally {
      if (mountedRef.current) {
        setCreatingPat(false);
      }
    }
  }

  async function handleCopyPrompt() {
    const result = await copyToClipboard(promptText, {
      label: "prompt",
      silent: true,
    });
    if (result.ok) {
      pushToast("Prompt copied");
      setCopied(true);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 2000);
    } else {
      pushToast(
        result.error ?? "Copy failed. Copy it manually.",
        "destructive"
      );
    }
  }

  const hasPat = Boolean(adminPat.trim());
  const hasClientToken = Boolean(clientToken.trim());
  const summaryPills: string[] = [];
  if (showSetupOptions) {
    summaryPills.push(
      effectiveUseSetupCommand && bootstrapMode !== "connect-existing"
        ? "Setup CLI"
        : "Onboard CLI"
    );
    summaryPills.push(`${lanMode ? "LAN" : "Local"} :${bindPort}`);
    summaryPills.push(grantAll ? "Grant all" : "Least privilege");
    if (clientIds.length > 0) {
      summaryPills.push(`${clientIds.length} client(s)`);
    }
  }
  if (showShellSelector) {
    summaryPills.push(
      shell === "powershell"
        ? "PowerShell"
        : shell === "both"
          ? "sh + PowerShell"
          : "sh"
    );
  }

  const modalContent = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 backdrop-blur-xs sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-border bg-card text-card-foreground shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3 sm:px-5 sm:py-4">
          <div className="flex min-w-0 items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary text-primary">
              <Bot className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold tracking-tight">
                {title}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close prompt modal"
            className="shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 sm:space-y-3.5 sm:px-5 sm:py-4">
          {/* Zone 1: Goal & Platform bar */}
          {showBootstrapModes && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Setup mode
              </span>
              <Tabs
                label="Bootstrap setup mode"
                value={bootstrapMode}
                onValueChange={setBootstrapMode}
                items={BOOTSTRAP_MODE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
              />
            </div>
          )}

          {showShellSelector && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Shell / platform
              </span>
              <SegmentedControl
                label="Shell syntax"
                value={shell}
                onValueChange={setShell}
                options={SHELL_OPTIONS}
              />
            </div>
          )}

          {/* Zone 2: Gateway URL & Setup options */}
          <div className="space-y-1.5">
            <Label htmlFor={gatewayUrlId} className="block">
              Gateway URL
            </Label>
            <Input
              id={gatewayUrlId}
              type="url"
              value={gatewayUrl}
              onChange={(e) => setGatewayUrl(e.target.value)}
              placeholder="http://127.0.0.1:8765"
              mono
            />
            {candidateGatewayUrls && candidateGatewayUrls.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {candidateGatewayUrls.map((c) => (
                  <button
                    key={c.url}
                    type="button"
                    onClick={() => {
                      setGatewayUrl(c.url);
                      setBindPort(getDefaultPort(c.url));
                    }}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 font-mono text-xs transition-colors",
                      gatewayUrl === c.url
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {c.label}: {c.url}
                  </button>
                ))}
              </div>
            )}
          </div>

          {showSetupOptions && (
            <div className="rounded-lg border border-border bg-muted/20">
              <button
                type="button"
                aria-expanded={setupExpanded}
                onClick={() => setSetupExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-semibold text-foreground"
              >
                <span>Setup options</span>
                {setupExpanded ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
              </button>

              {setupExpanded && (
                <div className="space-y-4 border-t border-border/60 px-3.5 py-3 text-xs">
                  {bootstrapMode !== "connect-existing" && (
                    <div className="space-y-2">
                      <Label className="flex cursor-pointer items-start gap-2 font-normal">
                        <Checkbox
                          className="mt-0.5"
                          disabled={isHttpsUrl}
                          checked={!isHttpsUrl && useSetupCommand && installService}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setUseSetupCommand(checked);
                            setInstallService(checked);
                            setImportLocalServers(checked);
                          }}
                        />
                        <span>
                          Install as background service &amp; import existing
                          local app servers (
                          <code className="font-mono">mcp-for-mcp setup</code>)
                          {isHttpsUrl && (
                            <span className="mt-0.5 block text-muted-foreground">
                              HTTPS gateways use serve + onboard (setup is local
                              HTTP only).
                            </span>
                          )}
                        </span>
                      </Label>

                      {!isHttpsUrl && useSetupCommand && importLocalServers && (
                        <Label className="ml-6 flex cursor-pointer items-start gap-2 font-normal text-muted-foreground">
                          <Checkbox
                            className="mt-0.5"
                            checked={keepOriginals}
                            onChange={(e) => setKeepOriginals(e.target.checked)}
                          />
                          <span>
                            Keep original server entries in local apps (
                            <code className="font-mono">--keep-originals</code>)
                          </span>
                        </Label>
                      )}

                      <div className="flex flex-wrap items-center gap-3 pt-1">
                        <div className="space-y-1">
                          <span className="block text-xs font-medium text-muted-foreground">
                            Exposure
                          </span>
                          <SegmentedControl
                            label="Network exposure"
                            value={lanMode ? "lan" : "local"}
                            onValueChange={(v) => setLanMode(v === "lan")}
                            options={[
                              { value: "local", label: "Local only" },
                              { value: "lan", label: "LAN (0.0.0.0)" },
                            ]}
                          />
                        </div>
                        <div className="w-28 space-y-1">
                          <Label htmlFor={portInputId}>Port</Label>
                          <Input
                            id={portInputId}
                            type="number"
                            min={1}
                            max={65535}
                            controlSize="sm"
                            mono
                            value={bindPort}
                            onChange={(e) => {
                              const parsed = Number.parseInt(
                                e.target.value,
                                10
                              );
                              if (
                                Number.isFinite(parsed) &&
                                parsed >= 1 &&
                                parsed <= 65535
                              ) {
                                setBindPort(parsed);
                              }
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-foreground">
                        Target clients
                      </span>
                      {clientIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setClientIds([])}
                          className="text-xs text-primary underline"
                        >
                          All detected
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {SUPPORTED_CLIENTS.map((cid) => {
                        const active = clientIds.includes(cid);
                        return (
                          <button
                            key={cid}
                            type="button"
                            aria-pressed={active}
                            onClick={() => toggleClientId(cid)}
                            className={cn(
                              "rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                              active
                                ? "border-primary bg-primary-action text-primary-foreground"
                                : "border-border bg-card text-muted-foreground hover:text-foreground"
                            )}
                          >
                            {cid}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <span className="block font-medium text-foreground">
                      Permission policy
                    </span>
                    <SegmentedControl
                      label="Permission policy"
                      value={grantAll ? "grant_all" : "least_privilege"}
                      onValueChange={(v) => setGrantAll(v === "grant_all")}
                      options={[
                        {
                          value: "grant_all",
                          label: "Grant all (--grant-all)",
                        },
                        {
                          value: "least_privilege",
                          label: "Least privilege (deny-by-default)",
                        },
                      ]}
                    />
                  </div>

                  <div>
                    <button
                      type="button"
                      aria-expanded={advancedExpanded}
                      onClick={() => setAdvancedExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {advancedExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5" />
                      )}
                      Advanced slugs &amp; entry name
                    </button>
                    {advancedExpanded && (
                      <div className="mt-2 grid gap-2 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Label htmlFor={serverNameId}>Server entry name</Label>
                          <Input
                            id={serverNameId}
                            controlSize="sm"
                            mono
                            value={serverName}
                            onChange={(e) => setServerName(e.target.value)}
                            placeholder="mcp-for-mcp"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={machineSlugId}>Machine slug</Label>
                          <Input
                            id={machineSlugId}
                            controlSize="sm"
                            mono
                            value={machineSlug}
                            onChange={(e) => setMachineSlug(e.target.value)}
                            placeholder="my-workstation"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={agentSlugId}>Agent slug</Label>
                          <Input
                            id={agentSlugId}
                            controlSize="sm"
                            mono
                            value={agentSlug}
                            onChange={(e) => setAgentSlug(e.target.value)}
                            placeholder="claude-desktop"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Zone 3: Auth (in-memory only) */}
          <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3 sm:p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={patInputId}>
                Admin PAT{" "}
                <span className="font-normal text-muted-foreground">
                  (
                  {authRequired === true
                    ? "required for this gateway"
                    : "optional"}
                  , kept in memory only, cleared when closed)
                </span>
              </Label>

              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={ttlSelectId} className="sr-only">
                  PAT expiration
                </Label>
                <Select
                  id={ttlSelectId}
                  value={ttlHours}
                  onChange={(e) => setTtlHours(Number(e.target.value))}
                  disabled={creatingPat}
                  aria-label="PAT expiration"
                  controlSize="sm"
                  className="w-auto"
                >
                  {TTL_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={creatingPat}
                  onClick={() => void handleCreatePat()}
                >
                  {creatingPat ? (
                    <>
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin"
                        aria-hidden="true"
                      />
                      Creating…
                    </>
                  ) : (
                    <>
                      <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                      Create admin PAT
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Input
                id={patInputId}
                type={showPat ? "text" : "password"}
                value={adminPat}
                onChange={(e) => {
                  setAdminPat(e.target.value);
                  if (!e.target.value) setCreatedPatMeta(null);
                }}
                placeholder={`Optional, keeps ${ADMIN_PAT_PLACEHOLDER}`}
                autoComplete="off"
                spellCheck={false}
                mono
                className="min-w-0 flex-1"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={showPat ? "Hide admin PAT" : "Show admin PAT"}
                onClick={() => setShowPat((prev) => !prev)}
                className="shrink-0"
              >
                {showPat ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
              {hasPat && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAdminPat("");
                    setCreatedPatMeta(null);
                  }}
                >
                  Clear
                </Button>
              )}
            </div>

            {showClientTokenField && (
              <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor={clientTokenInputId}>
                    Client token{" "}
                    <span className="font-normal text-muted-foreground">
                      (optional, connect-only MFM_TOKEN, memory only)
                    </span>
                  </Label>
                  {initialClientToken && (
                    <Label className="flex cursor-pointer items-center gap-1.5 text-xs font-normal text-muted-foreground">
                      <Checkbox
                        checked={includeInitialClientToken}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setIncludeInitialClientToken(checked);
                          setClientToken(checked ? initialClientToken : "");
                        }}
                      />
                      Include issued token
                    </Label>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    id={clientTokenInputId}
                    type={showClientToken ? "text" : "password"}
                    value={clientToken}
                    onChange={(e) => setClientToken(e.target.value)}
                    placeholder={`Optional, keeps ${CLIENT_TOKEN_PLACEHOLDER}`}
                    autoComplete="off"
                    spellCheck={false}
                    mono
                    className="min-w-0 flex-1"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label={
                      showClientToken ? "Hide client token" : "Show client token"
                    }
                    onClick={() => setShowClientToken((prev) => !prev)}
                    className="shrink-0"
                  >
                    {showClientToken ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </Button>
                  {hasClientToken && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setClientToken("");
                        setIncludeInitialClientToken(false);
                      }}
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </div>
            )}

            <div className="flex items-start gap-2 rounded-md border border-status-degraded/35 bg-status-degraded/10 px-3 py-2 text-xs text-status-degraded">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
              />
              <div className="space-y-0.5">
                {createdPatMeta ? (
                  <>
                    <p className="font-semibold">
                      PAT created ({createdPatMeta.prefix}). Shown once only.
                    </p>
                    <p>
                      This token grants admin API access and is never stored in
                      browser storage. Revoke it anytime under{" "}
                      <strong>Settings → API tokens</strong>.
                    </p>
                  </>
                ) : (
                  <p>
                    <strong>Admin API warning:</strong> An admin PAT can
                    configure servers, machines, tokens, and rules, and can
                    write secrets (secret values remain unreadable). Never
                    commit tokens or paste them into public chats.
                  </p>
                )}
              </div>
            </div>

            {patError && (
              <p role="alert" className="text-xs text-status-failed">
                {patError}
              </p>
            )}
          </div>

          {/* Zone 4: Live preview */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={previewId}>Prompt preview</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                {summaryPills.map((pill) => (
                  <Badge key={pill} variant="outline" className="text-xs">
                    {pill}
                  </Badge>
                ))}
                {!hasPat && (
                  <span className="text-xs text-muted-foreground">
                    Uses <code className="font-mono">{ADMIN_PAT_PLACEHOLDER}</code>
                  </span>
                )}
              </div>
            </div>
            <Textarea
              id={previewId}
              readOnly
              value={promptText}
              aria-label="Generated AI agent prompt"
              rows={11}
              onFocus={(e) => e.currentTarget.select()}
              mono
              className="leading-relaxed"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-3 sm:px-5">
          <p className="text-xs text-muted-foreground">
            Tokens stay in memory only and clear on close.
          </p>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleCopyPrompt()}
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  Prompt copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy prompt
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") {
    return modalContent;
  }

  return createPortal(modalContent, document.body);
}

export interface AgentPromptButtonProps {
  label?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
  disabled?: boolean;
  modalTitle?: string;
  modalDescription?: string;
  buildPrompt: AgentPromptModalProps["buildPrompt"];
  defaultGatewayUrl?: string;
  candidateGatewayUrls?: CandidateGatewayUrl[];
  showBootstrapModes?: boolean;
  initialBootstrapMode?: BootstrapMode;
  showSetupOptions?: boolean;
  defaultSetupOptionsExpanded?: boolean;
  showShellSelector?: boolean;
  showClientTokenField?: boolean;
  initialClientToken?: string;
  initialOptions?: Partial<AgentPromptBuildContext>;
  authRequired?: boolean;
  patLabel?: string;
  defaultTtlHours?: number;
  onPatCreated?: AgentPromptModalProps["onPatCreated"];
  "aria-label"?: string;
}

export function AgentPromptButton({
  label = "Copy prompt for AI",
  variant = "outline",
  size = "sm",
  className,
  disabled,
  modalTitle,
  modalDescription,
  buildPrompt,
  defaultGatewayUrl,
  candidateGatewayUrls,
  showBootstrapModes,
  initialBootstrapMode,
  showSetupOptions,
  defaultSetupOptionsExpanded,
  showShellSelector,
  showClientTokenField,
  initialClientToken,
  initialOptions,
  authRequired,
  patLabel,
  defaultTtlHours,
  onPatCreated,
  "aria-label": ariaLabel,
}: AgentPromptButtonProps) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        disabled={disabled}
        className={cn("gap-1.5", className)}
        aria-label={ariaLabel}
        onClick={() => setOpen(true)}
      >
        <Bot className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{label}</span>
      </Button>
      {open && (
        <AgentPromptModal
          open={open}
          onClose={() => setOpen(false)}
          title={modalTitle}
          description={modalDescription}
          buildPrompt={buildPrompt}
          defaultGatewayUrl={defaultGatewayUrl}
          candidateGatewayUrls={candidateGatewayUrls}
          showBootstrapModes={showBootstrapModes}
          initialBootstrapMode={initialBootstrapMode}
          showSetupOptions={showSetupOptions}
          defaultSetupOptionsExpanded={defaultSetupOptionsExpanded}
          showShellSelector={showShellSelector}
          showClientTokenField={showClientTokenField}
          initialClientToken={initialClientToken}
          initialOptions={initialOptions}
          authRequired={authRequired}
          patLabel={patLabel}
          defaultTtlHours={defaultTtlHours}
          onPatCreated={onPatCreated}
        />
      )}
    </>
  );
}
