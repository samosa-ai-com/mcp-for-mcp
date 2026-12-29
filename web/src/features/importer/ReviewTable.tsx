import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  Terminal,
  XCircle,
  Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type {
  CandidateRowState,
  DetectedFormat,
  ImportCommitResult,
  RowAction,
} from "./types";
import { formatLabel, transportLabel } from "./utils";

interface ReviewTableProps {
  detectedFormat: DetectedFormat;
  warnings: string[];
  rows: CandidateRowState[];
  isCommitting: boolean;
  commitError: { code: string; message: string } | null;
  commitResultsBySlug: Record<string, ImportCommitResult>;
  onActionChange: (sourceKey: string, action: RowAction) => void;
  onRenameSlugChange: (sourceKey: string, nextSlug: string) => void;
  onToggleSecretPromote: (sourceKey: string, secretId: string) => void;
  onSecretNameChange: (
    sourceKey: string,
    secretId: string,
    nextName: string
  ) => void;
  onCommit: (testBeforeImport: boolean) => void;
}

export function ReviewTable({
  detectedFormat,
  warnings,
  rows,
  isCommitting,
  commitError,
  commitResultsBySlug,
  onActionChange,
  onRenameSlugChange,
  onToggleSecretPromote,
  onSecretNameChange,
  onCommit,
}: ReviewTableProps) {
  const activeRows = rows.filter((r) => r.action !== "skip");
  const totalSecretsToPromote = rows.reduce(
    (acc, r) =>
      r.action === "skip"
        ? acc
        : acc + r.secrets.filter((s) => s.promote).length,
    0
  );

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Import Review</CardTitle>
            <Badge variant="secondary">{formatLabel(detectedFormat)}</Badge>
            <Badge variant="outline">
              {rows.length} {rows.length === 1 ? "server" : "servers"}
            </Badge>
          </div>
          <CardDescription>
            Review discovered servers, resolve slug collisions, and choose which
            detected secrets to promote to the Vault before importing.
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isCommitting || activeRows.length === 0}
            onClick={() => onCommit(false)}
          >
            Import Without Testing
          </Button>
          <Button
            type="button"
            disabled={isCommitting || activeRows.length === 0}
            onClick={() => onCommit(true)}
          >
            {isCommitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Testing & Importing…
              </>
            ) : (
              <>
                <Play className="h-4 w-4" />
                Test All &amp; Import ({activeRows.length})
              </>
            )}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {warnings.length > 0 && (
          <div className="space-y-1 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3 py-2.5 text-xs text-foreground">
            <div className="flex items-center gap-1.5 font-medium text-status-degraded">
              <AlertTriangle className="h-3.5 w-3.5" />
              Parser Warnings
            </div>
            <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
              {warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {commitError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <span className="font-mono text-xs font-semibold uppercase">
                {commitError.code}
              </span>
              {": "}
              <span>{commitError.message}</span>
            </div>
          </div>
        )}

        {rows.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            No MCP server entries were found in this configuration.
          </div>
        ) : (
          <div className="space-y-3">
            {rows.map((row) => {
              const { candidate, action, renameSlug, secrets } = row;
              const effectiveSlug =
                action === "rename" ? renameSlug : candidate.slug;
              const commitResult =
                commitResultsBySlug[effectiveSlug] ??
                commitResultsBySlug[candidate.slug];
              const envEntries = Object.entries(candidate.env_refs ?? {});
              const headerEntries = Object.entries(candidate.headers_refs ?? {});
              const isRowBusy = isCommitting && action !== "skip";

              return (
                <div
                  key={candidate.source_key}
                  data-testid={`importer-row-${candidate.source_key}`}
                  className={cn(
                    "rounded-lg border border-border bg-card p-4 transition-colors",
                    action === "skip" && "opacity-70"
                  )}
                >
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    {/* Left: Server details */}
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {candidate.display_name}
                        </span>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                          {candidate.slug}
                        </code>
                        <Badge variant="secondary" className="font-mono text-[11px]">
                          {transportLabel(candidate.transport)}
                        </Badge>
                        {candidate.collision_status === "collision" ? (
                          <Badge variant="degraded">Collision</Badge>
                        ) : (
                          <Badge variant="healthy">New</Badge>
                        )}

                        {isRowBusy && (
                          <Badge
                            variant="outline"
                            data-testid={`row-spinner-${candidate.source_key}`}
                            className="border-primary/40 text-primary"
                          >
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Testing &amp; importing…
                          </Badge>
                        )}

                        {!isRowBusy && commitResult && (
                          <CommitStatusBadge result={commitResult} />
                        )}
                      </div>

                      {/* Command / URL preview */}
                      <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                        <Terminal className="h-3.5 w-3.5 shrink-0" />
                        {candidate.transport === "stdio" ? (
                          <span className="truncate">
                            {[candidate.command, ...(candidate.args ?? [])]
                              .filter(Boolean)
                              .join(" ")}
                          </span>
                        ) : (
                          <span className="truncate">{candidate.url}</span>
                        )}
                      </div>

                      {/* Env & Headers refs */}
                      {(envEntries.length > 0 || headerEntries.length > 0) && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {envEntries.map(([k, v]) => (
                            <span
                              key={`env-${k}`}
                              className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                            >
                              <span className="font-medium text-foreground">
                                {k}
                              </span>
                              <span>=</span>
                              <span>{v}</span>
                            </span>
                          ))}
                          {headerEntries.map(([k, v]) => (
                            <span
                              key={`hdr-${k}`}
                              className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                            >
                              <span className="font-medium text-foreground">
                                {k}
                              </span>
                              <span>:</span>
                              <span>{v}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Right: Collision segmented control + Rename input */}
                    <div className="flex flex-col items-start gap-2 lg:items-end">
                      <div
                        role="group"
                        aria-label={`Import action for ${candidate.slug}`}
                        className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
                      >
                        {(
                          [
                            { value: "create", label: "New" },
                            { value: "rename", label: "Rename Slug" },
                            { value: "skip", label: "Skip" },
                          ] as const
                        ).map((opt) => {
                          const selected = action === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              aria-pressed={selected}
                              disabled={isCommitting}
                              onClick={() =>
                                onActionChange(candidate.source_key, opt.value)
                              }
                              className={cn(
                                "rounded px-2.5 py-1 text-xs font-medium transition-colors",
                                selected
                                  ? "bg-background text-foreground shadow-xs"
                                  : "text-muted-foreground hover:text-foreground"
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>

                      {action === "rename" && (
                        <div className="flex items-center gap-1.5">
                          <label
                            htmlFor={`rename-${candidate.source_key}`}
                            className="text-xs text-muted-foreground"
                          >
                            Slug:
                          </label>
                          <input
                            id={`rename-${candidate.source_key}`}
                            aria-label={`Rename slug for ${candidate.slug}`}
                            type="text"
                            value={renameSlug}
                            disabled={isCommitting}
                            onChange={(e) =>
                              onRenameSlugChange(
                                candidate.source_key,
                                e.target.value
                              )
                            }
                            className="h-7 w-44 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Detected Secrets Callout */}
                  {secrets.length > 0 && (
                    <div
                      data-testid={`secrets-callout-${candidate.source_key}`}
                      className="mt-3 rounded-md border border-status-degraded/30 bg-status-degraded/5 p-3"
                    >
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <KeyRound className="h-3.5 w-3.5 text-status-degraded" />
                        <span>
                          Secrets Detected ({secrets.length}) — Never stored in
                          plaintext
                        </span>
                      </div>

                      <div className="space-y-2">
                        {secrets.map((sec) => (
                          <div
                            key={sec.id}
                            className="flex flex-col gap-2 rounded border border-border/70 bg-background/80 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <code className="font-mono font-medium text-foreground">
                                  {sec.key}
                                </code>
                                <Badge
                                  variant="outline"
                                  className="font-mono text-[11px]"
                                >
                                  {sec.maskedPreview}
                                </Badge>
                                {sec.alreadyInVault && (
                                  <Badge variant="healthy">In Vault</Badge>
                                )}
                              </div>
                              <p className="text-[11px] text-muted-foreground">
                                {sec.reason}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <label className="flex items-center gap-1.5 text-xs text-foreground">
                                <span className="text-muted-foreground">
                                  Vault name:
                                </span>
                                <input
                                  type="text"
                                  aria-label={`Vault secret name for ${sec.key}`}
                                  value={sec.secretName}
                                  disabled={isCommitting || !sec.promote}
                                  onChange={(e) =>
                                    onSecretNameChange(
                                      candidate.source_key,
                                      sec.id,
                                      e.target.value
                                    )
                                  }
                                  className="h-7 w-44 rounded border border-input bg-background px-2 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                                />
                              </label>

                              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-border bg-muted/40 px-2 py-1 text-xs font-medium">
                                <input
                                  type="checkbox"
                                  checked={sec.promote}
                                  disabled={isCommitting}
                                  onChange={() =>
                                    onToggleSecretPromote(
                                      candidate.source_key,
                                      sec.id
                                    )
                                  }
                                  className="h-3.5 w-3.5 rounded border-input accent-primary"
                                />
                                <span>Promote to Vault</span>
                              </label>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Per-row commit error & 4-stage test result */}
                  {commitResult && (commitResult.error || commitResult.test_result) && (
                    <div className="mt-3 space-y-2 border-t border-border pt-3">
                      {commitResult.error && (
                        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>{commitResult.error}</span>
                        </div>
                      )}

                      {commitResult.test_result && (
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="text-muted-foreground">
                            Preflight ({commitResult.test_result.total_duration_ms}
                            ms):
                          </span>
                          {commitResult.test_result.stages.map((st) => (
                            <Badge
                              key={st.stage}
                              variant={
                                st.status === "passed"
                                  ? "healthy"
                                  : st.status === "failed"
                                    ? "failed"
                                    : "outline"
                              }
                              title={st.error ?? st.summary}
                              className="font-mono text-[11px]"
                            >
                              {st.stage}: {st.status} ({st.duration_ms}ms)
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Footer hot-reload & summary note */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <div className="flex items-center gap-1.5">
            <Zap className="h-3.5 w-3.5 text-status-healthy" />
            <span>
              Imported servers hot-reload into the gateway immediately without
              restart.
            </span>
          </div>
          <span>
            {activeRows.length} selected · {totalSecretsToPromote} secret
            {totalSecretsToPromote === 1 ? "" : "s"} queued for Vault
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

function CommitStatusBadge({ result }: { result: ImportCommitResult }) {
  if (result.status === "imported") {
    return (
      <Badge variant="healthy">
        <CheckCircle2 className="h-3 w-3" />
        Imported
      </Badge>
    );
  }
  if (result.status === "failed") {
    return (
      <Badge variant="failed">
        <XCircle className="h-3 w-3" />
        Failed
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="text-muted-foreground">
      <RefreshCw className="h-3 w-3" />
      Skipped
    </Badge>
  );
}
