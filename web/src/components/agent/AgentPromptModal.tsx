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
  getDefaultGatewayUrl,
  type BootstrapMode,
} from "@/lib/agentPrompts";
import { copyToClipboard } from "@/lib/clipboard";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { cn } from "@/lib/utils";
import { Button, type ButtonProps } from "@/components/ui/button";
import { pushToast } from "@/components/ui/toast";

type AdminPatCreateResponse = ApiSchemas["AdminPatCreateResponse"];

export const ADMIN_PATS_CHANGED_EVENT = "mfm:admin-pats-changed";

const BOOTSTRAP_MODE_OPTIONS: Array<{ value: BootstrapMode; label: string }> = [
  { value: "install-local", label: "Install gateway on this machine" },
  { value: "connect-existing", label: "Connect this machine to an existing gateway" },
  { value: "both", label: "Both" },
];

const TTL_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 24, label: "24 hours" },
  { value: 168, label: "7 days (168h)" },
  { value: 720, label: "30 days (720h)" },
];

export interface AgentPromptBuildContext {
  gatewayUrl: string;
  adminPat: string;
  bootstrapMode: BootstrapMode;
}

export interface AgentPromptModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  buildPrompt: (ctx: AgentPromptBuildContext) => string;
  defaultGatewayUrl?: string;
  showBootstrapModes?: boolean;
  initialBootstrapMode?: BootstrapMode;
  patLabel?: string;
  defaultTtlHours?: number;
  onPatCreated?: (response: AdminPatCreateResponse) => void;
}

interface CreatedPatMeta {
  prefix: string;
  label: string;
  expiresAt: string | null;
}

