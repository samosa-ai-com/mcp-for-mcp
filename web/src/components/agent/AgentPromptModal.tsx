import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Bot,
  Check,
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
  detectDefaultPromptShell,
  getDefaultGatewayUrl,
  type BootstrapMode,
  type PromptShell,
} from "@/lib/agentPrompts";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { cn } from "@/lib/utils";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Checkbox, Input, Label, Select, Textarea } from "@/components/ui/field";
import { TabPanel, Tabs } from "@/components/ui/tabs";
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
  /** @deprecated Ignored; setup prompts are minimal and let the AI agent ask questions. */
  showSetupOptions?: boolean;
  /** @deprecated Ignored; setup prompts are minimal and let the AI agent ask questions. */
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
  description = "Copy this minimal prompt into Claude Code, Codex, Cursor, OpenCode, or another coding agent. The agent will inspect your setup and ask relevant questions before making changes.",
  buildPrompt,
  defaultGatewayUrl,
  candidateGatewayUrls,
  showBootstrapModes = false,
  initialBootstrapMode = "both",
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
  const shellSelectId = useId();
  const previewId = useId();
  const bootstrapTabsId = useId();
  const previewPanelId = useId();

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
  const [bindPort, setBindPort] = useState(
    initialOptions?.bindPort ?? getDefaultPort(resolvedDefaultUrl)
  );

  const [creatingPat, setCreatingPat] = useState(false);
  const [createdPatMeta, setCreatedPatMeta] = useState<CreatedPatMeta | null>(
    null
  );
  const [patError, setPatError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initRef = useRef({
    defaultGatewayUrl,
    initialBootstrapMode,
    defaultTtlHours,
    initialClientToken,
    initialOptions,
  });

  function handleClose() {
    if (createdPatMeta && !copiedPrompt) {
      pushToast(
        `Closed without copying prompt. To revoke PAT ${createdPatMeta.prefix}, go to Settings → API tokens.`
      );
    }
    onClose();
  }

  const dialogRef = useDialogFocus({ open, onClose: handleClose });

  useEffect(() => {
    initRef.current = {
      defaultGatewayUrl,
      initialBootstrapMode,
      defaultTtlHours,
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
      setBindPort(latest.initialOptions?.bindPort ?? getDefaultPort(nextUrl));
      setIncludeInitialClientToken(Boolean(latest.initialClientToken));
      setClientToken(latest.initialClientToken || "");
      setTtlHours(latest.defaultTtlHours);
      setCopied(false);
      setCopiedPrompt(false);
      setPatError(null);
    } else {
      setAdminPat("");
      setClientToken("");
      setShowPat(false);
      setShowClientToken(false);
      setCreatedPatMeta(null);
      setPatError(null);
      setCopied(false);
      setCopiedPrompt(false);
    }
  }, [open]);

  const isHttpsUrl = gatewayUrl.trim().toLowerCase().startsWith("https://");
  const defaultUseSetupCommand = initialOptions?.useSetupCommand ?? true;
  const effectiveUseSetupCommand = isHttpsUrl ? false : defaultUseSetupCommand;
  const defaultInstallService = initialOptions?.installService ?? true;
  const defaultImportLocalServers = initialOptions?.importLocalServers ?? true;
  const defaultKeepOriginals = initialOptions?.keepOriginals ?? false;
  const defaultLanMode = initialOptions?.lanMode ?? false;
  const defaultClientIds = initialOptions?.clientIds;
  const defaultGrantAll = initialOptions?.grantAll ?? true;
  const defaultServerName = initialOptions?.serverName ?? "";
  const defaultMachineSlug = initialOptions?.machineSlug ?? "";
  const defaultAgentSlug = initialOptions?.agentSlug ?? "";

  const promptText = useMemo(
    () =>
      buildPrompt({
        gatewayUrl,
        adminPat,
        clientToken: showClientTokenField ? clientToken : "",
        bootstrapMode,
        shell,
        useSetupCommand: effectiveUseSetupCommand,
        installService: defaultInstallService,
        importLocalServers: defaultImportLocalServers,
        keepOriginals: defaultKeepOriginals,
        lanMode: defaultLanMode,
        bindPort,
        clientIds: defaultClientIds ?? [],
        grantAll: defaultGrantAll,
        serverName: defaultServerName,
        machineSlug: defaultMachineSlug,
        agentSlug: defaultAgentSlug,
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
      defaultInstallService,
      defaultImportLocalServers,
      defaultKeepOriginals,
      defaultLanMode,
      bindPort,
      defaultClientIds,
      defaultGrantAll,
      defaultServerName,
      defaultMachineSlug,
      defaultAgentSlug,
    ]
  );

  if (!open) return null;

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
      setCopiedPrompt(false);
      pushToast(
        `Admin PAT created (${response.pat.token_prefix}). Shown once — revoke anytime in Settings → API tokens.`
      );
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
      setCopiedPrompt(true);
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

  const previewContent = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={previewId}>Prompt preview</Label>
          {!hasPat && (
            <span className="text-xs text-muted-foreground">
              Uses <code className="font-mono">{ADMIN_PAT_PLACEHOLDER}</code>
            </span>
          )}
        </div>
        {showShellSelector && (
          <div className="flex items-center gap-1.5">
            <Label
              htmlFor={shellSelectId}
              className="text-xs font-normal text-muted-foreground"
            >
              Shell
            </Label>
            <Select
              id={shellSelectId}
              value={shell}
              onChange={(e) => setShell(e.target.value as PromptShell)}
              aria-label="Shell syntax"
              controlSize="sm"
              className="w-auto"
            >
              {SHELL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>
        )}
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
    </>
  );

  const modalContent = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 backdrop-blur-xs sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          handleClose();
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
            onClick={handleClose}
            aria-label="Close prompt modal"
            className="shrink-0"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 sm:space-y-3.5 sm:px-5 sm:py-4">
          {/* Zone 1: Setup mode */}
          {showBootstrapModes && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Setup mode
              </span>
              <Tabs
                idPrefix={bootstrapTabsId}
                label="Bootstrap setup mode"
                value={bootstrapMode}
                onValueChange={setBootstrapMode}
                items={BOOTSTRAP_MODE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                  panelId: previewPanelId,
                }))}
              />
            </div>
          )}

          {/* Zone 2: Gateway URL */}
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
          {showBootstrapModes ? (
            <TabPanel
              id={previewPanelId}
              labelledBy={`${bootstrapTabsId}-tab-${bootstrapMode}`}
              className="space-y-1.5"
            >
              {previewContent}
            </TabPanel>
          ) : (
            <div className="space-y-1.5">{previewContent}</div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-3 sm:px-5">
          <p className="text-xs text-muted-foreground">
            {createdPatMeta && !copiedPrompt
              ? `PAT ${createdPatMeta.prefix} won't be shown again — copy the prompt or revoke it in Settings → API tokens.`
              : "Tokens stay in memory only and clear on close."}
          </p>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={handleClose}>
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
  /** @deprecated Ignored; setup prompts are minimal and let the AI agent ask questions. */
  showSetupOptions?: boolean;
  /** @deprecated Ignored; setup prompts are minimal and let the AI agent ask questions. */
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
