import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  KeyRound,
  Plus,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  formatErrorMessage,
  parseDotenvPreview,
  type SecretBulkEnvRequest,
  type SecretBulkEnvResponse,
  type SecretDeleteResponse,
  type SecretListResponseDTO,
  type SecretPutRequest,
  type SecretPutResponse,
} from "./utils";

export function SecretsVaultSection() {
  const queryClient = useQueryClient();
  const valueInputRef = useRef<HTMLInputElement | null>(null);

  // Single secret write-only form state
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretDescription, setSecretDescription] = useState("");
  const [putError, setPutError] = useState<string | null>(null);

  // Bulk .env paste state
  const [dotenvText, setDotenvText] = useState("");
  const [bulkOverwrite, setBulkOverwrite] = useState(false);
  const [bulkResult, setBulkResult] = useState<SecretBulkEnvResponse | null>(
    null
  );
  const [bulkError, setBulkError] = useState<string | null>(null);

  // Delete in-use error state
  const [deleteError, setDeleteError] = useState<{
    name: string;
    message: string;
    inUse: boolean;
  } | null>(null);

  const secretsQuery = useQuery({
    queryKey: ["secrets"],
    queryFn: () => api.get<SecretListResponseDTO>("/api/v1/secrets"),
  });

  const putSecretMutation = useMutation({
    mutationFn: ({
      name,
      payload,
    }: {
      name: string;
      payload: SecretPutRequest;
    }) =>
      api.put<SecretPutResponse>(
        `/api/v1/secrets/${encodeURIComponent(name)}`,
        payload
      ),
    onSuccess: (res) => {
      setSecretValue("");
      setSecretDescription("");
      setPutError(null);
      void queryClient.invalidateQueries({ queryKey: ["secrets"] });
      const reloadedMsg =
        res.reloaded_servers.length > 0
          ? ` (reloaded ${res.reloaded_servers.join(", ")})`
          : "";
      pushToast(`Saved secret ${res.secret.name}${reloadedMsg}`);
    },
    onError: (err) => {
      setPutError(formatErrorMessage(err, "Failed to save secret."));
    },
  });

  const bulkImportMutation = useMutation({
    mutationFn: (payload: SecretBulkEnvRequest) =>
      api.post<SecretBulkEnvResponse>("/api/v1/secrets/bulk-env", payload),
    onSuccess: (res) => {
      setBulkResult(res);
      setBulkError(null);
      setDotenvText("");
      void queryClient.invalidateQueries({ queryKey: ["secrets"] });
      pushToast(
        `Bulk import: ${res.created.length} created, ${res.updated.length} updated`
      );
    },
    onError: (err) => {
      setBulkError(formatErrorMessage(err, "Failed to import .env secrets."));
    },
  });

  const deleteSecretMutation = useMutation({
    mutationFn: ({ name, force }: { name: string; force: boolean }) =>
      api.delete<SecretDeleteResponse>(
        `/api/v1/secrets/${encodeURIComponent(name)}`,
        { query: force ? { force: true } : undefined }
      ),
    onSuccess: (res) => {
      setDeleteError(null);
      void queryClient.invalidateQueries({ queryKey: ["secrets"] });
      pushToast(`Deleted secret ${res.name}`);
    },
    onError: (err, vars) => {
      const inUse =
        err instanceof ApiClientError &&
        (err.status === 409 ||
          err.code.includes("IN_USE") ||
          err.message.toLowerCase().includes("in use") ||
          err.message.toLowerCase().includes("referenced"));
      setDeleteError({
        name: vars.name,
        message: formatErrorMessage(err, `Failed to delete ${vars.name}.`),
        inUse,
      });
    },
  });

  const dotenvPreview = useMemo(
    () => parseDotenvPreview(dotenvText),
    [dotenvText]
  );

  const handlePutSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = secretName.trim();
    if (!trimmedName || !secretValue) {
      setPutError("Both secret name and value are required.");
      return;
    }
    setPutError(null);
    putSecretMutation.mutate({
      name: trimmedName,
      payload: {
        value: secretValue,
        description: secretDescription.trim() || null,
      },
    });
  };

  const handleBulkSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!dotenvText.trim()) {
      setBulkError("Paste one or more KEY=VALUE lines first.");
      return;
    }
    setBulkError(null);
    bulkImportMutation.mutate({
      dotenv_text: dotenvText,
      overwrite_existing: bulkOverwrite,
    });
  };

  const vaultHealth = secretsQuery.data?.vault_health;
  const secrets = secretsQuery.data?.items ?? [];

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
            <KeyRound className="h-4 w-4" />
          </div>
          <div>
            <CardTitle className="text-base">Secrets Vault</CardTitle>
            <p className="text-xs text-muted-foreground">
              Write-only credential storage referenced via{" "}
              <code className="font-mono text-foreground">
                {"${secret:NAME}"}
              </code>
              . Plaintext values are never returned by the API.
            </p>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        {secretsQuery.isLoading ? (
          <div className="space-y-2" aria-label="Loading secrets vault">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : secretsQuery.isError ? (
          <div className="flex items-center justify-between rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>
                {formatErrorMessage(
                  secretsQuery.error,
                  "Failed to load secrets vault."
                )}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void secretsQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <>
            {vaultHealth && (
              <div
                data-testid="vault-health-banner"
                className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                  vaultHealth.available
                    ? "border-status-healthy/30 bg-status-healthy/10 text-foreground"
                    : "border-status-degraded/40 bg-status-degraded/10 text-foreground"
                }`}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  {vaultHealth.available ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-status-healthy" />
                  ) : (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-degraded" />
                  )}
                  <div className="min-w-0 space-y-0.5 break-words">
                    <div className="flex flex-wrap items-center gap-2 font-medium">
                      <span className="min-w-0">{vaultHealth.banner_title}</span>
                      <Badge variant="outline" className="font-mono text-xs">
                        backend: {vaultHealth.active_backend}
                      </Badge>
                    </div>
                    <p className="text-muted-foreground">{vaultHealth.detail}</p>
                    {vaultHealth.env_file_detail && (
                      <p className="text-muted-foreground">
                        {vaultHealth.env_file_detail}
                      </p>
                    )}
                  </div>
                </div>
                <Badge
                  variant={vaultHealth.available ? "healthy" : "degraded"}
                  className="shrink-0"
                >
                  {vaultHealth.available ? "Healthy" : "Degraded"}
                </Badge>
              </div>
            )}

            {deleteError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive"
              >
                <div className="flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>{deleteError.message}</span>
                </div>
                <div className="flex items-center gap-2">
                  {deleteError.inUse && (
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={deleteSecretMutation.isPending}
                      onClick={() =>
                        deleteSecretMutation.mutate({
                          name: deleteError.name,
                          force: true,
                        })
                      }
                    >
                      Force Delete
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setDeleteError(null)}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            )}

            {secrets.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">
                No secrets stored yet. Add one below or paste a{" "}
                <code className="font-mono">.env</code> block.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                      <th className="px-3 py-2.5 font-medium">Name</th>
                      <th className="px-3 py-2.5 font-medium">Value</th>
                      <th className="px-3 py-2.5 font-medium">Backend</th>
                      <th className="px-3 py-2.5 font-medium">
                        Referenced By
                      </th>
                      <th className="px-3 py-2.5 font-medium">Description</th>
                      <th className="px-3 py-2.5 text-right font-medium">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {secrets.map((secret) => (
                      <tr key={secret.name} className="hover:bg-muted/20">
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono font-medium">
                          {secret.name}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono tracking-widest text-muted-foreground">
                          {secret.masked_indicator || "••••••••"}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <Badge variant="outline" className="font-mono text-xs">
                            {secret.backend}
                          </Badge>
                        </td>
                        <td className="px-3 py-2.5">
                          {secret.referenced_by.length === 0 ? (
                            <span className="text-muted-foreground">Unused</span>
                          ) : (
                            <div className="flex flex-wrap gap-x-3 gap-y-1">
                              {secret.referenced_by.map((ref) => (
                                <Badge
                                  key={`${ref.server_id}-${ref.field}-${ref.key}`}
                                  variant="secondary"
                                  className="font-mono text-xs"
                                  title={`${ref.server_display_name} (${ref.field}:${ref.key})`}
                                >
                                  {ref.server_slug}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-muted-foreground">
                          {secret.description ?? "—"}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setSecretName(secret.name);
                                setSecretValue("");
                                setSecretDescription(secret.description ?? "");
                                valueInputRef.current?.focus();
                              }}
                            >
                              Rotate / Update
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`Delete secret ${secret.name}`}
                              disabled={deleteSecretMutation.isPending}
                              onClick={() =>
                                deleteSecretMutation.mutate({
                                  name: secret.name,
                                  force: false,
                                })
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5 text-destructive" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <form
            onSubmit={handlePutSubmit}
            className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
          >
            <div className="flex items-center gap-2 text-sm font-medium">
              <Plus className="h-4 w-4" />
              Create or Update Secret (Write-Only)
            </div>

            <div className="space-y-1">
              <label
                htmlFor="secret-name-input"
                className="text-xs font-medium text-muted-foreground"
              >
                Secret Name
              </label>
              <input
                id="secret-name-input"
                type="text"
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                placeholder="GITHUB_TOKEN"
                className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="secret-value-input"
                className="text-xs font-medium text-muted-foreground"
              >
                Secret Value
              </label>
              <input
                ref={valueInputRef}
                id="secret-value-input"
                type="password"
                autoComplete="new-password"
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Enter secret value (never displayed)"
                className="h-9 w-full rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="secret-desc-input"
                className="text-xs font-medium text-muted-foreground"
              >
                Description (optional)
              </label>
              <input
                id="secret-desc-input"
                type="text"
                value={secretDescription}
                onChange={(e) => setSecretDescription(e.target.value)}
                placeholder="Used by GitHub MCP"
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            {putError && (
              <p role="alert" className="text-xs text-destructive">
                {putError}
              </p>
            )}

            <Button
              type="submit"
              size="sm"
              disabled={putSecretMutation.isPending}
            >
              {putSecretMutation.isPending ? "Saving…" : "Save Secret"}
            </Button>
          </form>

          <form
            onSubmit={handleBulkSubmit}
            className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <FileText className="h-4 w-4" />
                Bulk .env Paste
              </div>
              <span
                data-testid="bulk-env-preview-count"
                className="font-mono text-xs text-muted-foreground"
              >
                {dotenvPreview.validNames.length} secret
                {dotenvPreview.validNames.length === 1 ? "" : "s"} detected
                {dotenvPreview.invalidLines > 0
                  ? ` · ${dotenvPreview.invalidLines} invalid`
                  : ""}
              </span>
            </div>

            <textarea
              aria-label="Paste .env lines"
              rows={5}
              value={dotenvText}
              onChange={(e) => setDotenvText(e.target.value)}
              placeholder={"OPENAI_API_KEY=sk-...\nGITHUB_TOKEN=ghp_..."}
              className="w-full rounded-md border border-border bg-background p-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />

            {dotenvPreview.validNames.length > 0 && (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {dotenvPreview.validNames.map((name, idx) => (
                  <Badge
                    key={`${name}-${idx}`}
                    variant="outline"
                    className="font-mono text-xs"
                  >
                    {name}
                  </Badge>
                ))}
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={bulkOverwrite}
                onChange={(e) => setBulkOverwrite(e.target.checked)}
                className="rounded-sm border-border"
              />
              Overwrite existing secrets
            </label>

            {bulkError && (
              <p role="alert" className="text-xs text-destructive">
                {bulkError}
              </p>
            )}

            {bulkResult && (
              <div className="rounded-md border border-border bg-background px-3 py-2 text-xs">
                Created: {bulkResult.created.length} · Updated:{" "}
                {bulkResult.updated.length} · Skipped:{" "}
                {bulkResult.skipped.length}
                {bulkResult.errors.length > 0 && (
                  <span className="text-destructive">
                    {" "}
                    · Errors: {bulkResult.errors.length}
                  </span>
                )}
              </div>
            )}

            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={bulkImportMutation.isPending}
            >
              {bulkImportMutation.isPending
                ? "Importing…"
                : "Import .env Secrets"}
            </Button>
          </form>
        </div>
      </CardContent>
    </Card>
  );
}