export function AgentPromptModal({
  open,
  onClose,
  title = "Prompt for your AI agent",
  description = "Copy this prompt into Claude Code, Codex, Cursor, OpenCode, or another coding agent.",
  buildPrompt,
  defaultGatewayUrl,
  showBootstrapModes = false,
  initialBootstrapMode = "both",
  patLabel = "agent-prompt",
  defaultTtlHours = 24,
  onPatCreated,
}: AgentPromptModalProps) {
  const titleId = useId();
  const gatewayUrlId = useId();
  const patInputId = useId();
  const ttlSelectId = useId();
  const previewId = useId();

  const [gatewayUrl, setGatewayUrl] = useState(
    () => defaultGatewayUrl ?? getDefaultGatewayUrl()
  );
  // Strictly in-memory only — never persisted to localStorage/sessionStorage.
  const [adminPat, setAdminPat] = useState("");
  const [showPat, setShowPat] = useState(false);
  const [ttlHours, setTtlHours] = useState(defaultTtlHours);
  const [bootstrapMode, setBootstrapMode] =
    useState<BootstrapMode>(initialBootstrapMode);
  const [creatingPat, setCreatingPat] = useState(false);
  const [createdPatMeta, setCreatedPatMeta] = useState<CreatedPatMeta | null>(
    null
  );
  const [patError, setPatError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useDialogFocus({ open, onClose });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      setAdminPat("");
      setShowPat(false);
      setCreatedPatMeta(null);
      setPatError(null);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setGatewayUrl(defaultGatewayUrl ?? getDefaultGatewayUrl());
      setBootstrapMode(initialBootstrapMode);
      setTtlHours(defaultTtlHours);
      setCopied(false);
      setPatError(null);
    } else {
      setAdminPat("");
      setShowPat(false);
      setCreatedPatMeta(null);
      setPatError(null);
      setCopied(false);
    }
  }, [open, defaultGatewayUrl, initialBootstrapMode, defaultTtlHours]);

  const promptText = useMemo(
    () =>
      buildPrompt({
        gatewayUrl,
        adminPat,
        bootstrapMode,
      }),
    [buildPrompt, gatewayUrl, adminPat, bootstrapMode]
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
        result.error ?? "Copy failed — please copy manually",
        "destructive"
      );
    }
  }

  const hasPat = Boolean(adminPat.trim());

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
      <div className="flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl">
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
          {showBootstrapModes && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Setup mode
              </span>
            <div
              role="tablist"
              aria-label="Bootstrap setup mode"
              className="grid grid-cols-1 gap-1 rounded-lg border border-border bg-muted p-1 sm:grid-cols-3"
                onKeyDown={(e) => {
                  const idx = BOOTSTRAP_MODE_OPTIONS.findIndex(
                    (o) => o.value === bootstrapMode
                  );
                  if (idx === -1) return;
                  let nextIdx = -1;
                  if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                    nextIdx = (idx + 1) % BOOTSTRAP_MODE_OPTIONS.length;
                  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                    nextIdx =
                      (idx - 1 + BOOTSTRAP_MODE_OPTIONS.length) %
                      BOOTSTRAP_MODE_OPTIONS.length;
                  } else if (e.key === "Home") {
                    nextIdx = 0;
                  } else if (e.key === "End") {
                    nextIdx = BOOTSTRAP_MODE_OPTIONS.length - 1;
                  }
                  if (nextIdx !== -1) {
                    e.preventDefault();
                    const nextOpt = BOOTSTRAP_MODE_OPTIONS[nextIdx];
                    setBootstrapMode(nextOpt.value);
                    const tabs =
                      e.currentTarget.querySelectorAll<HTMLButtonElement>(
                        '[role="tab"]'
                      );
                    tabs[nextIdx]?.focus();
                  }
                }}
              >
                {BOOTSTRAP_MODE_OPTIONS.map((opt) => {
                  const active = bootstrapMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      tabIndex={active ? 0 : -1}
                      onClick={() => setBootstrapMode(opt.value)}
                      className={cn(
                        "min-h-10 rounded-md px-3 py-1 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2.5 sm:py-1.5 sm:text-center",
                        active
                          ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Gateway URL */}
          <div className="space-y-1.5">
            <label
              htmlFor={gatewayUrlId}
              className="block text-xs font-medium text-foreground"
            >
              Gateway URL
            </label>
            <input
              id={gatewayUrlId}
              type="url"
              value={gatewayUrl}
              onChange={(e) => setGatewayUrl(e.target.value)}
              placeholder="http://127.0.0.1:8765"
              className="h-10 w-full rounded-md border border-input bg-background px-3 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9"
            />
          </div>

          {/* Admin PAT controls */}
          <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3 sm:p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={patInputId}
                className="text-xs font-medium text-foreground"
              >
                Admin PAT{" "}
                <span className="font-normal text-muted-foreground">
                  (optional — memory only, cleared when closed)
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={ttlSelectId} className="sr-only">
                  PAT expiration
                </label>
                <select
                  id={ttlSelectId}
                  value={ttlHours}
                  onChange={(e) => setTtlHours(Number(e.target.value))}
                  disabled={creatingPat}
                  aria-label="PAT expiration"
                  className="h-10 rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8"
                >
                  {TTL_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={creatingPat}
                  onClick={() => void handleCreatePat()}
                >
                  {creatingPat ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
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
              <input
                id={patInputId}
                type={showPat ? "text" : "password"}
                value={adminPat}
                onChange={(e) => {
                  setAdminPat(e.target.value);
                  if (!e.target.value) setCreatedPatMeta(null);
                }}
                placeholder={`Optional — keeps ${ADMIN_PAT_PLACEHOLDER}`}
                autoComplete="off"
                spellCheck={false}
                className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-3 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9"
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

            <div className="flex items-start gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div className="space-y-0.5">
                {createdPatMeta ? (
                  <>
                    <p className="font-semibold">
                      PAT created ({createdPatMeta.prefix}) — shown once only.
                    </p>
                    <p>
                      This token grants admin API access and is never stored in
                      browser storage. Revoke it anytime under{" "}
                      <strong>Settings → Admin API Tokens (PATs)</strong>.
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
              <p role="alert" className="text-xs text-destructive">
                {patError}
              </p>
            )}
          </div>

          {/* Preview */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor={previewId}
                className="text-xs font-medium text-foreground"
              >
                Prompt preview
              </label>
              {!hasPat && (
                <span className="text-[11px] text-muted-foreground">
                  Uses <code className="font-mono">{ADMIN_PAT_PLACEHOLDER}</code>{" "}
                  placeholder
                </span>
              )}
            </div>
            <textarea
              id={previewId}
              readOnly
              value={promptText}
              aria-label="Generated AI agent prompt"
              rows={11}
              onFocus={(e) => e.currentTarget.select()}
              className="min-h-[190px] w-full resize-y rounded-md border border-input bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[220px]"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-3 sm:px-5">
          <p className="text-[11px] text-muted-foreground">
            PAT stays in memory only and clears on close.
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
  showBootstrapModes?: boolean;
  initialBootstrapMode?: BootstrapMode;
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
  showBootstrapModes,
  initialBootstrapMode,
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
          showBootstrapModes={showBootstrapModes}
          initialBootstrapMode={initialBootstrapMode}
          patLabel={patLabel}
          defaultTtlHours={defaultTtlHours}
          onPatCreated={onPatCreated}
        />
      )}
    </>
  );
}
