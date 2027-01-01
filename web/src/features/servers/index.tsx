import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  useInRouterContext,
  useSearchParams,
} from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Import,
  Plus,
  Search,
  Server,
  X,
} from "lucide-react";
import { api, type ApiSchemas } from "@/lib/api";
import { buildAddServerPrompt } from "@/lib/agentPrompts";
import { useDialogFocus } from "@/lib/useDialogFocus";
import { getServerStatusVisual } from "@/lib/serverStatus";
import { sseStore, useSseEvent } from "@/lib/sse";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button-variants";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { LiveTesterPanel } from "./LiveTesterPanel";
import { ServerFormDrawer } from "./ServerFormDrawer";
import { ServersTable } from "./ServersTable";
import { StderrDrawer } from "./StderrDrawer";
import {
  extractApiValidationErrors,
  type ServerTestRequestDTO,
  type ServerTestResponseDTO,
  type UpstreamHealthState,
  type UpstreamServerDTO,
  type UpstreamTransport,
} from "./utils";

type UpstreamServerListResponse = ApiSchemas["UpstreamServerListResponse"];

function ImportLink() {
  const inRouter = useInRouterContext();
  const className = cn(buttonVariants({ variant: "outline", size: "sm" }), "gap-1.5");
  const content = (
    <>
      <Import className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Import</span>
    </>
  );
  if (inRouter) {
    return (
      <Link to="/import" className={className}>
        {content}
      </Link>
    );
  }
  return (
    <a href="/import" className={className}>
      {content}
    </a>
  );
}

