import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRightLeft,
  HardDrive,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";
import { buildAddServerPrompt } from "@/lib/agentPrompts";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Checkbox, Input, Label, Select } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { pushToast } from "@/components/ui/toast";
import { LiveTesterPanel } from "./LiveTesterPanel";
import { SecretVaultPicker } from "./SecretVaultPicker";
import {
  DEFAULT_HOST_LOCALITY_NOTICE,
  extractApiValidationErrors,
  splitCommandLine,
  suggestSlug,
  type RestartPolicy,
  type ServerTestRequestDTO,
  type ServerTestResponseDTO,
  type SessionMode,
  type StartupMode,
  type UpstreamServerCreateRequest,
  type UpstreamServerDTO,
  type UpstreamServerUpdateRequest,
  type UpstreamTransport,
} from "./utils";

interface KeyValueRow {
  id: string;
  key: string;
  value: string;
}

interface ArgRow {
  id: string;
  value: string;
}

interface NumberRule {
  field: "max_sessions" | "ping_interval_s" | "request_timeout_s";
  label: string;
  min: number;
  max: number;
}

const NUMBER_RULES: Record<NumberRule["field"], NumberRule> = {
  max_sessions: {
    field: "max_sessions",
    label: "Max sessions",
    min: 1,
    max: 64,
  },
  ping_interval_s: {
    field: "ping_interval_s",
    label: "Ping interval (s)",
    min: 5,
    max: 300,
  },
  request_timeout_s: {
    field: "request_timeout_s",
    label: "Request timeout (s)",
    min: 5,
    max: 600,
  },
};

