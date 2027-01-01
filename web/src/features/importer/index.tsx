import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiClientError, api } from "@/lib/api";
import { pushToast } from "@/components/ui/toast";
import { CommitSummary } from "./CommitSummary";
import { ConfigInputZone } from "./ConfigInputZone";
import { LocalScanPanel } from "./LocalScanPanel";
import { ReviewTable } from "./ReviewTable";
import type {
  CandidateRowState,
  ImportCandidate,
  ImportCommitItem,
  ImportCommitRequest,
  ImportCommitResponse,
  ImportCommitResult,
  ImportFormat,
  ImportParseRequest,
  ImportParseResponse,
  LocalScanResponse,
  LocalScanSource,
  ParseOrigin,
  RowAction,
} from "./types";
import { extractSecretValueFromContent, rewriteSecretRef } from "./utils";

function buildRowStates(candidates: ImportCandidate[]): CandidateRowState[] {
  return candidates.map((candidate) => ({
    candidate,
    action: candidate.default_action,
    renameSlug: candidate.suggested_rename_slug ?? `${candidate.slug}-2`,
    secrets: (candidate.detected_secrets ?? []).map((sec) => ({
      id: `${sec.field}:${sec.key}`,
      field: sec.field,
      key: sec.key,
      originalSecretName: sec.secret_name,
      secretName: sec.secret_name,
      maskedPreview: sec.masked_preview,
      alreadyInVault: sec.already_in_vault,
      reason: sec.reason,
      promote: !sec.already_in_vault,
    })),
  }));
}

function toErrorPair(err: unknown, fallback: string): { code: string; message: string } {
  if (err instanceof ApiClientError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { code: "ERROR", message: err.message };
  }
  return { code: "ERROR", message: fallback };
}

