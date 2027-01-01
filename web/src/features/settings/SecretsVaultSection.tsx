import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ShieldAlert, Trash2 } from "lucide-react";
import { api, ApiClientError, type ApiSchemas } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Checkbox, Input, Label, Textarea } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useSettingsDraftState } from "./draft";
import {
  formatErrorMessage,
  parseDotenvPreview,
  type SecretBulkEnvRequest,
  type SecretBulkEnvResponse,
  type SecretDeleteResponse,
  type SecretListResponseDTO,
  type SecretPutRequest,
  type SecretPutResponse,
  type VaultHealthDTO,
} from "./utils";

type SecretSummary = ApiSchemas["SecretListResponseDTO"]["items"][number];

const PATH_PATTERN = /(?:~?\/[^\s()]+|[A-Za-z]:\\[^\s()]+)/g;

function extractVaultPaths(vaultHealth: VaultHealthDTO): string[] {
  const paths = new Set<string>();
  for (const text of [vaultHealth.detail, vaultHealth.env_file_detail]) {
    if (!text) continue;
    for (const match of text.matchAll(PATH_PATTERN)) {
      const candidate = match[0].replace(/[.,;:]+$/, "");
      if (candidate) paths.add(candidate);
    }
  }
  return Array.from(paths);
}

export function SecretsVaultSection() {
  const queryClient = useQueryClient();
  const valueInputRef = useRef<HTMLInputElement | null>(null);

  // Single secret write-only form state
  const [secretName, setSecretName] = useSettingsDraftState(
    "secrets.name",
    ""
  );
  // Sensitive plaintext values stay strictly in local state so they clear on tab switch.
  const [secretValue, setSecretValue] = useState("");
  const [secretDescription, setSecretDescription] = useSettingsDraftState(
    "secrets.description",
    ""
  );
  const [putError, setPutError] = useState<string | null>(null);

  // Bulk .env paste state
  const [dotenvText, setDotenvText] = useState("");
  const [bulkOverwrite, setBulkOverwrite] = useSettingsDraftState(
    "secrets.overwrite",
    false
  );
  const [bulkResult, setBulkResult] = useState<SecretBulkEnvResponse | null>(
    null
  );
  const [bulkError, setBulkError] = useState<string | null>(null);

  const [secretToDelete, setSecretToDelete] = useState<SecretSummary | null>(
    null
  );
  const secretToDeleteUsers = [
    ...new Set(
      secretToDelete?.referenced_by.map((ref) => ref.server_display_name)
    ),
  ];

  // Delete failed, or a server started to use the secret in the meantime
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
  const vaultPaths = vaultHealth ? extractVaultPaths(vaultHealth) : [];
  const secrets = secretsQuery.data?.items ?? [];
  const isTableWidth = useMediaQuery("(min-width: 640px)", true);
  const showStorageColumn = new Set(secrets.map((secret) => secret.backend)).size > 1;

  const renderUsedBy = (secret: SecretSummary) =>
    secret.referenced_by.length === 0 ? (
      <span className="text-muted-foreground">Unused</span>
    ) : (
      <div className="flex flex-wrap gap-x-2 gap-y-0.5">
        {secret.referenced_by.map((ref) => (
          <span
            key={`${ref.server_id}-${ref.field}-${ref.key}`}
            className="break-all font-mono text-xs text-muted-foreground"
            title={`${ref.server_display_name} (${ref.field}:${ref.key})`}
          >
            {ref.server_slug}
          </span>
        ))}
      </div>
    );

  const renderActions = (secret: SecretSummary) => (
    <div className="inline-flex items-center justify-end gap-1">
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
        Replace
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={`Delete secret ${secret.name}`}
        disabled={deleteSecretMutation.isPending}
        className="w-10 px-0 sm:w-8"
        onClick={() => {
          setDeleteError(null);
          setSecretToDelete(secret);
        }}
      >
        <Trash2 className="h-3.5 w-3.5 text-status-failed" />
      </Button>
    </div>
  );

  return (
    <Card className="min-w-0">
      <div className="space-y-6 p-4 md:p-6">
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">Secrets</h2>
          <p className="text-xs text-muted-foreground">
            Store secrets and reference them as{" "}
            <code className="font-mono text-foreground">
              {"${secret:NAME}"}
            </code>
            . Saved values cannot be shown again.
          </p>
        </div>

        {secretsQuery.isLoading ? (
          <div className="space-y-2" aria-label="Loading secrets">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : secretsQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-status-failed">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>
                {formatErrorMessage(
                  secretsQuery.error,
                  "Failed to load secrets."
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
            {vaultHealth &&
              (vaultHealth.available ? (
                <div data-testid="vault-health-banner" className="space-y-1">
                  <div className="flex items-start gap-2 text-xs">
                    <span
                      className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-status-healthy"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 space-y-1">
                      <p className="text-foreground">
                        {vaultHealth.active_backend === "encrypted_file"
                          ? "Stored encrypted on this computer"
                          : vaultHealth.active_backend === "keychain"
                            ? "Stored in this computer's keychain"
                            : vaultHealth.detail}
                      </p>
                      {vaultPaths.map((path) => (
                        <p
                          key={path}
                          className="break-all font-mono text-xs text-muted-foreground"
                        >
                          {path}
                        </p>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  data-testid="vault-health-banner"
                  role="alert"
                  className="flex items-start gap-2.5 rounded-md border border-status-degraded/40 bg-status-degraded/10 px-3 py-2.5 text-xs text-foreground"
                >
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0 text-status-degraded"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-0.5 break-words">
                    <p className="font-medium">{vaultHealth.banner_title}</p>
                    <p className="text-status-degraded">{vaultHealth.detail}</p>
                    {vaultHealth.env_file_detail && (
                      <p className="text-status-degraded">
                        {vaultHealth.env_file_detail}
                      </p>
                    )}
                  </div>
                </div>
              ))}

            {deleteError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-status-failed"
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
                      Delete anyway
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
              <p className="text-xs text-muted-foreground">
                No secrets stored yet. Add one below or paste a{" "}
                <code className="font-mono">.env</code> block.
              </p>
            ) : !isTableWidth ? (
              <ul
                aria-label="Secrets"
                className="divide-y divide-border border-t border-border text-xs"
              >
                {secrets.map((secret) => (
                  <li key={secret.name} className="space-y-1.5 py-3">
                    <p className="break-all font-mono font-medium">
                      {secret.name}
                    </p>
                    {secret.description && (
                      <p className="text-muted-foreground">
                        {secret.description}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap gap-x-1.5 text-muted-foreground">
                        {secret.referenced_by.length > 0 && <span>Used by</span>}
                        {renderUsedBy(secret)}
                        {showStorageColumn && <span>({secret.backend})</span>}
                      </div>
                      {renderActions(secret)}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full table-fixed border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="w-[28%] px-2 py-2 font-medium">Name</th>
                      <th className="w-[24%] px-2 py-2 font-medium">Used by</th>
                      <th className="px-2 py-2 font-medium">Description</th>
                      {showStorageColumn && (
                        <th className="w-[16%] px-2 py-2 font-medium">
                          Storage
                        </th>
                      )}
                      <th className="w-[8rem] px-2 py-2 text-right font-medium">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {secrets.map((secret) => (
                      <tr key={secret.name}>
                        <td className="break-all px-2 py-2.5 font-mono font-medium">
                          {secret.name}
                        </td>
                        <td className="px-2 py-2.5">
                          {renderUsedBy(secret)}
                        </td>
                        <td className="break-words px-2 py-2.5 text-muted-foreground">
                          {secret.description || "None"}
                        </td>
                        {showStorageColumn && (
                          <td className="break-all px-2 py-2.5 font-mono text-muted-foreground">
                            {secret.backend}
                          </td>
                        )}
                        <td className="px-2 py-2.5 text-right">
                          {renderActions(secret)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <div className="border-t border-border pt-6">
          <form
            onSubmit={handlePutSubmit}
            className="max-w-[40rem] space-y-3"
          >
            <h3 className="text-sm font-medium">Add a secret</h3>
            <p className="text-xs text-muted-foreground">
              Saving an existing name replaces it. Values cannot be shown
              again.
            </p>

            <div className="space-y-1">
              <Label htmlFor="secret-name-input">Secret name</Label>
              <Input
                id="secret-name-input"
                type="text"
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                placeholder="GITHUB_TOKEN"
                mono
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="secret-value-input">Secret value</Label>
              <Input
                ref={valueInputRef}
                id="secret-value-input"
                type="password"
                autoComplete="new-password"
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Enter secret value"
                mono
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="secret-desc-input">
                Description (optional)
              </Label>
              <Input
                id="secret-desc-input"
                type="text"
                value={secretDescription}
                onChange={(e) => setSecretDescription(e.target.value)}
                placeholder="Used by GitHub MCP"
              />
            </div>

            {putError && (
              <p role="alert" className="text-xs text-status-failed">
                {putError}
              </p>
            )}

            <Button
              type="submit"
              size="sm"
              disabled={putSecretMutation.isPending}
            >
              {putSecretMutation.isPending ? "Saving…" : "Save secret"}
            </Button>
          </form>
        </div>

        <div className="border-t border-border pt-6">
          <form
            onSubmit={handleBulkSubmit}
            className="max-w-[40rem] space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">Paste a .env file</h3>
              <span
                data-testid="bulk-env-preview-count"
                className="font-mono text-xs tabular-nums text-muted-foreground"
              >
                {dotenvPreview.validNames.length} secret
                {dotenvPreview.validNames.length === 1 ? "" : "s"} detected
                {dotenvPreview.invalidLines > 0
                  ? ` · ${dotenvPreview.invalidLines} invalid`
                  : ""}
              </span>
            </div>

            <Textarea
              aria-label="Paste .env lines"
              rows={5}
              value={dotenvText}
              onChange={(e) => setDotenvText(e.target.value)}
              placeholder={"OPENAI_API_KEY=sk-...\nGITHUB_TOKEN=ghp_..."}
              mono
            />

            {dotenvPreview.validNames.length > 0 && (
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {dotenvPreview.validNames.map((name, idx) => (
                  <span
                    key={`${name}-${idx}`}
                    className="font-mono text-xs text-muted-foreground"
                  >
                    {name}
                  </span>
                ))}
              </div>
            )}

            <Label className="flex min-h-10 items-center gap-2 sm:min-h-0">
              <Checkbox
                checked={bulkOverwrite}
                onChange={(e) => setBulkOverwrite(e.target.checked)}
              />
              Overwrite existing secrets
            </Label>

            {bulkError && (
              <p role="alert" className="text-xs text-status-failed">
                {bulkError}
              </p>
            )}

            {bulkResult && (
              <div className="space-y-1.5 border-t border-border pt-2 text-xs tabular-nums">
                <div>
                  Created: {bulkResult.created.length} · Updated:{" "}
                  {bulkResult.updated.length} · Skipped:{" "}
                  {bulkResult.skipped.length}
                  {bulkResult.errors.length > 0 && (
                    <span className="text-status-failed">
                      {" "}
                      · Errors: {bulkResult.errors.length}
                    </span>
                  )}
                </div>
                {bulkResult.errors.length > 0 && (
                  <ul
                    role="alert"
                    className="space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
                  >
                    {bulkResult.errors.map((err, idx) => (
                      <li key={`${err.key}-${idx}`} className="break-words">
                        <code className="break-all font-mono font-medium">
                          {err.key}
                        </code>
                        : {err.message}
                      </li>
                    ))}
                  </ul>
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
                : "Import .env secrets"}
            </Button>
          </form>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(secretToDelete)}
        title={`Delete ${secretToDelete?.name ?? ""}?`}
        confirmLabel="Delete secret"
        busy={deleteSecretMutation.isPending}
        onCancel={() => setSecretToDelete(null)}
        onConfirm={() => {
          if (!secretToDelete) return;
          deleteSecretMutation.mutate({
            name: secretToDelete.name,
            // Attempt normal delete first; stale referenced_by falls through to 409 Delete anyway.
            force: false,
          });
          setSecretToDelete(null);
        }}
      >
        {secretToDeleteUsers.length > 0
          ? `${secretToDeleteUsers.join(", ")} ${
              secretToDeleteUsers.length === 1 ? "uses" : "use"
            } this secret and can stop working without it.`
          : "No server uses this secret."}{" "}
        The value cannot be recovered.
      </ConfirmDialog>
    </Card>
  );
}
