import { useEffect, useState, type FormEvent } from "react";
import {
  FileJson,
  FolderSearch,
  KeyRound,
  Plus,
  Server,
  Sparkles,
  Trash2,
} from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import {
  buildAddServerPrompt,
  buildImportServersPrompt,
} from "@/lib/agentPrompts";
import { tokenizeCommandLine } from "@/lib/commandArgs";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox, Input, Label, Select, Textarea } from "@/components/ui/field";
import { Tabs } from "@/components/ui/tabs";
import { pushToast } from "@/components/ui/toast";
import {
  extractSecretValueFromContent,
  rewriteSecretRef,
} from "../../importer/utils";
import {
  FALLBACK_TEMPLATES,
  slugify,
  templateToDraft,
  type ImportCandidateDTO,
  type ImportCommitResponseDTO,
  type ImportParseResponseDTO,
  type LocalScanResponseDTO,
  type LocalScanSourceDTO,
  type ServerDraft,
  type ServerTemplateDTO,
  type ServerTemplateListResponse,
  type UpstreamServerCreateRequest,
  type UpstreamServerDTO,
  type UpstreamTransport,
} from "../types";

type ParseOrigin =
  | { kind: "local_scan"; sourceId: string; sourceLabel: string }
  | { kind: "inline"; content: string; sourceLabel: string };

interface Step2ServersProps {
  servers: UpstreamServerDTO[];
  onServersChanged: () => Promise<void>;
  onBack: () => void;
  onNext: () => void;
}

function mergeTemplates(apiItems: ServerTemplateDTO[]): ServerTemplateDTO[] {
  if (apiItems.length === 0) return FALLBACK_TEMPLATES;
  const byId = new Map<string, ServerTemplateDTO>();
  for (const item of apiItems) {
    byId.set(item.id.toLowerCase(), item);
  }
  const merged = [...apiItems];
  for (const fb of FALLBACK_TEMPLATES) {
    if (!byId.has(fb.id.toLowerCase())) {
      merged.push(fb);
    }
  }
  return merged;
}

function rowsToRecord(
  rows: Array<{ key: string; ref: string }>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (row.key.trim() && row.ref.trim()) {
      out[row.key.trim()] = row.ref.trim();
    }
  }
  return out;
}

