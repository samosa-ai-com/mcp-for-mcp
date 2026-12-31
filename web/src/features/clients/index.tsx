import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Bot,
  Clock,
  Edit3,
  KeyRound,
  Pin,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
} from "lucide-react";
import { api } from "@/lib/api";
import {
  buildClientConnectPrompt,
  buildPermissionsPrompt,
} from "@/lib/agentPrompts";
import { cn } from "@/lib/utils";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs } from "@/components/ui/tabs";
import { pushToast } from "@/components/ui/toast";
import { AgentFormModal } from "./AgentFormModal";
import { MachinesSidebar } from "./MachinesSidebar";
import { PermissionMatrix } from "./PermissionMatrix";
import { TokensTab } from "./TokensTab";
import {
  CLIENT_TYPE_LABELS,
  formatRelativeTime,
  type AgentDTO,
  type AgentListResponse,
  type ClientType,
  type DiscoveryMode,
  type MachineDTO,
  type MachineListResponse,
  type OsHint,
} from "./utils";

type AgentTab = "matrix" | "tokens";
type ScopeView = "agents" | "machine_ceiling";

export default function ClientsPage() {
  const queryClient = useQueryClient();

  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(
    null
  );
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AgentTab>("matrix");
  const [scopeView, setScopeView] = useState<ScopeView>("agents");

  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentDTO | null>(null);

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
    if (machines.length === 0) {
      setSelectedMachineId(null);
      return;
    }
    if (!selectedMachineId || !machines.some((m) => m.id === selectedMachineId)) {
      setSelectedMachineId(machines[0].id);
    }
  }, [machines, selectedMachineId]);

  const selectedMachine = useMemo(
    () => machines.find((m) => m.id === selectedMachineId) ?? null,
    [machines, selectedMachineId]
  );

  const machineAgents = useMemo(() => {
    if (!selectedMachine) return [];
    const fromAgentsEndpoint = agentsQuery.data?.items?.filter(
      (a) => a.machine_id === selectedMachine.id
    );
    if (fromAgentsEndpoint && fromAgentsEndpoint.length > 0) {
      return fromAgentsEndpoint;
    }
    if (selectedMachine.agents && selectedMachine.agents.length > 0) {
      return selectedMachine.agents;
    }
    return fromAgentsEndpoint ?? [];
  }, [agentsQuery.data, selectedMachine]);

  // Auto-select first agent when machine changes
  useEffect(() => {
    if (machineAgents.length === 0) {
      setSelectedAgentId(null);
      return;
    }
    if (
      !selectedAgentId ||
      !machineAgents.some((a) => a.id === selectedAgentId)
    ) {
      setSelectedAgentId(machineAgents[0].id);
    }
  }, [machineAgents, selectedAgentId]);

  const selectedAgent = useMemo(
    () => machineAgents.find((a) => a.id === selectedAgentId) ?? null,
    [machineAgents, selectedAgentId]
  );

  const createMachineMutation = useMutation({
    mutationFn: (payload: {
      display_name: string;
      slug: string;
      os_hint: OsHint;
      allowed_cidrs: string[] | null;
      enabled: boolean;
    }) => api.post<MachineDTO>("/api/v1/machines", payload),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      setSelectedMachineId(created.id);
      pushToast(`Created machine ${created.display_name}`);
    },
  });

  const killSwitchMutation = useMutation({
    mutationFn: (machine: MachineDTO) =>
      api.patch<MachineDTO>(`/api/v1/machines/${machine.id}`, {
        enabled: !machine.enabled,
      }),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast(
        updated.enabled
          ? `${updated.display_name} is allowed to connect`
          : `${updated.display_name} can no longer connect`
      );
    },
    onError: (err) => {
      pushToast(
        err instanceof Error ? err.message : "Could not change whether this machine can connect",
        "destructive"
      );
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
    onSuccess: (saved) => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      setAgentModalOpen(false);
      setEditingAgent(null);
      setSelectedAgentId(saved.id);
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
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast(
        `Discovery mode set to ${
          updated.discovery_mode === "lazy_bm25" ? "Search on demand" : "All tools up front"
        }`
      );
    },
    onError: (err) => {
      pushToast(
        err instanceof Error ? err.message : "Failed to update discovery mode",
        "destructive"
      );
    },
  });

  if (machinesQuery.isLoading) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">
          Machines, agents, and permissions
        </h1>
        <div className="flex flex-col gap-4 lg:flex-row">
          <Skeleton className="h-96 w-full lg:w-80" />
          <Skeleton className="h-96 flex-1" />
        </div>
      </div>
    );
  }

  if (machinesQuery.isError) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">
          Machines, agents, and permissions
        </h1>
        <Card className="border-destructive/40">
          <CardContent className="flex items-center justify-between gap-4 p-4">
            <div className="flex items-center gap-2 text-sm text-destructive">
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
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Machines, agents, and permissions
          </h1>
          <p className="text-sm text-muted-foreground">
            Manage machines, allowed IP addresses, tokens, and which tools
            each agent can use.
          </p>
        </div>

        <AgentPromptButton
          label="Connect a client with AI"
          modalTitle="Connect a machine or agent with AI"
          modalDescription="Create a machine, agent, and token with mcp-for-mcp onboard or the Admin API."
          buildPrompt={({ gatewayUrl, adminPat }) =>
            buildClientConnectPrompt({
              gatewayUrl,
              adminPat,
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

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <MachinesSidebar
          machines={machines}
          selectedMachineId={selectedMachine?.id ?? null}
          onSelectMachine={(id) => {
            setSelectedMachineId(id);
            setScopeView("agents");
          }}
          onToggleKillSwitch={async (m) => {
            await killSwitchMutation.mutateAsync(m);
          }}
          onSaveCidrs={async (machineId, cidrs) => {
            await cidrMutation.mutateAsync({ machineId, cidrs });
          }}
          onCreateMachine={async (payload) => {
            await createMachineMutation.mutateAsync(payload);
          }}
          isSavingKillSwitch={killSwitchMutation.isPending}
          isSavingCidrs={cidrMutation.isPending}
          isCreatingMachine={createMachineMutation.isPending}
        />

        <section aria-label="Selected machine details" className="min-w-0 flex-1 space-y-4">
          {!selectedMachine ? (
            <Card>
              <CardContent className="flex flex-col items-center justify-center gap-2 p-10 text-center">
                <Bot className="h-8 w-8 text-muted-foreground" />
                <p className="text-sm font-medium">No machine selected</p>
                <p className="text-xs text-muted-foreground">
                  Register a machine in the sidebar to add agents and configure
                  permissions.
                </p>
              </CardContent>
            </Card>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">
                    {selectedMachine.display_name}
                  </span>
                  <code className="font-mono text-xs text-muted-foreground">
                    {selectedMachine.slug}
                  </code>
                  <Badge
                    variant={selectedMachine.enabled ? "healthy" : "failed"}
                    className="text-xs"
                  >
                    {selectedMachine.enabled ? "On" : "Off"}
                  </Badge>
                </div>

                <div className="flex items-center gap-2">
                  <Tabs
                    label="Machine view"
                    value={scopeView}
                    onValueChange={setScopeView}
                    items={[
                      {
                        value: "agents",
                        label: `Agents (${machineAgents.length})`,
                      },
                      { value: "machine_ceiling", label: "Machine limits" },
                    ]}
                  />

                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      setEditingAgent(null);
                      setAgentModalOpen(true);
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New agent
                  </Button>
                </div>
              </div>

              {scopeView === "machine_ceiling" ? (
                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
                    <CardTitle className="text-base">
                      Machine limits for {selectedMachine.display_name}
                    </CardTitle>
                    <AgentPromptButton
                      label="Copy prompt for AI"
                      modalTitle={`Configure machine limits for ${selectedMachine.display_name}`}
                      modalDescription="Generate a prompt to update this machine's access rules."
                      buildPrompt={({ gatewayUrl, adminPat }) =>
                        buildPermissionsPrompt({
                          gatewayUrl,
                          adminPat,
                          scopeType: "machine",
                          machine: {
                            id: selectedMachine.id,
                            slug: selectedMachine.slug,
                            display_name: selectedMachine.display_name,
                          },
                        })
                      }
                    />
                  </CardHeader>
                  <CardContent>
                    <PermissionMatrix
                      scopeType="machine"
                      scopeId={selectedMachine.id}
                    />
                  </CardContent>
                </Card>
              ) : machineAgents.length === 0 ? (
                <Card>
                  <CardContent className="flex flex-col items-center justify-center gap-3 p-10 text-center">
                    <Bot className="h-8 w-8 text-muted-foreground" />
                    <div className="space-y-1">
                      <p className="text-sm font-medium">
                        No agents on {selectedMachine.display_name}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Create an agent (e.g. Cursor, Claude Code, Codex) to
                        issue tokens and configure tool permissions.
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        setEditingAgent(null);
                        setAgentModalOpen(true);
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Create first agent
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <>
                  {/* Agent selector pills */}
                  <div
                    className="flex flex-wrap gap-2"
                    role="tablist"
                    aria-label="Agents on machine"
                  >
                    {machineAgents.map((agent) => {
                      const active = agent.id === selectedAgent?.id;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setSelectedAgentId(agent.id)}
                          className={cn(
                            "flex min-h-10 items-center gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                            active
                              ? "border-primary bg-accent/60 font-medium text-foreground shadow-xs"
                              : "border-border bg-card text-muted-foreground hover:bg-accent/30 hover:text-foreground"
                          )}
                        >
                          <span
                            className={cn(
                              "h-2 w-2 rounded-full",
                              agent.enabled
                                ? "bg-status-healthy"
                                : "bg-status-failed"
                            )}
                          />
                          <span>{agent.display_name}</span>
                          <code className="font-mono text-xs text-muted-foreground">
                            {agent.slug}
                          </code>
                        </button>
                      );
                    })}
                  </div>

                  {selectedAgent && (
                    <Card>
                      <CardHeader className="space-y-3 border-b border-border pb-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                              <CardTitle>
                                {selectedAgent.display_name}
                              </CardTitle>
                              <code className="font-mono text-xs text-muted-foreground">
                                {selectedAgent.slug}
                              </code>
                              <Badge variant="outline">
                                {CLIENT_TYPE_LABELS[selectedAgent.client_type]}
                              </Badge>
                              {!selectedAgent.enabled && (
                                <Badge variant="failed">Disabled</Badge>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                              <span className="inline-flex items-center gap-1">
                                <Clock className="h-3.5 w-3.5" />
                                Last seen:{" "}
                                {formatRelativeTime(selectedAgent.last_seen_at)}
                              </span>
                              <span>
                                {selectedAgent.effective_server_count} servers ·{" "}
                                {selectedAgent.effective_tool_count} tools
                              </span>
                              <span>
                                {selectedAgent.active_token_count} active{" "}
                                {selectedAgent.active_token_count === 1
                                  ? "token"
                                  : "tokens"}
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <SegmentedControl
                              label="Discovery mode"
                              value={selectedAgent.discovery_mode}
                              disabled={discoveryModeMutation.isPending}
                              onValueChange={(nextMode) => {
                                if (selectedAgent.discovery_mode !== nextMode) {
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

                            <AgentPromptButton
                              label="Copy prompt for AI"
                              modalTitle={`Configure permissions for ${selectedAgent.display_name}`}
                              modalDescription="Generate a prompt for this machine and agent to choose which tools, resources, and prompts are allowed."
                              buildPrompt={({ gatewayUrl, adminPat }) =>
                                buildPermissionsPrompt({
                                  gatewayUrl,
                                  adminPat,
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
                                })
                              }
                            />
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          <span className="inline-flex items-center gap-1 text-muted-foreground">
                            <Pin className="h-3 w-3" />
                            Pinned tools:
                          </span>
                          {selectedAgent.pinned_tools.length === 0 ? (
                            <span className="text-muted-foreground">None</span>
                          ) : (
                            selectedAgent.pinned_tools.map((toolName) => (
                              <Badge
                                key={toolName}
                                variant="secondary"
                                className="font-mono text-xs"
                              >
                                {toolName}
                              </Badge>
                            ))
                          )}
                        </div>

                        <Tabs
                          label="Agent configuration tabs"
                          value={activeTab}
                          onValueChange={setActiveTab}
                          items={[
                            {
                              value: "matrix",
                              label: "Permissions",
                              icon: Shield,
                            },
                            {
                              value: "tokens",
                              label: `Tokens (${selectedAgent.active_token_count})`,
                              icon: KeyRound,
                            },
                          ]}
                        />
                      </CardHeader>

                      <CardContent className="pt-4">
                        {activeTab === "matrix" ? (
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
                      </CardContent>
                    </Card>
                  )}
                </>
              )}
            </>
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
    </div>
  );
}
