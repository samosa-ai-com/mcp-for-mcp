import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ApiSchemas } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";
import { useSseEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { formatMetric } from "./format";

type AuditLogDTO = ApiSchemas["AuditLogDTO"];
type SparklineBucketDTO = ApiSchemas["SparklineBucketDTO"];

const MAX_VISIBLE_CALLS = 8;

export interface CallsPanelProps {
  calls24h?: number;
  errors24h?: number;
  denied24h?: number;
  buckets?: SparklineBucketDTO[];
  initialCalls?: AuditLogDTO[];
}

function formatCallTime(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBucketHour(hourUtc: string): string {
  const date = new Date(hourUtc);
  if (Number.isNaN(date.getTime())) return hourUtc;
  return date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

function actorLabel(call: AuditLogDTO): string {
  if (call.agent_display_name) return call.agent_display_name;
  switch (call.actor_type) {
    case "admin_playground":
      return "Admin playground";
    case "anonymous":
      return "Anonymous";
    case "system":
      return "System";
    default:
      return "Agent";
  }
}

function CallResult({ call }: { call: AuditLogDTO }) {
  if (call.status === "ok") {
    return (
      <span className="tabular-nums">
        {formatDurationMs(call.duration_ms, { status: call.status })}
      </span>
    );
  }

  let label: string = call.status;
  let dotClass = "bg-status-unknown";
  if (call.status === "denied") {
    label = "Denied";
    dotClass = "bg-status-degraded";
  } else if (call.status === "error") {
    label = "Error";
    dotClass = "bg-status-failed";
  } else if (call.status === "timeout") {
    label = "Timed out";
    dotClass = "bg-status-failed";
  }

  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotClass)}
        aria-hidden="true"
      />
      <span>{label}</span>
    </span>
  );
}

