import { useCallback, useMemo, useState } from "react";
import {
  useInRouterContext,
  useSearchParams,
} from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  RotateCcw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";
import { useSseEvent } from "@/lib/sse";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/field";
import { Menu, type MenuAction } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs } from "@/components/ui/tabs";
import { pushToast } from "@/components/ui/toast";
import { AuditDetailDrawer } from "./AuditDetailDrawer";
import { LiveTerminalPanel } from "./LiveTerminalPanel";
import {
  downloadFileFromApi,
  formatTimestamp,
  type AuditLogDTO,
  type AuditLogListResponse,
  type AuditStatus,
  type UpstreamServerListResponse,
} from "./utils";

const PAGE_SIZE = 25;

type LogsView = "calls" | "live";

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

function parseLogsView(raw: string | null): LogsView {
  return raw === "live" ? "live" : "calls";
}

function actorLabel(row: AuditLogDTO): string {
  return row.agent_display_name ?? row.machine_display_name ?? row.actor_type;
}

function toolLabel(row: AuditLogDTO): string {
  return row.tool_name ?? row.mcp_method;
}

function resultLabel(row: AuditLogDTO): string {
  switch (row.status) {
    case "ok":
      return formatDurationMs(row.duration_ms, { status: row.status });
    case "denied":
      return "Denied";
    case "error":
      return "Error";
    case "timeout":
      return "Timed out";
  }
}

function auditRowLabel(row: AuditLogDTO): string {
  return `${formatTimestamp(row.ts)}, ${toolLabel(row)}, ${
    row.server_slug ?? "no server"
  }, ${actorLabel(row)}, ${resultLabel(row)}`;
}

function CallResult({ row }: { row: AuditLogDTO }) {
  if (row.status === "ok") {
    return (
      <span className="tabular-nums text-muted-foreground">
        {formatDurationMs(row.duration_ms, { status: row.status })}
      </span>
    );
  }

  const dotClass =
    row.status === "denied" ? "bg-status-degraded" : "bg-status-failed";

  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden="true"
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotClass)}
      />
      <span>{resultLabel(row)}</span>
    </span>
  );
}

