import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
} from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { useSseEvent } from "@/lib/sse";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { AuditDetailDrawer } from "./AuditDetailDrawer";
import { LiveTerminalPanel } from "./LiveTerminalPanel";
import {
  downloadFileFromApi,
  formatTimestamp,
  statusBadgeVariant,
  type AuditLogDTO,
  type AuditLogListResponse,
  type AuditStatus,
  type UpstreamServerListResponse,
} from "./utils";

const PAGE_SIZE = 25;

interface AuditFilters {
  q: string;
  server_slug: string;
  status: "" | AuditStatus;
  mcp_method: string;
  since: string;
  until: string;
}

const INITIAL_FILTERS: AuditFilters = {
  q: "",
  server_slug: "",
  status: "",
  mcp_method: "",
  since: "",
  until: "",
};

function toIsoStartOrNull(dateStr: string): string | undefined {
  if (!dateStr) return undefined;
  return dateStr.includes("T") ? dateStr : `${dateStr}T00:00:00Z`;
}

function toIsoEndOrNull(dateStr: string): string | undefined {
  if (!dateStr) return undefined;
  return dateStr.includes("T") ? dateStr : `${dateStr}T23:59:59Z`;
}

export default function LogsPage() {
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState<AuditFilters>(INITIAL_FILTERS);
  const [offset, setOffset] = useState(0);
  const [selectedEntry, setSelectedEntry] = useState<AuditLogDTO | null>(null);
  const [exportingFormat, setExportingFormat] = useState<"jsonl" | "csv" | null>(
    null
  );

  const serversQuery = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.get<UpstreamServerListResponse>("/api/v1/servers"),
    staleTime: 30_000,
  });

  const queryParams = useMemo(() => {
    return {
      q: filters.q.trim() || undefined,
      server_slug: filters.server_slug || undefined,
      status: filters.status || undefined,
      mcp_method: filters.mcp_method.trim() || undefined,
      since: toIsoStartOrNull(filters.since),
      until: toIsoEndOrNull(filters.until),
      limit: PAGE_SIZE,
      offset,
      sort_dir: "desc" as const,
    };
  }, [filters, offset]);

  const auditQuery = useQuery({
    queryKey: ["audit-logs", queryParams],
    queryFn: () =>
      api.get<AuditLogListResponse>("/api/v1/audit", {
        query: queryParams,
      }),
  });

  useSseEvent("audit.entry", () => {
    void queryClient.invalidateQueries({ queryKey: ["audit-logs"] });
  });

  const updateFilter = <K extends keyof AuditFilters>(
    key: K,
    value: AuditFilters[K]
  ) => {
    setOffset(0);
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const resetFilters = () => {
    setOffset(0);
    setFilters(INITIAL_FILTERS);
  };

  const hasActiveFilters = Object.values(filters).some((v) => v !== "");

  const handleExport = async (format: "jsonl" | "csv") => {
    setExportingFormat(format);
    try {
      const params = new URLSearchParams();
      params.set("format", format);
      params.set("sort_dir", "desc");
      if (queryParams.q) params.set("q", queryParams.q);
      if (queryParams.server_slug) {
        params.set("server_slug", queryParams.server_slug);
      }
      if (queryParams.status) params.set("status", queryParams.status);
      if (queryParams.mcp_method) {
        params.set("mcp_method", queryParams.mcp_method);
      }
      if (queryParams.since) params.set("since", queryParams.since);
      if (queryParams.until) params.set("until", queryParams.until);

      await downloadFileFromApi(
        `/api/v1/audit/export?${params.toString()}`,
        `audit-logs.${format}`
      );
      pushToast(`Exported audit logs (${format.toUpperCase()})`);
    } catch (err) {
      const message =
        err instanceof ApiClientError
          ? err.message
          : "Failed to export audit logs";
      pushToast(message, "destructive");
    } finally {
      setExportingFormat(null);
    }
  };

  const servers = serversQuery.data?.items ?? [];
  const auditItems = auditQuery.data?.items ?? [];
  const total = auditQuery.data?.total ?? 0;
  const hasMore = auditQuery.data?.has_more ?? false;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = offset + auditItems.length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Live Logs &amp; Audit Trail
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Inspect redacted MCP call history, export compliance logs, and tail
            live upstream stderr &amp; lifecycle events.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleExport("jsonl")}
            disabled={exportingFormat !== null}
          >
            <Download className="h-3.5 w-3.5" />
            {exportingFormat === "jsonl" ? "Exporting…" : "Export JSONL"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleExport("csv")}
            disabled={exportingFormat !== null}
          >
            <Download className="h-3.5 w-3.5" />
            {exportingFormat === "csv" ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">Audit Log</CardTitle>
            <div className="flex items-center gap-2">
              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={resetFilters}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reset filters
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void auditQuery.refetch()}
                disabled={auditQuery.isFetching}
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${auditQuery.isFetching ? "animate-spin" : ""}`}
                />
                Refresh
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-12">
            <div className="relative sm:col-span-2 xl:col-span-6">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="search"
                value={filters.q}
                onChange={(e) => updateFilter("q", e.target.value)}
                placeholder="Search tool, method, actor, error…"
                aria-label="Search audit logs"
                className="h-9 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <select
              value={filters.server_slug}
              onChange={(e) => updateFilter("server_slug", e.target.value)}
              aria-label="Filter by server"
              className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:col-span-3"
            >
              <option value="">All servers</option>
              {servers.map((srv) => (
                <option key={srv.id} value={srv.slug}>
                  {srv.display_name} ({srv.slug})
                </option>
              ))}
            </select>

            <select
              value={filters.status}
              onChange={(e) =>
                updateFilter("status", e.target.value as "" | AuditStatus)
              }
              aria-label="Filter by status"
              className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:col-span-3"
            >
              <option value="">All statuses</option>
              <option value="ok">ok</option>
              <option value="denied">denied</option>
              <option value="error">error</option>
              <option value="timeout">timeout</option>
            </select>

            <input
              type="text"
              value={filters.mcp_method}
              onChange={(e) => updateFilter("mcp_method", e.target.value)}
              placeholder="Method (e.g. tools/call)"
              aria-label="Filter by MCP method"
              className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:col-span-2 xl:col-span-6"
            />

            <div className="grid grid-cols-1 gap-2.5 sm:col-span-2 sm:grid-cols-2 xl:col-span-6">
              <input
                type="date"
                value={filters.since}
                onChange={(e) => updateFilter("since", e.target.value)}
                aria-label="Filter since date"
                title="Since date"
                className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <input
                type="date"
                value={filters.until}
                onChange={(e) => updateFilter("until", e.target.value)}
                aria-label="Filter until date"
                title="Until date"
                className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
          </div>

          {auditQuery.isLoading ? (
            <div className="space-y-2" aria-label="Loading audit logs">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : auditQuery.isError ? (
            <div className="flex items-center justify-between rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>
                  {auditQuery.error instanceof ApiClientError
                    ? auditQuery.error.message
                    : "Failed to load audit logs."}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void auditQuery.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : auditItems.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
              {hasActiveFilters
                ? "No audit entries match the current filters."
                : "No audit entries recorded yet."}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                    <th className="px-3 py-2.5 font-medium">Timestamp</th>
                    <th className="px-3 py-2.5 font-medium">Status</th>
                    <th className="px-3 py-2.5 font-medium">Server</th>
                    <th className="px-3 py-2.5 font-medium">Method / Tool</th>
                    <th className="px-3 py-2.5 font-medium">Actor</th>
                    <th className="px-3 py-2.5 text-right font-medium">
                      Duration
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {auditItems.map((row) => (
                    <tr
                      key={row.id}
                      tabIndex={0}
                      onClick={() => setSelectedEntry(row)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedEntry(row);
                        }
                      }}
                      className="cursor-pointer transition-colors hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <td
                        className="whitespace-nowrap px-3 py-2.5 font-mono text-muted-foreground"
                        title={row.ts}
                      >
                        {formatTimestamp(row.ts)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <Badge variant={statusBadgeVariant(row.status)}>
                          {row.status}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono">
                        {row.server_slug ?? "—"}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="font-mono font-medium text-foreground">
                          {row.tool_name ?? row.mcp_method}
                        </div>
                        {row.tool_name && (
                          <div className="font-mono text-[11px] text-muted-foreground">
                            {row.mcp_method}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="text-foreground">
                          {row.agent_display_name ??
                            row.machine_display_name ??
                            row.actor_type}
                        </div>
                        {row.token_prefix && (
                          <div className="font-mono text-[11px] text-muted-foreground">
                            {row.token_prefix}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-muted-foreground">
                        {row.duration_ms.toFixed(1)} ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-mono">
              Showing {rangeStart}–{rangeEnd} of {total}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={offset === 0 || auditQuery.isFetching}
                onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Previous
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!hasMore || auditQuery.isFetching}
                onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <LiveTerminalPanel servers={servers} />

      <AuditDetailDrawer
        entry={selectedEntry}
        onClose={() => setSelectedEntry(null)}
      />
    </div>
  );
}
