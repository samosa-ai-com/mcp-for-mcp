import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ScrollText } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ApiSchemas } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";
import { useSseEvent } from "@/lib/sse";

type AuditLogDTO = ApiSchemas["AuditLogDTO"];

export interface RecentCallsFeedProps {
  initialCalls: AuditLogDTO[];
}

function formatTime(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function statusBadgeVariant(status: string): "healthy" | "degraded" | "failed" | "secondary" {
  switch (status) {
    case "ok":
      return "secondary";
    case "denied":
    case "timeout":
      return "degraded";
    case "error":
      return "failed";
    default:
      return "secondary";
  }
}

export function RecentCallsFeed({ initialCalls }: RecentCallsFeedProps) {
  const [liveCalls, setLiveCalls] = useState<AuditLogDTO[]>([]);

  useEffect(() => {
    setLiveCalls([]);
  }, [initialCalls]);

  const handleAuditEvent = useCallback((payload: Record<string, unknown>) => {
    const entry: AuditLogDTO = {
      id: typeof payload.id === "number" ? payload.id : Date.now(),
      ts: typeof payload.ts === "string" ? payload.ts : new Date().toISOString(),
      actor_type:
        (payload.actor_type as AuditLogDTO["actor_type"]) ?? "agent",
      agent_display_name:
        typeof payload.agent_display_name === "string"
          ? payload.agent_display_name
          : null,
      agent_id: typeof payload.agent_id === "string" ? payload.agent_id : null,
      machine_display_name:
        typeof payload.machine_display_name === "string"
          ? payload.machine_display_name
          : null,
      machine_id: typeof payload.machine_id === "string" ? payload.machine_id : null,
      mcp_method:
        typeof payload.mcp_method === "string" ? payload.mcp_method : "tools/call",
      server_slug:
        typeof payload.server_slug === "string" ? payload.server_slug : null,
      tool_name: typeof payload.tool_name === "string" ? payload.tool_name : null,
      status: (payload.status as AuditLogDTO["status"]) ?? "ok",
      duration_ms: typeof payload.duration_ms === "number" ? payload.duration_ms : 0,
      error_code: typeof payload.error_code === "string" ? payload.error_code : null,
      redacted_args:
        typeof payload.redacted_args === "string" ? payload.redacted_args : null,
      token_prefix:
        typeof payload.token_prefix === "string" ? payload.token_prefix : null,
      client_ip: typeof payload.client_ip === "string" ? payload.client_ip : null,
    };

    setLiveCalls((prev) => {
      const deduped = prev.filter((item) => item.id !== entry.id);
      return [entry, ...deduped].slice(0, 25);
    });
  }, []);

  useSseEvent("audit.entry", handleAuditEvent);

  const seenIds = new Set<number>();
  const mergedCalls: AuditLogDTO[] = [];
  for (const item of [...liveCalls, ...initialCalls]) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    mergedCalls.push(item);
    if (mergedCalls.length >= 25) break;
  }

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Recent tool calls</CardTitle>
            <CardDescription>
              Live audit stream from connected agents
            </CardDescription>
          </div>
          <Link
            to="/logs"
            className="inline-flex min-h-10 items-center gap-1.5 text-xs font-medium text-primary hover:underline sm:min-h-0"
          >
            <ScrollText className="h-3.5 w-3.5" />
            <span>Full audit</span>
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {mergedCalls.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            No recent tool calls recorded yet.
          </div>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border bg-background/50">
            {mergedCalls.map((call) => {
              const targetName =
                call.server_slug && call.tool_name
                  ? `${call.server_slug}__${call.tool_name}`
                  : call.tool_name || call.mcp_method;
              const actorLabel =
                call.agent_display_name ||
                (call.actor_type === "admin_playground"
                  ? "Admin playground"
                  : call.actor_type);

              return (
                <div
                  key={call.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 max-w-full items-center gap-2.5">
                    <Badge variant={statusBadgeVariant(call.status)} className="shrink-0">
                      {call.status}
                    </Badge>
                    <code className="truncate font-mono text-foreground">
                      {targetName}
                    </code>
                    <span className="truncate text-muted-foreground">
                      by {actorLabel}
                      {call.machine_display_name ? ` (${call.machine_display_name})` : ""}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-3 font-mono text-xs text-muted-foreground">
                    <span>{formatDurationMs(call.duration_ms, { status: call.status })}</span>
                    <span>{formatTime(call.ts)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
