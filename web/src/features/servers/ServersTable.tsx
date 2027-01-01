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
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Pencil,
  RotateCw,
  Terminal,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Menu, type MenuAction } from "@/components/ui/menu";
import { getServerStatusVisual } from "@/lib/serverStatus";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { cn } from "@/lib/utils";
import { formatDurationMs } from "@/lib/format";
import {
  formatTransportLabel,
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

const HEALTH_SORT_ORDER: Record<string, number> = {
  failed: 0,
  degraded: 1,
  restarting: 2,
  starting: 3,
  unknown: 4,
  disabled: 5,
  healthy: 6,
};

function healthSortRank(server: UpstreamServerDTO): number {
  if (!server.enabled) return HEALTH_SORT_ORDER.disabled;
  const state = server.runtime?.health_state ?? "unknown";
  return HEALTH_SORT_ORDER[state] ?? HEALTH_SORT_ORDER.unknown;
}

function formatRunsAs(server: UpstreamServerDTO): string {
  if (server.transport === "stdio") {
    return `Local command, ${
      server.session_mode === "per_session" ? "per session" : "shared"
    }`;
  }
  const base = `Remote, ${formatTransportLabel(server.transport)}`;
  return server.session_mode === "per_session"
    ? `${base}, per session`
    : base;
}

function formatToolCount(count: number | undefined): string {
  if (typeof count !== "number") return "—";
  return `${count} ${count === 1 ? "tool" : "tools"}`;
}

function ServerName({ server }: { server: UpstreamServerDTO }) {
  const nsPrefix = server.namespace_prefix || `${server.slug}__`;
  const showPrefix = nsPrefix !== `${server.slug}__`;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">
          {server.display_name}
        </span>
        {server.transport === "sse" && (
          <Badge variant="degraded" className="shrink-0">
            Legacy SSE
          </Badge>
        )}
      </div>
      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
        <span className="whitespace-nowrap">{server.slug}</span>
        {showPrefix && (
          <span
            title={`Tool name prefix: ${nsPrefix}`}
            className="inline-flex max-w-full shrink-0 items-center gap-1"
          >
            <span className="sr-only">Tool prefix</span>
            <span className="truncate whitespace-nowrap">{nsPrefix}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function ServerStatus({ server }: { server: UpstreamServerDTO }) {
  const state = server.runtime?.health_state ?? "unknown";
  const meta = getServerStatusVisual(state, server.enabled);
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "h-2.5 w-2.5 shrink-0 rounded-full",
            meta.dotClass,
            meta.pulse && "animate-pulse"
          )}
        />
        <span
          className={cn(
            "whitespace-nowrap text-sm font-medium",
            meta.textClass
          )}
        >
          {meta.label}
        </span>
      </div>
      {server.runtime?.breaker_state &&
        server.runtime.breaker_state !== "closed" && (
          <span className="mt-0.5 inline-block whitespace-nowrap font-mono text-xs text-status-failed">
            breaker: {server.runtime.breaker_state}
          </span>
        )}
    </div>
  );
}

function EnabledSwitch({
  server,
  busy,
  onToggleEnabled,
}: {
  server: UpstreamServerDTO;
  busy: boolean;
  onToggleEnabled: (server: UpstreamServerDTO) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={server.enabled}
      aria-label={`Enable ${server.display_name}`}
      disabled={busy}
      onClick={() => onToggleEnabled(server)}
      className="inline-flex min-h-10 min-w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 sm:min-w-0"
    >
      <span
        className={cn(
          "relative inline-flex h-5 w-9 items-center rounded-full border-2 border-transparent transition-colors",
          server.enabled ? "bg-status-healthy" : "bg-input"
        )}
      >
        <span
          className={cn(
            "pointer-events-none block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
            server.enabled ? "translate-x-4" : "translate-x-0"
          )}
        />
      </span>
    </button>
  );
}

interface ServerRowActionsProps {
  server: UpstreamServerDTO;
  restarting: boolean;
  deleting: boolean;
  variant: "table" | "list";
  /** Too narrow for the word buttons: put them in the menu instead. */
  compact?: boolean;
  onOpenTest: (server: UpstreamServerDTO) => void;
  onOpenStderr: (server: UpstreamServerDTO) => void;
  onRestart: (server: UpstreamServerDTO) => void;
  onEdit: (server: UpstreamServerDTO) => void;
  onRequestDelete: (server: UpstreamServerDTO) => void;
}

function ServerRowActions({
  server,
  restarting,
  deleting,
  variant,
  compact = false,
  onOpenTest,
  onOpenStderr,
  onRestart,
  onEdit,
  onRequestDelete,
}: ServerRowActionsProps) {
  const actions: MenuAction[] = [
    ...(compact
      ? [
          { label: "Test", icon: Activity, onSelect: () => onOpenTest(server) },
          {
            label: "View log",
            icon: Terminal,
            onSelect: () => onOpenStderr(server),
          },
        ]
      : []),
    {
      label: "Restart",
      icon: RotateCw,
      disabled: restarting || !server.enabled,
      onSelect: () => onRestart(server),
    },
    {
      label: "Edit",
      icon: Pencil,
      onSelect: () => onEdit(server),
    },
    {
      label: "Delete",
      icon: Trash2,
      destructive: true,
      disabled: deleting,
      onSelect: () => onRequestDelete(server),
    },
  ];

  const testButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => onOpenTest(server)}
      aria-label={`Test ${server.display_name}`}
      className="h-10 gap-1.5 px-2 text-sm sm:h-8"
    >
      <Activity className="h-4 w-4" aria-hidden="true" />
      <span>Test</span>
    </Button>
  );

  const logButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => onOpenStderr(server)}
      aria-label={`View log for ${server.display_name}`}
      className="h-10 gap-1.5 px-2 text-sm sm:h-8"
    >
      <Terminal className="h-4 w-4" aria-hidden="true" />
      <span>View log</span>
    </Button>
  );

  const menu = (
    <Menu
      label={`More actions for ${server.display_name}`}
      items={actions}
    />
  );

  if (variant === "list") {
    return (
      <div className="-mx-2 flex items-center gap-2">
        {testButton}
        {logButton}
        <span className="ml-auto">{menu}</span>
      </div>
    );
  }

  if (compact) {
    return <div className="flex justify-end">{menu}</div>;
  }

  return (
    <div className="flex items-center justify-end gap-1">
      <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {testButton}
        {logButton}
      </div>
      {menu}
    </div>
  );
}

