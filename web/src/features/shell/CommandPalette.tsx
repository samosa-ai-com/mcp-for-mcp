import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Command } from "cmdk";
import {
  AlertCircle,
  Bot,
  FileCode2,
  Import,
  Laptop,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { ApiClientError, api, type ApiSchemas } from "@/lib/api";
import { useDialogFocus } from "@/lib/useDialogFocus";

type UpstreamServerListResponse = ApiSchemas["UpstreamServerListResponse"];
type ToolCatalogListResponse = ApiSchemas["ToolCatalogListResponse"];
type MachineListResponse = ApiSchemas["MachineListResponse"];
type AgentListResponse = ApiSchemas["AgentListResponse"];

const COMMAND_PALETTE_TOOLS_LIMIT = 30;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if (target.isContentEditable) return true;
  const editable = target.closest("[contenteditable]");
  if (!editable) return false;
  const value = editable.getAttribute("contenteditable");
  return value === "" || value === "true" || value === "plaintext-only";
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  enabled: boolean;
}

export function CommandPalette({ open, onOpenChange, enabled }: CommandPaletteProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [restartingId, setRestartingId] = useState<string | null>(null);
  const [confirmRestart, setConfirmRestart] = useState<{
    id: string;
    slug: string;
    displayName: string;
  } | null>(null);
  const dialogRef = useDialogFocus({
    open,
    onClose: () => onOpenChange(false),
  });

  useEffect(() => {
    if (!open) {
      setConfirmRestart(null);
    }
  }, [open]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (isEditableTarget(event.target)) {
          return;
        }
        event.preventDefault();
        if (enabled) {
          onOpenChange(!open);
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, open, onOpenChange]);

  const serversQuery = useQuery({
    queryKey: ["cmdk", "servers"],
    queryFn: () => api.get<UpstreamServerListResponse>("/api/v1/servers"),
    enabled: enabled && open,
    staleTime: 15_000,
  });

  const toolsQuery = useQuery({
    queryKey: ["cmdk", "tools"],
    queryFn: () =>
      api.get<ToolCatalogListResponse>("/api/v1/tools", {
        query: { limit: COMMAND_PALETTE_TOOLS_LIMIT },
      }),
    enabled: enabled && open,
    staleTime: 15_000,
  });

  const machinesQuery = useQuery({
    queryKey: ["cmdk", "machines"],
    queryFn: () => api.get<MachineListResponse>("/api/v1/machines"),
    enabled: enabled && open,
    staleTime: 15_000,
  });

  const agentsQuery = useQuery({
    queryKey: ["cmdk", "agents"],
    queryFn: () => api.get<AgentListResponse>("/api/v1/agents"),
    enabled: enabled && open,
    staleTime: 15_000,
  });

  if (!open) return null;

  function goTo(path: string) {
    onOpenChange(false);
    navigate(path);
  }

  async function handleRestartServer(serverId: string, slug: string) {
    if (restartingId) return;
    setRestartingId(serverId);
    try {
      await api.post(`/api/v1/servers/${encodeURIComponent(serverId)}/restart`);
      pushToast(`Restarted ${slug}`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: ["cmdk", "servers"] }),
        queryClient.invalidateQueries({ queryKey: ["servers"] }),
      ]);
      setConfirmRestart(null);
      onOpenChange(false);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : `Failed to restart ${slug}`;
      pushToast(msg, "destructive");
      setConfirmRestart(null);
    } finally {
      setRestartingId(null);
    }
  }

  const isAnyLoading =
    serversQuery.isLoading ||
    toolsQuery.isLoading ||
    machinesQuery.isLoading ||
    agentsQuery.isLoading;

  const failedQueries: Array<{
    key: string;
    label: string;
    refetch: () => void;
  }> = [];
  if (serversQuery.isError) {
    failedQueries.push({
      key: "servers",
      label: "servers",
      refetch: () => {
        void serversQuery.refetch();
      },
    });
  }
  if (toolsQuery.isError) {
    failedQueries.push({
      key: "tools",
      label: "tools",
      refetch: () => {
        void toolsQuery.refetch();
      },
    });
  }
  if (machinesQuery.isError) {
    failedQueries.push({
      key: "machines",
      label: "machines",
      refetch: () => {
        void machinesQuery.refetch();
      },
    });
  }
  if (agentsQuery.isError) {
    failedQueries.push({
      key: "agents",
      label: "agents",
      refetch: () => {
        void agentsQuery.refetch();
      },
    });
  }

  const servers = serversQuery.data?.items ?? [];
  const tools = toolsQuery.data?.items ?? [];
  const machines = machinesQuery.data?.items ?? [];
  const agents = agentsQuery.data?.items ?? [];

  const itemClass =
    "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm text-foreground aria-selected:bg-accent aria-selected:text-accent-foreground data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground";

  return (
    <>
      <div
        ref={dialogRef}
        className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-4 pt-[14vh] backdrop-blur-[1px]"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={() => onOpenChange(false)}
      >
        <div
          className="w-full max-w-xl overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <Command label="Command palette" className="flex flex-col">
            <div className="flex items-center gap-2 border-b border-border px-3">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
              <Command.Input
                autoFocus
                placeholder="Jump to server, tool, machine, agent, or action..."
                className="h-11 w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <kbd className="rounded-sm border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                Esc
              </kbd>
            </div>

            {failedQueries.length > 0 && (
              <div
                role="alert"
                className="space-y-1.5 border-b border-border bg-destructive/5 px-3 py-2 text-xs"
              >
                {failedQueries.map((fq) => (
                  <div
                    key={fq.key}
                    className="flex items-center justify-between gap-2 text-status-failed"
                  >
                    <span className="flex items-center gap-1.5">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>Failed to load {fq.label}.</span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      onClick={fq.refetch}
                    >
                      Retry {fq.label}
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <Command.List className="max-h-[360px] overflow-y-auto p-2">
              {isAnyLoading && (
                <div
                  role="status"
                  aria-label="Loading gateway items"
                  className="space-y-2 px-2 py-2"
                >
                  <p className="text-xs text-muted-foreground">
                    Loading servers, tools, and clients…
                  </p>
                  <Skeleton className="h-7 w-full" />
                  <Skeleton className="h-7 w-5/6" />
                </div>
              )}

              <Command.Empty className="py-8 text-center text-sm text-muted-foreground">
                {isAnyLoading
                  ? "Loading servers, tools, and clients…"
                  : "No matching servers, tools, clients, or actions."}
              </Command.Empty>

              <Command.Group
                heading="Actions"
                className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
              >
                <Command.Item
                  value="action copy snippet client config"
                  onSelect={() => goTo("/snippets")}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <FileCode2 className="h-4 w-4 text-primary" />
                    <span>Copy client snippet</span>
                  </span>
                  <span className="text-xs text-muted-foreground">/snippets</span>
                </Command.Item>
                <Command.Item
                  value="action import servers configuration"
                  onSelect={() => goTo("/import")}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Import className="h-4 w-4 text-muted-foreground" />
                    <span>Import servers</span>
                  </span>
                  <span className="text-xs text-muted-foreground">/import</span>
                </Command.Item>
                <Command.Item
                  value="action setup wizard onboarding"
                  onSelect={() => goTo("/setup")}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-primary" />
                    <span>Open setup wizard</span>
                  </span>
                  <span className="text-xs text-muted-foreground">/setup</span>
                </Command.Item>
                <Command.Item
                  value="action logs audit trail stderr"
                  onSelect={() => goTo("/logs")}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <ScrollText className="h-4 w-4 text-muted-foreground" />
                    <span>View logs and audit</span>
                  </span>
                  <span className="text-xs text-muted-foreground">/logs</span>
                </Command.Item>
              </Command.Group>

              {servers.length > 0 && (
                <Command.Group
                  heading="Servers"
                  className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {servers.map((server) => (
                    <Command.Item
                      key={server.id}
                      value={`server ${server.display_name} ${server.slug} ${server.transport}`}
                      onSelect={() => goTo("/servers")}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="truncate">{server.display_name}</span>
                        <code className="truncate text-xs text-muted-foreground">
                          {server.slug}
                        </code>
                      </span>
                      <Badge
                        variant={
                          server.runtime.health_state === "healthy"
                            ? "healthy"
                            : server.runtime.health_state === "degraded" ||
                                server.runtime.health_state === "restarting"
                              ? "degraded"
                              : server.runtime.health_state === "failed"
                                ? "failed"
                                : "secondary"
                        }
                      >
                        {server.runtime.health_state}
                      </Badge>
                    </Command.Item>
                  ))}
                  {servers.map((server) => (
                    <Command.Item
                      key={`restart-${server.id}`}
                      value={`restart server ${server.display_name} ${server.slug}`}
                      onSelect={() =>
                        setConfirmRestart({
                          id: server.id,
                          slug: server.slug,
                          displayName: server.display_name,
                        })
                      }
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <RotateCw className="h-4 w-4 shrink-0 text-status-restarting" />
                        <span className="truncate">
                          Restart <code className="font-mono">{server.slug}</code>
                        </span>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {restartingId === server.id ? "Restarting…" : "Action"}
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}

              {tools.length > 0 && (
                <Command.Group
                  heading="Tools"
                  className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {tools.slice(0, COMMAND_PALETTE_TOOLS_LIMIT).map((tool) => (
                    <Command.Item
                      key={tool.full_namespaced_name}
                      value={`tool ${tool.exposed_name} ${tool.original_name} ${tool.server_slug}`}
                      onSelect={() => goTo("/tools")}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Wrench className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <code className="truncate text-xs">{tool.exposed_name}</code>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {tool.server_slug}
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}

              {machines.length > 0 && (
                <Command.Group
                  heading="Machines"
                  className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {machines.map((machine) => (
                    <Command.Item
                      key={machine.id}
                      value={`machine ${machine.display_name} ${machine.slug}`}
                      onSelect={() => goTo("/clients")}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Laptop className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="truncate">{machine.display_name}</span>
                        <code className="text-xs text-muted-foreground">
                          {machine.slug}
                        </code>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {machine.agent_count} agents
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}

              {agents.length > 0 && (
                <Command.Group
                  heading="Agents"
                  className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                >
                  {agents.map((agent) => (
                    <Command.Item
                      key={agent.id}
                      value={`agent ${agent.display_name} ${agent.slug} ${agent.machine_slug} ${agent.client_type}`}
                      onSelect={() => goTo("/clients")}
                      className={itemClass}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="truncate">{agent.display_name}</span>
                        <code className="text-xs text-muted-foreground">
                          {agent.machine_slug}/{agent.slug}
                        </code>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {agent.effective_tool_count} tools
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(confirmRestart)}
        title={
          confirmRestart ? `Restart ${confirmRestart.slug}?` : "Restart server?"
        }
        confirmLabel={restartingId ? "Restarting…" : "Restart server"}
        busy={Boolean(restartingId)}
        onCancel={() => {
          if (!restartingId) setConfirmRestart(null);
        }}
        onConfirm={() => {
          if (confirmRestart) {
            void handleRestartServer(confirmRestart.id, confirmRestart.slug);
          }
        }}
      >
        Active sessions and in-flight tool calls to{" "}
        <strong>{confirmRestart?.displayName ?? confirmRestart?.slug}</strong>{" "}
        will be interrupted while the server restarts.
      </ConfirmDialog>
    </>
  );
}
