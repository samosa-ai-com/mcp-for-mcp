import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Lock,
  MessageSquare,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  applyOptimisticCapabilityToggle,
  applyOptimisticServerMode,
  buildRulesFromServerItems,
  buildRulesForMode,
  deriveServerMode,
  getCapabilityKey,
  type AccessRuleBatchReplaceRequest,
  type AccessRuleBatchReplaceResponse,
  type AccessRuleInputDTO,
  type MatrixCapabilityItemDTO,
  type MatrixServerEntryDTO,
  type PermissionMatrixResponseDTO,
} from "./utils";

interface PermissionMatrixProps {
  scopeType: "agent" | "machine";
  scopeId: string;
}

interface UpdateRulesVariables {
  serverId: string;
  rules: AccessRuleInputDTO[];
  expectedPolicyVersion: number;
  optimisticUpdate: (server: MatrixServerEntryDTO) => MatrixServerEntryDTO;
}

export function PermissionMatrix({ scopeType, scopeId }: PermissionMatrixProps) {
  const queryClient = useQueryClient();
  const [expandedServers, setExpandedServers] = useState<
    Record<string, boolean>
  >({});

  const queryKey = ["rules-matrix", scopeType, scopeId] as const;

  const matrixQuery = useQuery({
    queryKey,
    queryFn: () =>
      api.get<PermissionMatrixResponseDTO>("/api/v1/rules/matrix", {
        query: { scope_type: scopeType, scope_id: scopeId },
      }),
  });

  const saveRulesMutation = useMutation({
    mutationFn: ({
      serverId,
      rules,
      expectedPolicyVersion,
    }: UpdateRulesVariables) => {
      const body: AccessRuleBatchReplaceRequest = {
        expected_policy_version: expectedPolicyVersion,
        server_id: serverId,
        rules,
      };
      return api.put<AccessRuleBatchReplaceResponse>(
        `/api/v1/rules/${scopeType}/${scopeId}`,
        body
      );
    },
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey });
      const previous =
        queryClient.getQueryData<PermissionMatrixResponseDTO>(queryKey);

      if (previous) {
        queryClient.setQueryData<PermissionMatrixResponseDTO>(queryKey, {
          ...previous,
          servers: previous.servers.map((srv) =>
            srv.server_id === variables.serverId
              ? variables.optimisticUpdate(srv)
              : srv
          ),
        });
      }

      return { previous };
    },
    onSuccess: (res) => {
      queryClient.setQueryData<PermissionMatrixResponseDTO>(
        queryKey,
        (curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            policy_version: res.policy_version,
          };
        }
      );
      void queryClient.invalidateQueries({ queryKey: ["rules-matrix"] });
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      void queryClient.invalidateQueries({ queryKey: ["machines"] });
      pushToast("Permissions updated");
    },
    onError: (err, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
      if (err instanceof ApiClientError && err.status === 409) {
        void queryClient.invalidateQueries({ queryKey });
        pushToast(
          "Policy version conflict — refreshed latest permissions",
          "destructive"
        );
        return;
      }
      pushToast(
        err instanceof Error ? err.message : "Failed to save permissions",
        "destructive"
      );
    },
  });

  function toggleExpanded(serverId: string) {
    setExpandedServers((prev) => ({
      ...prev,
      [serverId]: !prev[serverId],
    }));
  }

  function handleModeChange(
    server: MatrixServerEntryDTO,
    nextMode: "denied" | "all_tools"
  ) {
    const matrix = matrixQuery.data;
    if (!matrix) return;
    if (scopeType === "agent" && server.machine_ceiling_blocked) return;

    const rules = buildRulesForMode(server.server_id, nextMode);
    saveRulesMutation.mutate({
      serverId: server.server_id,
      rules,
      expectedPolicyVersion: matrix.policy_version,
      optimisticUpdate: (srv) => applyOptimisticServerMode(srv, nextMode),
    });
  }

  function handleCapabilityToggle(
    server: MatrixServerEntryDTO,
    capType: "tool" | "resource" | "prompt",
    item: MatrixCapabilityItemDTO
  ) {
    const matrix = matrixQuery.data;
    if (!matrix) return;
    if (item.locked_by_machine_ceiling) return;

    const targetKey = getCapabilityKey(capType, item);
    if (!targetKey) return;

    const nextAllowed = !item.agent_allowed;
    const optimisticServer = applyOptimisticCapabilityToggle(
      server,
      capType,
      targetKey,
      nextAllowed
    );
    const rules = buildRulesFromServerItems(optimisticServer);

    saveRulesMutation.mutate({
      serverId: server.server_id,
      rules,
      expectedPolicyVersion: matrix.policy_version,
      optimisticUpdate: () => optimisticServer,
    });
  }

  if (matrixQuery.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-14 w-full" />
        <Skeleton className="h-14 w-full" />
      </div>
    );
  }

  if (matrixQuery.isError) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span>
          {matrixQuery.error instanceof Error
            ? matrixQuery.error.message
            : "Failed to load permission matrix."}
        </span>
      </div>
    );
  }

  const matrix = matrixQuery.data;
  if (!matrix || matrix.servers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
        <ShieldCheck className="h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium">No upstream servers configured</p>
        <p className="text-xs text-muted-foreground">
          Add an upstream MCP server first to configure per-server and per-tool
          permissions.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {scopeType === "machine"
            ? "Machine ceiling rules cap all agents on this machine."
            : "Deny-by-default. Machine ceiling locks cannot be overridden by an agent."}
        </span>
        <span className="font-mono">
          policy v{matrix.policy_version}
        </span>
      </div>

      <div className="space-y-2" data-testid="permission-matrix-accordion">
        {matrix.servers.map((server) => {
          const isExpanded = Boolean(expandedServers[server.server_id]);
          const derived = deriveServerMode(server);
          const isCeilingBlocked =
            scopeType === "agent" && server.machine_ceiling_blocked;
          const totalCapabilities =
            server.tools.length +
            server.resources.length +
            server.prompts.length;

          return (
            <div
              key={server.server_id}
              data-testid={`matrix-server-${server.server_slug}`}
              className={cn(
                "overflow-hidden rounded-lg border bg-card transition-colors",
                isCeilingBlocked ? "border-border/70 opacity-90" : "border-border"
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => toggleExpanded(server.server_id)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      server.health_state === "healthy"
                        ? "bg-status-healthy"
                        : server.health_state === "degraded"
                          ? "bg-status-degraded"
                          : server.health_state === "failed"
                            ? "bg-status-failed"
                            : "bg-muted-foreground/50"
                    )}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {server.server_display_name}
                      </span>
                      <code className="font-mono text-xs text-muted-foreground">
                        {server.server_slug}
                      </code>
                      {!server.server_enabled && (
                        <Badge
                          variant="outline"
                          className="px-1.5 py-0 text-[10px]"
                        >
                          Disabled
                        </Badge>
                      )}
                      {isCeilingBlocked && (
                        <Badge
                          variant="outline"
                          className="border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] text-amber-700 dark:text-amber-300"
                          title="Denied by parent machine ceiling"
                        >
                          <Lock className="h-3 w-3" />
                          Machine Ceiling
                        </Badge>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      {derived.allowedTools}/{derived.totalTools} tools
                      {server.resources.length > 0
                        ? ` · ${server.allowed_resource_count}/${server.resources.length} resources`
                        : ""}
                      {server.prompts.length > 0
                        ? ` · ${server.allowed_prompt_count}/${server.prompts.length} prompts`
                        : ""}
                    </p>
                  </div>
                </button>

                <div
                  role="group"
                  aria-label={`Permission mode for ${server.server_display_name}`}
                  className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
                >
                  <button
                    type="button"
                    disabled={isCeilingBlocked}
                    aria-pressed={derived.mode === "denied"}
                    onClick={() => handleModeChange(server, "denied")}
                    className={cn(
                      "min-h-10 rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0",
                      derived.mode === "denied"
                        ? "bg-destructive/15 text-red-700 shadow-xs dark:text-red-400"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    Denied
                  </button>
                  <button
                    type="button"
                    disabled={isCeilingBlocked}
                    aria-pressed={derived.mode === "all_tools"}
                    onClick={() => handleModeChange(server, "all_tools")}
                    className={cn(
                      "min-h-10 rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0",
                      derived.mode === "all_tools"
                        ? "bg-status-healthy/15 text-status-healthy shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    All Tools
                  </button>
                  <button
                    type="button"
                    disabled={isCeilingBlocked}
                    aria-pressed={derived.mode === "custom"}
                    onClick={() => {
                      if (!isExpanded) toggleExpanded(server.server_id);
                    }}
                    className={cn(
                      "min-h-10 rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0",
                      derived.mode === "custom"
                        ? "bg-primary/15 text-blue-700 shadow-xs dark:text-blue-300"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    Custom {derived.allowedTools}/{derived.totalTools}
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div className="space-y-4 border-t border-border bg-muted/20 px-4 py-3">
                  {totalCapabilities === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No tools, resources, or prompts discovered yet for this
                      server.
                    </p>
                  ) : null}

                  {server.tools.length > 0 && (
                    <CapabilitySection
                      title="Tools"
                      icon={<Wrench className="h-3.5 w-3.5" />}
                      capType="tool"
                      items={server.tools}
                      onToggle={(item) =>
                        handleCapabilityToggle(server, "tool", item)
                      }
                    />
                  )}

                  {server.resources.length > 0 && (
                    <CapabilitySection
                      title="Resources"
                      icon={<FileCode2 className="h-3.5 w-3.5" />}
                      capType="resource"
                      items={server.resources}
                      onToggle={(item) =>
                        handleCapabilityToggle(server, "resource", item)
                      }
                    />
                  )}

                  {server.prompts.length > 0 && (
                    <CapabilitySection
                      title="Prompts"
                      icon={<MessageSquare className="h-3.5 w-3.5" />}
                      capType="prompt"
                      items={server.prompts}
                      onToggle={(item) =>
                        handleCapabilityToggle(server, "prompt", item)
                      }
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface CapabilitySectionProps {
  title: string;
  icon: React.ReactNode;
  capType: "tool" | "resource" | "prompt";
  items: MatrixCapabilityItemDTO[];
  onToggle: (item: MatrixCapabilityItemDTO) => void;
}

function CapabilitySection({
  title,
  icon,
  capType,
  items,
  onToggle,
}: CapabilitySectionProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {icon}
        <span>{title}</span>
        <span className="font-mono text-[11px]">({items.length})</span>
      </div>
      <div className="divide-y divide-border/70 rounded-md border border-border bg-card">
        {items.map((item) => {
          const key = getCapabilityKey(capType, item);
          const locked = item.locked_by_machine_ceiling;
          const checked = locked ? false : item.agent_allowed;

          return (
            <label
              key={key}
              className={cn(
                "flex items-start justify-between gap-3 px-3 py-2 text-xs",
                locked
                  ? "cursor-not-allowed bg-muted/30 opacity-75"
                  : "cursor-pointer hover:bg-muted/20"
              )}
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={locked}
                  aria-label={`Allow ${capType} ${key}`}
                  onChange={() => onToggle(item)}
                  className="mt-0.5 h-4 w-4 rounded border-input disabled:cursor-not-allowed"
                />
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="font-mono text-xs font-medium text-foreground">
                      {key}
                    </code>
                    {item.is_aliased && item.exposed_name && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        → {item.exposed_name}
                      </span>
                    )}
                    {item.is_template && (
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                        Template
                      </Badge>
                    )}
                  </div>
                  {item.description && (
                    <p className="line-clamp-2 text-[11px] text-muted-foreground">
                      {item.description}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {item.destructive_hint && (
                  <Badge
                    variant="failed"
                    className="px-1.5 py-0 text-[10px]"
                    title="Tool is annotated as destructive"
                  >
                    <AlertTriangle className="h-3 w-3" />
                    Destructive
                  </Badge>
                )}
                {item.read_only_hint && (
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                    Read-only
                  </Badge>
                )}
                {locked && (
                  <span
                    className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                    title="Locked by machine ceiling"
                    aria-label={`Locked by machine ceiling for ${key}`}
                  >
                    <Lock className="h-3 w-3" />
                    Locked
                  </span>
                )}
              </div>
            </label>
          );
        })}
      </div>
    </div>
  );
}
