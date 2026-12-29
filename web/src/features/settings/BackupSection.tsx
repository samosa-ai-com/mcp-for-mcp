import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Database, Download, Upload } from "lucide-react";
import { api } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { pushToast } from "@/components/ui/toast";
import {
  downloadBackupFromApi,
  formatErrorMessage,
  type BackupImportRequest,
  type BackupImportResponse,
} from "./utils";

export function BackupSection() {
  const queryClient = useQueryClient();

  const [downloading, setDownloading] = useState<string | null>(null);
  const [importFilename, setImportFilename] = useState<string | null>(null);
  const [importContent, setImportContent] = useState("");
  const [importFormat, setImportFormat] = useState<"yaml" | "json">("yaml");
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [collisionPolicy, setCollisionPolicy] = useState<
    "replace" | "skip" | "rename"
  >("replace");
  const [dryRun, setDryRun] = useState(true);
  const [importError, setImportError] = useState<string | null>(null);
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
    try {
      await downloadBackupFromApi(url, filename);
      pushToast(`Downloaded ${label}`);
    } catch (err) {
      pushToast(formatErrorMessage(err, `Failed to download ${label}`), "destructive");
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

  const handleImportSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!importContent.trim()) {
      setImportError("Select a YAML or JSON configuration file first.");
      return;
    }
    setImportError(null);
    importMutation.mutate({
      content: importContent,
      format: importFormat,
      mode: importMode,
      collision_policy: collisionPolicy,
      dry_run: dryRun,
    });
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground">
            <Database className="h-4 w-4" />
          </div>
          <div>
            <CardTitle className="text-base">
              Backup, Export &amp; Declarative Import
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              Export secret-free declarative gateway config (YAML/JSON), import
              with dry-run validation, or download a consistent SQLite snapshot.
            </p>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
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
            {downloading === "sqlite" ? "Downloading…" : "Download SQLite Backup"}
          </Button>
        </div>

        <form
          onSubmit={handleImportSubmit}
          className="space-y-4 rounded-lg border border-border bg-muted/20 p-4"
        >
          <div className="flex items-center gap-2 text-sm font-medium">
            <Upload className="h-4 w-4" />
            Import Declarative Config
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <label
                htmlFor="backup-import-file"
                className="text-xs font-medium text-muted-foreground"
              >
                Config File (.yaml, .yml, .json)
              </label>
              <input
                id="backup-import-file"
                type="file"
                accept=".yaml,.yml,.json"
                onChange={(e) => void handleFileChange(e)}
                className="block w-full text-xs text-muted-foreground file:mr-3 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-accent"
              />
              {importFilename && (
                <p className="font-mono text-[11px] text-muted-foreground">
                  Loaded: {importFilename}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-import-format"
                className="text-xs font-medium text-muted-foreground"
              >
                Format
              </label>
              <select
                id="backup-import-format"
                value={importFormat}
                onChange={(e) =>
                  setImportFormat(e.target.value as "yaml" | "json")
                }
                className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="yaml">YAML</option>
                <option value="json">JSON</option>
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-import-mode"
                className="text-xs font-medium text-muted-foreground"
              >
                Mode
              </label>
              <select
                id="backup-import-mode"
                value={importMode}
                onChange={(e) =>
                  setImportMode(e.target.value as "merge" | "replace")
                }
                className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="merge">Merge</option>
                <option value="replace">Replace</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-6">
            <div className="flex items-center gap-2">
              <label
                htmlFor="backup-collision-policy"
                className="text-xs font-medium text-muted-foreground"
              >
                Collision policy:
              </label>
              <select
                id="backup-collision-policy"
                value={collisionPolicy}
                onChange={(e) =>
                  setCollisionPolicy(
                    e.target.value as "replace" | "skip" | "rename"
                  )
                }
                className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="replace">Replace</option>
                <option value="skip">Skip</option>
                <option value="rename">Rename</option>
              </select>
            </div>

            <label className="flex items-center gap-2 text-xs font-medium text-foreground">
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
                className="rounded border-border"
              />
              Dry-run (validate without applying changes)
            </label>
          </div>

          {importError && (
            <p role="alert" className="text-xs text-destructive">
              {importError}
            </p>
          )}

          {importResult && (
            <div
              data-testid="backup-import-result"
              className="space-y-1.5 rounded-md border border-border bg-background p-3 text-xs"
            >
              <div className="flex items-center gap-2 font-medium">
                <span>
                  {importResult.dry_run ? "Dry-Run Summary" : "Import Applied"}
                </span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  mode: {importResult.mode}
                </Badge>
              </div>
              <p className="font-mono text-muted-foreground">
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
                ? "Validate Import (Dry Run)"
                : "Apply Import"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
