import {
  AlertCircle,
  CheckCircle2,
  FolderSearch,
  Loader2,
  ShieldCheck,
  XCircle,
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
import type { LocalScanSource } from "./types";

interface LocalScanPanelProps {
  sources: LocalScanSource[] | null;
  isScanning: boolean;
  scanError: string | null;
  parsingSourceId: string | null;
  activeSourceId: string | null;
  onScan: () => void;
  onParseSource: (source: LocalScanSource) => void;
}

export function LocalScanPanel({
  sources,
  isScanning,
  scanError,
  parsingSourceId,
  activeSourceId,
  onScan,
  onParseSource,
}: LocalScanPanelProps) {
  const discoveredCount =
    sources?.filter((s) => s.exists && s.readable).length ?? 0;

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FolderSearch className="h-4 w-4 text-primary" />
            <CardTitle>Local Client Scan</CardTitle>
            <Badge variant="outline" className="font-normal">
              <ShieldCheck className="h-3 w-3 text-status-healthy" />
              Read-only
            </Badge>
          </div>
          <CardDescription>
            Inspects standard local MCP client config paths (Claude Desktop,
            Cursor, VS Code, Claude Code, Codex, OpenCode). Strictly read-only —
            nothing is modified until you commit.
          </CardDescription>
        </div>

        <Button
          type="button"
          variant="secondary"
          onClick={onScan}
          disabled={isScanning}
          className="shrink-0"
        >
          {isScanning ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Scanning…
            </>
          ) : (
            <>
              <FolderSearch className="h-4 w-4" />
              {sources ? "Re-scan Local Configs" : "Local Scan"}
            </>
          )}
        </Button>
      </CardHeader>

      <CardContent className="space-y-3">
        {scanError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{scanError}</span>
          </div>
        )}

        {sources === null && !scanError && !isScanning && (
          <p className="text-xs text-muted-foreground">
            Click <span className="font-medium text-foreground">Local Scan</span>{" "}
            to discover existing MCP configs on this machine, or paste/drop a
            config file below.
          </p>
        )}

        {sources !== null && sources.length === 0 && !scanError && (
          <div className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No known local MCP client config locations were returned.
          </div>
        )}

        {sources !== null && sources.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {discoveredCount} readable{" "}
                {discoveredCount === 1 ? "config" : "configs"} found across{" "}
                {sources.length} checked paths
              </span>
            </div>

            <div className="divide-y divide-border rounded-md border border-border">
              {sources.map((src) => {
                const isActive = activeSourceId === src.source_id;
                const isParsing = parsingSourceId === src.source_id;
                const canParse = src.exists && src.readable && !src.error;

                return (
                  <div
                    key={src.source_id}
                    className={cn(
                      "flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between",
                      isActive && "bg-accent/50"
                    )}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="text-sm font-medium text-foreground">
                          {src.display_name}
                        </span>
                        <Badge variant="secondary" className="font-mono text-[11px]">
                          {src.client_type}
                        </Badge>
                        {src.exists && src.readable && !src.error ? (
                          <Badge variant="healthy" className="tabular-nums">
                            <CheckCircle2 className="h-3 w-3" />
                            {src.server_count}{" "}
                            {src.server_count === 1 ? "server" : "servers"}
                          </Badge>
                        ) : src.error ? (
                          <Badge variant="failed">
                            <XCircle className="h-3 w-3" />
                            Error
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-muted-foreground">
                            Not found
                          </Badge>
                        )}
                      </div>

                      <p
                        className="truncate font-mono text-xs text-muted-foreground"
                        title={src.path}
                      >
                        {src.path}
                      </p>

                      {src.error && (
                        <p className="text-xs text-destructive">{src.error}</p>
                      )}
                    </div>

                    <div className="shrink-0">
                      <Button
                        type="button"
                        size="sm"
                        variant={isActive ? "default" : "outline"}
                        disabled={!canParse || isParsing}
                        onClick={() => onParseSource(src)}
                      >
                        {isParsing ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            Parsing…
                          </>
                        ) : isActive ? (
                          "Loaded"
                        ) : (
                          "Load & Review"
                        )}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
