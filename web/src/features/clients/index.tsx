import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useInRouterContext,
  useSearchParams,
} from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Bot,
  Edit3,
  KeyRound,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/api";
import {
  buildClientConnectPrompt,
  buildPermissionsPrompt,
} from "@/lib/agentPrompts";
import { cn } from "@/lib/utils";
import {
  AgentPromptButton,
  AgentPromptModal,
} from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { TabPanel, Tabs } from "@/components/ui/tabs";
import { pushToast } from "@/components/ui/toast";
import { AgentFormModal } from "./AgentFormModal";
import { MachineFormModal } from "./MachineFormModal";
import { MachineSettings } from "./MachineSettings";
import { MachinesSidebar } from "./MachinesSidebar";
import { PermissionMatrix } from "./PermissionMatrix";
import { TokensTab } from "./TokensTab";
import {
  CLIENT_TYPE_LABELS,
  buildRulesFromServerItems,
  formatRelativeTime,
  type AgentDTO,
  type AgentListResponse,
  type PermissionMatrixResponseDTO,
  type ClientType,
  type DiscoveryMode,
  type MachineDTO,
  type MachineListResponse,
  type OsHint,
} from "./utils";

type AgentTab = "permissions" | "tokens";
type MachineView = "agents" | "machine_limits" | "machine_settings";

interface ClientsView {
  machineId: string | null;
  agentId: string | null;
  machineView: MachineView;
  agentTab: AgentTab;
  setMachineId: (id: string | null) => void;
  setAgentId: (id: string | null) => void;
  setMachineView: (view: MachineView) => void;
  setAgentTab: (tab: AgentTab) => void;
  selectMachine: (id: string) => void;
}

function parseMachineView(raw: string | null): MachineView {
  if (raw === "limits" || raw === "machine_limits") return "machine_limits";
  if (raw === "settings" || raw === "machine_settings") {
    return "machine_settings";
  }
  return "agents";
}

function parseAgentTab(raw: string | null): AgentTab {
  return raw === "tokens" ? "tokens" : "permissions";
}

function useLocalClientsView(): ClientsView {
  const [machineId, setMachineId] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [machineView, setMachineView] = useState<MachineView>("agents");
  const [agentTab, setAgentTab] = useState<AgentTab>("permissions");
  const selectMachine = useCallback((id: string) => {
    setMachineId(id);
    setAgentId(null);
    setMachineView("agents");
  }, []);
  return {
    machineId,
    agentId,
    machineView,
    agentTab,
    setMachineId,
    setAgentId,
    setMachineView,
    setAgentTab,
    selectMachine,
  };
}

function ClientsPageWithRouter() {
  const [searchParams, setSearchParams] = useSearchParams();
  const machineId = searchParams.get("machine");
  const agentId = searchParams.get("agent");
  const machineView = parseMachineView(searchParams.get("view"));
  const agentTab = parseAgentTab(searchParams.get("tab"));

  // The router hands two updates in a row the same old address, so the second
  // would undo the first. Build each update on the newest one instead.
  const seenParams = useRef(searchParams);
  const newestParams = useRef(searchParams);
  if (seenParams.current !== searchParams) {
    seenParams.current = searchParams;
    newestParams.current = searchParams;
  }

  const updateParams = useCallback(
    (updates: Record<string, string | null>) => {
      const next = new URLSearchParams(newestParams.current);
      for (const [key, value] of Object.entries(updates)) {
        if (value === null) {
          next.delete(key);
        } else {
          next.set(key, value);
        }
      }
      newestParams.current = next;
      setSearchParams(next, { replace: true });
    },
    [setSearchParams]
  );

  const setMachineId = useCallback(
    (id: string | null) => updateParams({ machine: id, agent: null }),
    [updateParams]
  );
  const setAgentId = useCallback(
    (id: string | null) => updateParams({ agent: id }),
    [updateParams]
  );
  const setMachineView = useCallback(
    (nextView: MachineView) =>
      updateParams({
        view:
          nextView === "agents"
            ? null
            : nextView === "machine_limits"
              ? "limits"
              : "settings",
      }),
    [updateParams]
  );
  const setAgentTab = useCallback(
    (nextTab: AgentTab) =>
      updateParams({ tab: nextTab === "permissions" ? null : "tokens" }),
    [updateParams]
  );
  const selectMachine = useCallback(
    (id: string) =>
      updateParams({ machine: id, agent: null, view: null }),
    [updateParams]
  );

  return (
    <ClientsPageContent
      view={{
        machineId,
        agentId,
        machineView,
        agentTab,
        setMachineId,
        setAgentId,
        setMachineView,
        setAgentTab,
        selectMachine,
      }}
    />
  );
}