function validateIntegerField(
  raw: string,
  rule: NumberRule
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${rule.label} is required.` };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num)) {
    return { ok: false, error: `${rule.label} must be a whole number.` };
  }
  if (num < rule.min || num > rule.max) {
    return {
      ok: false,
      error: `${rule.label} must be between ${rule.min} and ${rule.max}.`,
    };
  }
  return { ok: true, value: num };
}

function serializeFormSnapshot(input: {
  transport: UpstreamTransport;
  displayName: string;
  slug: string;
  enabled: boolean;
  tagsText: string;
  command: string;
  args: ArgRow[];
  cwd: string;
  url: string;
  acceptEncodingIdentity: boolean;
  envRows: KeyValueRow[];
  headerRows: KeyValueRow[];
  sessionMode: SessionMode;
  startupMode: StartupMode;
  restartPolicy: RestartPolicy;
  maxSessionsText: string;
  pingIntervalText: string;
  requestTimeoutText: string;
}): string {
  return JSON.stringify({
    ...input,
    args: input.args.map((a) => a.value),
    envRows: input.envRows.map((r) => [r.key, r.value]),
    headerRows: input.headerRows.map((r) => [r.key, r.value]),
  });
}

function recordToRows(rec: Record<string, string> | undefined): KeyValueRow[] {
  if (!rec) return [];
  return Object.entries(rec).map(([key, value], idx) => ({
    id: `row-${idx}-${key}`,
    key,
    value,
  }));
}

function rowsToRecord(rows: KeyValueRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (k) {
      out[k] = row.value;
    }
  }
  return out;
}

interface ServerFormDrawerProps {
  open: boolean;
  editingServer: UpstreamServerDTO | null;
  onClose: () => void;
}

export function ServerFormDrawer({
  open,
  editingServer,
  onClose,
}: ServerFormDrawerProps) {
  const queryClient = useQueryClient();
  const isEdit = Boolean(editingServer);

  const [transport, setTransport] = useState<UpstreamTransport>("stdio");
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [tagsText, setTagsText] = useState("");

  // Stdio fields
  const nextArgIdRef = useRef(1);
  const makeArgRow = useCallback((value: string): ArgRow => {
    return { id: `arg-${nextArgIdRef.current++}`, value };
  }, []);

  const [quickCommand, setQuickCommand] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState<ArgRow[]>([]);
  const [newArg, setNewArg] = useState("");
  const [cwd, setCwd] = useState("");

  // HTTP/SSE fields
  const [url, setUrl] = useState("");
  const [acceptEncodingIdentity, setAcceptEncodingIdentity] = useState(false);

  // Env & Headers
  const [envRows, setEnvRows] = useState<KeyValueRow[]>([]);
  const [headerRows, setHeaderRows] = useState<KeyValueRow[]>([]);

  // Lifecycle & Session controls
  const [sessionMode, setSessionMode] = useState<SessionMode>("shared_pool");
  const [startupMode, setStartupMode] = useState<StartupMode>("eager");
  const [restartPolicy, setRestartPolicy] = useState<RestartPolicy>("on_failure");
  const [maxSessionsText, setMaxSessionsText] = useState("3");
  const [pingIntervalText, setPingIntervalText] = useState("30");
  const [requestTimeoutText, setRequestTimeoutText] = useState("60");
  const [initialSnapshot, setInitialSnapshot] = useState("");
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  // Errors & Tester state
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [testResult, setTestResult] = useState<ServerTestResponseDTO | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [upgradeCheckResult, setUpgradeCheckResult] = useState<ServerTestResponseDTO | null>(null);
  const [upgradeCheckError, setUpgradeCheckError] = useState<string | null>(null);

  const currentSnapshot = useMemo(
    () =>
      serializeFormSnapshot({
        transport,
        displayName,
        slug,
        enabled,
        tagsText,
        command,
        args,
        cwd,
        url,
        acceptEncodingIdentity,
        envRows,
        headerRows,
        sessionMode,
        startupMode,
        restartPolicy,
        maxSessionsText,
        pingIntervalText,
        requestTimeoutText,
      }),
    [
      transport,
      displayName,
      slug,
      enabled,
      tagsText,
      command,
      args,
      cwd,
      url,
      acceptEncodingIdentity,
      envRows,
      headerRows,
      sessionMode,
      startupMode,
      restartPolicy,
      maxSessionsText,
      pingIntervalText,
      requestTimeoutText,
    ]
  );

  const isDirty = open && initialSnapshot !== "" && currentSnapshot !== initialSnapshot;

  const requestClose = useCallback(() => {
    if (confirmDiscardOpen) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
  }, [confirmDiscardOpen, isDirty, onClose]);

  const dialogRef = useDialogFocus({
    open,
    onClose: confirmDiscardOpen ? undefined : requestClose,
  });

  useEffect(() => {
    if (!generalError) return;
    errorBannerRef.current?.scrollIntoView?.({
      block: "nearest",
      behavior: "auto",
    });
  }, [generalError]);

  useEffect(() => {
    if (!open) return;
    setGeneralError(null);
    setFieldErrors({});
    setTestResult(null);
    setTestError(null);
    setUpgradeCheckResult(null);
    setUpgradeCheckError(null);
    setQuickCommand("");
    setNewArg("");
    setConfirmDiscardOpen(false);

    if (editingServer) {
      const nextArgs = (editingServer.args ?? []).map((val) => makeArgRow(val));
      const nextEnv = recordToRows(editingServer.env_refs);
      const nextHeaders = recordToRows(editingServer.headers_refs);
      const nextMax = String(editingServer.max_sessions);
      const nextPing = String(editingServer.ping_interval_s);
      const nextTimeout = String(editingServer.request_timeout_s);
      const nextTags = (editingServer.tags ?? []).join(", ");
      const nextAccept = editingServer.accept_encoding_identity ?? false;

      setTransport(editingServer.transport);
      setDisplayName(editingServer.display_name);
      setSlug(editingServer.slug);
      setSlugTouched(true);
      setEnabled(editingServer.enabled);
      setTagsText(nextTags);
      setCommand(editingServer.command ?? "");
      setArgs(nextArgs);
      setCwd(editingServer.cwd ?? "");
      setUrl(editingServer.url ?? "");
      setAcceptEncodingIdentity(nextAccept);
      setEnvRows(nextEnv);
      setHeaderRows(nextHeaders);
      setSessionMode(editingServer.session_mode);
      setStartupMode(editingServer.startup_mode);
      setRestartPolicy(editingServer.restart_policy);
      setMaxSessionsText(nextMax);
      setPingIntervalText(nextPing);
      setRequestTimeoutText(nextTimeout);
      setInitialSnapshot(
        serializeFormSnapshot({
          transport: editingServer.transport,
          displayName: editingServer.display_name,
          slug: editingServer.slug,
          enabled: editingServer.enabled,
          tagsText: nextTags,
          command: editingServer.command ?? "",
          args: nextArgs,
          cwd: editingServer.cwd ?? "",
          url: editingServer.url ?? "",
          acceptEncodingIdentity: nextAccept,
          envRows: nextEnv,
          headerRows: nextHeaders,
          sessionMode: editingServer.session_mode,
          startupMode: editingServer.startup_mode,
          restartPolicy: editingServer.restart_policy,
          maxSessionsText: nextMax,
          pingIntervalText: nextPing,
          requestTimeoutText: nextTimeout,
        })
      );
    } else {
      setTransport("stdio");
      setDisplayName("");
      setSlug("");
      setSlugTouched(false);
      setEnabled(true);
      setTagsText("");
      setCommand("");
      setArgs([]);
      setCwd("");
      setUrl("");
      setAcceptEncodingIdentity(false);
      setEnvRows([]);
      setHeaderRows([]);
      setSessionMode("shared_pool");
      setStartupMode("eager");
      setRestartPolicy("on_failure");
      setMaxSessionsText("3");
      setPingIntervalText("30");
      setRequestTimeoutText("60");
      setInitialSnapshot(
        serializeFormSnapshot({
          transport: "stdio",
          displayName: "",
          slug: "",
          enabled: true,
          tagsText: "",
          command: "",
          args: [],
          cwd: "",
          url: "",
          acceptEncodingIdentity: false,
          envRows: [],
          headerRows: [],
          sessionMode: "shared_pool",
          startupMode: "eager",
          restartPolicy: "on_failure",
          maxSessionsText: "3",
          pingIntervalText: "30",
          requestTimeoutText: "60",
        })
      );
    }
  }, [open, editingServer, makeArgRow]);

  function applyCommandSplit(raw: string) {
    const parsed = splitCommandLine(raw);
    if (!parsed.command) return;
    setCommand(parsed.command);
    setArgs(parsed.args.map((val) => makeArgRow(val)));
    setQuickCommand("");
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.command;
      return next;
    });
  }

  function handleNumberBlur(field: NumberRule["field"], raw: string) {
    const result = validateIntegerField(raw, NUMBER_RULES[field]);
    setFieldErrors((prev) => {
      const next = { ...prev };
      if (result.ok) {
        delete next[field];
      } else {
        next[field] = result.error;
      }
      return next;
    });
  }

  function parseNumericFallback(raw: string, fallback: number): number {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  function buildTestPayload(tryUpgrade = false): ServerTestRequestDTO {
    const timeoutVal = parseNumericFallback(requestTimeoutText, 20);
    const base: ServerTestRequestDTO = {
      server_id: editingServer?.id ?? null,
      slug: slug.trim() || null,
      transport,
      timeout_s: Math.max(5, Math.min(120, timeoutVal)),
      try_upgrade_streamable_http: tryUpgrade,
    };
    if (transport === "stdio") {
      base.command = command.trim() || null;
      base.args = args.map((a) => a.value);
      base.cwd = cwd.trim() || null;
      base.env_refs = rowsToRecord(envRows);
    } else {
      base.url = url.trim() || null;
      base.headers_refs = rowsToRecord(headerRows);
      base.accept_encoding_identity = acceptEncodingIdentity;
    }
    return base;
  }

  const testMutation = useMutation({
    mutationFn: (payload: ServerTestRequestDTO) =>
      api.post<ServerTestResponseDTO>("/api/v1/servers/test", payload),
    onSuccess: (data, variables) => {
      if (variables.try_upgrade_streamable_http) {
        setUpgradeCheckError(null);
        setUpgradeCheckResult(data);
      } else {
        setTestError(null);
        setTestResult(data);
      }
    },
    onError: (err, variables) => {
      const parsed = extractApiValidationErrors(err);
      if (variables.try_upgrade_streamable_http) {
        setUpgradeCheckResult(null);
        setUpgradeCheckError(parsed.general);
      } else {
        setTestResult(null);
        setTestError(parsed.general);
      }
    },
  });

  const saveMutation = useMutation({
    mutationFn: async (validatedNumbers: {
      max_sessions: number;
      ping_interval_s: number;
      request_timeout_s: number;
    }) => {
      const parsedTags = tagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const argValues = args.map((a) => a.value);

      if (isEdit && editingServer) {
        const patchBody: UpstreamServerUpdateRequest = {
          display_name: displayName.trim(),
          slug: slug.trim(),
          transport,
          enabled,
          tags: parsedTags,
          session_mode: sessionMode,
          startup_mode: startupMode,
          restart_policy: restartPolicy,
          max_sessions: validatedNumbers.max_sessions,
          ping_interval_s: validatedNumbers.ping_interval_s,
          request_timeout_s: validatedNumbers.request_timeout_s,
          accept_encoding_identity: acceptEncodingIdentity,
          ...(transport === "stdio"
            ? {
                command: command.trim() || null,
                args: argValues,
                cwd: cwd.trim() || null,
                env_refs: rowsToRecord(envRows),
              }
            : {
                url: url.trim() || null,
                headers_refs: rowsToRecord(headerRows),
              }),
        };
        return api.patch<UpstreamServerDTO>(
          `/api/v1/servers/${editingServer.id}`,
          patchBody
        );
      }

      const createBody: UpstreamServerCreateRequest = {
        display_name: displayName.trim(),
        slug: slug.trim(),
        transport,
        enabled,
        tags: parsedTags,
        session_mode: sessionMode,
        startup_mode: startupMode,
        restart_policy: restartPolicy,
        max_sessions: validatedNumbers.max_sessions,
        ping_interval_s: validatedNumbers.ping_interval_s,
        request_timeout_s: validatedNumbers.request_timeout_s,
        accept_encoding_identity: acceptEncodingIdentity,
        ...(transport === "stdio"
          ? {
              command: command.trim() || null,
              args: argValues,
              cwd: cwd.trim() || null,
              env_refs: rowsToRecord(envRows),
            }
          : {
              url: url.trim() || null,
              headers_refs: rowsToRecord(headerRows),
            }),
      };
      return api.post<UpstreamServerDTO>("/api/v1/servers", createBody);
    },
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: ["servers"] });
      pushToast(
        isEdit
          ? `Updated ${saved.display_name}`
          : `Added ${saved.display_name}`
      );
      setConfirmDiscardOpen(false);
      onClose();
    },
    onError: (err) => {
      const parsed = extractApiValidationErrors(err);
      setGeneralError(parsed.general);
      setFieldErrors(parsed.fields);
    },
  });

  if (!open) return null;

  const isStdio = transport === "stdio";
  const isSse = transport === "sse";

  const addKvRow = (isEnv: boolean) => {
    const newRow: KeyValueRow = {
      id: `row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      key: "",
      value: "",
    };
    if (isEnv) {
      setEnvRows((prev) => [...prev, newRow]);
    } else {
      setHeaderRows((prev) => [...prev, newRow]);
    }
  };

  const updateKvRow = (
    isEnv: boolean,
    id: string,
    patch: Partial<Pick<KeyValueRow, "key" | "value">>
  ) => {
    const setter = isEnv ? setEnvRows : setHeaderRows;
    setter((prev) =>
      prev.map((row) => (row.id === id ? { ...row, ...patch } : row))
    );
  };

  const removeKvRow = (isEnv: boolean, id: string) => {
    const setter = isEnv ? setEnvRows : setHeaderRows;
    setter((prev) => prev.filter((row) => row.id !== id));
  };

  function handleUpgradeToStreamableHttp() {
    setTransport("streamable_http");
    if (url.trim().endsWith("/sse")) {
      setUrl(url.trim().replace(/\/sse$/, "/mcp"));
    }
    setUpgradeCheckResult(null);
    pushToast("Switched transport to Streamable HTTP");
  }

  function buildDraftPrompt(
    gatewayUrl: string,
    adminPat: string,
    shell?: "posix" | "powershell" | "both"
  ): string {
    const parsedTags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    return buildAddServerPrompt({
      gatewayUrl,
      adminPat,
      shell,
      server: {
        id: editingServer?.id ?? null,
        slug: slug.trim() || null,
        display_name: displayName.trim() || null,
        transport,
        enabled,
        command: transport === "stdio" ? command.trim() || null : null,
        args: transport === "stdio" ? args.map((a) => a.value) : [],
        cwd: transport === "stdio" ? cwd.trim() || null : null,
        env_refs: transport === "stdio" ? rowsToRecord(envRows) : {},
        url: transport !== "stdio" ? url.trim() || null : null,
        headers_refs: transport !== "stdio" ? rowsToRecord(headerRows) : {},
        oauth_config:
          transport !== "stdio" ? (editingServer?.oauth_config ?? null) : null,
        accept_encoding_identity:
          transport !== "stdio" ? acceptEncodingIdentity : false,
        session_mode: sessionMode,
        startup_mode: startupMode,
        restart_policy: restartPolicy,
        max_sessions: parseNumericFallback(maxSessionsText, 3),
        ping_interval_s: parseNumericFallback(pingIntervalText, 30),
        request_timeout_s: parseNumericFallback(requestTimeoutText, 60),
        tags: parsedTags,
      },
    });
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? `Edit ${editingServer?.display_name}` : "Add server"}
      className="fixed inset-0 z-40 flex justify-end bg-black/45 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          requestClose();
        }
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card text-card-foreground shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <div>
            <h2 className="text-base font-semibold">
              {isEdit ? `Edit ${editingServer?.display_name}` : "Add server"}
            </h2>
            <p className="text-xs text-muted-foreground">
              Configure transport, secrets, and startup settings.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={requestClose}
            aria-label="Close server drawer"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Body */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const nextErrors: Record<string, string> = {};
            const maxRes = validateIntegerField(
              maxSessionsText,
              NUMBER_RULES.max_sessions
            );
            const pingRes = validateIntegerField(
              pingIntervalText,
              NUMBER_RULES.ping_interval_s
            );
            const timeoutRes = validateIntegerField(
              requestTimeoutText,
              NUMBER_RULES.request_timeout_s
            );
            if (!maxRes.ok) nextErrors.max_sessions = maxRes.error;
            if (!pingRes.ok) nextErrors.ping_interval_s = pingRes.error;
            if (!timeoutRes.ok) nextErrors.request_timeout_s = timeoutRes.error;

            if (Object.keys(nextErrors).length > 0) {
              setFieldErrors(nextErrors);
              setGeneralError("Fix the highlighted fields before saving.");
              return;
            }

            setGeneralError(null);
            setFieldErrors({});
            saveMutation.mutate({
              max_sessions: maxRes.ok ? maxRes.value : 3,
              ping_interval_s: pingRes.ok ? pingRes.value : 30,
              request_timeout_s: timeoutRes.ok ? timeoutRes.value : 60,
            });
          }}
          className="flex flex-1 flex-col overflow-hidden"
        >
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {generalError && (
              <div
                ref={errorBannerRef}
                role="alert"
                className="sticky top-0 z-10 rounded-md border border-status-failed/40 bg-card px-3.5 py-2.5 text-xs text-status-failed shadow-sm"
              >
                <div className="rounded-sm bg-status-failed/10 px-2 py-1">
                  {generalError}
                </div>
              </div>
            )}

            {/* Segmented Transport Selector */}
            <div>
              <span className="mb-1.5 block text-xs font-medium">
                Transport
              </span>
              <SegmentedControl
                label="Transport selector"
                value={transport}
                onValueChange={(nextTransport) => {
                  setTransport(nextTransport);
                  setUpgradeCheckResult(null);
                  setUpgradeCheckError(null);
                }}
                options={[
                  { value: "stdio", label: "stdio (local)" },
                  { value: "streamable_http", label: "Streamable HTTP" },
                  { value: "sse", label: "Legacy SSE" },
                ]}
              />
            </div>

            {isStdio && (
              <div
                role="note"
                aria-label="Local files notice"
                className="flex items-start gap-3 rounded-md border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-sm"
              >
                <HardDrive
                  className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <div className="space-y-0.5">
                  <div className="font-medium text-foreground">
                    Local servers use the gateway computer's files
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {DEFAULT_HOST_LOCALITY_NOTICE}
                  </p>
                </div>
              </div>
            )}

            {/* Legacy SSE notice + Try Streamable HTTP */}
            {isSse && (
              <div className="rounded-lg border border-status-degraded/35 bg-status-degraded/10 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge variant="degraded" className="gap-1">
                      <AlertTriangle className="h-3 w-3" />
                      Legacy SSE
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      SSE transport is legacy. Streamable HTTP is recommended when supported.
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={testMutation.isPending || !url.trim()}
                    onClick={() => {
                      testMutation.mutate(buildTestPayload(true));
                    }}
                    className="h-7 gap-1.5 bg-card text-xs"
                  >
                    {testMutation.isPending &&
                    testMutation.variables?.try_upgrade_streamable_http ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <ArrowRightLeft className="h-3 w-3" />
                    )}
                    Try Streamable HTTP
                  </Button>
                </div>

                {upgradeCheckError && (
                  <p className="mt-2 text-xs text-status-failed">
                    Switch check failed: {upgradeCheckError}
                  </p>
                )}

                {upgradeCheckResult && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-card px-2.5 py-2 text-xs">
                    {upgradeCheckResult.ok &&
                    upgradeCheckResult.transport_tested === "streamable_http" ? (
                      <>
                        <span className="text-status-healthy">
                          Streamable HTTP works ({formatDurationMs(upgradeCheckResult.total_duration_ms)}).
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          onClick={handleUpgradeToStreamableHttp}
                          className="h-7 text-xs"
                        >
                          Switch to Streamable HTTP
                        </Button>
                      </>
                    ) : (
                      <span className="text-muted-foreground">
                        Streamable HTTP did not work. Keeping Legacy SSE.
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Display name & Slug */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label
                  htmlFor="server-display-name"
                  className="mb-1 block"
                >
                  Display name
                </Label>
                <Input
                  id="server-display-name"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setDisplayName(val);
                    if (!slugTouched) {
                      setSlug(suggestSlug(val));
                    }
                  }}
                  placeholder="GitHub MCP"
                  aria-invalid={fieldErrors.display_name ? true : undefined}
                  aria-describedby={
                    fieldErrors.display_name
                      ? "server-display-name-error"
                      : undefined
                  }
                />
                {fieldErrors.display_name && (
                  <p
                    id="server-display-name-error"
                    className="mt-1 text-xs text-status-failed"
                  >
                    {fieldErrors.display_name}
                  </p>
                )}
              </div>

              <div>
                <Label
                  htmlFor="server-slug"
                  className="mb-1 flex items-center justify-between"
                >
                  <span>Slug</span>
                  {slug && (
                    <span className="font-mono text-xs text-muted-foreground">
                      ns: {slug}__
                    </span>
                  )}
                </Label>
                <Input
                  id="server-slug"
                  type="text"
                  required
                  value={slug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setSlug(e.target.value);
                  }}
                  placeholder="github"
                  mono
                  aria-invalid={fieldErrors.slug ? true : undefined}
                  aria-describedby={
                    fieldErrors.slug ? "server-slug-error" : undefined
                  }
                />
                {fieldErrors.slug && (
                  <p
                    id="server-slug-error"
                    className="mt-1 text-xs text-status-failed"
                  >
                    {fieldErrors.slug}
                  </p>
                )}
              </div>
            </div>

            {/* Transport-specific config */}
            {isStdio ? (
              <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                <div>
                  <Label
                    htmlFor="stdio-quick-paste"
                    className="mb-1 flex items-center gap-1.5"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-primary" />
                    <span>Paste a full command</span>
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="stdio-quick-paste"
                      type="text"
                      value={quickCommand}
                      onChange={(e) => setQuickCommand(e.target.value)}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (pasted && /\s/.test(pasted.trim())) {
                          e.preventDefault();
                          applyCommandSplit(pasted);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && quickCommand.trim()) {
                          e.preventDefault();
                          applyCommandSplit(quickCommand);
                        }
                      }}
                      placeholder='Paste full command, e.g. npx -y @modelcontextprotocol/server-filesystem "/tmp/my docs"'
                      controlSize="sm"
                      mono
                      className="flex-1"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!quickCommand.trim()}
                      onClick={() => applyCommandSplit(quickCommand)}
                      className="h-8 text-xs"
                    >
                      Split
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <Label
                      htmlFor="stdio-command"
                      className="mb-1 block"
                    >
                      Command (executable)
                    </Label>
                    <Input
                      id="stdio-command"
                      type="text"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (pasted && /\s/.test(pasted.trim())) {
                          e.preventDefault();
                          applyCommandSplit(pasted);
                        }
                      }}
                      placeholder="npx"
                      mono
                      aria-invalid={fieldErrors.command ? true : undefined}
                      aria-describedby={
                        fieldErrors.command ? "stdio-command-error" : undefined
                      }
                    />
                    {fieldErrors.command && (
                      <p
                        id="stdio-command-error"
                        className="mt-1 text-xs text-status-failed"
                      >
                        {fieldErrors.command}
                      </p>
                    )}
                  </div>

                  <div>
                    <Label
                      htmlFor="stdio-cwd"
                      className="mb-1 block"
                    >
                      Working directory <span className="text-muted-foreground">(optional)</span>
                    </Label>
                    <Input
                      id="stdio-cwd"
                      type="text"
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      placeholder="/srv/workspace"
                      mono
                      aria-invalid={fieldErrors.cwd ? true : undefined}
                      aria-describedby={
                        fieldErrors.cwd ? "stdio-cwd-error" : undefined
                      }
                    />
                    {fieldErrors.cwd && (
                      <p
                        id="stdio-cwd-error"
                        className="mt-1 text-xs text-status-failed"
                      >
                        {fieldErrors.cwd}
                      </p>
                    )}
                  </div>
                </div>

                {/* Editable argv chips */}
                <div>
                  <span className="mb-1.5 block text-xs font-medium">
                    Arguments ({args.length})
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {args.map((arg, idx) => (
                      <div
                        key={arg.id}
                        className="inline-flex items-center gap-1"
                      >
                        <Input
                          type="text"
                          value={arg.value}
                          aria-label={`Argument ${idx + 1}`}
                          onChange={(e) => {
                            const val = e.target.value;
                            setArgs((prev) =>
                              prev.map((item) =>
                                item.id === arg.id
                                  ? { ...item, value: val }
                                  : item
                              )
                            );
                          }}
                          style={{
                            width: `${Math.max(4, arg.value.length + 1)}ch`,
                          }}
                          controlSize="sm"
                          mono
                          className="max-w-xs"
                        />
                        <button
                          type="button"
                          aria-label={`Remove argument ${arg.value || idx + 1}`}
                          onClick={() =>
                            setArgs((prev) =>
                              prev.filter((item) => item.id !== arg.id)
                            )
                          }
                          className="text-muted-foreground hover:text-status-failed"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="mt-2 flex gap-2">
                    <Input
                      type="text"
                      value={newArg}
                      onChange={(e) => setNewArg(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newArg.trim()) {
                          e.preventDefault();
                          setArgs((prev) => [...prev, makeArgRow(newArg.trim())]);
                          setNewArg("");
                        }
                      }}
                      placeholder="Add argument..."
                      controlSize="sm"
                      mono
                      className="flex-1"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!newArg.trim()}
                      onClick={() => {
                        if (!newArg.trim()) return;
                        setArgs((prev) => [...prev, makeArgRow(newArg.trim())]);
                        setNewArg("");
                      }}
                      className="h-7 gap-1 text-xs"
                    >
                      <Plus className="h-3 w-3" />
                      Add argument
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
                <div>
                  <Label
                    htmlFor="http-url"
                    className="mb-1 block"
                  >
                    Endpoint URL
                  </Label>
                  <Input
                    id="http-url"
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={
                      isSse
                        ? "https://mcp.example.com/sse"
                        : "https://mcp.example.com/mcp"
                    }
                    mono
                    aria-invalid={fieldErrors.url ? true : undefined}
                    aria-describedby={
                      fieldErrors.url ? "http-url-error" : undefined
                    }
                  />
                  {fieldErrors.url && (
                    <p
                      id="http-url-error"
                      className="mt-1 text-xs text-status-failed"
                    >
                      {fieldErrors.url}
                    </p>
                  )}
                </div>

                <Label className="inline-flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={acceptEncodingIdentity}
                    onChange={(e) =>
                      setAcceptEncodingIdentity(e.target.checked)
                    }
                  />
                  <span>
                    Send <code className="font-mono">Accept-Encoding: identity</code>
                  </span>
                </Label>
              </div>
            )}

            {/* Env / Headers editor with Secret Vault Picker */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <div>
                  <span className="text-xs font-medium">
                    {isStdio ? "Environment variables" : "HTTP headers"}
                  </span>
                  <p className="text-xs text-muted-foreground">
                    Use <code className="font-mono">{"${secret:NAME}"}</code> or{" "}
                    <code className="font-mono">{"${env:VAR}"}</code>. Never commit raw secrets.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => addKvRow(isStdio)}
                  className="h-7 gap-1 text-xs"
                >
                  <Plus className="h-3 w-3" />
                  {isStdio ? "Add env" : "Add header"}
                </Button>
              </div>

              {(isStdio ? envRows : headerRows).length === 0 ? (
                <div className="rounded-md border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
                  No {isStdio ? "environment variables" : "custom headers"} configured.
                </div>
              ) : (
                <div className="space-y-2">
                  {(isStdio ? envRows : headerRows).map((row) => (
                    <div key={row.id} className="flex items-center gap-2">
                      <Input
                        type="text"
                        value={row.key}
                        onChange={(e) =>
                          updateKvRow(isStdio, row.id, { key: e.target.value })
                        }
                        placeholder={isStdio ? "GITHUB_TOKEN" : "Authorization"}
                        aria-label={isStdio ? "Env key" : "Header key"}
                        controlSize="sm"
                        mono
                        className="w-2/5"
                      />
                      <Input
                        type="text"
                        value={row.value}
                        onChange={(e) =>
                          updateKvRow(isStdio, row.id, { value: e.target.value })
                        }
                        placeholder="${secret:GITHUB_TOKEN}"
                        aria-label={isStdio ? "Env value" : "Header value"}
                        controlSize="sm"
                        mono
                        className="flex-1"
                      />
                      <SecretVaultPicker
                        onSelectRef={(ref) =>
                          updateKvRow(isStdio, row.id, { value: ref })
                        }
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => removeKvRow(isStdio, row.id)}
                        aria-label="Remove row"
                        className="h-8 w-8 text-muted-foreground hover:text-status-failed"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Session, Startup, Restart & Timeout Controls */}
            <div className="grid grid-cols-1 gap-3 rounded-lg border border-border p-4 sm:grid-cols-3">
              <div>
                <Label
                  htmlFor="server-session-mode"
                  className="mb-1 block"
                >
                  Session mode
                </Label>
                <Select
                  id="server-session-mode"
                  value={sessionMode}
                  onChange={(e) => setSessionMode(e.target.value as SessionMode)}
                >
                  <option value="shared_pool">Shared pool</option>
                  <option value="per_session">Per-session</option>
                </Select>
              </div>

              <div>
                <Label
                  htmlFor="server-startup-mode"
                  className="mb-1 block"
                >
                  Startup mode
                </Label>
                <Select
                  id="server-startup-mode"
                  value={startupMode}
                  onChange={(e) => setStartupMode(e.target.value as StartupMode)}
                >
                  <option value="eager">Eager (on boot)</option>
                  <option value="on_demand">On-demand</option>
                </Select>
              </div>

              <div>
                <Label
                  htmlFor="server-restart-policy"
                  className="mb-1 block"
                >
                  Restart policy
                </Label>
                <Select
                  id="server-restart-policy"
                  value={restartPolicy}
                  onChange={(e) =>
                    setRestartPolicy(e.target.value as RestartPolicy)
                  }
                >
                  <option value="on_failure">On failure</option>
                  <option value="always">Always</option>
                  <option value="never">Never</option>
                </Select>
              </div>

              <div>
                <Label
                  htmlFor="server-max-sessions"
                  className="mb-1 block"
                >
                  Max sessions
                </Label>
                <Input
                  id="server-max-sessions"
                  type="number"
                  min={1}
                  max={64}
                  value={maxSessionsText}
                  onChange={(e) => setMaxSessionsText(e.target.value)}
                  onBlur={() =>
                    handleNumberBlur("max_sessions", maxSessionsText)
                  }
                  aria-invalid={fieldErrors.max_sessions ? true : undefined}
                  aria-describedby={
                    fieldErrors.max_sessions
                      ? "server-max-sessions-error"
                      : undefined
                  }
                  mono
                />
                {fieldErrors.max_sessions && (
                  <p
                    id="server-max-sessions-error"
                    className="mt-1 text-xs text-status-failed"
                  >
                    {fieldErrors.max_sessions}
                  </p>
                )}
              </div>

              <div>
                <Label
                  htmlFor="server-ping-interval"
                  className="mb-1 block"
                >
                  Ping interval (s)
                </Label>
                <Input
                  id="server-ping-interval"
                  type="number"
                  min={5}
                  max={300}
                  value={pingIntervalText}
                  onChange={(e) => setPingIntervalText(e.target.value)}
                  onBlur={() =>
                    handleNumberBlur("ping_interval_s", pingIntervalText)
                  }
                  aria-invalid={fieldErrors.ping_interval_s ? true : undefined}
                  aria-describedby={
                    fieldErrors.ping_interval_s
                      ? "server-ping-interval-error"
                      : undefined
                  }
                  mono
                />
                {fieldErrors.ping_interval_s && (
                  <p
                    id="server-ping-interval-error"
                    className="mt-1 text-xs text-status-failed"
                  >
                    {fieldErrors.ping_interval_s}
                  </p>
                )}
              </div>

              <div>
                <Label
                  htmlFor="server-request-timeout"
                  className="mb-1 block"
                >
                  Request timeout (s)
                </Label>
                <Input
                  id="server-request-timeout"
                  type="number"
                  min={5}
                  max={600}
                  value={requestTimeoutText}
                  onChange={(e) => setRequestTimeoutText(e.target.value)}
                  onBlur={() =>
                    handleNumberBlur("request_timeout_s", requestTimeoutText)
                  }
                  aria-invalid={
                    fieldErrors.request_timeout_s ? true : undefined
                  }
                  aria-describedby={
                    fieldErrors.request_timeout_s
                      ? "server-request-timeout-error"
                      : undefined
                  }
                  mono
                />
                {fieldErrors.request_timeout_s && (
                  <p
                    id="server-request-timeout-error"
                    className="mt-1 text-xs text-status-failed"
                  >
                    {fieldErrors.request_timeout_s}
                  </p>
                )}
              </div>
            </div>

            {/* Tags & Enabled */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label
                  htmlFor="server-tags"
                  className="mb-1 block"
                >
                  Tags <span className="text-muted-foreground">(comma-separated)</span>
                </Label>
                <Input
                  id="server-tags"
                  type="text"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  placeholder="git, dev, local"
                />
              </div>

              <div className="flex items-end pb-1.5">
                <Label className="inline-flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                  />
                  <span>Enabled (applies immediately)</span>
                </Label>
              </div>
            </div>

            {/* Embedded connection test */}
            <LiveTesterPanel
              title="Connection test"
              compact
              result={testResult}
              isTesting={
                testMutation.isPending &&
                !testMutation.variables?.try_upgrade_streamable_http
              }
              errorMessage={testError}
              onRunTest={() => testMutation.mutate(buildTestPayload(false))}
            />
          </div>

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-6 py-3.5">
            <AgentPromptButton
              label="Copy prompt for AI"
              modalTitle={
                isEdit
                  ? `Update ${displayName || editingServer?.display_name || "server"} with AI`
                  : "Add server from current form with AI"
              }
              modalDescription="Build a prompt from these form values. Secret references are kept."
              buildPrompt={({ gatewayUrl, adminPat, shell }) =>
                buildDraftPrompt(gatewayUrl, adminPat, shell)
              }
            />
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={requestClose}
                disabled={saveMutation.isPending}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={saveMutation.isPending}>
                {saveMutation.isPending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Saving...
                  </>
                ) : isEdit ? (
                  "Save changes"
                ) : (
                  "Add server"
                )}
              </Button>
            </div>
          </div>
        </form>
      </div>

      <ConfirmDialog
        open={confirmDiscardOpen}
        title="Discard unsaved changes?"
        confirmLabel="Discard changes"
        onCancel={() => setConfirmDiscardOpen(false)}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          onClose();
        }}
      >
        Closing this drawer discards your edits to this server form.
      </ConfirmDialog>
    </div>
  );
}