function ServersPageContent({
  addRequested = false,
  onAddHandled,
}: {
  addRequested?: boolean;
  onAddHandled?: () => void;
} = {}) {
  const queryClient = useQueryClient();

  const [searchQuery, setSearchQuery] = useState("");
  const [transportFilter, setTransportFilter] = useState<
    "all" | UpstreamTransport
  >("all");

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<UpstreamServerDTO | null>(
    null
  );
  useEffect(() => {
    if (!addRequested) return;
    setEditingServer(null);
    setDrawerOpen(true);
    onAddHandled?.();
  }, [addRequested, onAddHandled]);

  const [stderrServer, setStderrServer] = useState<UpstreamServerDTO | null>(
    null
  );
  const [testingServer, setTestingServer] = useState<UpstreamServerDTO | null>(
    null
  );
  const [rowTestResult, setRowTestResult] =
    useState<ServerTestResponseDTO | null>(null);
  const [rowTestError, setRowTestError] = useState<string | null>(null);
  const [rowTestPendingId, setRowTestPendingId] = useState<string | null>(null);
  const activeTestRequestRef = useRef<{
    serverId: string;
    requestId: number;
  } | null>(null);
  const nextTestRequestIdRef = useRef(1);

  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [restartingIds, setRestartingIds] = useState<Record<string, boolean>>(
    {}
  );
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (sseStore.getConnectionState() === "idle") {
      sseStore.connect();
    }
  }, []);

  const serversQuery = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.get<UpstreamServerListResponse>("/api/v1/servers"),
  });

  // Live SSE health updates patch the cached server list immediately
  useSseEvent("server.health", (event) => {
    queryClient.setQueryData<UpstreamServerListResponse>(
      ["servers"],
      (prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          items: prev.items.map((srv) => {
            if (
              srv.id !== event.server_id &&
              srv.slug !== event.server_slug
            ) {
              return srv;
            }
            return {
              ...srv,
              runtime: {
                ...srv.runtime,
                health_state: event.state as UpstreamHealthState,
                breaker_state: event.breaker_state as
                  | "closed"
                  | "open"
                  | "half_open",
                crashes_in_window: event.crashes_in_window,
                last_error: event.last_error,
              },
            };
          }),
        };
      }
    );
  });

  useSseEvent("system.resync", () => {
    void queryClient.invalidateQueries({ queryKey: ["servers"] });
  });

  const toggleMutation = useMutation({
    mutationFn: ({
      server,
      nextEnabled,
    }: {
      server: UpstreamServerDTO;
      nextEnabled: boolean;
    }) =>
      api.patch<UpstreamServerDTO>(`/api/v1/servers/${server.id}`, {
        enabled: nextEnabled,
      }),
    onMutate: async ({ server, nextEnabled }) => {
      setTogglingIds((prev) => ({ ...prev, [server.id]: true }));
      await queryClient.cancelQueries({ queryKey: ["servers"] });
      const previous = queryClient.getQueryData<UpstreamServerListResponse>([
        "servers",
      ]);

      queryClient.setQueryData<UpstreamServerListResponse>(
        ["servers"],
        (old) => {
          if (!old) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === server.id
                ? {
                    ...item,
                    enabled: nextEnabled,
                    runtime: {
                      ...item.runtime,
                      health_state: nextEnabled ? "starting" : "disabled",
                    },
                  }
                : item
            ),
          };
        }
      );

      return { previous };
    },
    onError: (err, { server }, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["servers"], context.previous);
      }
      const parsed = extractApiValidationErrors(err);
      pushToast(
        `Failed to toggle ${server.display_name}: ${parsed.general}`,
        "destructive"
      );
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<UpstreamServerListResponse>(
        ["servers"],
        (old) => {
          if (!old) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === updated.id ? updated : item
            ),
          };
        }
      );
      pushToast(
        `${updated.display_name} ${updated.enabled ? "enabled" : "disabled"}`
      );
    },
    onSettled: (_data, _err, { server }) => {
      setTogglingIds((prev) => {
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
    },
  });

  const restartMutation = useMutation({
    mutationFn: (server: UpstreamServerDTO) =>
      api.post<UpstreamServerDTO>(`/api/v1/servers/${server.id}/restart`),
    onMutate: (server) => {
      setRestartingIds((prev) => ({ ...prev, [server.id]: true }));
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<UpstreamServerListResponse>(
        ["servers"],
        (old) => {
          if (!old) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === updated.id ? updated : item
            ),
          };
        }
      );
      pushToast(`Restarted ${updated.display_name}`);
    },
    onError: (err, server) => {
      const parsed = extractApiValidationErrors(err);
      pushToast(
        `Restart failed for ${server.display_name}: ${parsed.general}`,
        "destructive"
      );
    },
    onSettled: (_data, _err, server) => {
      setRestartingIds((prev) => {
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (server: UpstreamServerDTO) =>
      api.delete(`/api/v1/servers/${server.id}`),
    onMutate: (server) => {
      setDeletingIds((prev) => ({ ...prev, [server.id]: true }));
    },
    onSuccess: (_data, server) => {
      void queryClient.invalidateQueries({ queryKey: ["servers"] });
      pushToast(`Removed ${server.display_name}`);
    },
    onError: (err, server) => {
      const parsed = extractApiValidationErrors(err);
      pushToast(
        `Delete failed for ${server.display_name}: ${parsed.general}`,
        "destructive"
      );
    },
    onSettled: (_data, _err, server) => {
      setDeletingIds((prev) => {
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
    },
  });

  const rowTestMutation = useMutation({
    mutationFn: (vars: {
      payload: ServerTestRequestDTO;
      serverId: string;
      requestId: number;
    }) =>
      api.post<ServerTestResponseDTO>("/api/v1/servers/test", vars.payload),
    onSuccess: (data, vars) => {
      const active = activeTestRequestRef.current;
      if (
        !active ||
        active.serverId !== vars.serverId ||
        active.requestId !== vars.requestId
      ) {
        return;
      }
      setRowTestPendingId(null);
      setRowTestError(null);
      setRowTestResult(data);
    },
    onError: (err, vars) => {
      const active = activeTestRequestRef.current;
      if (
        !active ||
        active.serverId !== vars.serverId ||
        active.requestId !== vars.requestId
      ) {
        return;
      }
      const parsed = extractApiValidationErrors(err);
      setRowTestPendingId(null);
      setRowTestResult(null);
      setRowTestError(parsed.general);
    },
  });

  function handleOpenRowTest(server: UpstreamServerDTO) {
    const requestId = nextTestRequestIdRef.current++;
    activeTestRequestRef.current = { serverId: server.id, requestId };
    setTestingServer(server);
    setRowTestResult(null);
    setRowTestError(null);
    setRowTestPendingId(server.id);
    rowTestMutation.mutate({
      serverId: server.id,
      requestId,
      payload: {
        server_id: server.id,
        slug: server.slug,
        transport: server.transport,
        timeout_s: 20,
        try_upgrade_streamable_http: false,
      },
    });
  }

  const allServers = useMemo(
    () => serversQuery.data?.items ?? [],
    [serversQuery.data]
  );

  const filteredServers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allServers.filter((srv) => {
      if (transportFilter !== "all" && srv.transport !== transportFilter) {
        return false;
      }
      if (!q) return true;
      return (
        srv.display_name.toLowerCase().includes(q) ||
        srv.slug.toLowerCase().includes(q) ||
        (srv.tags ?? []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [allServers, searchQuery, transportFilter]);

  const statusSummary = useMemo(() => {
    if (allServers.length === 0) return "";
    const counts = new Map<string, number>();
    for (const srv of allServers) {
      const label = getServerStatusVisual(
        srv.runtime?.health_state ?? "unknown",
        srv.enabled
      ).label.toLowerCase();
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const order = [
      "healthy",
      "degraded",
      "restarting",
      "starting",
      "failed",
      "unknown",
      "off",
    ];
    return order
      .filter((label) => counts.has(label))
      .map((label) => `${counts.get(label)} ${label}`)
      .join(", ");
  }, [allServers]);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">
            Servers
          </h1>
          {statusSummary && (
            <p className="mt-1 text-sm text-muted-foreground tabular-nums">
              {statusSummary}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AgentPromptButton
            variant="ghost"
            label="Ask AI to add a server"
            modalTitle="Add a server with AI"
            modalDescription="Generate a prompt your coding agent can use to register and check a new server."
            buildPrompt={({ gatewayUrl, adminPat }) =>
              buildAddServerPrompt({ gatewayUrl, adminPat })
            }
          />
          <ImportLink />
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setEditingServer(null);
              setDrawerOpen(true);
            }}
            className="order-first gap-1.5 sm:order-none"
          >
            <Plus className="h-4 w-4" />
            Add server
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[240px] flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter by name, slug, or tag..."
            aria-label="Filter servers"
            className="pl-9"
          />
        </div>

        <SegmentedControl
          label="Filter by transport"
          value={transportFilter}
          onValueChange={setTransportFilter}
          options={[
            { value: "all", label: "All" },
            { value: "stdio", label: "stdio" },
            { value: "streamable_http", label: "Streamable HTTP" },
            { value: "sse", label: "SSE" },
          ]}
        />
      </div>

      {/* Main Content */}
      {serversQuery.isLoading ? (
        <Card>
          <CardContent className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </CardContent>
        </Card>
      ) : serversQuery.isError ? (
        <Card className="border-status-failed/40">
          <CardContent className="flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="flex items-center gap-3 text-status-failed">
              <AlertCircle className="h-5 w-5 shrink-0" />
              <div>
                <p className="text-sm font-medium">
                  Failed to load servers
                </p>
                <p className="text-xs text-muted-foreground">
                  {extractApiValidationErrors(serversQuery.error).general}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void serversQuery.refetch()}
            >
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : allServers.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Server className="h-5 w-5" />
            </div>
            <h2 className="text-base font-semibold">No servers yet</h2>
            <p className="mt-1 max-w-md text-sm text-muted-foreground">
              Add a local stdio MCP server or a remote Streamable HTTP / SSE
              endpoint to aggregate its tools behind the gateway.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setEditingServer(null);
                  setDrawerOpen(true);
                }}
                className="gap-1.5"
              >
                <Plus className="h-4 w-4" />
                Add server
              </Button>
              <AgentPromptButton
                label="Copy prompt for AI"
                modalTitle="Add a server with AI"
                modalDescription="Generate a prompt your coding agent can use to register and check a new server."
                buildPrompt={({ gatewayUrl, adminPat }) =>
                  buildAddServerPrompt({ gatewayUrl, adminPat })
                }
              />
            </div>
          </CardContent>
        </Card>
      ) : filteredServers.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-10 text-center">
            <p className="text-sm font-medium">
              No servers match your current filter.
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchQuery("");
                setTransportFilter("all");
              }}
              className="mt-2"
            >
              Clear filters
            </Button>
          </CardContent>
        </Card>
      ) : (
        <ServersTable
          servers={filteredServers}
          togglingIds={togglingIds}
          restartingIds={restartingIds}
          deletingIds={deletingIds}
          onToggleEnabled={(server) =>
            toggleMutation.mutate({ server, nextEnabled: !server.enabled })
          }
          onRestart={(server) => restartMutation.mutate(server)}
          onOpenStderr={(server) => setStderrServer(server)}
          onOpenTest={handleOpenRowTest}
          onEdit={(server) => {
            setEditingServer(server);
            setDrawerOpen(true);
          }}
          onDelete={(server) => deleteMutation.mutate(server)}
        />
      )}

      {/* Add / Edit Slide-Over Drawer */}
      <ServerFormDrawer
        open={drawerOpen}
        editingServer={editingServer}
        onClose={() => {
          setDrawerOpen(false);
          setEditingServer(null);
        }}
      />

      {/* Log drawer */}
      <StderrDrawer
        server={stderrServer}
        onClose={() => setStderrServer(null)}
      />

      {/* Connection test modal */}
      {testingServer && (
        <LiveTestModal
          server={testingServer}
          result={rowTestResult}
          isTesting={rowTestPendingId === testingServer.id}
          errorMessage={rowTestError}
          onRunTest={() => handleOpenRowTest(testingServer)}
          onClose={() => {
            activeTestRequestRef.current = null;
            setRowTestPendingId(null);
            setTestingServer(null);
          }}
        />
      )}
    </div>
  );
}