function CallsChart({ buckets }: { buckets: SparklineBucketDTO[] }) {
  const chartWidth = Math.max(buckets.length, 1) * 10;
  const maxTotal = Math.max(
    1,
    ...buckets.map((bucket) =>
      Math.max(bucket.total, bucket.errors + bucket.denied)
    )
  );

  return (
    <div className="space-y-1.5">
      {buckets.length === 0 ? (
        <div
          role="img"
          aria-label="24-hour tool calls chart, no calls recorded"
          className="flex h-24 items-center justify-center rounded-sm bg-muted/30 text-xs text-muted-foreground"
        >
          No calls in the last 24 hours
        </div>
      ) : (
        <div className="relative h-24">
          <svg
            role="img"
            aria-label="24-hour tool calls chart, stacked by ok, denied and errors"
            viewBox={`0 0 ${chartWidth} 100`}
            preserveAspectRatio="none"
            className="h-24 w-full overflow-visible"
          >
            {buckets.map((bucket, index) => {
              const total = Math.max(
                0,
                bucket.total,
                bucket.errors + bucket.denied
              );
              const denied = Math.max(0, bucket.denied);
              const errors = Math.max(0, bucket.errors);
              const ok = Math.max(0, total - denied - errors);
              const x = index * 10;
              const unit = total > 0 ? 96 / maxTotal : 0;

              const okHeight = ok * unit;
              const deniedHeight = denied * unit;
              const errorsHeight = errors * unit;

              let y = 100;
              const okY = y - okHeight;
              y = okY;
              const deniedY = y - deniedHeight;
              y = deniedY;
              const errorsY = y - errorsHeight;

              return (
                <g key={bucket.hour_utc || index}>
                  <title>
                    {`${formatBucketHour(
                      bucket.hour_utc
                    )}: ${bucket.total} calls, ${bucket.errors} errors, ${
                      bucket.denied
                    } denied`}
                  </title>
                  {total === 0 && (
                    <rect
                      x={x}
                      y={99}
                      width={7}
                      height={1}
                      className="fill-muted"
                    />
                  )}
                  {okHeight > 0 && (
                    <rect
                      x={x}
                      y={okY}
                      width={7}
                      height={okHeight}
                      data-part="ok"
                      className="fill-primary/45"
                    />
                  )}
                  {deniedHeight > 0 && (
                    <rect
                      x={x}
                      y={deniedY}
                      width={7}
                      height={deniedHeight}
                      data-part="denied"
                      className="fill-status-degraded"
                    />
                  )}
                  {errorsHeight > 0 && (
                    <rect
                      x={x}
                      y={errorsY}
                      width={7}
                      height={errorsHeight}
                      data-part="errors"
                      className="fill-status-failed"
                    />
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>24 hours ago</span>
        <span>Now</span>
      </div>
    </div>
  );
}

export function CallsPanel({
  calls24h,
  errors24h,
  denied24h,
  buckets = [],
  initialCalls = [],
}: CallsPanelProps) {
  const [liveCalls, setLiveCalls] = useState<AuditLogDTO[]>([]);

  useEffect(() => {
    setLiveCalls([]);
  }, [initialCalls]);

  const handleAuditEvent = useCallback((payload: Record<string, unknown>) => {
    const entry: AuditLogDTO = {
      id: typeof payload.id === "number" ? payload.id : Date.now(),
      ts: typeof payload.ts === "string" ? payload.ts : new Date().toISOString(),
      actor_type: (payload.actor_type as AuditLogDTO["actor_type"]) ?? "agent",
      agent_display_name:
        typeof payload.agent_display_name === "string"
          ? payload.agent_display_name
          : null,
      agent_id: typeof payload.agent_id === "string" ? payload.agent_id : null,
      machine_display_name:
        typeof payload.machine_display_name === "string"
          ? payload.machine_display_name
          : null,
      machine_id:
        typeof payload.machine_id === "string" ? payload.machine_id : null,
      mcp_method:
        typeof payload.mcp_method === "string" ? payload.mcp_method : "tools/call",
      server_slug:
        typeof payload.server_slug === "string" ? payload.server_slug : null,
      tool_name: typeof payload.tool_name === "string" ? payload.tool_name : null,
      status: (payload.status as AuditLogDTO["status"]) ?? "ok",
      duration_ms:
        typeof payload.duration_ms === "number" ? payload.duration_ms : 0,
      error_code:
        typeof payload.error_code === "string" ? payload.error_code : null,
      redacted_args:
        typeof payload.redacted_args === "string" ? payload.redacted_args : null,
      token_prefix:
        typeof payload.token_prefix === "string" ? payload.token_prefix : null,
      client_ip:
        typeof payload.client_ip === "string" ? payload.client_ip : null,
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
  const visibleCalls = mergedCalls.slice(0, MAX_VISIBLE_CALLS);

  const errors = errors24h;
  const denied = denied24h;

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Calls, last 24 hours</CardTitle>
          <Link
            to="/logs"
            className="inline-flex min-h-10 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
          >
            All activity
          </Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
          <span className="font-medium tabular-nums">
            {formatMetric(calls24h)} calls
          </span>
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {typeof errors === "number" && errors > 0 && (
              <span
                className="h-2 w-2 shrink-0 rounded-full bg-status-failed"
                aria-hidden="true"
              />
            )}
            <span>{formatMetric(errors)} errors</span>
          </span>
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {typeof denied === "number" && denied > 0 && (
              <span
                className="h-2 w-2 shrink-0 rounded-full bg-status-degraded"
                aria-hidden="true"
              />
            )}
            <span>{formatMetric(denied)} denied</span>
          </span>
        </div>

        <CallsChart buckets={buckets} />

        <div className="space-y-2 border-t border-border pt-3">
          <h3 className="text-xs font-medium text-muted-foreground">
            Recent calls
          </h3>
          {visibleCalls.length === 0 ? (
            <p className="py-3 text-center text-xs text-muted-foreground">
              No recent tool calls recorded yet.
            </p>
          ) : (
            <table className="w-full table-fixed border-collapse text-sm">
              <caption className="sr-only">Recent tool calls</caption>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-2 font-medium">
                    Tool
                  </th>
                  <th scope="col" className="hidden w-[24%] py-1.5 pr-2 font-medium sm:table-cell">
                    Who
                  </th>
                  <th scope="col" className="w-[5.5rem] py-1.5 pr-2 font-medium">
                    Result
                  </th>
                  <th
                    scope="col"
                    className="w-[4.5rem] py-1.5 text-right font-medium"
                  >
                    Time
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visibleCalls.map((call) => {
                  const targetName =
                    call.server_slug && call.tool_name
                      ? `${call.server_slug}__${call.tool_name}`
                      : call.tool_name || call.mcp_method;
                  const who = actorLabel(call);

                  return (
                    <tr key={call.id}>
                      <td className="min-w-0 py-1.5 pr-2">
                        <code
                          className="block truncate font-mono text-xs"
                          title={targetName}
                        >
                          {targetName}
                        </code>
                        <span className="block truncate text-xs text-muted-foreground sm:hidden">
                          {who}
                        </span>
                      </td>
                      <td className="hidden min-w-0 py-1.5 pr-2 sm:table-cell">
                        <span
                          className="block truncate text-xs text-muted-foreground"
                          title={
                            call.machine_display_name
                              ? `${who} (${call.machine_display_name})`
                              : who
                          }
                        >
                          {who}
                        </span>
                      </td>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-xs">
                        <CallResult call={call} />
                      </td>
                      <td className="whitespace-nowrap py-1.5 text-right text-xs text-muted-foreground tabular-nums">
                        {formatCallTime(call.ts)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
