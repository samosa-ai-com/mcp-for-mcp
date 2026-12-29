import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Activity,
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
import { useSseEvent, type ClientConnectedEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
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
  { id: "curl", label: "curl Verify" },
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

function validateBaseUrlInput(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { ok: false, error: "Enter a gateway base URL." };
  }
  if (!cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
    return { ok: false, error: "URL must start with http:// or https://" };
  }
  try {
    const parsed = new URL(cleaned);
    if (!parsed.host) {
      return { ok: false, error: "URL must include a host." };
    }
    if (parsed.search || parsed.hash) {
      return {
        ok: false,
        error: "Base URL must not contain query parameters or fragments.",
      };
    }
  } catch {
    return { ok: false, error: "Invalid URL format." };
  }
  return { ok: true, url: cleaned.replace(/\/+$/, "") };
}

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
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string | null>(null);
  const [customUrlInput, setCustomUrlInput] = useState("");
  const [customUrlError, setCustomUrlError] = useState<string | null>(null);
  const [routeStyle, setRouteStyle] = useState<"unified" | "explicit">("unified");
  const [localToken, setLocalToken] = useState(initialToken);
  const [showToken, setShowToken] = useState(false);
  const [activeTab, setActiveTab] = useState<ClientTabId>("cursor");
  const [desktopVariant, setDesktopVariant] =
    useState<ClaudeDesktopVariant>("remote_http");
  const [clineVariant, setClineVariant] = useState<ClineVariant>("cline");
  const [codexVariant, setCodexVariant] = useState<CodexVariant>("env_var");
  const [copiedSnippetId, setCopiedSnippetId] = useState<string | null>(null);
  const [pulseEvent, setPulseEvent] = useState<ClientConnectedEvent | null>(
    null
  );

  useEffect(() => {
    if (initialToken) {
      setLocalToken(initialToken);
    }
  }, [initialToken]);

  useEffect(() => {
    setPulseEvent(null);
  }, [agentId]);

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
      <Card className="border-destructive/40">
        <CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-sm text-destructive">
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
        </CardContent>
      </Card>
    );
  }

  if (!data) {
    return null;
  }

  const activeBaseUrl = selectedBaseUrl ?? data.base_url;

  return (
    <div className={cn("space-y-5", compact && "space-y-4")}>
      {/* Agent & Endpoint Summary + Live Pulse */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Laptop className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium">{data.machine_display_name}</span>
          <span className="text-muted-foreground">/</span>
          <span className="font-semibold">{data.agent_display_name}</span>
          <Badge variant="secondary" className="font-mono text-[11px]">
            {data.client_type}
          </Badge>
          {data.active_token_prefix && (
            <Badge variant="outline" className="font-mono text-[11px]">
              prefix: {data.active_token_prefix}…
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            {data.endpoint_url}
          </span>
          {pulseEvent ? (
            <Badge variant="healthy" className="shrink-0 whitespace-nowrap gap-1.5">
              <span className="h-2 w-2 rounded-full bg-status-healthy" />
              Connected ({pulseEvent.client_name || pulseEvent.transport})
            </Badge>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground">
              <Activity className="h-3.5 w-3.5" />
              Waiting for client handshake…
            </span>
          )}
        </div>
      </div>

      {/* Client Tabs & Active Snippet (kept first so config + Copy are above the fold at 390px) */}
      <div className="space-y-3">
        <div
          role="tablist"
          aria-label="Client config formats"
          className="flex flex-wrap gap-1.5 border-b border-border pb-2"
        >
          {availableTabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "min-h-10 shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                  selected
                    ? "bg-primary-action text-primary-foreground"
                    : "bg-secondary/60 text-secondary-foreground hover:bg-secondary"
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Claude Desktop Variant Toggle */}
        {activeTab === "claude_desktop" &&
          desktopVariantsAvailable.length > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
              <span className="text-xs font-medium text-muted-foreground">
                Claude Desktop transport mode:
              </span>
              <div
                role="group"
                aria-label="Claude Desktop transport variant"
                className="flex flex-wrap gap-1"
              >
                {desktopVariantsAvailable.map((item) => {
                  const active = desktopVariant === item.variant;
                  return (
                    <button
                      key={item.variant}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setDesktopVariant(item.variant)}
                      className={cn(
                        "min-h-10 whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                        active
                          ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

        {/* Cline / Roo Code Variant Toggle */}
        {activeTab === "cline" && clineVariantsAvailable.length > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
            <span className="text-xs font-medium text-muted-foreground">
              Cline / Roo Code format:
            </span>
            <div
              role="group"
              aria-label="Cline / Roo Code format variant"
              className="flex flex-wrap gap-1"
            >
              {clineVariantsAvailable.map((item) => {
                const active = clineVariant === item.variant;
                return (
                  <button
                    key={item.variant}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setClineVariant(item.variant)}
                    className={cn(
                      "whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Codex Variant Toggle */}
        {activeTab === "codex" && codexVariantsAvailable.length > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
            <span className="text-xs font-medium text-muted-foreground">
              Codex auth format:
            </span>
            <div
              role="group"
              aria-label="Codex auth variant"
              className="flex flex-wrap gap-1"
            >
              {codexVariantsAvailable.map((item) => {
                const active = codexVariant === item.variant;
                return (
                  <button
                    key={item.variant}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setCodexVariant(item.variant)}
                    className={cn(
                      "whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Active Snippet Card */}
        {activeSnippet && (
          <Card>
            <CardContent className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {activeSnippet.file_path_hint}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="font-mono text-[10px] uppercase">
                    {activeSnippet.language}
                  </Badge>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void handleCopy()}
                  >
                    {copiedSnippetId === activeSnippet.id ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-status-healthy" />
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
                <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{activeSnippet.notes}</span>
                </div>
              )}

              <CodeBlock
                content={renderedContent}
                language={activeSnippet.language}
                aria-label={`${activeSnippet.title} config snippet`}
              />

              {/* Live Handshake Verify Section on curl tab */}
              {activeTab === "curl" && (
                <div className="space-y-3 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Terminal className="h-3.5 w-3.5" />
                      <span>
                        Run a live 4-stage MCP handshake check against{" "}
                        <code className="font-mono text-foreground">
                          {data.endpoint_url}
                        </code>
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
                          Verifying…
                        </>
                      ) : (
                        <>
                          <Play className="h-3.5 w-3.5" />
                          Verify Handshake
                        </>
                      )}
                    </Button>
                  </div>

                  {!localToken.trim() && (
                    <p className="text-xs text-muted-foreground">
                      Tip: Paste a valid client token below if your gateway
                      requires Bearer authentication for{" "}
                      <code className="font-mono">/mcp</code>.
                    </p>
                  )}

                  {verifyMutation.isError && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        {verifyMutation.error instanceof ApiClientError
                          ? verifyMutation.error.message
                          : "Live handshake check failed."}
                      </span>
                    </div>
                  )}

                  {verifyMutation.data && (
                    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {verifyMutation.data.ok ? (
                            <Badge variant="healthy">Handshake Passed</Badge>
                          ) : (
                            <Badge variant="failed">Handshake Failed</Badge>
                          )}
                          <span className="font-mono text-xs text-muted-foreground">
                            {verifyMutation.data.transport_tested} ·{" "}
                            {Math.round(verifyMutation.data.total_duration_ms)} ms
                          </span>
                        </div>
                      </div>

                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {verifyMutation.data.stages.map((stage) => (
                          <div
                            key={stage.stage}
                            className="flex items-start justify-between gap-2 rounded border border-border bg-background px-2.5 py-2 text-xs"
                          >
                            <div className="flex min-w-0 items-start gap-1.5">
                              {stage.status === "passed" ? (
                                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-healthy" />
                              ) : stage.status === "failed" ? (
                                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-failed" />
                              ) : (
                                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                              )}
                              <div className="min-w-0">
                                <div className="font-medium capitalize">
                                  {stage.stage}
                                </div>
                                <div className="truncate text-muted-foreground">
                                  {stage.error || stage.summary}
                                </div>
                              </div>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                              {Math.round(stage.duration_ms)}ms
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {/* Gateway Address, Endpoint Variant & Local Token Controls */}
      <Card>
        <CardHeader className={cn("pb-3", compact && "p-4 pb-2")}>
          <CardTitle className="text-sm font-medium">
            Connection &amp; Token Settings
          </CardTitle>
        </CardHeader>
        <CardContent className={cn("space-y-4", compact && "p-4 pt-0")}>
          {/* Gateway Address Presets + Custom Input */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                id={`gateway-addr-label-${agentId}`}
                className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
              >
                <Globe className="h-3.5 w-3.5" aria-hidden="true" />
                Gateway Address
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
                          ? "border-primary bg-primary/10 font-medium text-blue-700 dark:text-blue-300"
                          : "border-border bg-background text-foreground hover:bg-accent"
                      )}
                    >
                      <span className="shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {candidateKindBadge(candidate.kind)}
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
              <input
                type="url"
                aria-label="Custom gateway base URL"
                value={customUrlInput}
                onChange={(e) => {
                  setCustomUrlInput(e.target.value);
                  if (customUrlError) setCustomUrlError(null);
                }}
                placeholder="http://127.0.0.1:8765"
                className="h-10 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8 sm:flex-1"
              />
              <Button type="submit" variant="outline" size="sm">
                Apply URL
              </Button>
            </form>
            {customUrlError && (
              <p className="text-xs text-destructive" role="alert">
                {customUrlError}
              </p>
            )}
          </div>

          {/* Endpoint Variant Toggle (Unified vs Explicit) */}
          {hasExplicitVariant && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Endpoint Route Style
              </span>
              <div
                className="inline-flex max-w-full flex-wrap rounded-md border border-border bg-muted/40 p-0.5 sm:flex-nowrap"
                role="group"
                aria-label="Endpoint route style"
              >
                <button
                  type="button"
                  onClick={() => setRouteStyle("unified")}
                  aria-pressed={routeStyle === "unified"}
                  className={cn(
                    "min-h-10 whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                    routeStyle === "unified"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Unified (<span className="font-mono">/mcp</span>)
                </button>
                <button
                  type="button"
                  onClick={() => setRouteStyle("explicit")}
                  aria-pressed={routeStyle === "explicit"}
                  className={cn(
                    "min-h-10 max-w-full break-all rounded px-2.5 py-1 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                    routeStyle === "explicit"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Explicit (
                  <span className="font-mono">
                    /p/{data.machine_slug}/{data.agent_slug}/mcp
                  </span>
                  )
                </button>
              </div>
            </div>
          )}

          {/* Local-only Token Input */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={`snippet-token-${agentId}`}
                className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
              >
                <KeyRound className="h-3.5 w-3.5" />
                Client Bearer Token (local browser memory only)
              </label>
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-muted-foreground">
                <ShieldCheck className="h-3 w-3 text-status-healthy" />
                Never sent to /snippets
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                id={`snippet-token-${agentId}`}
                type={showToken ? "text" : "password"}
                aria-label="Client bearer token"
                value={localToken}
                onChange={(e) => setLocalToken(e.target.value)}
                placeholder="YOUR_MFM_TOKEN"
                autoComplete="off"
                spellCheck={false}
                className="h-10 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-8"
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
        </CardContent>
      </Card>
    </div>
  );
}