interface LiveTestModalProps {
  server: UpstreamServerDTO;
  result: ServerTestResponseDTO | null;
  isTesting: boolean;
  errorMessage: string | null;
  onRunTest: () => void;
  onClose: () => void;
}

function LiveTestModal({
  server,
  result,
  isTesting,
  errorMessage,
  onRunTest,
  onClose,
}: LiveTestModalProps) {
  const dialogRef = useDialogFocus({ open: true, onClose });

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Connection test for ${server.display_name}`}
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-2xl rounded-lg border border-border bg-card p-5 text-card-foreground shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold">
              Connection test for {server.display_name}
            </h2>
            <p className="font-mono text-xs text-muted-foreground">
              {server.slug} ({server.transport})
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close connection test"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <LiveTesterPanel
          result={result}
          isTesting={isTesting}
          errorMessage={errorMessage}
          onRunTest={onRunTest}
        />
      </div>
    </div>
  );
}

function ServersPageWithRouter() {
  const [searchParams, setSearchParams] = useSearchParams();
  const addRequested = searchParams.get("add") === "1";
  const onAddHandled = useCallback(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("add");
        return next;
      },
      { replace: true }
    );
  }, [setSearchParams]);

  return (
    <ServersPageContent
      addRequested={addRequested}
      onAddHandled={onAddHandled}
    />
  );
}

export default function ServersPage() {
  const inRouter = useInRouterContext();
  if (!inRouter) return <ServersPageContent />;
  return <ServersPageWithRouter />;
}
