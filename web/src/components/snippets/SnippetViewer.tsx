import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  Globe,
  Info,
  KeyRound,
  Laptop,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import { api, ApiClientError, type ApiSchemas } from "@/lib/api";
import { copyToClipboard } from "@/lib/clipboard";
import { formatDurationMs } from "@/lib/format";
import { validateBaseUrlInput } from "@/lib/gatewayUrl";
import { useSseEvent, type ClientConnectedEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { TabPanel, Tabs } from "@/components/ui/tabs";
import { CodeBlock } from "./highlight";

type AgentSnippetsResponseDTO = ApiSchemas["AgentSnippetsResponseDTO"];
type ClientSnippetDTO = ApiSchemas["ClientSnippetDTO"];
type ServerTestRequestDTO = ApiSchemas["ServerTestRequestDTO"];
type ServerTestResponseDTO = ApiSchemas["ServerTestResponseDTO"];
type CandidateBaseUrlDTO = ApiSchemas["CandidateBaseUrlDTO"];

type ClientTabId =
  | "cursor"
  | "claude_code"
  | "claude_desktop"
  | "windsurf"
  | "vscode"
  | "cline"
  | "gemini_cli"
  | "zed"
  | "codex"
  | "opencode"
  | "curl"
  | (string & {});

type ClaudeDesktopVariant =
  | "remote_http"
  | "stdio_connect"
  | "stdio_uvx_proxy";

type ClineVariant = "cline" | "roo_code";

type CodexVariant = "env_var" | "inline_headers";

const CLIENT_TABS: { id: ClientTabId; label: string }[] = [
  { id: "cursor", label: "Cursor" },
  { id: "claude_code", label: "Claude Code CLI" },
  { id: "claude_desktop", label: "Claude Desktop" },
  { id: "windsurf", label: "Windsurf" },
  { id: "vscode", label: "VS Code / Copilot" },
  { id: "cline", label: "Cline / Roo Code" },
  { id: "gemini_cli", label: "Gemini CLI" },
  { id: "zed", label: "Zed" },
  { id: "codex", label: "Codex TOML" },
  { id: "opencode", label: "OpenCode JSON" },
  { id: "curl", label: "curl verify" },
];

const CLAUDE_DESKTOP_VARIANTS: {
  variant: ClaudeDesktopVariant;
  label: string;
}[] = [
  { variant: "remote_http", label: "Remote HTTP" },
  { variant: "stdio_connect", label: "mcp-for-mcp connect (stdio)" },
  { variant: "stdio_uvx_proxy", label: "uvx mcp-proxy (fallback)" },
];

const CLINE_VARIANTS: {
  variant: ClineVariant;
  label: string;
}[] = [
  { variant: "cline", label: "Cline (streamableHttp)" },
  { variant: "roo_code", label: "Roo Code (streamable-http)" },
];

const CODEX_VARIANTS: {
  variant: CodexVariant;
  label: string;
}[] = [
  { variant: "env_var", label: "Env var (MFM_TOKEN)" },
  { variant: "inline_headers", label: "Inline header (http_headers)" },
];

function candidateKindBadge(kind: CandidateBaseUrlDTO["kind"]): string {
  switch (kind) {
    case "loopback":
      return "Loopback";
    case "lan_ip":
      return "LAN";
    case "mdns":
      return ".local";
    case "https":
      return "HTTPS";
  }
}

export interface SnippetViewerProps {
  agentId: string;
  initialToken?: string;
  compact?: boolean;
}

export function SnippetViewer({
  agentId,
  initialToken = "",
  compact = false,
}: SnippetViewerProps) {
  const snippetTabsId = useId();
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string | null>(null);
  const [customUrlInput, setCustomUrlInput] = useState("");
  const [customUrlError, setCustomUrlError] = useState<string | null>(null);
  const [routeStyle, setRouteStyle] = useState<"unified" | "explicit">("unified");
  const [localToken, setLocalToken] = useState(initialToken);
  const [showToken, setShowToken] = useState(false);
  // Until someone picks an app, show the one this agent uses.
  const [chosenTab, setChosenTab] = useState<ClientTabId | null>(null);
  const [desktopVariant, setDesktopVariant] =
    useState<ClaudeDesktopVariant>("remote_http");
  const [clineVariant, setClineVariant] = useState<ClineVariant>("cline");
  const [codexVariant, setCodexVariant] = useState<CodexVariant>("env_var");
  const [copiedSnippetId, setCopiedSnippetId] = useState<string | null>(null);
  const [pulseEvent, setPulseEvent] = useState<ClientConnectedEvent | null>(
    null
  );

  const prevAgentIdRef = useRef(agentId);

  const handleClientConnected = useCallback(
    (event: ClientConnectedEvent) => {
      if (event.agent_id === agentId) {
        setPulseEvent(event);
      }
    },
    [agentId]
  );

  useSseEvent("client.connected", handleClientConnected);

  const snippetsQuery = useQuery({
    queryKey: ["agent-snippets", agentId, selectedBaseUrl, routeStyle],
    queryFn: () =>
      api.get<AgentSnippetsResponseDTO>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/snippets`,
        {
          query: {
            ...(selectedBaseUrl ? { base_url: selectedBaseUrl } : {}),
            route_style: routeStyle,
          },
        }
      ),
    enabled: Boolean(agentId),
  });

  const data = snippetsQuery.data;

  useEffect(() => {
    if (data?.base_url && !selectedBaseUrl) {
      setCustomUrlInput(data.base_url);
    }
  }, [data?.base_url, selectedBaseUrl]);

  const verifyMutation = useMutation({
    mutationFn: (payload: ServerTestRequestDTO) =>
      api.post<ServerTestResponseDTO>("/api/v1/servers/test", payload),
  });
  const verifyMutationResetRef = useRef(verifyMutation.reset);
  verifyMutationResetRef.current = verifyMutation.reset;

  useEffect(() => {
    const agentChanged = prevAgentIdRef.current !== agentId;
    prevAgentIdRef.current = agentId;
    if (agentChanged) {
      setLocalToken(initialToken);
      setShowToken(false);
      setSelectedBaseUrl(null);
      setCustomUrlInput("");
      setCustomUrlError(null);
      setPulseEvent(null);
      setChosenTab(null);
      setCopiedSnippetId(null);
      verifyMutationResetRef.current();
    } else if (initialToken) {
      setLocalToken(initialToken);
    }
  }, [agentId, initialToken]);

  const availableTabs = useMemo(() => {
    const snippets = data?.snippets;
    if (!snippets?.length) return CLIENT_TABS;
    const knownTabs = CLIENT_TABS.filter((tab) =>
      snippets.some((s) => s.client === tab.id || s.id === tab.id)
    );
    const knownIds = new Set(CLIENT_TABS.map((t) => t.id));
    const extras: { id: ClientTabId; label: string }[] = [];
    for (const s of snippets) {
      if (!knownIds.has(s.client) && !extras.some((e) => e.id === s.client)) {
        extras.push({ id: s.client, label: s.title });
      }
    }
    return [...knownTabs, ...extras];
  }, [data?.snippets]);

  const activeTab: ClientTabId =
    chosenTab ??
    availableTabs.find((tab) => tab.id === data?.client_type)?.id ??
    availableTabs[0].id;

  const activeSnippet: ClientSnippetDTO | null = useMemo(() => {
    if (!data?.snippets?.length) return null;
    if (activeTab === "claude_desktop") {
      const desktopSnippets = data.snippets.filter(
        (s) => s.client === "claude_desktop"
      );
      return (
        desktopSnippets.find((s) => s.variant === desktopVariant) ??
        desktopSnippets[0] ??
        null
      );
    }
    if (activeTab === "cline") {
      const clineSnippets = data.snippets.filter((s) => s.client === "cline");
      return (
        clineSnippets.find((s) => s.variant === clineVariant) ??
        clineSnippets[0] ??
        null
      );
    }
    if (activeTab === "codex") {
      const codexSnippets = data.snippets.filter((s) => s.client === "codex");
      return (
        codexSnippets.find((s) => s.variant === codexVariant) ??
        codexSnippets[0] ??
        null
      );
    }
    return (
      data.snippets.find((s) => s.client === activeTab || s.id === activeTab) ??
      data.snippets[0] ??
      null
    );
  }, [data?.snippets, activeTab, desktopVariant, clineVariant, codexVariant]);

  const renderedContent = useMemo(() => {
    if (!activeSnippet) return "";
    const placeholder = data?.token_placeholder || "<YOUR_MFM_TOKEN>";
    const trimmed = localToken.trim();
    if (!trimmed) return activeSnippet.content;
    return activeSnippet.content.split(placeholder).join(trimmed);
  }, [activeSnippet, data?.token_placeholder, localToken]);

  const desktopVariantsAvailable = useMemo(() => {
    if (!data?.snippets) return [];
    return CLAUDE_DESKTOP_VARIANTS.filter((v) =>
      data.snippets.some(
        (s) => s.client === "claude_desktop" && s.variant === v.variant
      )
    );
  }, [data?.snippets]);

  const clineVariantsAvailable = useMemo(() => {
    if (!data?.snippets) return [];
    return CLINE_VARIANTS.filter((v) =>
      data.snippets.some((s) => s.client === "cline" && s.variant === v.variant)
    );
  }, [data?.snippets]);

  const codexVariantsAvailable = useMemo(() => {
    if (!data?.snippets) return [];
    return CODEX_VARIANTS.filter((v) =>
      data.snippets.some((s) => s.client === "codex" && s.variant === v.variant)
    );
  }, [data?.snippets]);

  const hasExplicitVariant = Boolean(
    data?.explicit_endpoint_url && data.explicit_endpoint_url.length > 0
  );

  function handleSelectPresetUrl(url: string) {
    setCustomUrlError(null);
    setSelectedBaseUrl(url);
    setCustomUrlInput(url);
  }

  function handleApplyCustomUrl(e: React.FormEvent) {
    e.preventDefault();
    const res = validateBaseUrlInput(customUrlInput);
    if (!res.ok) {
      setCustomUrlError(res.error);
      return;
    }
    setCustomUrlError(null);
    setSelectedBaseUrl(res.url);
    setCustomUrlInput(res.url);
  }

  function handleResetBaseUrl() {
    setCustomUrlError(null);
    setSelectedBaseUrl(null);
  }

  async function handleCopy() {
    if (!activeSnippet) return;
    const res = await copyToClipboard(renderedContent, {
      label: activeSnippet.title,
    });
    if (res.ok) {
      setCopiedSnippetId(activeSnippet.id);
      setTimeout(() => {
        setCopiedSnippetId((prev) =>
          prev === activeSnippet.id ? null : prev
        );
      }, 2000);
    }
  }

  function handleRunVerify() {
    if (!data) return;
    const trimmed = localToken.trim();
    verifyMutation.mutate({
      transport: "streamable_http",
      url: data.endpoint_url,
      headers_refs: trimmed ? { Authorization: `Bearer ${trimmed}` } : {},
      timeout_s: 10,
      try_upgrade_streamable_http: false,
    });
  }

  if (snippetsQuery.isLoading) {
    return (
      <div className="space-y-4" aria-busy="true" aria-label="Loading snippets">
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }

  if (snippetsQuery.isError) {
    const err = snippetsQuery.error;
    const message =
      err instanceof ApiClientError
        ? err.message
        : "Failed to load client config snippets.";
    return (
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="alert"
          className="flex items-start gap-2.5 text-sm text-status-failed"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{message}</span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void snippetsQuery.refetch()}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </Button>
      </div>
    );
  }

  if (!data) {
    return null;
  }

  const activeBaseUrl = selectedBaseUrl ?? data.base_url;

  return (
    <div className={cn("space-y-5", compact && "space-y-4")}>
      <div className="space-y-3">
        <Tabs
          idPrefix={snippetTabsId}
          label="Client config formats"
          value={activeTab}
          onValueChange={setChosenTab}
          items={availableTabs.map((tab) => ({
            value: tab.id,
            label: tab.label,
            panelId: `${snippetTabsId}-panel-${tab.id}`,
          }))}
        />

        <TabPanel
          id={`${snippetTabsId}-panel-${activeTab}`}
          labelledBy={`${snippetTabsId}-tab-${activeTab}`}
          className="space-y-3"
        >
        {/* Claude Desktop Variant Toggle */}
        {activeTab === "claude_desktop" &&
          desktopVariantsAvailable.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                Claude Desktop transport
              </span>
              <SegmentedControl
                label="Claude Desktop transport variant"
                value={desktopVariant}
                onValueChange={setDesktopVariant}
                options={desktopVariantsAvailable.map((item) => ({
                  value: item.variant,
                  label: item.label,
                }))}
              />
            </div>
          )}

        {/* Cline / Roo Code Variant Toggle */}
        {activeTab === "cline" && clineVariantsAvailable.length > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              Cline / Roo Code format
            </span>
            <SegmentedControl
              label="Cline / Roo Code format variant"
              value={clineVariant}
              onValueChange={setClineVariant}
              options={clineVariantsAvailable.map((item) => ({
                value: item.variant,
                label: item.label,
              }))}
            />
          </div>
        )}

        {/* Codex Variant Toggle */}
        {activeTab === "codex" && codexVariantsAvailable.length > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              Codex auth format
            </span>
            <SegmentedControl
              label="Codex auth variant"
              value={codexVariant}
              onValueChange={setCodexVariant}
              options={codexVariantsAvailable.map((item) => ({
                value: item.variant,
                label: item.label,
              }))}
            />
          </div>
        )}

        {/* Active snippet */}
        {activeSnippet && (
          <div className="space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-2">
                <FileCode2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="break-all font-mono text-xs text-muted-foreground">
                  {activeSnippet.file_path_hint}
                </span>
              </div>
              <div className="flex shrink-0 flex-row-reverse items-center justify-end gap-2 sm:flex-row">
                <Badge variant="outline" className="font-mono">
                  {activeSnippet.language}
                </Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => void handleCopy()}
                >
                  {copiedSnippetId === activeSnippet.id ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy
                    </>
                  )}
                </Button>
              </div>
            </div>

            {activeSnippet.notes && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{activeSnippet.notes}</span>
              </p>
            )}

            <CodeBlock
              content={renderedContent}
              language={activeSnippet.language}
              aria-label={`${activeSnippet.title} config snippet`}
            />

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    pulseEvent ? "bg-status-healthy" : "bg-status-unknown"
                  )}
                />
                <span>
                  {pulseEvent
                    ? `Connected (${pulseEvent.client_name || pulseEvent.transport})`
                    : "Waiting for the client to connect…"}
                </span>
              </span>
            </div>

            {/* Live Handshake Verify Section on curl tab */}
            {activeTab === "curl" && (
              <div className="space-y-2 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                    <Terminal className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0">
                      Test from the gateway host against{" "}
                      <code className="break-all font-mono text-foreground">
                        {data.endpoint_url}
                      </code>{" "}
                      (does not verify connectivity from your client machine)
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={verifyMutation.isPending}
                    onClick={handleRunVerify}
                  >
                    {verifyMutation.isPending ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Testing…
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5" />
                        Run test
                      </>
                    )}
                  </Button>
                </div>

                {!localToken.trim() && (
                  <p className="text-xs text-muted-foreground">
                    Tip: Paste a client token below if the gateway requires a
                    bearer token for{" "}
                    <code className="font-mono">/mcp</code>.
                  </p>
                )}

                {verifyMutation.isError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 text-xs text-status-failed"
                  >
                    <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      {verifyMutation.error instanceof ApiClientError
                        ? verifyMutation.error.message
                        : "Connection test failed."}
                    </span>
                  </div>
                )}

                {verifyMutation.data && (
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "h-2 w-2 shrink-0 rounded-full",
                          verifyMutation.data.ok
                            ? "bg-status-healthy"
                            : "bg-status-failed"
                        )}
                      />
                      <span
                        className={
                          verifyMutation.data.ok
                            ? "text-foreground"
                            : "text-status-failed"
                        }
                      >
                        {verifyMutation.data.ok ? "Test passed" : "Test failed"}
                      </span>
                    </span>
                    <span className="font-mono">
                      {verifyMutation.data.transport_tested} ·{" "}
                      {formatDurationMs(verifyMutation.data.total_duration_ms)}
                    </span>
                    {verifyMutation.data.stages.map((stage) => (
                      <span
                        key={stage.stage}
                        className="inline-flex items-center gap-1"
                      >
                        {stage.status === "passed" ? (
                          <CheckCircle2 className="h-3 w-3 shrink-0 text-muted-foreground" />
                        ) : stage.status === "failed" ? (
                          <XCircle className="h-3 w-3 shrink-0 text-status-failed" />
                        ) : (
                          <AlertCircle className="h-3 w-3 shrink-0 text-muted-foreground" />
                        )}
                        <span className="font-medium capitalize">
                          {stage.stage}
                        </span>
                        <span
                          className={
                            stage.status === "failed"
                              ? "text-status-failed"
                              : undefined
                          }
                        >
                          {stage.error || stage.summary}
                        </span>
                        <span className="tabular-nums">
                          ({formatDurationMs(stage.duration_ms)})
                        </span>
                      </span>
                    ))}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
        </TabPanel>
      </div>

      {/* Address and token controls */}
      <div className="space-y-4 border-t border-border pt-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">
            Address and token
          </h2>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Laptop className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {data.machine_display_name} / {data.agent_display_name}
              </span>
            </span>
            <span>
              <Badge variant="secondary" className="font-mono">
                {data.client_type}
              </Badge>
            </span>
            {data.active_token_prefix && (
              <span>
                active token prefix{" "}
                <code className="break-all font-mono">
                  {data.active_token_prefix}…
                </code>
              </span>
            )}
          </p>
        </div>

        {/* Gateway address Presets + Custom Input */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              id={`gateway-addr-label-${agentId}`}
              className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              Gateway address
            </span>
            <span className="min-w-0 break-all font-mono text-xs text-muted-foreground">
              Endpoint:{" "}
              <strong className="text-foreground">{data.endpoint_url}</strong>
            </span>
          </div>

          {data.candidate_base_urls.length > 0 && (
            <div
              className="flex flex-wrap gap-2"
              role="group"
              aria-labelledby={`gateway-addr-label-${agentId}`}
            >
              {data.candidate_base_urls.map((candidate) => {
                const isSelected = activeBaseUrl === candidate.url;
                return (
                  <button
                    key={`${candidate.kind}-${candidate.url}`}
                    type="button"
                    onClick={() => handleSelectPresetUrl(candidate.url)}
                    aria-pressed={isSelected}
                    className={cn(
                      "inline-flex min-h-10 max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                      isSelected
                        ? "border-primary bg-primary/10 font-medium text-accent-foreground"
                        : "border-border bg-transparent text-foreground hover:bg-accent"
                    )}
                  >
                    <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">
                      {candidate.label || candidateKindBadge(candidate.kind)}
                    </span>
                    <span className="min-w-0 break-all font-mono">{candidate.url}</span>
                  </button>
                );
              })}
            </div>
          )}

          <form
            onSubmit={handleApplyCustomUrl}
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
          >
            <Input
              type="url"
              aria-label="Custom gateway base URL"
              value={customUrlInput}
              onChange={(e) => {
                setCustomUrlInput(e.target.value);
                if (customUrlError) setCustomUrlError(null);
              }}
              placeholder="http://127.0.0.1:8765"
              controlSize="sm"
              mono
              aria-invalid={customUrlError ? true : undefined}
              className="min-w-0 sm:flex-1"
            />
            <Button type="submit" variant="outline" size="sm">
              Apply URL
            </Button>
            {selectedBaseUrl !== null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleResetBaseUrl}
              >
                Reset to detected address
              </Button>
            )}
          </form>
          {customUrlError && (
            <p className="text-xs text-status-failed" role="alert">
              {customUrlError}
            </p>
          )}
        </div>

        {/* Endpoint Variant Toggle (Unified vs Explicit) */}
        {hasExplicitVariant && (
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">
              Endpoint route style
            </span>
            <SegmentedControl
              label="Endpoint route style"
              value={routeStyle}
              onValueChange={setRouteStyle}
              options={[
                {
                  value: "unified",
                  label: (
                    <>
                      Unified (<span className="font-mono">/mcp</span>)
                    </>
                  ),
                },
                {
                  value: "explicit",
                  label: (
                    <>
                      Explicit (
                      <span className="font-mono">
                        /p/{data.machine_slug}/{data.agent_slug}/mcp
                      </span>
                      )
                    </>
                  ),
                },
              ]}
            />
          </div>
        )}

        {/* Local-only Token Input */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label
              htmlFor={`snippet-token-${agentId}`}
              className="flex items-center gap-1.5"
            >
              <KeyRound className="h-3.5 w-3.5" />
              Client bearer token (kept in this tab only)
            </Label>
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
              <ShieldCheck className="h-3 w-3" />
              Not saved anywhere
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Input
              id={`snippet-token-${agentId}`}
              type={showToken ? "text" : "password"}
              aria-label="Client bearer token"
              value={localToken}
              onChange={(e) => setLocalToken(e.target.value)}
              placeholder="YOUR_MFM_TOKEN"
              autoComplete="off"
              spellCheck={false}
              controlSize="sm"
              mono
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={showToken ? "Hide token" : "Show token"}
              onClick={() => setShowToken((v) => !v)}
            >
              {showToken ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
            </Button>
            {localToken.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setLocalToken("")}
              >
                Clear
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