export function Step2Servers({
  servers,
  onServersChanged,
  onBack,
  onNext,
}: Step2ServersProps) {
  const [method, setMethod] = useState<"templates" | "import">("templates");
  const [templates, setTemplates] =
    useState<ServerTemplateDTO[]>(FALLBACK_TEMPLATES);
  const [templatesFallback, setTemplatesFallback] = useState(false);
  const [draft, setDraft] = useState<ServerDraft>(() =>
    templateToDraft(FALLBACK_TEMPLATES[0])
  );
  const [slugTouched, setSlugTouched] = useState(false);
  const [addingServer, setAddingServer] = useState(false);

  // Importer state
  const [pasteContent, setPasteContent] = useState("");
  const [scanSources, setScanSources] = useState<LocalScanSourceDTO[] | null>(
    null
  );
  const [scanning, setScanning] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [parsedResult, setParsedResult] =
    useState<ImportParseResponseDTO | null>(null);
  const [parseOrigin, setParseOrigin] = useState<ParseOrigin | null>(null);
  const [promoteSecrets, setPromoteSecrets] = useState(true);
  const [selectedSlugs, setSelectedSlugs] = useState<Record<string, boolean>>(
    {}
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .get<ServerTemplateListResponse>("/api/v1/servers/templates")
      .then((res) => {
        if (!active) return;
        setTemplatesFallback(false);
        setTemplates(mergeTemplates(res.items ?? []));
      })
      .catch(() => {
        if (!active) return;
        setTemplatesFallback(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSelectTemplate = (tpl: ServerTemplateDTO) => {
    setDraft(templateToDraft(tpl));
    setSlugTouched(false);
    setErrorMsg(null);
  };

  const handleAddFromDraft = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanSlug = slugify(draft.slug || draft.display_name);
    if (!draft.display_name.trim() || !cleanSlug) {
      setErrorMsg("Server name and slug are required.");
      return;
    }
    if (draft.transport === "stdio" && !draft.command.trim()) {
      setErrorMsg("Command is required for stdio servers.");
      return;
    }
    if (draft.transport !== "stdio" && !draft.url.trim()) {
      setErrorMsg("A URL is required for HTTP or SSE servers.");
      return;
    }

    const env_refs =
      draft.transport === "stdio" ? rowsToRecord(draft.envRefs) : {};
    const headers_refs =
      draft.transport !== "stdio" ? rowsToRecord(draft.headersRefs) : {};
    const args = tokenizeCommandLine(draft.argsText);

    const payload: UpstreamServerCreateRequest = {
      display_name: draft.display_name.trim(),
      slug: cleanSlug,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command.trim() : null,
      args: draft.transport === "stdio" ? args : [],
      url: draft.transport !== "stdio" ? draft.url.trim() : null,
      env_refs,
      headers_refs,
      enabled: true,
      accept_encoding_identity: false,
      max_sessions: 3,
      ping_interval_s: 30,
      request_timeout_s: 60,
      restart_policy: "on_failure",
      session_mode: "shared_pool",
      startup_mode: "eager",
      tags: [],
    };

    setAddingServer(true);
    try {
      await api.post<UpstreamServerDTO>("/api/v1/servers", payload);
      pushToast(`Added server ${payload.display_name}`);
      await onServersChanged();
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : "Failed to add server.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setAddingServer(false);
    }
  };

  const handleLocalScan = async () => {
    setErrorMsg(null);
    setScanning(true);
    try {
      const res = await api.get<LocalScanResponseDTO>(
        "/api/v1/importers/local-scan"
      );
      setScanSources(res.sources ?? []);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Failed to scan local client configs.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setScanning(false);
    }
  };

  const applyParsedResponse = (
    res: ImportParseResponseDTO,
    origin: ParseOrigin
  ) => {
    setParsedResult(res);
    setParseOrigin(origin);
    setPromoteSecrets(true);
    const initial: Record<string, boolean> = {};
    for (const c of res.candidates ?? []) {
      initial[c.source_key] = c.default_action !== "skip";
    }
    setSelectedSlugs(initial);
  };

  const handleParseSource = async (src: LocalScanSourceDTO) => {
    setErrorMsg(null);
    setParsing(true);
    try {
      const res = await api.post<ImportParseResponseDTO>(
        "/api/v1/importers/parse",
        {
          source_id: src.source_id,
          format: "auto",
        }
      );
      applyParsedResponse(res, {
        kind: "local_scan",
        sourceId: src.source_id,
        sourceLabel: src.display_name,
      });
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : "Failed to parse config.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setParsing(false);
    }
  };

  const handleParsePaste = async () => {
    if (!pasteContent.trim()) {
      setErrorMsg("Paste a JSON or TOML MCP configuration first.");
      return;
    }
    const contentSnapshot = pasteContent;
    setErrorMsg(null);
    setParsing(true);
    try {
      const res = await api.post<ImportParseResponseDTO>(
        "/api/v1/importers/parse",
        {
          content: contentSnapshot,
          format: "auto",
        }
      );
      applyParsedResponse(res, {
        kind: "inline",
        content: contentSnapshot,
        sourceLabel: "pasted config",
      });
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Could not parse pasted config.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setParsing(false);
    }
  };

  const totalDetectedSecrets = (parsedResult?.candidates ?? []).reduce(
    (sum, c) =>
      selectedSlugs[c.source_key]
        ? sum + (c.detected_secrets?.length ?? 0)
        : sum,
    0
  );

  const handleCommitImport = async () => {
    if (!parsedResult?.candidates || parsedResult.candidates.length === 0) {
      return;
    }
    setErrorMsg(null);

    const createSecrets: Array<{ name: string; value: string }> = [];
    const promoteLocalSecrets: Array<{
      source_id: string;
      source_key: string;
      field: "env_refs" | "headers_refs";
      key: string;
      secret_name: string;
    }> = [];
    const seenSecretNames = new Set<string>();

    const items = parsedResult.candidates
      .filter((c: ImportCandidateDTO) => selectedSlugs[c.source_key])
      .map((c: ImportCandidateDTO) => {
        let envRefs = { ...(c.env_refs ?? {}) };
        let headersRefs = { ...(c.headers_refs ?? {}) };

        if (promoteSecrets && parseOrigin) {
          for (const sec of c.detected_secrets ?? []) {
            if (sec.already_in_vault) continue;
            const trimmedName = sec.secret_name.trim();
            if (!trimmedName) continue;

            if (sec.field === "env_refs") {
              envRefs = rewriteSecretRef(envRefs, sec.key, trimmedName);
            } else {
              headersRefs = rewriteSecretRef(headersRefs, sec.key, trimmedName);
            }

            if (seenSecretNames.has(trimmedName)) continue;

            if (parseOrigin.kind === "local_scan") {
              seenSecretNames.add(trimmedName);
              promoteLocalSecrets.push({
                source_id: parseOrigin.sourceId,
                source_key: c.source_key,
                field: sec.field,
                key: sec.key,
                secret_name: trimmedName,
              });
            } else {
              const rawVal = extractSecretValueFromContent(
                parseOrigin.content,
                parsedResult.detected_format,
                c.source_key,
                sec.field,
                sec.key,
                sec.field === "env_refs"
                  ? envRefs[sec.key]
                  : headersRefs[sec.key]
              );
              if (rawVal !== null) {
                seenSecretNames.add(trimmedName);
                createSecrets.push({ name: trimmedName, value: rawVal });
              }
            }
          }
        }

        return {
          action:
            c.collision_status === "collision" && c.suggested_rename_slug
              ? ("rename" as const)
              : ("create" as const),
          slug:
            c.collision_status === "collision" && c.suggested_rename_slug
              ? c.suggested_rename_slug
              : c.slug,
          display_name: c.display_name,
          transport: c.transport,
          command: c.command ?? null,
          args: c.args ?? [],
          cwd: c.cwd ?? null,
          url: c.url ?? null,
          env_refs: envRefs,
          headers_refs: headersRefs,
          session_mode: c.session_mode,
          startup_mode: c.startup_mode,
          enabled: true,
        };
      });

    if (items.length === 0) {
      setErrorMsg("Select at least one candidate server to import.");
      return;
    }

    setCommitting(true);
    try {
      const res = await api.post<ImportCommitResponseDTO>(
        "/api/v1/importers/commit",
        {
          items,
          create_secrets: createSecrets,
          promote_local_secrets: promoteLocalSecrets,
          test_before_import: false,
          commit_on_test_failure: true,
        }
      );
      const failedItems = (res.results ?? []).filter(
        (r) => r.status === "failed"
      );
      const failedCount = Math.max(res.failed_count ?? 0, failedItems.length);

      if (failedCount > 0) {
        const details = failedItems
          .map((r) => `${r.slug}${r.error ? ` (${r.error})` : ""}`)
          .join(", ");
        const summary = details
          ? `Failed to import ${failedCount} ${failedCount === 1 ? "server" : "servers"}: ${details}`
          : `Failed to import ${failedCount} ${failedCount === 1 ? "server" : "servers"}.`;
        setErrorMsg(summary);
        pushToast(summary, "destructive");
        if (res.imported_count > 0) {
          await onServersChanged();
        }
        return;
      }

      pushToast(
        `Imported ${res.imported_count} ${res.imported_count === 1 ? "server" : "servers"}`
      );
      // Clear raw pasted config and extracted secret references immediately.
      setParsedResult(null);
      setParseOrigin(null);
      setPasteContent("");
      await onServersChanged();
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.message : "Import commit failed.";
      setErrorMsg(msg);
      pushToast(msg, "destructive");
    } finally {
      setCommitting(false);
    }
  };

  const isStdio = draft.transport === "stdio";
  const activeRefRows = isStdio ? draft.envRefs : draft.headersRefs;

  const updateActiveRefRows = (
    updater: (
      rows: Array<{ key: string; ref: string }>
    ) => Array<{ key: string; ref: string }>
  ) => {
    setDraft((prev) =>
      prev.transport === "stdio"
        ? { ...prev, envRefs: updater(prev.envRefs) }
        : { ...prev, headersRefs: updater(prev.headersRefs) }
    );
  };

  return (
    <Card>
      <CardHeader className="border-b border-border/60">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>Step 2: Add servers</CardTitle>
            <CardDescription className="mt-1">
              Start from a quick template or import an existing Claude Desktop, Cursor, VS Code, OpenCode, or Codex config.
            </CardDescription>
          </div>
          {method === "templates" ? (
            <AgentPromptButton
              label="Ask AI to add this server"
              modalTitle="Add server from Step 2 draft with AI"
              modalDescription="Pre-filled from your current template/custom draft (secret values redacted)."
              buildPrompt={({ gatewayUrl, adminPat, shell }) =>
                buildAddServerPrompt({
                  gatewayUrl,
                  adminPat,
                  shell,
                  server: {
                    slug: slugify(draft.slug || draft.display_name) || null,
                    display_name: draft.display_name.trim() || null,
                    transport: draft.transport,
                    command: isStdio ? draft.command.trim() || null : null,
                    args: isStdio ? tokenizeCommandLine(draft.argsText) : [],
                    url: !isStdio ? draft.url.trim() || null : null,
                    env_refs: isStdio ? rowsToRecord(draft.envRefs) : {},
                    headers_refs: !isStdio
                      ? rowsToRecord(draft.headersRefs)
                      : {},
                    max_sessions: 3,
                  },
                })
              }
            />
          ) : (
            <AgentPromptButton
              label="Ask AI to import servers"
              modalTitle="Import existing MCP servers with AI"
              modalDescription="Use mcp-for-mcp setup or the importer Admin API while keeping secrets write-only."
              buildPrompt={({ gatewayUrl, adminPat, shell }) =>
                buildImportServersPrompt({
                  gatewayUrl,
                  adminPat,
                  shell,
                  sourceLabel: parseOrigin?.sourceLabel ?? null,
                  candidateCount: parsedResult?.candidates?.length ?? null,
                })
              }
            />
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-6 pt-5">
        <Tabs
          label="Server setup method"
          value={method}
          onValueChange={(nextMethod) => {
            setMethod(nextMethod);
            setErrorMsg(null);
          }}
          items={[
            { value: "templates", label: "Quick templates", icon: Sparkles },
            { value: "import", label: "Import config", icon: FileJson },
          ]}
        />

        {method === "templates" ? (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-2 lg:col-span-5">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Templates
              </div>
              {templatesFallback && (
                <p
                  role="status"
                  className="rounded-md border border-status-degraded/30 bg-status-degraded/10 px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  Could not load server templates — using built-in templates.
                </p>
              )}
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
                {templates.map((tpl) => {
                  const selected = draft.templateId === tpl.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => handleSelectTemplate(tpl)}
                      className={cn(
                        "flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors",
                        selected
                          ? "border-primary bg-accent/50"
                          : "border-border bg-card hover:bg-muted/50"
                      )}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="text-sm font-medium">
                          {tpl.display_name}
                        </span>
                        <Badge variant="outline" className="font-mono text-xs">
                          {tpl.transport}
                        </Badge>
                      </div>
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        {tpl.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            <form
              onSubmit={handleAddFromDraft}
              className="space-y-4 rounded-lg border border-border bg-muted/20 p-4 lg:col-span-7"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Server draft</h3>
                <Badge variant="secondary" className="font-mono text-xs">
                  {draft.templateId}
                </Badge>
              </div>

              {draft.hostLocalityNotice && (
                <div className="rounded-md border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                  {draft.hostLocalityNotice}
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="draft-display-name">Display name</Label>
                  <Input
                    id="draft-display-name"
                    value={draft.display_name}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        display_name: val,
                        slug: slugTouched ? prev.slug : slugify(val),
                      }));
                    }}
                    placeholder="e.g. GitHub"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="draft-slug">Slug</Label>
                  <Input
                    id="draft-slug"
                    mono
                    maxLength={32}
                    value={draft.slug}
                    onChange={(e) => {
                      setSlugTouched(true);
                      setDraft((prev) => ({ ...prev, slug: e.target.value }));
                    }}
                    placeholder="github"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="draft-transport">Transport</Label>
                <Select
                  id="draft-transport"
                  value={draft.transport}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      transport: e.target.value as UpstreamTransport,
                    }))
                  }
                >
                  <option value="stdio">stdio</option>
                  <option value="streamable_http">Streamable HTTP</option>
                  <option value="sse">SSE</option>
                </Select>
              </div>

              {isStdio ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="draft-command">Command</Label>
                    <Input
                      id="draft-command"
                      mono
                      value={draft.command}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          command: e.target.value,
                        }))
                      }
                      placeholder="npx"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="draft-args">
                      Arguments (quotes supported)
                    </Label>
                    <Input
                      id="draft-args"
                      mono
                      value={draft.argsText}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          argsText: e.target.value,
                        }))
                      }
                      placeholder="-y @modelcontextprotocol/server-github"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="draft-url">Endpoint URL</Label>
                  <Input
                    id="draft-url"
                    mono
                    value={draft.url}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, url: e.target.value }))
                    }
                    placeholder="https://mcp.example.com/mcp"
                  />
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium leading-none text-foreground">
                    <KeyRound
                      className="h-3.5 w-3.5 text-muted-foreground"
                      aria-hidden="true"
                    />
                    {isStdio
                      ? "Environment variables (secret references, never raw secrets)"
                      : "HTTP headers (headers_refs, never raw secrets)"}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      updateActiveRefRows((rows) => [
                        ...rows,
                        {
                          key: isStdio ? "" : "Authorization",
                          ref: isStdio
                            ? "${secret:secret_name}"
                            : "Bearer ${secret:api_token}",
                        },
                      ])
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {isStdio ? "Add env var" : "Add header"}
                  </Button>
                </div>

                {activeRefRows.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {isStdio
                      ? "No environment variables configured."
                      : "No HTTP headers configured."}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {activeRefRows.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          aria-label={
                            isStdio
                              ? `Env key ${idx + 1}`
                              : `Header key ${idx + 1}`
                          }
                          mono
                          value={row.key}
                          onChange={(e) =>
                            updateActiveRefRows((rows) =>
                              rows.map((r, i) =>
                                i === idx ? { ...r, key: e.target.value } : r
                              )
                            )
                          }
                          placeholder={
                            isStdio ? "ENV_VAR_NAME" : "Authorization"
                          }
                        />
                        <Input
                          aria-label={
                            isStdio
                              ? `Secret placeholder ${idx + 1}`
                              : `Header value ${idx + 1}`
                          }
                          mono
                          value={row.ref}
                          onChange={(e) =>
                            updateActiveRefRows((rows) =>
                              rows.map((r, i) =>
                                i === idx ? { ...r, ref: e.target.value } : r
                              )
                            )
                          }
                          placeholder={
                            isStdio
                              ? "${secret:secret_name}"
                              : "Bearer ${secret:api_token}"
                          }
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={
                            isStdio
                              ? `Remove env ref ${idx + 1}`
                              : `Remove header ref ${idx + 1}`
                          }
                          onClick={() =>
                            updateActiveRefRows((rows) =>
                              rows.filter((_, i) => i !== idx)
                            )
                          }
                        >
                          <Trash2 className="h-4 w-4 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end">
                <Button type="submit" disabled={addingServer}>
                  <Plus className="h-4 w-4" />
                  {addingServer ? "Adding…" : "Add server"}
                </Button>
              </div>
            </form>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-4">
              <div>
                <h3 className="text-sm font-medium">
                  Auto-detect local client configs
                </h3>
                <p className="text-xs text-muted-foreground">
                  Read-only scan of Claude Desktop, Cursor, VS Code, OpenCode, and Codex config paths.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={handleLocalScan}
                disabled={scanning}
              >
                <FolderSearch className="h-4 w-4" />
                {scanning ? "Scanning…" : "Scan local configs"}
              </Button>
            </div>

            {scanSources && (
              <div className="space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Configs found
                </div>
                {scanSources.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No local client config files found on this host.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {scanSources.map((src) => (
                      <div
                        key={src.source_id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-3">
                            <span className="font-medium">
                              {src.display_name}
                            </span>
                            <Badge
                              variant={src.exists ? "healthy" : "outline"}
                              className="tabular-nums"
                            >
                              {src.exists
                                ? `${src.server_count} servers`
                                : "Not found"}
                            </Badge>
                          </div>
                          <div className="font-mono text-xs text-muted-foreground">
                            {src.path}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={!src.exists || !src.readable || parsing}
                          onClick={() => void handleParseSource(src)}
                        >
                          Parse
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="import-paste-textarea">
                Or paste a config in JSON or TOML
              </Label>
              <Textarea
                id="import-paste-textarea"
                mono
                value={pasteContent}
                onChange={(e) => setPasteContent(e.target.value)}
                placeholder={
                  '{\n  "mcpServers": {\n    "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] }\n  }\n}'
                }
              />
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={handleParsePaste}
                  disabled={parsing}
                >
                  {parsing ? "Parsing…" : "Parse config"}
                </Button>
              </div>
            </div>

            {parsedResult && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold">
                    Parsed preview ({parsedResult.candidates?.length ?? 0} server
                    {(parsedResult.candidates?.length ?? 0) === 1 ? "" : "s"})
                  </div>
                  <Badge variant="outline" className="font-mono text-xs">
                    {parsedResult.detected_format}
                  </Badge>
                </div>

                {(parsedResult.candidates ?? []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No server definitions found in the parsed config.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {(parsedResult.candidates ?? []).map((cand) => (
                      <div
                        key={cand.source_key}
                        className="rounded-md border border-border bg-card p-3"
                      >
                        <Label className="flex items-start justify-between gap-3">
                          <div className="flex items-start gap-2.5">
                            <Checkbox
                              className="mt-0.5"
                              checked={Boolean(selectedSlugs[cand.source_key])}
                              onChange={(e) =>
                                setSelectedSlugs((prev) => ({
                                  ...prev,
                                  [cand.source_key]: e.target.checked,
                                }))
                              }
                            />
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <span className="font-medium">
                                  {cand.display_name}
                                </span>
                                <span className="font-mono text-muted-foreground">
                                  {cand.slug}
                                </span>
                                <Badge
                                  variant="outline"
                                  className="font-mono text-xs"
                                >
                                  {cand.transport}
                                </Badge>
                                {cand.collision_status === "collision" && (
                                  <Badge variant="degraded">collision</Badge>
                                )}
                              </div>
                              <div className="font-mono text-xs text-muted-foreground">
                                {cand.transport === "stdio"
                                  ? `${cand.command ?? ""} ${(cand.args ?? []).join(" ")}`
                                  : cand.url}
                              </div>
                              {(cand.detected_secrets?.length ?? 0) > 0 && (
                                <div className="text-xs text-status-degraded">
                                  {cand.detected_secrets?.length} secret
                                  reference(s) detected (redacted)
                                </div>
                              )}
                            </div>
                          </div>
                        </Label>
                      </div>
                    ))}
                  </div>
                )}

                {totalDetectedSecrets > 0 && (
                  <Label className="flex cursor-pointer items-start gap-2 rounded-md border border-status-degraded/30 bg-status-degraded/10 px-3 py-2 text-xs font-normal">
                    <Checkbox
                      className="mt-0.5"
                      checked={promoteSecrets}
                      onChange={(e) => setPromoteSecrets(e.target.checked)}
                    />
                    <span>
                      Encrypt and store {totalDetectedSecrets} detected secret
                      {totalDetectedSecrets === 1 ? "" : "s"} in the gateway
                      vault (values stay hidden and are cleared after import).
                    </span>
                  </Label>
                )}

                <div className="flex justify-end">
                  <Button
                    type="button"
                    onClick={handleCommitImport}
                    disabled={
                      committing ||
                      (parsedResult.candidates?.length ?? 0) === 0
                    }
                  >
                    {committing ? "Importing…" : "Import selected servers"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-status-failed"
          >
            {errorMsg}
          </div>
        )}

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold uppercase tracking-wider text-muted-foreground">
              Configured servers ({servers.length})
            </span>
          </div>
          {servers.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No servers added yet. Add one above or continue to configure your first client.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {servers.map((srv) => (
                <div
                  key={srv.id}
                  className="inline-flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                >
                  <Server className="h-3.5 w-3.5 text-primary" />
                  <span className="font-medium">{srv.display_name}</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {srv.slug}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between pt-2">
          <Button type="button" variant="outline" onClick={onBack}>
            Back
          </Button>
          <Button type="button" onClick={onNext}>
            Continue to client setup
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