function ClientsPageContent({ view }: { view: ClientsView }) {
  const queryClient = useQueryClient();
  const machineTabsId = useId();
  const agentTabsId = useId();

  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentDTO | null>(null);
  const [editingMachine, setEditingMachine] = useState<MachineDTO | null>(
    null
  );
  const [machineToDelete, setMachineToDelete] = useState<MachineDTO | null>(
    null
  );
  const [agentToDelete, setAgentToDelete] = useState<AgentDTO | null>(null);
  const [agentPromptOpen, setAgentPromptOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const machinesQuery = useQuery({
    queryKey: ["machines"],
    queryFn: () => api.get<MachineListResponse>("/api/v1/machines"),
  });

  const agentsQuery = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get<AgentListResponse>("/api/v1/agents"),
  });

  const machines = useMemo(
    () => machinesQuery.data?.items ?? [],
    [machinesQuery.data]
  );

  // Auto-select first machine when loaded
  useEffect(() => {
    if (!machinesQuery.isSuccess) return;
    if (machines.length === 0) {
      if (view.machineId !== null) view.setMachineId(null);
      return;
    }
    if (!view.machineId || !machines.some((m) => m.id === view.machineId)) {
      view.setMachineId(machines[0].id);
    }
  }, [machines, machinesQuery.isSuccess, view]);

  const selectedMachine = useMemo(
    () => machines.find((m) => m.id === view.machineId) ?? null,
    [machines, view.machineId]
  );

  const machineAgents = useMemo(() => {
    if (!selectedMachine) return [];
    if (agentsQuery.data?.items) {
      return agentsQuery.data.items.filter(
        (a) => a.machine_id === selectedMachine.id
      );
    }
    return selectedMachine.agents ?? [];
  }, [agentsQuery.data, selectedMachine]);

  // Auto-select first agent when machine changes
  useEffect(() => {
    if (!selectedMachine || agentsQuery.isLoading) return;
    if (machineAgents.length === 0) {
      if (view.agentId !== null) view.setAgentId(null);
      return;
    }
    if (
      !view.agentId ||
      !machineAgents.some((a) => a.id === view.agentId)
    ) {
      view.setAgentId(machineAgents[0].id);
    }
  }, [agentsQuery.isLoading, machineAgents, selectedMachine, view]);

  const selectedAgent = useMemo(
    () => machineAgents.find((a) => a.id === view.agentId) ?? null,
    [machineAgents, view.agentId]
  );

  const createMachineMutation = useMutation({
    mutationFn: (payload: {
      display_name: string;
      slug: string;
      os_hint: OsHint;
      allowed_cidrs: string[] | null;
      enabled: boolean;
    }) => api.post<MachineDTO>("/api/v1/machines", payload),
    onSuccess: async (created) => {
      // Wait for the list, or the selection falls back to the first machine.
      await queryClient.invalidateQueries({ queryKey: ["machines"] });
      view.selectMachine(created.id);
      pushToast(`Created machine ${created.display_name}`);
    },
  });

  // Everything that lists machines or agents, on this screen and elsewhere.
  const refreshClients = () => {
    for (const key of ["machines", "agents", "overview", "cmdk"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };

  const updateMachineMutation = useMutation({
    mutationFn: ({
      machineId,
      payload,
    }: {
      machineId: string;
      payload: {
        display_name: string;
        slug: string;
        os_hint: OsHint | null;
      };
    }) => api.patch<MachineDTO>(`/api/v1/machines/${machineId}`, payload),
    onSuccess: (updated) => {
      refreshClients();
      setEditingMachine(null);
      pushToast(`Saved ${updated.display_name}`);
    },
  });

  const deleteMachineMutation = useMutation({
    mutationFn: (machine: MachineDTO) =>
      api.delete(`/api/v1/machines/${machine.id}`),
    onSuccess: (_res, machine) => {
      setActionError(null);
      // Drop it from the list first, so nothing asks for it again.
      const remaining = machines.filter((m) => m.id !== machine.id);
      queryClient.setQueryData<MachineListResponse>(["machines"], {
        items: remaining,
        total: remaining.length,
      });
      setMachineToDelete(null);
      if (selectedMachine?.id === machine.id) {
        if (remaining.length > 0) view.selectMachine(remaining[0].id);
        else view.setMachineId(null);
      }
      refreshClients();
      pushToast(`Deleted ${machine.display_name}`);
    },
    onError: (err, machine) => {
      const message =
        err instanceof Error
          ? err.message
          : `Failed to delete ${machine.display_name}`;
      setActionError(message);
      pushToast(message, "destructive");
    },
  });

  const deleteAgentMutation = useMutation({
    mutationFn: (agent: AgentDTO) => api.delete(`/api/v1/agents/${agent.id}`),
    onSuccess: (_res, agent) => {
      setActionError(null);
      queryClient.setQueryData<AgentListResponse>(["agents"], (list) => {
        if (!list) return list;
        const items = list.items.filter((a) => a.id !== agent.id);
        return { ...list, items, total: items.length };
      });
      setAgentToDelete(null);
      refreshClients();
      pushToast(`Deleted ${agent.display_name}`);
    },
    onError: (err, agent) => {
      const message =
        err instanceof Error
          ? err.message
          : `Failed to delete ${agent.display_name}`;
      setActionError(message);
      pushToast(message, "destructive");
    },
  });

  const killSwitchMutation = useMutation({
    mutationFn: (machine: MachineDTO) =>
      api.patch<MachineDTO>(`/api/v1/machines/${machine.id}`, {
        enabled: !machine.enabled,
      }),
    onSuccess: (updated) => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast(
        updated.enabled
          ? `${updated.display_name} is allowed to connect`
          : `${updated.display_name} can no longer connect`
      );
    },
    onError: (err) => {
      const message =
        err instanceof Error
          ? err.message
          : "Could not change whether this machine can connect";
      setActionError(message);
      pushToast(message, "destructive");
    },
  });

  const cidrMutation = useMutation({
    mutationFn: ({
      machineId,
      cidrs,
    }: {
      machineId: string;
      cidrs: string[] | null;
    }) =>
      api.patch<MachineDTO>(`/api/v1/machines/${machineId}`, {
        allowed_cidrs: cidrs,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast("Allowed IP addresses updated");
    },
  });

  const saveAgentMutation = useMutation({
    mutationFn: async (payload: {
      display_name: string;
      slug: string;
      client_type: ClientType;
      discovery_mode: DiscoveryMode;
      pinned_tools: string[];
      enabled: boolean;
    }) => {
      if (editingAgent) {
        return api.patch<AgentDTO>(`/api/v1/agents/${editingAgent.id}`, payload);
      }
      if (!selectedMachine) {
        throw new Error("No machine selected");
      }
      return api.post<AgentDTO>(
        `/api/v1/machines/${selectedMachine.id}/agents`,
        payload
      );
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      setAgentModalOpen(false);
      setEditingAgent(null);
      view.setAgentId(saved.id);
      pushToast(
        editingAgent
          ? `Updated agent ${saved.display_name}`
          : `Created agent ${saved.display_name}`
      );
    },
  });

  const discoveryModeMutation = useMutation({
    mutationFn: ({
      agentId,
      discoveryMode,
    }: {
      agentId: string;
      discoveryMode: DiscoveryMode;
    }) =>
      api.patch<AgentDTO>(`/api/v1/agents/${agentId}`, {
        discovery_mode: discoveryMode,
      }),
    onSuccess: (updated) => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast(
        `Discovery mode set to ${
          updated.discovery_mode === "lazy_bm25" ? "Search on demand" : "All tools up front"
        }`
      );
    },
    onError: (err) => {
      const message =
        err instanceof Error ? err.message : "Failed to update discovery mode";
      setActionError(message);
      pushToast(message, "destructive");
    },
  });

  if (machinesQuery.isLoading) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Machines, the agents on them, and which tools each may use.
          </p>
        </div>
        <div className="flex flex-col gap-4 lg:flex-row">
          <Skeleton className="h-96 w-full lg:w-72 xl:w-80" />
          <Skeleton className="h-96 flex-1" />
        </div>
      </div>
    );
  }

  if (machinesQuery.isError) {
    return (
      <div className="space-y-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Machines, the agents on them, and which tools each may use.
          </p>
        </div>
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2 text-sm text-status-failed">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>
                {machinesQuery.error instanceof Error
                  ? machinesQuery.error.message
                  : "Failed to load machines."}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void machinesQuery.refetch()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Machines, the agents on them, and which tools each may use.
          </p>
        </div>

        <AgentPromptButton
          label="Connect a client with AI"
          modalTitle="Connect a machine or agent with AI"
          modalDescription="Create or connect a machine, agent, and token with mcp-for-mcp onboard or the Admin API."
          showClientTokenField={Boolean(selectedAgent)}
          buildPrompt={({ gatewayUrl, adminPat, clientToken, shell }) =>
            buildClientConnectPrompt({
              gatewayUrl,
              adminPat,
              clientToken,
              shell,
              alreadyProvisioned: Boolean(selectedMachine && selectedAgent),
              allowedCidrs: selectedMachine?.allowed_cidrs ?? null,
              machine: selectedMachine
                ? {
                    id: selectedMachine.id,
                    slug: selectedMachine.slug,
                    display_name: selectedMachine.display_name,
                  }
                : null,
              agent: selectedAgent
                ? {
                    id: selectedAgent.id,
                    slug: selectedAgent.slug,
                    display_name: selectedAgent.display_name,
                    client_type: selectedAgent.client_type,
                    discovery_mode: selectedAgent.discovery_mode,
                  }
                : null,
            })
          }
        />
      </div>

      {actionError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-sm text-status-failed"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setActionError(null)}
          >
            Dismiss
          </Button>
        </div>
      )}

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <MachinesSidebar
          machines={machines}
          selectedMachineId={selectedMachine?.id ?? null}
          onSelectMachine={(id) => view.selectMachine(id)}
          onCreateMachine={async (payload) => {
            await createMachineMutation.mutateAsync(payload);
          }}
          isCreatingMachine={createMachineMutation.isPending}
        />

        <section
          aria-label="Selected machine details"
          className="min-w-0 flex-1"
        >
          {!selectedMachine ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-10 text-center">
              <Bot className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium">No machine selected</p>
              <p className="text-xs text-muted-foreground">
                Add a machine to configure its agents and permissions.
              </p>
            </div>
          ) : (
            <div className="min-w-0 space-y-3">
              <div className="min-w-0">
                <h2 className="break-words text-base font-semibold tracking-tight">
                  {selectedMachine.display_name}
                </h2>
                <code className="break-all font-mono text-xs text-muted-foreground">
                  {selectedMachine.slug}
                </code>
              </div>

              <Tabs
                idPrefix={machineTabsId}
                label="Machine view"
                value={view.machineView}
                onValueChange={view.setMachineView}
                items={[
                  {
                    value: "agents",
                    label: `Agents (${machineAgents.length})`,
                    panelId: `${machineTabsId}-panel-agents`,
                  },
                  {
                    value: "machine_limits",
                    label: "Machine limits",
                    panelId: `${machineTabsId}-panel-machine_limits`,
                  },
                  {
                    value: "machine_settings",
                    label: "Machine settings",
                    panelId: `${machineTabsId}-panel-machine_settings`,
                  },
                ]}
              />

              <TabPanel
                id={`${machineTabsId}-panel-${view.machineView}`}
                labelledBy={`${machineTabsId}-tab-${view.machineView}`}
                className="min-w-0 pt-1"
              >
                {view.machineView === "machine_limits" && (
                  <div className="space-y-3">
                    <div className="flex justify-end">
                      <AgentPromptButton
                        label="Copy prompt for AI"
                        modalTitle={`Configure machine limits for ${selectedMachine.display_name}`}
                        modalDescription="Generate a prompt to update this machine's access rules."
                        buildPrompt={({ gatewayUrl, adminPat, shell }) => {
                          const matrix =
                            queryClient.getQueryData<PermissionMatrixResponseDTO>(
                              ["rules-matrix", "machine", selectedMachine.id]
                            );
                          const serversList = (matrix?.servers ?? []).map((s) => ({
                            id: s.server_id,
                            slug: s.server_slug,
                            display_name: s.server_display_name,
                          }));
                          const concreteRules = (matrix?.servers ?? []).flatMap(
                            (s) =>
                              s.mode === "all_tools"
                                ? [
                                    {
                                      server_id: s.server_id,
                                      capability_type: "*" as const,
                                      target_pattern: "*",
                                      effect: "allow" as const,
                                    },
                                  ]
                                : buildRulesFromServerItems(s, "machine")
                          );
                          return buildPermissionsPrompt({
                            gatewayUrl,
                            adminPat,
                            shell,
                            scopeType: "machine",
                            machine: {
                              id: selectedMachine.id,
                              slug: selectedMachine.slug,
                              display_name: selectedMachine.display_name,
                            },
                            servers: serversList,
                            rules: concreteRules,
                            currentPolicyVersion: matrix?.policy_version ?? null,
                            machineAllowedCidrs:
                              selectedMachine.allowed_cidrs ?? null,
                            machineEnabled: selectedMachine.enabled,
                          });
                        }}
                      />
                    </div>
                    <PermissionMatrix
                      scopeType="machine"
                      scopeId={selectedMachine.id}
                    />
                  </div>
                )}

                {view.machineView === "machine_settings" && (
                  <MachineSettings
                    machine={selectedMachine}
                    onToggleKillSwitch={(machine) =>
                      killSwitchMutation.mutate(machine)
                    }
                    onSaveCidrs={async (machineId, cidrs) => {
                      await cidrMutation.mutateAsync({ machineId, cidrs });
                    }}
                    onEdit={setEditingMachine}
                    onDelete={setMachineToDelete}
                    isSavingKillSwitch={killSwitchMutation.isPending}
                    isSavingCidrs={cidrMutation.isPending}
                  />
                )}

                {view.machineView === "agents" && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center gap-2">
                      {machineAgents.length > 0 && (
                        <div
                          role="group"
                          aria-label="Agents on machine"
                          className="flex min-w-0 flex-wrap items-center gap-1.5"
                        >
                          {machineAgents.map((agent) => {
                            const active = agent.id === selectedAgent?.id;
                            return (
                              <button
                                key={agent.id}
                                type="button"
                                aria-pressed={active}
                                onClick={() => view.setAgentId(agent.id)}
                                className={cn(
                                  "inline-flex min-h-10 max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  active
                                    ? "border-primary bg-accent font-medium text-accent-foreground"
                                    : "border-border bg-card text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                                )}
                              >
                                {!agent.enabled && (
                                  <>
                                    <span
                                      className="h-2 w-2 shrink-0 rounded-full bg-status-failed"
                                      aria-hidden="true"
                                    />
                                    <span className="sr-only">Off. </span>
                                  </>
                                )}
                                <span className="break-words text-left">
                                  {agent.display_name}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setEditingAgent(null);
                          setAgentModalOpen(true);
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        New agent
                      </Button>
                    </div>

                    {machineAgents.length === 0 ? (
                      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
                        <Bot className="h-8 w-8 text-muted-foreground" />
                        <p className="text-sm font-medium">
                          No agents on {selectedMachine.display_name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Create an agent, such as Cursor, Claude Code or Codex,
                          to issue tokens and choose which tools it may use.
                        </p>
                      </div>
                    ) : null}

                    {selectedAgent && (
                      <div className="space-y-4 pt-1">
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <h3 className="break-words text-base font-semibold tracking-tight">
                                  {selectedAgent.display_name}
                                </h3>
                                {!selectedAgent.enabled && (
                                  <Badge variant="failed">Disabled</Badge>
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {CLIENT_TYPE_LABELS[selectedAgent.client_type]}{" "}
                                ·{" "}
                                {selectedAgent.last_seen_at
                                  ? `Last seen ${formatRelativeTime(selectedAgent.last_seen_at)}`
                                  : "Never connected"}{" "}
                                · {selectedAgent.effective_server_count}{" "}
                                {selectedAgent.effective_server_count === 1
                                  ? "server"
                                  : "servers"}
                                , {selectedAgent.effective_tool_count}{" "}
                                {selectedAgent.effective_tool_count === 1
                                  ? "tool"
                                  : "tools"}{" "}
                                · {selectedAgent.active_token_count} active{" "}
                                {selectedAgent.active_token_count === 1
                                  ? "token"
                                  : "tokens"}{" "}
                                {selectedAgent.pinned_tools.length > 0 && (
                                  <>
                                    · Pinned tools:{" "}
                                    {selectedAgent.pinned_tools.map(
                                      (name, index) => (
                                        <span key={name}>
                                          {index > 0 ? ", " : ""}
                                          <code className="break-all font-mono">
                                            {name}
                                          </code>
                                        </span>
                                      )
                                    )}
                                  </>
                                )}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  setEditingAgent(selectedAgent);
                                  setAgentModalOpen(true);
                                }}
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                                Edit agent
                              </Button>

                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setAgentPromptOpen(true)}
                              >
                                <Bot className="h-3.5 w-3.5" />
                                Copy prompt for AI
                              </Button>

                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={`Delete agent ${selectedAgent.display_name}`}
                                title="Delete agent"
                                className="w-10 px-0 sm:w-8"
                                onClick={() => setAgentToDelete(selectedAgent)}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-status-failed" />
                              </Button>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="text-xs font-medium text-muted-foreground">
                              Discovery mode
                            </span>
                            <SegmentedControl
                              label="Discovery mode"
                              value={selectedAgent.discovery_mode}
                              disabled={discoveryModeMutation.isPending}
                              onValueChange={(nextMode) => {
                                if (
                                  selectedAgent.discovery_mode !== nextMode
                                ) {
                                  discoveryModeMutation.mutate({
                                    agentId: selectedAgent.id,
                                    discoveryMode: nextMode,
                                  });
                                }
                              }}
                              options={[
                                {
                                  value: "direct",
                                  label: "All tools up front",
                                },
                                {
                                  value: "lazy_bm25",
                                  label: "Search on demand",
                                  icon: Sparkles,
                                },
                              ]}
                            />
                            <span className="text-xs text-muted-foreground">
                              {selectedAgent.discovery_mode === "direct"
                                ? "All allowed tools are sent to the model up front."
                                : "Search on demand sends fewer tool descriptions to the model."}
                            </span>
                          </div>
                        </div>

                        <Tabs
                          idPrefix={agentTabsId}
                          label="Agent configuration tabs"
                          value={view.agentTab}
                          onValueChange={view.setAgentTab}
                          items={[
                            {
                              value: "permissions",
                              label: "Permissions",
                              icon: Shield,
                              panelId: `${agentTabsId}-panel-permissions`,
                            },
                            {
                              value: "tokens",
                              label: `Tokens (${selectedAgent.active_token_count})`,
                              icon: KeyRound,
                              panelId: `${agentTabsId}-panel-tokens`,
                            },
                          ]}
                        />

                        <TabPanel
                          id={`${agentTabsId}-panel-${view.agentTab}`}
                          labelledBy={`${agentTabsId}-tab-${view.agentTab}`}
                          className="min-w-0"
                        >
                          {view.agentTab === "permissions" ? (
                            <PermissionMatrix
                              scopeType="agent"
                              scopeId={selectedAgent.id}
                            />
                          ) : (
                            <TokensTab
                              agentId={selectedAgent.id}
                              agentDisplayName={selectedAgent.display_name}
                            />
                          )}
                        </TabPanel>
                      </div>
                    )}
                  </div>
                )}
              </TabPanel>
            </div>
          )}
        </section>
      </div>

      <AgentFormModal
        open={agentModalOpen}
        editingAgent={editingAgent}
        machineName={selectedMachine?.display_name ?? ""}
        isSubmitting={saveAgentMutation.isPending}
        onClose={() => {
          setAgentModalOpen(false);
          setEditingAgent(null);
        }}
        onSubmit={async (payload) => {
          await saveAgentMutation.mutateAsync(payload);
        }}
      />

      <MachineFormModal
        open={Boolean(editingMachine)}
        machine={editingMachine}
        isSubmitting={updateMachineMutation.isPending}
        onClose={() => setEditingMachine(null)}
        onSubmit={async (payload) => {
          if (!editingMachine) return;
          await updateMachineMutation.mutateAsync({
            machineId: editingMachine.id,
            payload,
          });
        }}
      />

      <ConfirmDialog
        open={Boolean(machineToDelete)}
        title={`Delete ${machineToDelete?.display_name ?? ""}?`}
        confirmLabel="Delete machine"
        busy={deleteMachineMutation.isPending}
        onCancel={() => setMachineToDelete(null)}
        onConfirm={() => {
          if (machineToDelete) deleteMachineMutation.mutate(machineToDelete);
        }}
      >
        This removes the machine and its agents, with their tokens and access
        rules. Apps that use those tokens can no longer connect.
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(agentToDelete)}
        title={`Delete ${agentToDelete?.display_name ?? ""}?`}
        confirmLabel="Delete agent"
        busy={deleteAgentMutation.isPending}
        onCancel={() => setAgentToDelete(null)}
        onConfirm={() => {
          if (agentToDelete) deleteAgentMutation.mutate(agentToDelete);
        }}
      >
        This removes the agent with its tokens and access rules. Apps that use
        those tokens can no longer connect.
      </ConfirmDialog>

      {selectedMachine && selectedAgent && (
        <AgentPromptModal
          open={agentPromptOpen}
          onClose={() => setAgentPromptOpen(false)}
          title={`Configure permissions for ${selectedAgent.display_name}`}
          description="Generate a prompt for this machine and agent to choose which tools, resources, and prompts are allowed."
          buildPrompt={({ gatewayUrl, adminPat, shell }) => {
            const matrix =
              queryClient.getQueryData<PermissionMatrixResponseDTO>([
                "rules-matrix",
                "agent",
                selectedAgent.id,
              ]);
            const serversList = (matrix?.servers ?? []).map((s) => ({
              id: s.server_id,
              slug: s.server_slug,
              display_name: s.server_display_name,
            }));
            const concreteRules = (matrix?.servers ?? []).flatMap((s) =>
              s.mode === "all_tools"
                ? [
                    {
                      server_id: s.server_id,
                      capability_type: "*" as const,
                      target_pattern: "*",
                      effect: "allow" as const,
                    },
                  ]
                : buildRulesFromServerItems(s)
            );
            return buildPermissionsPrompt({
              gatewayUrl,
              adminPat,
              shell,
              scopeType: "agent",
              machine: {
                id: selectedMachine.id,
                slug: selectedMachine.slug,
                display_name: selectedMachine.display_name,
              },
              agent: {
                id: selectedAgent.id,
                slug: selectedAgent.slug,
                display_name: selectedAgent.display_name,
                client_type: selectedAgent.client_type,
              },
              servers: serversList,
              rules: concreteRules,
              currentPolicyVersion: matrix?.policy_version ?? null,
              machineAllowedCidrs: selectedMachine.allowed_cidrs ?? null,
              machineEnabled: selectedMachine.enabled,
            });
          }}
        />
      )}
    </div>
  );
}

function ClientsPageWithoutRouter() {
  const view = useLocalClientsView();
  return <ClientsPageContent view={view} />;
}

export default function ClientsPage() {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return <ClientsPageWithoutRouter />;
  }
  return <ClientsPageWithRouter />;
}
