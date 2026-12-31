import { Copy, FileText, X } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { formatDurationMs } from "@/lib/format";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  formatTimestamp,
  prettyFormatRedactedArgs,
  statusBadgeVariant,
  type AuditLogDTO,
} from "./utils";

interface AuditDetailDrawerProps {
  entry: AuditLogDTO | null;
  onClose: () => void;
}

export function AuditDetailDrawer({ entry, onClose }: AuditDetailDrawerProps) {
  const dialogRef = useDialogFocus({ open: Boolean(entry), onClose });

  if (!entry) return null;

  const formattedArgs = prettyFormatRedactedArgs(entry.redacted_args);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Audit entry #${entry.id}`}
      className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex h-full w-full max-w-xl flex-col border-l border-border bg-card text-card-foreground shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
              <FileText className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-semibold">
                  Audit entry #{entry.id}
                </h2>
                <Badge variant={statusBadgeVariant(entry.status)}>
                  {entry.status}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground" title={entry.ts}>
                {formatTimestamp(entry.ts)} · {formatDurationMs(entry.duration_ms, { status: entry.status })}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close audit detail drawer"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-border bg-muted/20 p-4 text-xs">
            <div>
              <dt className="text-muted-foreground">MCP method</dt>
              <dd className="mt-0.5 font-mono font-medium">{entry.mcp_method}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Tool name</dt>
              <dd className="mt-0.5 font-mono font-medium">
                {entry.tool_name ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Server</dt>
              <dd className="mt-0.5 font-mono">{entry.server_slug ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Actor type</dt>
              <dd className="mt-0.5 font-mono">{entry.actor_type}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Machine</dt>
              <dd className="mt-0.5">
                {entry.machine_display_name ?? entry.machine_id ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Agent</dt>
              <dd className="mt-0.5">
                {entry.agent_display_name ?? entry.agent_id ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Token prefix</dt>
              <dd className="mt-0.5 font-mono">{entry.token_prefix ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Client IP</dt>
              <dd className="mt-0.5 font-mono">{entry.client_ip ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Error code</dt>
              <dd
                className={
                  entry.error_code
                    ? "mt-0.5 font-mono text-status-failed"
                    : "mt-0.5 font-mono text-muted-foreground"
                }
              >
                {entry.error_code ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Timestamp (UTC)</dt>
              <dd className="mt-0.5 font-mono">{entry.ts}</dd>
            </div>
          </dl>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Redacted arguments
              </h3>
              {formattedArgs.text && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void copyToClipboard(formattedArgs.text, {
                      label: "redacted args",
                    })
                  }
                >
                  <Copy className="h-3.5 w-3.5" />
                  Copy
                </Button>
              )}
            </div>
            {formattedArgs.text ? (
              <pre
                data-testid="redacted-args-json"
                className="max-h-96 overflow-auto rounded-lg border border-border bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-100"
              >
                {formattedArgs.text}
              </pre>
            ) : (
              <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
                No arguments recorded for this call.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
