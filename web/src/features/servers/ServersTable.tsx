import { useMemo, useState } from "react";
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import {
  Activity,
  ArrowUpDown,
  Pencil,
  RotateCw,
  Terminal,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatDurationMs } from "@/lib/format";
import {
  formatSessionModeLabel,
  formatTransportLabel,
  getHealthVisualMeta,
  type UpstreamServerDTO,
} from "./utils";

interface ServersTableProps {
  servers: UpstreamServerDTO[];
  togglingIds: Record<string, boolean>;
  restartingIds: Record<string, boolean>;
  deletingIds: Record<string, boolean>;
  onToggleEnabled: (server: UpstreamServerDTO) => void;
  onRestart: (server: UpstreamServerDTO) => void;
  onOpenStderr: (server: UpstreamServerDTO) => void;
  onOpenTest: (server: UpstreamServerDTO) => void;
  onEdit: (server: UpstreamServerDTO) => void;
  onDelete: (server: UpstreamServerDTO) => void;
}

const columnHelper = createColumnHelper<UpstreamServerDTO>();

export function ServersTable({
  servers,
  togglingIds,
  restartingIds,
  deletingIds,
  onToggleEnabled,
  onRestart,
  onOpenStderr,
  onOpenTest,
  onEdit,
  onDelete,
}: ServersTableProps) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const columns = useMemo(
    () => [
      columnHelper.accessor("display_name", {
        header: "Server and namespace",
        cell: (info) => {
          const srv = info.row.original;
          const nsPrefix = srv.namespace_prefix || `${srv.slug}__`;
          return (
            <div className="min-w-[180px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  {srv.display_name}
                </span>
                {srv.transport === "sse" && (
                  <Badge
                    variant="degraded"
                    className="shrink-0"
                  >
                    Legacy SSE
                  </Badge>
                )}
              </div>
              <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
                <span
                  className={cn(
                    "whitespace-nowrap",
                    nsPrefix === `${srv.slug}__` && "hidden sm:inline"
                  )}
                >
                  {srv.slug}
                </span>
                <span
                  title={`Tool name prefix: ${nsPrefix}`}
                  className="inline-flex max-w-full shrink-0 items-center gap-1 text-xs text-foreground/80"
                >
                  {nsPrefix === `${srv.slug}__` && (
                    <span className="text-muted-foreground sm:hidden">prefix:</span>
                  )}
                  <span className="truncate whitespace-nowrap">{nsPrefix}</span>
                </span>
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor((row) => row.runtime?.health_state ?? "unknown", {
        id: "health",
        header: "Health",
        cell: (info) => {
          const srv = info.row.original;
          const state = srv.runtime?.health_state ?? "unknown";
          const meta = getHealthVisualMeta(state);
          return (
            <div className="min-w-[110px]">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-2.5 w-2.5 shrink-0 rounded-full",
                    meta.dotClass,
                    meta.pulse && "animate-pulse"
                  )}
                />
                <span className={cn("whitespace-nowrap text-xs font-medium", meta.textClass)}>
                  {meta.label}
                </span>
              </div>
              {srv.runtime?.breaker_state &&
                srv.runtime.breaker_state !== "closed" && (
                  <span className="mt-0.5 inline-block whitespace-nowrap font-mono text-xs text-status-failed">
                    breaker: {srv.runtime.breaker_state}
                  </span>
                )}
            </div>
          );
        },
      }),
      columnHelper.accessor("transport", {
        header: "Transport / session",
        cell: (info) => {
          const srv = info.row.original;
          return (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge
                variant="secondary"
                className="shrink-0 whitespace-nowrap text-xs"
              >
                {formatTransportLabel(srv.transport)}
              </Badge>
              <Badge
                variant="outline"
                className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
              >
                {formatSessionModeLabel(srv.session_mode)}
              </Badge>
            </div>
          );
        },
      }),
      columnHelper.accessor((row) => row.runtime?.tool_count ?? 0, {
        id: "tools",
        header: "Tools",
        cell: (info) => {
          const srv = info.row.original;
          const count = srv.runtime?.tool_count;
          return (
            <span className="font-mono text-xs">
              {typeof count === "number" ? count : "—"}
            </span>
          );
        },
      }),
      columnHelper.accessor((row) => row.runtime?.active_sessions ?? -1, {
        id: "sessions",
        header: "Sessions",
        cell: (info) => {
          const count = info.row.original.runtime?.active_sessions;
          return (
            <span className="font-mono text-xs text-muted-foreground">
              {typeof count === "number" ? count : "—"}
            </span>
          );
        },
      }),
      columnHelper.accessor((row) => row.runtime?.p95_latency_ms ?? -1, {
        id: "latency",
        header: "p95 latency",
        cell: (info) => (
          <span className="font-mono text-xs text-muted-foreground">
            {formatDurationMs(info.row.original.runtime?.p95_latency_ms)}
          </span>
        ),
      }),
      columnHelper.accessor("enabled", {
        header: "Enabled",
        cell: (info) => {
          const srv = info.row.original;
          const busy = Boolean(togglingIds[srv.id]);
          return (
            <button
              type="button"
              role="switch"
              aria-checked={srv.enabled}
              aria-label={`Enable ${srv.display_name}`}
              disabled={busy}
              onClick={() => onToggleEnabled(srv)}
              className={cn(
                "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                srv.enabled ? "bg-status-healthy" : "bg-input"
              )}
            >
              <span
                className={cn(
                  "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
                  srv.enabled ? "translate-x-4" : "translate-x-0"
                )}
              />
            </button>
          );
        },
      }),
      columnHelper.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: (info) => {
          const srv = info.row.original;
          const restarting = Boolean(restartingIds[srv.id]);
          const deleting = Boolean(deletingIds[srv.id]);
          const isConfirming = confirmDeleteId === srv.id;

          return (
            <div className="flex items-center justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onOpenTest(srv)}
                aria-label={`Test ${srv.display_name}`}
                title="Run test"
                className="h-7 gap-1 px-2 text-xs"
              >
                <Activity className="h-3.5 w-3.5" />
                <span className="hidden 2xl:inline">Test</span>
              </Button>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onOpenStderr(srv)}
                aria-label={`View log for ${srv.display_name}`}
                title="View log"
                className="h-7 gap-1 px-2 text-xs"
              >
                <Terminal className="h-3.5 w-3.5" />
                <span className="hidden 2xl:inline">Log</span>
              </Button>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={restarting || !srv.enabled}
                onClick={() => onRestart(srv)}
                aria-label={`Restart ${srv.display_name}`}
                title="Restart server"
                className="h-7 gap-1 px-2 text-xs"
              >
                <RotateCw
                  className={cn("h-3.5 w-3.5", restarting && "animate-spin")}
                />
                <span className="hidden 2xl:inline">Restart</span>
              </Button>

              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => onEdit(srv)}
                aria-label={`Edit ${srv.display_name}`}
                title="Edit server"
                className="h-7 w-7"
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>

              {isConfirming ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={deleting}
                  onClick={() => {
                    setConfirmDeleteId(null);
                    onDelete(srv);
                  }}
                  aria-label={`Confirm delete ${srv.display_name}`}
                  className="h-7 px-2 text-xs"
                >
                  Confirm
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={deleting}
                  onClick={() => setConfirmDeleteId(srv.id)}
                  aria-label={`Delete ${srv.display_name}`}
                  title="Delete server"
                  className="h-7 w-7 text-muted-foreground hover:text-status-failed"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          );
        },
      }),
    ],
    [
      confirmDeleteId,
      deletingIds,
      onDelete,
      onEdit,
      onOpenStderr,
      onOpenTest,
      onRestart,
      onToggleEnabled,
      restartingIds,
      togglingIds,
    ]
  );

  const table = useReactTable({
    data: servers,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="space-y-1.5">
      <p className="text-xs text-muted-foreground sm:hidden">
        Scroll table horizontally for transport, toggle, and actions →
      </p>
      <div className="relative overflow-x-auto rounded-lg border border-border bg-card">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr
              key={headerGroup.id}
              className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground"
            >
              {headerGroup.headers.map((header) => {
                const canSort = header.column.getCanSort();
                return (
                  <th key={header.id} className="px-4 py-3">
                    {header.isPlaceholder ? null : canSort ? (
                      <button
                        type="button"
                        onClick={header.column.getToggleSortingHandler()}
                        className="inline-flex min-h-10 items-center gap-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
                      >
                        {flexRender(
                          header.column.columnDef.header,
                          header.getContext()
                        )}
                        <ArrowUpDown className="h-3 w-3 opacity-60" />
                      </button>
                    ) : (
                      flexRender(
                        header.column.columnDef.header,
                        header.getContext()
                      )
                    )}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody className="divide-y divide-border">
          {table.getRowModel().rows.map((row) => (
            <tr
              key={row.id}
              className="transition-colors hover:bg-muted/30"
            >
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id} className="px-4 py-3 align-middle">
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </div>
  );
}