function columnVisibilityClass(columnId: string): string {
  if (columnId === "sessions" || columnId === "latency") {
    return "hidden lg:table-cell";
  }
  if (columnId === "runs") {
    return "hidden xl:table-cell";
  }
  return "";
}

function isRightAligned(columnId: string): boolean {
  return (
    columnId === "tools" || columnId === "sessions" || columnId === "latency"
  );
}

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
  const [pendingDelete, setPendingDelete] =
    useState<UpstreamServerDTO | null>(null);
  const isDesktop = useMediaQuery("(min-width: 768px)", true);
  const isWide = useMediaQuery("(min-width: 1280px)", true);

  const columns = useMemo(
    () => [
      columnHelper.accessor("display_name", {
        header: "Name",
        cell: (info) => <ServerName server={info.row.original} />,
      }),
      columnHelper.accessor((row) => healthSortRank(row), {
        id: "health",
        header: "Status",
        sortDescFirst: false,
        cell: (info) => <ServerStatus server={info.row.original} />,
      }),
      columnHelper.accessor((row) => row.runtime?.tool_count ?? 0, {
        id: "tools",
        header: "Tools",
        cell: (info) => {
          const count = info.row.original.runtime?.tool_count;
          return (
            <span className="tabular-nums text-sm">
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
            <span className="tabular-nums text-sm text-muted-foreground">
              {typeof count === "number" ? count : "—"}
            </span>
          );
        },
      }),
      columnHelper.accessor((row) => row.runtime?.p95_latency_ms ?? -1, {
        id: "latency",
        header: "95% of calls under",
        cell: (info) => (
          <span className="whitespace-nowrap tabular-nums text-sm text-muted-foreground">
            {formatDurationMs(info.row.original.runtime?.p95_latency_ms)}
          </span>
        ),
      }),
      columnHelper.accessor("transport", {
        id: "runs",
        header: "Runs as",
        cell: (info) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatRunsAs(info.row.original)}
          </span>
        ),
      }),
      columnHelper.accessor("enabled", {
        header: "On",
        cell: (info) => {
          const srv = info.row.original;
          return (
            <EnabledSwitch
              server={srv}
              busy={Boolean(togglingIds[srv.id])}
              onToggleEnabled={onToggleEnabled}
            />
          );
        },
      }),
      columnHelper.display({
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: (info) => {
          const srv = info.row.original;
          return (
            <ServerRowActions
              server={srv}
              restarting={Boolean(restartingIds[srv.id])}
              deleting={Boolean(deletingIds[srv.id])}
              variant="table"
              compact={!isWide}
              onOpenTest={onOpenTest}
              onOpenStderr={onOpenStderr}
              onRestart={onRestart}
              onEdit={onEdit}
              onRequestDelete={setPendingDelete}
            />
          );
        },
      }),
    ],
    [
      deletingIds,
      isWide,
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

  const deleteDialog = (
    <ConfirmDialog
      open={Boolean(pendingDelete)}
      title={`Delete ${pendingDelete?.display_name ?? ""}?`}
      confirmLabel="Delete server"
      busy={pendingDelete ? Boolean(deletingIds[pendingDelete.id]) : false}
      onCancel={() => setPendingDelete(null)}
      onConfirm={() => {
        if (!pendingDelete) return;
        const target = pendingDelete;
        setPendingDelete(null);
        onDelete(target);
      }}
    >
      This removes the server, its tools, prompts, resources and access rules.
      Connected sessions stop. Secret values it references stay in the vault.
    </ConfirmDialog>
  );

  if (!isDesktop) {
    return (
      <>
        <ul
          aria-label="Servers"
          className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
        >
          {servers.map((srv) => (
            <li key={srv.id} className="space-y-3 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <ServerName server={srv} />
                </div>
                <EnabledSwitch
                  server={srv}
                  busy={Boolean(togglingIds[srv.id])}
                  onToggleEnabled={onToggleEnabled}
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <ServerStatus server={srv} />
                <span className="tabular-nums text-sm text-muted-foreground">
                  {formatToolCount(srv.runtime?.tool_count)}
                </span>
              </div>
              <ServerRowActions
                server={srv}
                restarting={Boolean(restartingIds[srv.id])}
                deleting={Boolean(deletingIds[srv.id])}
                variant="list"
                onOpenTest={onOpenTest}
                onOpenStderr={onOpenStderr}
                onRestart={onRestart}
                onEdit={onEdit}
                onRequestDelete={setPendingDelete}
              />
            </li>
          ))}
        </ul>
        {deleteDialog}
      </>
    );
  }

  return (
    <>
      <div className="overflow-x-auto rounded-lg border border-border bg-card">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr
                key={headerGroup.id}
                className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground"
              >
                {headerGroup.headers.map((header) => {
                  const canSort = header.column.getCanSort();
                  const sorted = header.column.getIsSorted();
                  const rightAligned = isRightAligned(header.column.id);
                  return (
                    <th
                      key={header.id}
                      aria-sort={
                        canSort
                          ? sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : "none"
                          : undefined
                      }
                      className={cn(
                        "px-4 py-3",
                        columnVisibilityClass(header.column.id),
                        rightAligned && "text-right"
                      )}
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className={cn(
                            "inline-flex min-h-10 items-center gap-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                            rightAligned && "w-full justify-end"
                          )}
                        >
                          {flexRender(
                            header.column.columnDef.header,
                            header.getContext()
                          )}
                          {sorted === "asc" ? (
                            <ArrowUp className="h-3 w-3" aria-hidden="true" />
                          ) : sorted === "desc" ? (
                            <ArrowDown className="h-3 w-3" aria-hidden="true" />
                          ) : (
                            <ArrowUpDown
                              className="h-3 w-3 opacity-60"
                              aria-hidden="true"
                            />
                          )}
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
                className="group transition-colors hover:bg-muted/30"
              >
                {row.getVisibleCells().map((cell) => (
                  <td
                    key={cell.id}
                    className={cn(
                      "px-4 py-3 align-middle",
                      columnVisibilityClass(cell.column.id),
                      isRightAligned(cell.column.id) && "text-right"
                    )}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {deleteDialog}
    </>
  );
}
