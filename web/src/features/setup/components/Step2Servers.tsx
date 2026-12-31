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
import { tokenizeCommandLine } from "@/lib/commandArgs";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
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
import { Input, Label, Select, Textarea } from "../ui";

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

export function Step2Servers({
  servers,
  onServersChanged,
  onBack,
  onNext,
}: Step2ServersProps) {
  const [method, setMethod] = useState<"templates" | "import">("templates");
  const [templates, setTemplates] = useState<ServerTemplateDTO[]>(FALLBACK_TEMPLATES);
  const [draft, setDraft] = useState<ServerDraft>(() =>
    templateToDraft(FALLBACK_TEMPLATES[0])
  );
  const [slugTouched, setSlugTouched] = useState(false);
  const [addingServer, setAddingServer] = useState(false);

  // Importer state
  const [pasteContent, setPasteContent] = useState("");
  const [scanSources, setScanSources] = useState<LocalScanSourceDTO[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [parsedResult, setParsedResult] = useState<ImportParseResponseDTO | null>(
    null
  );
  const [selectedSlugs, setSelectedSlugs] = useState<Record<string, boolean>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .get<ServerTemplateListResponse>("/api/v1/servers/templates")
      .then((res) => {
        if (!active) return;
        const merged = mergeTemplates(res.items ?? []);
        setTemplates(merged);
      })
      .catch(() => {
        // Keep FALLBACK_TEMPLATES silently if templates endpoint fails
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
      setErrorMsg("URL is required for HTTP/SSE servers.");
      return;
    }

    const env_refs: Record<string, string> = {};
    for (const row of draft.envRefs) {
      if (row.key.trim() && row.ref.trim()) {
        env_refs[row.key.trim()] = row.ref.trim();
      }
    }

    const args = tokenizeCommandLine(draft.argsText);

    const payload: UpstreamServerCreateRequest = {
      display_name: draft.display_name.trim(),
      slug: cleanSlug,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command.trim() : null,
      args: draft.transport === "stdio" ? args : [],
      url: draft.transport !== "stdio" ? draft.url.trim() : null,
      env_refs,
      headers_refs: {},
      enabled: true,
      accept_encoding_identity: false,
      max_sessions: 8,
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

  const applyParsedResponse = (res: ImportParseResponseDTO) => {
    setParsedResult(res);
    const initial: Record<string, boolean> = {};
    for (const c of res.candidates ?? []) {
      initial[c.source_key] = c.default_action !== "skip";
    }
    setSelectedSlugs(initial);
  };

  const handleParseSource = async (sourceId: string) => {
    setErrorMsg(null);
    setParsing(true);
    try {
      const res = await api.post<ImportParseResponseDTO>(
        "/api/v1/importers/parse",
        {
          source_id: sourceId,
          format: "auto",
        }
      );
      applyParsedResponse(res);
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
    setErrorMsg(null);
    setParsing(true);
    try {
      const res = await api.post<ImportParseResponseDTO>(
        "/api/v1/importers/parse",
        {
          content: pasteContent,
          format: "auto",
        }
      );
      applyParsedResponse(res);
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

  const handleCommitImport = async () => {
    if (!parsedResult?.candidates || parsedResult.candidates.length === 0) return;
    setErrorMsg(null);

    const items = parsedResult.candidates
      .filter((c: ImportCandidateDTO) => selectedSlugs[c.source_key])
      .map((c: ImportCandidateDTO) => ({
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
        env_refs: c.env_refs ?? {},
        headers_refs: c.headers_refs ?? {},
        session_mode: c.session_mode,
        startup_mode: c.startup_mode,
        enabled: true,
      }));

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
          create_secrets: [],
          promote_local_secrets: [],
          test_before_import: false,
          commit_on_test_failure: true,
        }
      );
      pushToast(`Imported ${res.imported_count} server(s)`);
      setParsedResult(null);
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

  return (
    <Card>
      <CardHeader className="border-b border-border/60">
        <CardTitle>Step 2 — Add Upstream MCP Servers</CardTitle>
        <CardDescription>
          Start from a quick template or import an existing Claude Desktop, Cursor, VS Code, OpenCode, or Codex config.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-6 pt-5">
        <div
          role="tablist"
          aria-label="Server setup method"
          className="inline-flex rounded-lg border border-border bg-muted p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={method === "templates"}
            onClick={() => {
              setMethod("templates");
              setErrorMsg(null);
            }}
            className={cn(
              "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
              method === "templates"
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Quick Templates
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={method === "import"}
            onClick={() => {
              setMethod("import");
              setErrorMsg(null);
            }}
            className={cn(
              "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
              method === "import"
                ? "bg-card text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <FileJson className="h-3.5 w-3.5" />
            Import Existing Config
          </button>
        </div>

        {method === "templates" ? (
          <div className="grid gap-6 lg:grid-cols-12">
            <div className="space-y-2 lg:col-span-5">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Templates
              </div>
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
                        <span className="text-sm font-medium">{tpl.display_name}</span>
                        <Badge variant="outline" className="font-mono text-[11px]">
                          {tpl.transport}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground line-clamp-2">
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
                <h3 className="text-sm font-semibold">Server Draft</h3>
                <Badge variant="secondary" className="font-mono text-[11px]">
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
                    className="font-mono"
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
                  <option value="streamable_http">streamable_http</option>
                  <option value="sse">sse</option>
                </Select>
              </div>

              {draft.transport === "stdio" ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="draft-command">Command</Label>
                    <Input
                      id="draft-command"
                      className="font-mono"
                      value={draft.command}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, command: e.target.value }))
                      }
                      placeholder="npx"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="draft-args">Arguments (quotes supported)</Label>
                    <Input
                      id="draft-args"
                      className="font-mono"
                      value={draft.argsText}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, argsText: e.target.value }))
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
                    className="font-mono"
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
                    <KeyRound className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    Environment placeholders (Vault refs, never raw secrets)
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        envRefs: [...prev.envRefs, { key: "", ref: "${secret:secret_name}" }],
                      }))
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add env ref
                  </Button>
                </div>

                {draft.envRefs.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No environment variables configured.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {draft.envRefs.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <Input
                          aria-label={`Env key ${idx + 1}`}
                          className="font-mono text-xs"
                          value={row.key}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              envRefs: prev.envRefs.map((r, i) =>
                                i === idx ? { ...r, key: e.target.value } : r
                              ),
                            }))
                          }
                          placeholder="ENV_VAR_NAME"
                        />
                        <Input
                          aria-label={`Vault placeholder ${idx + 1}`}
                          className="font-mono text-xs"
                          value={row.ref}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              envRefs: prev.envRefs.map((r, i) =>
                                i === idx ? { ...r, ref: e.target.value } : r
                              ),
                            }))
                          }
                          placeholder="${secret:secret_name}"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove env ref ${idx + 1}`}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              envRefs: prev.envRefs.filter((_, i) => i !== idx),
                            }))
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
                  {addingServer ? "Adding…" : "Add Server"}
                </Button>
              </div>
            </form>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-4">
              <div>
                <h3 className="text-sm font-medium">Auto-detect local client configs</h3>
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
                {scanning ? "Scanning…" : "Scan Local Configs"}
              </Button>
            </div>

            {scanSources && (
              <div className="space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Found Local Configs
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
                            <span className="font-medium">{src.display_name}</span>
                            <Badge variant={src.exists ? "healthy" : "outline"} className="tabular-nums">
                              {src.exists ? `${src.server_count} servers` : "Not found"}
                            </Badge>
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground">
                            {src.path}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={!src.exists || !src.readable || parsing}
                          onClick={() => handleParseSource(src.source_id)}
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
                Or paste MCP config JSON / TOML
              </Label>
              <Textarea
                id="import-paste-textarea"
                className="font-mono text-xs"
                value={pasteContent}
                onChange={(e) => setPasteContent(e.target.value)}
                placeholder={'{\n  "mcpServers": {\n    "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] }\n  }\n}'}
              />
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={handleParsePaste}
                  disabled={parsing}
                >
                  {parsing ? "Parsing…" : "Parse Config"}
                </Button>
              </div>
            </div>

            {parsedResult && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold">
                    Parsed Preview ({parsedResult.candidates?.length ?? 0} server
                    {(parsedResult.candidates?.length ?? 0) === 1 ? "" : "s"})
                  </div>
                  <Badge variant="outline" className="font-mono text-[11px]">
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
                      <label
                        key={cand.source_key}
                        className="flex items-start justify-between gap-3 rounded-md border border-border bg-card p-3 text-xs"
                      >
                        <div className="flex items-start gap-2.5">
                          <input
                            type="checkbox"
                            className="mt-0.5 h-4 w-4 rounded border-input"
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
                              <span className="font-medium">{cand.display_name}</span>
                              <span className="font-mono text-muted-foreground">
                                {cand.slug}
                              </span>
                              <Badge variant="outline" className="font-mono text-[11px]">
                                {cand.transport}
                              </Badge>
                              {cand.collision_status === "collision" && (
                                <Badge variant="degraded">collision</Badge>
                              )}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {cand.transport === "stdio"
                                ? `${cand.command ?? ""} ${(cand.args ?? []).join(" ")}`
                                : cand.url}
                            </div>
                            {(cand.detected_secrets?.length ?? 0) > 0 && (
                              <div className="text-[11px] text-status-degraded">
                                {cand.detected_secrets?.length} secret reference(s) detected (redacted)
                              </div>
                            )}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                )}

                <div className="flex justify-end">
                  <Button
                    type="button"
                    onClick={handleCommitImport}
                    disabled={committing || (parsedResult.candidates?.length ?? 0) === 0}
                  >
                    {committing ? "Importing…" : "Import Selected Servers"}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          >
            {errorMsg}
          </div>
        )}

        <div className="space-y-2 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold uppercase tracking-wider text-muted-foreground">
              Configured Servers ({servers.length})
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
                  <span className="font-mono text-[11px] text-muted-foreground">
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
            Continue to Client Setup
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