export default function ImporterPage() {
  const queryClient = useQueryClient();
  // Local scan state
  const [scanSources, setScanSources] = useState<LocalScanSource[] | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [parsingSourceId, setParsingSourceId] = useState<string | null>(null);

  // Paste / drop state
  const [rawContent, setRawContent] = useState("");
  const [format, setFormat] = useState<ImportFormat>("auto");
  const [droppedFileName, setDroppedFileName] = useState<string | null>(null);
  const [isParsingInline, setIsParsingInline] = useState(false);
  const [parseError, setParseError] = useState<{ code: string; message: string } | null>(
    null
  );

  // Review & commit state
  const [parseOrigin, setParseOrigin] = useState<ParseOrigin | null>(null);
  const [parseResult, setParseResult] = useState<ImportParseResponse | null>(null);
  const [rows, setRows] = useState<CandidateRowState[]>([]);
  const [isCommitting, setIsCommitting] = useState(false);
  const [commitError, setCommitError] = useState<{ code: string; message: string } | null>(
    null
  );
  const [rowErrorsBySourceKey, setRowErrorsBySourceKey] = useState<
    Record<string, string[]>
  >({});
  const [commitResponse, setCommitResponse] = useState<ImportCommitResponse | null>(null);

  const commitResultsBySlug = useMemo(() => {
    const map: Record<string, ImportCommitResult> = {};
    for (const res of commitResponse?.results ?? []) {
      map[res.slug] = res;
    }
    return map;
  }, [commitResponse]);

  function clearRowErrors(sourceKey: string) {
    setRowErrorsBySourceKey((prev) => {
      if (!(sourceKey in prev)) return prev;
      const next = { ...prev };
      delete next[sourceKey];
      return next;
    });
  }

  function resetReviewState() {
    setParseOrigin(null);
    setParseResult(null);
    setRows([]);
    setCommitError(null);
    setRowErrorsBySourceKey({});
    setCommitResponse(null);
  }

  function handleStartNewImport() {
    resetReviewState();
    setRawContent("");
    setDroppedFileName(null);
    setParseError(null);
  }

  async function handleLocalScan() {
    setIsScanning(true);
    setScanError(null);
    try {
      const res = await api.get<LocalScanResponse>("/api/v1/importers/local-scan");
      setScanSources(res.sources);
    } catch (err) {
      setScanError(toErrorPair(err, "Local scan failed.").message);
    } finally {
      setIsScanning(false);
    }
  }

  async function handleParseSource(source: LocalScanSource) {
    setParsingSourceId(source.source_id);
    setParseError(null);
    resetReviewState();
    try {
      const payload: ImportParseRequest = {
        source_id: source.source_id,
        format: "auto",
      };
      const res = await api.post<ImportParseResponse>(
        "/api/v1/importers/parse",
        payload
      );
      setParseOrigin({
        kind: "local_scan",
        sourceId: source.source_id,
        displayName: source.display_name,
        path: source.path,
      });
      setParseResult(res);
      setRows(buildRowStates(res.candidates ?? []));
    } catch (err) {
      resetReviewState();
      setParseError(toErrorPair(err, "Failed to parse local config."));
    } finally {
      setParsingSourceId(null);
    }
  }

  async function handleParseInline() {
    if (!rawContent.trim()) return;
    setIsParsingInline(true);
    setParseError(null);
    resetReviewState();
    try {
      const payload: ImportParseRequest = {
        content: rawContent,
        format,
      };
      const res = await api.post<ImportParseResponse>(
        "/api/v1/importers/parse",
        payload
      );
      setParseOrigin({ kind: "inline", content: rawContent });
      setParseResult(res);
      setRows(buildRowStates(res.candidates ?? []));
      setRawContent("");
      setDroppedFileName(null);
    } catch (err) {
      resetReviewState();
      setParseError(toErrorPair(err, "Failed to parse configuration."));
    } finally {
      setIsParsingInline(false);
    }
  }

  function handleClearInline() {
    setRawContent("");
    setDroppedFileName(null);
    setParseError(null);
    if (parseOrigin?.kind === "inline") {
      resetReviewState();
    }
  }

  function handleActionChange(sourceKey: string, action: RowAction) {
    clearRowErrors(sourceKey);
    setRows((prev) =>
      prev.map((row) =>
        row.candidate.source_key === sourceKey ? { ...row, action } : row
      )
    );
  }

  function handleRenameSlugChange(sourceKey: string, nextSlug: string) {
    clearRowErrors(sourceKey);
    setRows((prev) =>
      prev.map((row) =>
        row.candidate.source_key === sourceKey
          ? { ...row, renameSlug: nextSlug }
          : row
      )
    );
  }

  function handleToggleSecretPromote(sourceKey: string, secretId: string) {
    clearRowErrors(sourceKey);
    setRows((prev) =>
      prev.map((row) =>
        row.candidate.source_key === sourceKey
          ? {
              ...row,
              secrets: row.secrets.map((sec) =>
                sec.id === secretId ? { ...sec, promote: !sec.promote } : sec
              ),
            }
          : row
      )
    );
  }

  function handleSecretNameChange(
    sourceKey: string,
    secretId: string,
    nextName: string
  ) {
    clearRowErrors(sourceKey);
    setRows((prev) =>
      prev.map((row) =>
        row.candidate.source_key === sourceKey
          ? {
              ...row,
              secrets: row.secrets.map((sec) =>
                sec.id === secretId ? { ...sec, secretName: nextName } : sec
              ),
            }
          : row
      )
    );
  }

  async function handleCommit(testBeforeImport: boolean) {
    if (!parseResult || !parseOrigin || commitResponse) return;
    setCommitError(null);
    setRowErrorsBySourceKey({});

    const createSecrets: NonNullable<ImportCommitRequest["create_secrets"]> = [];
    const promoteLocalSecrets: NonNullable<
      ImportCommitRequest["promote_local_secrets"]
    > = [];
    const seenSecretNames = new Set<string>();
    const nextRowErrors: Record<string, string[]> = {};

    const addRowError = (sourceKey: string, message: string) => {
      nextRowErrors[sourceKey] = [...(nextRowErrors[sourceKey] ?? []), message];
    };

    const items: ImportCommitItem[] = rows.map((row) => {
      const { candidate, action, renameSlug, secrets } = row;
      let envRefs = { ...(candidate.env_refs ?? {}) };
      let headersRefs = { ...(candidate.headers_refs ?? {}) };

      if (action === "rename" && !renameSlug.trim()) {
        addRowError(candidate.source_key, "Slug is required when renaming.");
      }

      if (action !== "skip") {
        for (const sec of secrets) {
          if (!sec.promote) continue;
          const trimmedName = sec.secretName.trim();
          if (!trimmedName) {
            addRowError(
              candidate.source_key,
              `Enter a secret name for "${sec.key}" or uncheck "Save in Secrets".`
            );
            continue;
          }

          if (trimmedName !== sec.originalSecretName) {
            if (sec.field === "env_refs") {
              envRefs = rewriteSecretRef(envRefs, sec.key, trimmedName);
            } else {
              headersRefs = rewriteSecretRef(headersRefs, sec.key, trimmedName);
            }
          }

          if (parseOrigin.kind === "local_scan") {
            if (!seenSecretNames.has(trimmedName)) {
              seenSecretNames.add(trimmedName);
              promoteLocalSecrets.push({
                source_id: parseOrigin.sourceId,
                source_key: candidate.source_key,
                field: sec.field,
                key: sec.key,
                secret_name: trimmedName,
              });
            }
          } else {
            const candidateRef =
              sec.field === "env_refs"
                ? candidate.env_refs?.[sec.key]
                : candidate.headers_refs?.[sec.key];
            const rawSecretVal = extractSecretValueFromContent(
              parseOrigin.content,
              parseResult.detected_format,
              candidate.source_key,
              sec.field,
              sec.key,
              candidateRef
            );
            if (rawSecretVal === null) {
              addRowError(
                candidate.source_key,
                `Could not extract secret value for "${sec.key}" (${trimmedName}) from the pasted config. Uncheck "Save in Secrets" or re-parse the config before importing.`
              );
              continue;
            }
            if (!seenSecretNames.has(trimmedName)) {
              seenSecretNames.add(trimmedName);
              createSecrets.push({
                name: trimmedName,
                value: rawSecretVal,
              });
            }
          }
        }
      }

      const effectiveSlug =
        action === "rename" ? renameSlug.trim() : candidate.slug;

      return {
        action,
        slug: effectiveSlug,
        display_name: candidate.display_name,
        transport: candidate.transport,
        command: candidate.command ?? null,
        args: candidate.args ?? [],
        cwd: candidate.cwd ?? null,
        env_refs: envRefs,
        url: candidate.url ?? null,
        headers_refs: headersRefs,
        session_mode: candidate.session_mode,
        startup_mode: candidate.startup_mode,
        enabled: true,
      };
    });

    if (Object.keys(nextRowErrors).length > 0) {
      setRowErrorsBySourceKey(nextRowErrors);
      setCommitError({
        code: "VALIDATION_ERROR",
        message:
          "Resolve the highlighted row issues before importing so no invalid slugs or missing secret references are created.",
      });
      return;
    }

    setIsCommitting(true);
    try {
      const payload: ImportCommitRequest = {
        items,
        create_secrets: createSecrets,
        promote_local_secrets: promoteLocalSecrets,
        test_before_import: testBeforeImport,
        commit_on_test_failure: false,
      };

      const res = await api.post<ImportCommitResponse>(
        "/api/v1/importers/commit",
        payload
      );
      setCommitResponse(res);
      // An import changes servers, secrets, tools and the Overview.
      void queryClient.invalidateQueries();

      if (res.failed_count > 0) {
        pushToast(
          `Imported ${res.imported_count} ${res.imported_count === 1 ? "server" : "servers"}, ${res.failed_count} failed`,
          "destructive"
        );
      } else {
        pushToast(
          `Imported ${res.imported_count} ${res.imported_count === 1 ? "server" : "servers"}`
        );
      }
    } catch (err) {
      setCommitError(toErrorPair(err, "Failed to commit imported servers."));
    } finally {
      setIsCommitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Import servers
        </h1>
        <p className="text-sm text-muted-foreground">
          Find local MCP client configs or paste a file to move secrets into
          Secrets, fix slug collisions, and add servers to the gateway.
        </p>
      </div>

      <LocalScanPanel
        sources={scanSources}
        isScanning={isScanning}
        scanError={scanError}
        parsingSourceId={parsingSourceId}
        activeSourceId={
          parseOrigin?.kind === "local_scan" ? parseOrigin.sourceId : null
        }
        onScan={handleLocalScan}
        onParseSource={handleParseSource}
      />

      <ConfigInputZone
        content={rawContent}
        format={format}
        droppedFileName={droppedFileName}
        isParsing={isParsingInline}
        parseError={parseError}
        onContentChange={(next, fileName) => {
          setRawContent(next);
          if (fileName !== undefined) setDroppedFileName(fileName);
          if (parseError) setParseError(null);
        }}
        onFormatChange={setFormat}
        onParse={handleParseInline}
        onClear={handleClearInline}
      />

      {parseResult && (
        <ReviewTable
          detectedFormat={parseResult.detected_format}
          warnings={parseResult.warnings ?? []}
          rows={rows}
          isCommitting={isCommitting}
          isCommitted={Boolean(commitResponse)}
          commitError={commitError}
          rowErrorsBySourceKey={rowErrorsBySourceKey}
          commitResultsBySlug={commitResultsBySlug}
          onActionChange={handleActionChange}
          onRenameSlugChange={handleRenameSlugChange}
          onToggleSecretPromote={handleToggleSecretPromote}
          onSecretNameChange={handleSecretNameChange}
          onCommit={handleCommit}
          onReset={handleStartNewImport}
        />
      )}

      {commitResponse && (
        <CommitSummary response={commitResponse} onReset={handleStartNewImport} />
      )}
    </div>
  );
}