function CallsPanel({
  view,
  servers,
}: {
  view: LogsView;
  servers: UpstreamServerListResponse["items"];
}) {
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState<AuditFilters>(INITIAL_FILTERS);
  const [offset, setOffset] = useState(0);
  const [selectedEntry, setSelectedEntry] = useState<AuditLogDTO | null>(null);
  const [exportingFormat, setExportingFormat] = useState<"jsonl" | "csv" | null>(
    null
  );
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  // Beside the sidebar, five columns only fit from 1024px without breaking words.
  const isDesktop = useMediaQuery("(min-width: 1024px)", true);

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
  const hasActiveMoreFilters = filters.mcp_method.trim() !== "";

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

  const auditItems = auditQuery.data?.items ?? [];
  const total = auditQuery.data?.total ?? 0;
  const hasMore = auditQuery.data?.has_more ?? false;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = offset + auditItems.length;

  const exportItems: MenuAction[] = [
    {
      id: "jsonl",
      label: "JSONL",
      icon: Download,
      disabled: exportingFormat !== null,
      onSelect: () => void handleExport("jsonl"),
    },
    {
      id: "csv",
      label: "CSV",
      icon: Download,
      disabled: exportingFormat !== null,
      onSelect: () => void handleExport("csv"),
    },
  ];

  return (
    <div
      id="calls-panel"
      role="tabpanel"
      aria-label="Calls"
      hidden={view !== "calls"}
      className="space-y-4"
    >
      <div className="space-y-2">
        <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
          <div className="relative min-w-0 flex-1 md:min-w-[10rem]">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              type="search"
              value={filters.q}
              onChange={(e) => updateFilter("q", e.target.value)}
              placeholder="Search tool, method, actor, error…"
              aria-label="Search audit logs"
              className="min-w-0 pl-8"
            />
          </div>

          <Select
            value={filters.server_slug}
            onChange={(e) => updateFilter("server_slug", e.target.value)}
            aria-label="Filter by server"
            className="min-w-0 md:w-36"
          >
            <option value="">All servers</option>
            {servers.map((srv) => (
              <option key={srv.id} value={srv.slug}>
                {srv.display_name} ({srv.slug})
              </option>
            ))}
          </Select>

          <Select
            value={filters.status}
            onChange={(e) =>
              updateFilter("status", e.target.value as "" | AuditStatus)
            }
            aria-label="Filter by status"
            className="min-w-0 md:w-28"
          >
            <option value="">All statuses</option>
            <option value="ok">ok</option>
            <option value="denied">denied</option>
            <option value="error">error</option>
            <option value="timeout">timeout</option>
          </Select>

          <div
            role="group"
            aria-label="Date range"
            className="grid min-w-0 grid-cols-2 gap-2 md:w-[15.5rem]"
          >
            <Input
              type="date"
              value={filters.since}
              onChange={(e) => updateFilter("since", e.target.value)}
              aria-label="Filter since date"
              title="Since date"
              className="min-w-0"
            />
            <Input
              type="date"
              value={filters.until}
              onChange={(e) => updateFilter("until", e.target.value)}
              aria-label="Filter until date"
              title="Until date"
              className="min-w-0"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 md:ml-auto">
            <Button
              type="button"
              variant={hasActiveMoreFilters ? "secondary" : "outline"}
              aria-expanded={moreFiltersOpen}
              aria-controls="audit-more-filters"
              onClick={() => setMoreFiltersOpen((open) => !open)}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              More filters
              {hasActiveMoreFilters && (
                <span className="tabular-nums">(1)</span>
              )}
            </Button>

            {hasActiveFilters && (
              <Button
                type="button"
                variant="ghost"
                onClick={resetFilters}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset filters
              </Button>
            )}

            <Menu
              label="Export"
              triggerLabel={exportingFormat ? "Exporting…" : "Export"}
              triggerIcon={Download}
              triggerVariant="outline"
              items={exportItems}
            />
          </div>
        </div>

        {moreFiltersOpen && (
          <div
            id="audit-more-filters"
            className="flex flex-col gap-2 border-t border-border pt-2 sm:flex-row sm:items-center"
          >
            <Label htmlFor="audit-method-filter" className="shrink-0">
              MCP method
            </Label>
            <Input
              id="audit-method-filter"
              type="text"
              value={filters.mcp_method}
              onChange={(e) => updateFilter("mcp_method", e.target.value)}
              placeholder="Method (e.g. tools/call)"
              aria-label="Filter by MCP method"
              mono
              className="min-w-0 sm:max-w-xs"
            />
          </div>
        )}
      </div>

      {auditQuery.isLoading ? (
        <div className="space-y-2" aria-label="Loading audit logs">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : auditQuery.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-status-failed"
        >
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
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          {hasActiveFilters
            ? "No audit entries match the current filters."
            : "No audit entries recorded yet."}
        </div>
      ) : !isDesktop ? (
        <ul
          aria-label="Calls"
          className="divide-y divide-border border-y border-border"
        >
          {auditItems.map((row) => {
            const label = auditRowLabel(row);
            return (
              <li key={row.id}>
                <button
                  type="button"
                  aria-label={label}
                  onClick={() => setSelectedEntry(row)}
                  className="flex w-full flex-col gap-1 px-1 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-sm font-medium text-foreground">
                      {toolLabel(row)}
                    </span>
                    <span className="shrink-0 text-sm">
                      <CallResult row={row} />
                    </span>
                  </span>
                  {row.tool_name && row.mcp_method !== "tools/call" && (
                    <span className="break-all font-mono text-xs text-muted-foreground">
                      {row.mcp_method}
                    </span>
                  )}
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    <time dateTime={row.ts} className="tabular-nums">
                      {formatTimestamp(row.ts)}
                    </time>
                    <span>{row.server_slug ?? "—"}</span>
                    <span>{actorLabel(row)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="w-full overflow-x-auto">
          <table className="w-full table-fixed border-collapse text-left text-sm">
            <thead>
              <tr className="border-y border-border text-xs font-medium text-muted-foreground">
                <th scope="col" className="w-[23%] px-2 py-2 font-medium md:px-3">
                  Time
                </th>
                <th scope="col" className="w-[26%] px-2 py-2 font-medium md:px-3">
                  Tool
                </th>
                <th scope="col" className="w-[16%] px-2 py-2 font-medium md:px-3">
                  Server
                </th>
                <th scope="col" className="w-[15%] px-2 py-2 font-medium md:px-3">
                  Agent
                </th>
                <th
                  scope="col"
                  className="w-[20%] px-2 py-2 text-right font-medium md:px-3"
                >
                  Result
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {auditItems.map((row) => (
                <tr
                  key={row.id}
                  tabIndex={0}
                  aria-label={auditRowLabel(row)}
                  onClick={() => setSelectedEntry(row)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedEntry(row);
                    }
                  }}
                  className="cursor-pointer transition-colors hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <td className="min-w-0 break-words px-2 py-2.5 align-top text-muted-foreground md:px-3">
                    <time
                      dateTime={row.ts}
                      title={row.ts}
                      className="tabular-nums"
                    >
                      {formatTimestamp(row.ts)}
                    </time>
                  </td>
                  <td className="min-w-0 px-2 py-2.5 align-top md:px-3">
                    <div className="break-all font-mono font-medium text-foreground">
                      {toolLabel(row)}
                    </div>
                    {row.tool_name && row.mcp_method !== "tools/call" && (
                      <div className="break-all font-mono text-xs text-muted-foreground">
                        {row.mcp_method}
                      </div>
                    )}
                  </td>
                  <td className="min-w-0 break-all px-2 py-2.5 align-top font-mono text-muted-foreground md:px-3">
                    {row.server_slug ?? "—"}
                  </td>
                  <td className="min-w-0 break-words px-2 py-2.5 align-top md:px-3">
                    <div className="text-foreground">{actorLabel(row)}</div>
                    {row.token_prefix && (
                      <div className="break-all font-mono text-xs text-muted-foreground">
                        {row.token_prefix}
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-2.5 text-right align-top md:px-3">
                    <CallResult row={row} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">
          Showing {rangeStart}–{rangeEnd} of {total}
        </span>
        <div className="flex flex-wrap items-center gap-2">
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

      <AuditDetailDrawer
        entry={selectedEntry}
        onClose={() => setSelectedEntry(null)}
      />
    </div>
  );
}

function LogsPageContent({
  view,
  setView,
}: {
  view: LogsView;
  setView: (view: LogsView) => void;
}) {
  const serversQuery = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.get<UpstreamServerListResponse>("/api/v1/servers"),
    staleTime: 30_000,
  });
  const servers = serversQuery.data?.items ?? [];

  return (
    <div className="space-y-5">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">Logs &amp; Audit</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Calls made through the gateway. Values of stored secrets are hidden.
        </p>
      </div>

      <Tabs
        label="Logs view"
        value={view}
        onValueChange={setView}
        items={[
          { value: "calls", label: "Calls", panelId: "calls-panel" },
          { value: "live", label: "Live output", panelId: "live-panel" },
        ]}
      />

      <CallsPanel view={view} servers={servers} />

      <div
        id="live-panel"
        role="tabpanel"
        aria-label="Live output"
        hidden={view !== "live"}
      >
        <LiveTerminalPanel servers={servers} visible={view === "live"} />
      </div>
    </div>
  );
}

function LogsPageWithRouter() {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = parseLogsView(searchParams.get("view"));

  const setView = useCallback(
    (nextView: LogsView) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextView === "live") {
            next.set("view", "live");
          } else {
            next.delete("view");
          }
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  return <LogsPageContent view={view} setView={setView} />;
}

function LogsPageWithoutRouter() {
  const [view, setView] = useState<LogsView>("calls");
  return <LogsPageContent view={view} setView={setView} />;
}

export default function LogsPage() {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return <LogsPageWithoutRouter />;
  }
  return <LogsPageWithRouter />;
}
