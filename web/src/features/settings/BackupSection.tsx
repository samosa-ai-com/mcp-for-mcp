import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Database, Download, Upload } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Checkbox, Label, Select } from "@/components/ui/field";
import { pushToast } from "@/components/ui/toast";
import { useSettingsDraftState } from "./draft";
import {
  downloadBackupFromApi,
  formatErrorMessage,
  type BackupImportRequest,
  type BackupImportResponse,
} from "./utils";

export function BackupSection() {
  const queryClient = useQueryClient();

  const [downloading, setDownloading] = useState<string | null>(null);
  const [importFilename, setImportFilename] = useSettingsDraftState<
    string | null
  >("backup.filename", null);
  const [importContent, setImportContent] = useSettingsDraftState(
    "backup.content",
    ""
  );
  const [importFormat, setImportFormat] = useSettingsDraftState<
    "yaml" | "json"
  >("backup.format", "yaml");
  const [importMode, setImportMode] = useSettingsDraftState<
    "merge" | "replace"
  >("backup.mode", "merge");
  const [collisionPolicy, setCollisionPolicy] = useSettingsDraftState<
    "replace" | "skip" | "rename"
  >("backup.collisionPolicy", "replace");
  const [dryRun, setDryRun] = useSettingsDraftState("backup.dryRun", true);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [importResult, setImportResult] = useState<BackupImportResponse | null>(
    null
  );

  const importMutation = useMutation({
    mutationFn: (payload: BackupImportRequest) =>
      api.post<BackupImportResponse>("/api/v1/backup/import", payload),
    onSuccess: (res) => {
      setImportResult(res);
      setImportError(null);
      if (!res.dry_run) {
        void queryClient.invalidateQueries();
      }
      pushToast(
        res.dry_run
          ? "Dry-run import validated"
          : "Configuration backup imported"
      );
    },
    onError: (err) => {
      setImportError(
        formatErrorMessage(err, "Failed to import configuration backup.")
      );
    },
  });

  const handleDownload = async (
    key: string,
    url: string,
    filename: string,
    label: string
  ) => {
    setDownloading(key);
    setDownloadError(null);
    try {
      await downloadBackupFromApi(url, filename);
      pushToast(`Downloaded ${label}`);
    } catch (err) {
      const message = formatErrorMessage(err, `Failed to download ${label}`);
      setDownloadError(message);
      pushToast(message, "destructive");
    } finally {
      setDownloading(null);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFilename(file.name);
    setImportFormat(file.name.toLowerCase().endsWith(".json") ? "json" : "yaml");
    const text = await file.text();
    setImportContent(text);
    setImportError(null);
  };

  const executeImport = () => {
    setImportError(null);
    importMutation.mutate({
      content: importContent,
      format: importFormat,
      mode: importMode,
      collision_policy: collisionPolicy,
      dry_run: dryRun,
    });
  };

  const handleImportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!importContent.trim()) {
      setImportError("Select a YAML or JSON configuration file first.");
      return;
    }
    if (!dryRun && importMode === "replace") {
      setImportError(null);
      setConfirmReplaceOpen(true);
      return;
    }
    executeImport();
  };

  return (
    <Card className="min-w-0">
      <div className="space-y-6 p-4 md:p-6">
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">Backup</h2>
          <p className="text-xs text-muted-foreground">
            Export the configuration without secrets (YAML or JSON), import it
            with a dry run first, or download a SQLite backup.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={downloading !== null}
            onClick={() =>
              void handleDownload(
                "yaml",
                "/api/v1/backup/export?format=yaml",
                "mcp-for-mcp-config.yaml",
                "YAML config"
              )
            }
          >
            <Download className="h-3.5 w-3.5" />
            {downloading === "yaml" ? "Exporting…" : "Export YAML"}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={downloading !== null}
            onClick={() =>
              void handleDownload(
                "json",
                "/api/v1/backup/export?format=json",
                "mcp-for-mcp-config.json",
                "JSON config"
              )
            }
          >
            <Download className="h-3.5 w-3.5" />
            {downloading === "json" ? "Exporting…" : "Export JSON"}
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={downloading !== null}
            onClick={() =>
              void handleDownload(
                "sqlite",
                "/api/v1/backup/sqlite",
                "mcp-for-mcp-backup.sqlite",
                "SQLite backup"
              )
            }
          >
            <Database className="h-3.5 w-3.5" />
            {downloading === "sqlite"
              ? "Downloading…"
              : "Download SQLite backup"}
          </Button>
        </div>

        {downloadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
          >
            <span>{downloadError}</span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setDownloadError(null)}
            >
              Dismiss
            </Button>
          </div>
        )}

        <form
          onSubmit={handleImportSubmit}
          className="max-w-[40rem] space-y-4 border-t border-border pt-6"
        >
          <div className="flex items-center gap-2 text-sm font-medium">
            <Upload className="h-4 w-4" aria-hidden="true" />
            Import configuration
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="backup-import-file">
                Config file (.yaml, .yml, .json)
              </Label>
              <input
                id="backup-import-file"
                type="file"
                accept=".yaml,.yml,.json"
                onChange={(e) => void handleFileChange(e)}
                className="block w-full text-xs text-muted-foreground file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-accent"
              />
              {importFilename && (
                <p className="break-all font-mono text-xs text-muted-foreground">
                  Loaded: {importFilename}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="backup-import-format">Format</Label>
              <Select
                id="backup-import-format"
                value={importFormat}
                onChange={(e) =>
                  setImportFormat(e.target.value as "yaml" | "json")
                }
              >
                <option value="yaml">YAML</option>
                <option value="json">JSON</option>
              </Select>
            </div>

            <div className="space-y-1">
              <Label htmlFor="backup-import-mode">Mode</Label>
              <Select
                id="backup-import-mode"
                value={importMode}
                onChange={(e) =>
                  setImportMode(e.target.value as "merge" | "replace")
                }
              >
                <option value="merge">Merge</option>
                <option value="replace">Replace</option>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="backup-collision-policy">
                Collision policy
              </Label>
              <Select
                id="backup-collision-policy"
                value={collisionPolicy}
                onChange={(e) =>
                  setCollisionPolicy(
                    e.target.value as "replace" | "skip" | "rename"
                  )
                }
                controlSize="sm"
                className="w-auto"
              >
                <option value="replace">Replace</option>
                <option value="skip">Skip</option>
                <option value="rename">Rename</option>
              </Select>
            </div>

            <Label className="flex min-h-10 items-center gap-2 sm:min-h-0">
              <Checkbox
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
              />
              Dry-run (validate without applying changes)
            </Label>
          </div>

          {importError && (
            <p role="alert" className="text-xs text-status-failed">
              {importError}
            </p>
          )}

          {importResult && (
            <div
              data-testid="backup-import-result"
              className="space-y-1.5 border-t border-border pt-3 text-xs"
            >
              <div className="flex items-center gap-2 font-medium">
                <span>
                  {importResult.dry_run ? "Dry-run summary" : "Import applied"}
                </span>
                <span className="font-mono text-muted-foreground">
                  mode: {importResult.mode}
                </span>
              </div>
              <p className="break-words font-mono tabular-nums text-muted-foreground">
                Servers: +{importResult.servers_added} / ~
                {importResult.servers_updated} · Machines: +
                {importResult.machines_added} / ~{importResult.machines_updated}{" "}
                · Agents: +{importResult.agents_added} / ~
                {importResult.agents_updated} · Rules:{" "}
                {importResult.rules_applied}
              </p>
              {importResult.missing_secrets.length > 0 && (
                <p className="text-status-degraded">
                  Missing secrets:{" "}
                  <span className="font-mono">
                    {importResult.missing_secrets.join(", ")}
                  </span>
                </p>
              )}
            </div>
          )}

          <Button
            type="submit"
            size="sm"
            disabled={importMutation.isPending}
          >
            {importMutation.isPending
              ? "Importing…"
              : dryRun
                ? "Validate import (dry run)"
                : "Apply import"}
          </Button>
        </form>
      </div>

      <ConfirmDialog
        open={confirmReplaceOpen}
        title="Replace current configuration?"
        confirmLabel="Replace configuration"
        busy={importMutation.isPending}
        onCancel={() => setConfirmReplaceOpen(false)}
        onConfirm={() => {
          setConfirmReplaceOpen(false);
          executeImport();
        }}
      >
        Applying a replace import from{" "}
        <code className="break-all font-mono text-foreground">
          {importFilename ?? "the selected file"}
        </code>{" "}
        replaces existing servers, machines, agents, and access rules. This
        cannot be undone. Stored secret values are not changed by config
        imports.
      </ConfirmDialog>
    </Card>
  );
}
