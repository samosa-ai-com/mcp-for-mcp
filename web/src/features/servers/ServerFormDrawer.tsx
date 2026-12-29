import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRightLeft,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/api";
import { buildAddServerPrompt } from "@/lib/agentPrompts";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { pushToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { LiveTesterPanel } from "./LiveTesterPanel";
import { SecretVaultPicker } from "./SecretVaultPicker";
import {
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
  const [quickCommand, setQuickCommand] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState<string[]>([]);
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
  const [maxSessions, setMaxSessions] = useState(8);
  const [pingIntervalS, setPingIntervalS] = useState(30);
  const [requestTimeoutS, setRequestTimeoutS] = useState(60);
  const dialogRef = useDialogFocus({ open, onClose });

  // Errors & Tester state
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [testResult, setTestResult] = useState<ServerTestResponseDTO | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [upgradeCheckResult, setUpgradeCheckResult] = useState<ServerTestResponseDTO | null>(null);
  const [upgradeCheckError, setUpgradeCheckError] = useState<string | null>(null);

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

    if (editingServer) {
      setTransport(editingServer.transport);
      setDisplayName(editingServer.display_name);
      setSlug(editingServer.slug);
      setSlugTouched(true);
      setEnabled(editingServer.enabled);
      setTagsText((editingServer.tags ?? []).join(", "));
      setCommand(editingServer.command ?? "");
      setArgs(editingServer.args ?? []);
      setCwd(editingServer.cwd ?? "");
      setUrl(editingServer.url ?? "");
      setAcceptEncodingIdentity(editingServer.accept_encoding_identity ?? false);
      setEnvRows(recordToRows(editingServer.env_refs));
      setHeaderRows(recordToRows(editingServer.headers_refs));
      setSessionMode(editingServer.session_mode);
      setStartupMode(editingServer.startup_mode);
      setRestartPolicy(editingServer.restart_policy);
      setMaxSessions(editingServer.max_sessions);
      setPingIntervalS(editingServer.ping_interval_s);
      setRequestTimeoutS(editingServer.request_timeout_s);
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
      setMaxSessions(8);
      setPingIntervalS(30);
      setRequestTimeoutS(60);
    }
  }, [open, editingServer]);

  function applyCommandSplit(raw: string) {
    const parsed = splitCommandLine(raw);
    if (!parsed.command) return;
    setCommand(parsed.command);
    setArgs(parsed.args);
    setQuickCommand("");
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.command;
      return next;
    });
  }

  function buildTestPayload(tryUpgrade = false): ServerTestRequestDTO {
    const base: ServerTestRequestDTO = {
      server_id: editingServer?.id ?? null,
      slug: slug.trim() || null,
      transport,
      timeout_s: Math.max(5, Math.min(120, requestTimeoutS || 20)),
      try_upgrade_streamable_http: tryUpgrade,
    };
    if (transport === "stdio") {
      base.command = command.trim() || null;
      base.args = args;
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
    mutationFn: async () => {
      const parsedTags = tagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);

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
          max_sessions: maxSessions,
          ping_interval_s: pingIntervalS,
          request_timeout_s: requestTimeoutS,
          accept_encoding_identity: acceptEncodingIdentity,
          ...(transport === "stdio"
            ? {
                command: command.trim() || null,
                args,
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
        max_sessions: maxSessions,
        ping_interval_s: pingIntervalS,
        request_timeout_s: requestTimeoutS,
        accept_encoding_identity: acceptEncodingIdentity,
        ...(transport === "stdio"
          ? {
              command: command.trim() || null,
              args,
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

  function buildDraftPrompt(gatewayUrl: string, adminPat: string): string {
    const parsedTags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    return buildAddServerPrompt({
      gatewayUrl,
      adminPat,
      server: {
        id: editingServer?.id ?? null,
        slug: slug.trim() || null,
        display_name: displayName.trim() || null,
        transport,
        enabled,
        command: transport === "stdio" ? command.trim() || null : null,
        args: transport === "stdio" ? args : [],
        cwd: transport === "stdio" ? cwd.trim() || null : null,
        env_refs: transport === "stdio" ? rowsToRecord(envRows) : {},
        url: transport !== "stdio" ? url.trim() || null : null,
        headers_refs: transport !== "stdio" ? rowsToRecord(headerRows) : {},
        accept_encoding_identity:
          transport !== "stdio" ? acceptEncodingIdentity : false,
        session_mode: sessionMode,
        startup_mode: startupMode,
        restart_policy: restartPolicy,
        max_sessions: maxSessions,
        ping_interval_s: pingIntervalS,
        request_timeout_s: requestTimeoutS,
        tags: parsedTags,
      },
    });
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? `Edit ${editingServer?.display_name}` : "Add Upstream Server"}
      className="fixed inset-0 z-40 flex justify-end bg-black/45 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card text-card-foreground shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <div>
            <h2 className="text-base font-semibold">
              {isEdit ? `Edit ${editingServer?.display_name}` : "Add Upstream Server"}
            </h2>
            <p className="text-xs text-muted-foreground">
              Configure transport, secret references, and lifecycle controls.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close server drawer"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Body */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setGeneralError(null);
            setFieldErrors({});
            saveMutation.mutate();
          }}
          className="flex flex-1 flex-col overflow-hidden"
        >
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {generalError && (
              <div
                role="alert"
                className="rounded-md border border-status-failed/40 bg-status-failed/10 px-3.5 py-2.5 text-xs text-status-failed"
              >
                {generalError}
              </div>
            )}

            {/* Segmented Transport Selector */}
            <div>
              <span className="mb-1.5 block text-xs font-medium">
                Transport
              </span>
              <div
                role="group"
                aria-label="Transport selector"
                className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted p-1"
              >
                {(
                  [
                    { value: "stdio", label: "stdio (Local)" },
                    { value: "streamable_http", label: "Streamable HTTP" },
                    { value: "sse", label: "Legacy SSE" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={transport === opt.value}
                    onClick={() => {
                      setTransport(opt.value);
                      setUpgradeCheckResult(null);
                      setUpgradeCheckError(null);
                    }}
                    className={cn(
                      "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      transport === opt.value
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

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
                      SSE transport is legacy; Streamable HTTP is recommended if supported.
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
                    Upgrade check failed: {upgradeCheckError}
                  </p>
                )}

                {upgradeCheckResult && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-card px-2.5 py-2 text-xs">
                    {upgradeCheckResult.ok &&
                    upgradeCheckResult.transport_tested === "streamable_http" ? (
                      <>
                        <span className="text-status-healthy">
                          Streamable HTTP succeeded ({upgradeCheckResult.total_duration_ms} ms)!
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
                        Streamable HTTP check did not succeed — keep Legacy SSE.
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Display Name & Slug */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="server-display-name"
                  className="mb-1 block text-xs font-medium"
                >
                  Display Name
                </label>
                <input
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
                  className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring"
                />
                {fieldErrors.display_name && (
                  <p className="mt-1 text-xs text-status-failed">
                    {fieldErrors.display_name}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="server-slug"
                  className="mb-1 flex items-center justify-between text-xs font-medium"
                >
                  <span>Slug</span>
                  {slug && (
                    <span className="font-mono text-[11px] text-muted-foreground">
                      ns: {slug}__
                    </span>
                  )}
                </label>
                <input
                  id="server-slug"
                  type="text"
                  required
                  value={slug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setSlug(e.target.value);
                  }}
                  placeholder="github"
                  className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
                />
                {fieldErrors.slug && (
                  <p className="mt-1 text-xs text-status-failed">
                    {fieldErrors.slug}
                  </p>
                )}
              </div>
            </div>

            {/* Transport-specific config */}
            {isStdio ? (
              <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
                <div>
                  <label
                    htmlFor="stdio-quick-paste"
                    className="mb-1 flex items-center gap-1.5 text-xs font-medium"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-primary" />
                    <span>Smart Command Paste</span>
                  </label>
                  <div className="flex gap-2">
                    <input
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
                      className="flex-1 rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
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
                    <label
                      htmlFor="stdio-command"
                      className="mb-1 block text-xs font-medium"
                    >
                      Command (Executable)
                    </label>
                    <input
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
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                    />
                    {fieldErrors.command && (
                      <p className="mt-1 text-xs text-status-failed">
                        {fieldErrors.command}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="stdio-cwd"
                      className="mb-1 block text-xs font-medium"
                    >
                      Working Directory <span className="text-muted-foreground">(optional)</span>
                    </label>
                    <input
                      id="stdio-cwd"
                      type="text"
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      placeholder="/srv/workspace"
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                    />
                    {fieldErrors.cwd && (
                      <p className="mt-1 text-xs text-status-failed">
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
                        key={`${idx}-${arg}`}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
                      >
                        <input
                          type="text"
                          value={arg}
                          aria-label={`Argument ${idx + 1}`}
                          onChange={(e) => {
                            const val = e.target.value;
                            setArgs((prev) =>
                              prev.map((item, i) => (i === idx ? val : item))
                            );
                          }}
                          style={{ width: `${Math.max(4, arg.length + 1)}ch` }}
                          className="max-w-xs bg-transparent outline-none"
                        />
                        <button
                          type="button"
                          aria-label={`Remove argument ${arg}`}
                          onClick={() =>
                            setArgs((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="text-muted-foreground hover:text-status-failed"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="mt-2 flex gap-2">
                    <input
                      type="text"
                      value={newArg}
                      onChange={(e) => setNewArg(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newArg.trim()) {
                          e.preventDefault();
                          setArgs((prev) => [...prev, newArg.trim()]);
                          setNewArg("");
                        }
                      }}
                      placeholder="Add argument..."
                      className="flex-1 rounded-md border border-input bg-background px-2.5 py-1 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!newArg.trim()}
                      onClick={() => {
                        if (!newArg.trim()) return;
                        setArgs((prev) => [...prev, newArg.trim()]);
                        setNewArg("");
                      }}
                      className="h-7 gap-1 text-xs"
                    >
                      <Plus className="h-3 w-3" />
                      Add Arg
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
                <div>
                  <label
                    htmlFor="http-url"
                    className="mb-1 block text-xs font-medium"
                  >
                    Endpoint URL
                  </label>
                  <input
                    id="http-url"
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={
                      isSse
                        ? "https://mcp.example.com/sse"
                        : "https://mcp.example.com/mcp"
                    }
                    className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                  />
                  {fieldErrors.url && (
                    <p className="mt-1 text-xs text-status-failed">
                      {fieldErrors.url}
                    </p>
                  )}
                </div>

                <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={acceptEncodingIdentity}
                    onChange={(e) =>
                      setAcceptEncodingIdentity(e.target.checked)
                    }
                    className="rounded border-input"
                  />
                  <span>
                    Send <code className="font-mono">Accept-Encoding: identity</code>
                  </span>
                </label>
              </div>
            )}

            {/* Env / Headers editor with Secret Vault Picker */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <div>
                  <span className="text-xs font-medium">
                    {isStdio ? "Environment Variables" : "HTTP Headers"}
                  </span>
                  <p className="text-[11px] text-muted-foreground">
                    Use <code className="font-mono">{"${secret:NAME}"}</code> or{" "}
                    <code className="font-mono">{"${env:VAR}"}</code> — never commit raw secrets.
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
                  {isStdio ? "Add Env" : "Add Header"}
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
                      <input
                        type="text"
                        value={row.key}
                        onChange={(e) =>
                          updateKvRow(isStdio, row.id, { key: e.target.value })
                        }
                        placeholder={isStdio ? "GITHUB_TOKEN" : "Authorization"}
                        aria-label={isStdio ? "Env key" : "Header key"}
                        className="w-2/5 rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                      />
                      <input
                        type="text"
                        value={row.value}
                        onChange={(e) =>
                          updateKvRow(isStdio, row.id, { value: e.target.value })
                        }
                        placeholder="${secret:GITHUB_TOKEN}"
                        aria-label={isStdio ? "Env value" : "Header value"}
                        className="flex-1 rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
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
                <label
                  htmlFor="server-session-mode"
                  className="mb-1 block text-xs font-medium"
                >
                  Session Mode
                </label>
                <select
                  id="server-session-mode"
                  value={sessionMode}
                  onChange={(e) => setSessionMode(e.target.value as SessionMode)}
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="shared_pool">Shared pool</option>
                  <option value="per_session">Per-session</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="server-startup-mode"
                  className="mb-1 block text-xs font-medium"
                >
                  Startup Mode
                </label>
                <select
                  id="server-startup-mode"
                  value={startupMode}
                  onChange={(e) => setStartupMode(e.target.value as StartupMode)}
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="eager">Eager (on boot)</option>
                  <option value="on_demand">On-demand</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="server-restart-policy"
                  className="mb-1 block text-xs font-medium"
                >
                  Restart Policy
                </label>
                <select
                  id="server-restart-policy"
                  value={restartPolicy}
                  onChange={(e) =>
                    setRestartPolicy(e.target.value as RestartPolicy)
                  }
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="on_failure">On failure</option>
                  <option value="always">Always</option>
                  <option value="never">Never</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="server-max-sessions"
                  className="mb-1 block text-xs font-medium"
                >
                  Max Sessions
                </label>
                <input
                  id="server-max-sessions"
                  type="number"
                  min={1}
                  max={128}
                  value={maxSessions}
                  onChange={(e) => setMaxSessions(Number(e.target.value) || 1)}
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div>
                <label
                  htmlFor="server-ping-interval"
                  className="mb-1 block text-xs font-medium"
                >
                  Ping Interval (s)
                </label>
                <input
                  id="server-ping-interval"
                  type="number"
                  min={5}
                  max={300}
                  value={pingIntervalS}
                  onChange={(e) =>
                    setPingIntervalS(Number(e.target.value) || 30)
                  }
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div>
                <label
                  htmlFor="server-request-timeout"
                  className="mb-1 block text-xs font-medium"
                >
                  Request Timeout (s)
                </label>
                <input
                  id="server-request-timeout"
                  type="number"
                  min={5}
                  max={600}
                  value={requestTimeoutS}
                  onChange={(e) =>
                    setRequestTimeoutS(Number(e.target.value) || 60)
                  }
                  className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            </div>

            {/* Tags & Enabled */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="server-tags"
                  className="mb-1 block text-xs font-medium"
                >
                  Tags <span className="text-muted-foreground">(comma-separated)</span>
                </label>
                <input
                  id="server-tags"
                  type="text"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  placeholder="git, dev, local"
                  className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div className="flex items-end pb-1.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="rounded border-input"
                  />
                  <span>Enabled (hot-reload immediately)</span>
                </label>
              </div>
            </div>

            {/* Embedded 4-Stage Live Tester */}
            <LiveTesterPanel
              title="Draft Connection Test"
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
              modalDescription="Uses the current form values (with secret references preserved) to build an executable Admin API prompt."
              buildPrompt={({ gatewayUrl, adminPat }) =>
                buildDraftPrompt(gatewayUrl, adminPat)
              }
            />
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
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
                  "Save Changes"
                ) : (
                  "Add Server"
                )}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
