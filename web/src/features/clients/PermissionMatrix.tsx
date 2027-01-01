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
  RefreshCw,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { ApiClientError, api } from "@/lib/api";
import { getServerStatusVisual } from "@/lib/serverStatus";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox, Label } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import {
  applyOptimisticCapabilityToggle,
  applyOptimisticServerMode,
  buildRulesFromServerItems,
  buildRulesForMode,
  deriveServerMode,
  getCapabilityKey,
  isCapabilityAllowedForScope,
  type AccessRuleBatchReplaceRequest,
  type AccessRuleBatchReplaceResponse,
  type AccessRuleInputDTO,
  type MatrixCapabilityItemDTO,
  type MatrixServerEntryDTO,
  type PermissionMatrixResponseDTO,
  type RuleScopeType,
} from "./utils";

interface PermissionMatrixProps {
  scopeType: RuleScopeType;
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
  const [saveError, setSaveError] = useState<string | null>(null);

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
      setSaveError(null);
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
        const message =
          "Permissions changed elsewhere. Reloaded the latest rules.";
        setSaveError(message);
        pushToast(message, "destructive");
        return;
      }
      const message =
        err instanceof Error ? err.message : "Failed to save permissions";
      setSaveError(message);
      pushToast(message, "destructive");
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
      optimisticUpdate: (srv) =>
        applyOptimisticServerMode(srv, nextMode, scopeType),
    });
  }

  function handleCapabilityToggle(
    server: MatrixServerEntryDTO,
    capType: "tool" | "resource" | "prompt",
    item: MatrixCapabilityItemDTO
  ) {
    const matrix = matrixQuery.data;
    if (!matrix) return;
    if (scopeType === "agent" && item.locked_by_machine_ceiling) return;

    const targetKey = getCapabilityKey(capType, item);
    if (!targetKey) return;

    const nextAllowed = !isCapabilityAllowedForScope(item, scopeType);
    const optimisticServer = applyOptimisticCapabilityToggle(
      server,
      capType,
      targetKey,
      nextAllowed,
      scopeType
    );
    const rules = buildRulesFromServerItems(optimisticServer, scopeType);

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
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-status-failed"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {matrixQuery.error instanceof Error
              ? matrixQuery.error.message
              : "Failed to load permission matrix."}
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void matrixQuery.refetch()}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Retry
        </Button>
      </div>
    );
  }

  const matrix = matrixQuery.data;
  if (!matrix || matrix.servers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
        <ShieldCheck className="h-6 w-6 text-muted-foreground" />
        <p className="text-sm font-medium">No servers configured</p>
        <p className="text-xs text-muted-foreground">
          Add a server first to choose which tools, resources, and prompts each agent can use.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {scopeType === "machine"
          ? "An agent can never use more than its machine allows."
          : "Blocked unless you allow it. Machine limits cannot be overridden by an agent."}
      </p>

      {saveError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-status-failed"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{saveError}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setSaveError(null)}
          >
            Dismiss
          </Button>
        </div>
      )}

      <div
        data-testid="permission-matrix-accordion"
        className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
      >
        {matrix.servers.map((server) => {
          const isExpanded = Boolean(expandedServers[server.server_id]);
          const derived = deriveServerMode(server, scopeType);
          const isCeilingBlocked =
            scopeType === "agent" && server.machine_ceiling_blocked;
          const totalCapabilities =
            server.tools.length +
            server.resources.length +
            server.prompts.length;
          const serverStatus = getServerStatusVisual(
            server.health_state,
            server.server_enabled
          );
          const showStatus = serverStatus.label !== "Healthy";

          return (
            <div
              key={server.server_id}
              data-testid={`matrix-server-${server.server_slug}`}
              className={cn(
                "transition-colors",
                isCeilingBlocked && "opacity-90"
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => toggleExpanded(server.server_id)}
                  className="flex min-h-10 min-w-0 flex-1 basis-52 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-0"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="break-words text-sm font-medium">
                        {server.server_display_name}
                      </span>
                      <code className="break-all font-mono text-xs text-muted-foreground">
                        {server.server_slug}
                      </code>
                      {showStatus && (
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 text-xs",
                            serverStatus.textClass
                          )}
                        >
                          <span
                            className={cn(
                              "h-2 w-2 shrink-0 rounded-full",
                              serverStatus.dotClass
                            )}
                            aria-hidden="true"
                          />
                          {serverStatus.label}
                        </span>
                      )}
                      {isCeilingBlocked && (
                        <Badge
                          variant="degraded"
                          className="text-xs"
                          title="Blocked by machine limits"
                        >
                          <Lock className="h-3 w-3" />
                          Machine limits
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {derived.allowedTools} of {derived.totalTools} tools
                      {server.resources.length > 0
                        ? ` · ${derived.allowedResources} of ${derived.totalResources} resources`
                        : ""}
                      {server.prompts.length > 0
                        ? ` · ${derived.allowedPrompts} of ${derived.totalPrompts} prompts`
                        : ""}
                    </p>
                  </div>
                </button>

                <SegmentedControl
                  label={`Permission mode for ${server.server_display_name}`}
                  value={derived.mode}
                  onValueChange={(nextMode) => {
                    if (nextMode === "custom") {
                      if (!isExpanded) toggleExpanded(server.server_id);
                    } else {
                      handleModeChange(server, nextMode);
                    }
                  }}
                  options={[
                    {
                      value: "denied",
                      label: "Denied",
                      tone: "negative",
                      disabled: isCeilingBlocked,
                    },
                    {
                      value: "all_tools",
                      label: "All tools",
                      tone: "positive",
                      disabled: isCeilingBlocked,
                    },
                    {
                      value: "custom",
                      label: "Custom",
                      disabled: isCeilingBlocked,
                    },
                  ]}
                />
              </div>

              {isExpanded && (
                <div className="space-y-4 border-t border-border py-3 pl-6 pr-3.5 sm:pl-10">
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
                      scopeType={scopeType}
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
                      scopeType={scopeType}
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
                      scopeType={scopeType}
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
  scopeType: RuleScopeType;
  items: MatrixCapabilityItemDTO[];
  onToggle: (item: MatrixCapabilityItemDTO) => void;
}

function CapabilitySection({
  title,
  icon,
  capType,
  scopeType,
  items,
  onToggle,
}: CapabilitySectionProps) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon}
        <span>{title}</span>
        <span className="tabular-nums">{items.length}</span>
      </div>
      <div className="divide-y divide-border border-t border-border">
        {items.map((item) => {
          const key = getCapabilityKey(capType, item);
          const locked =
            scopeType === "agent" && item.locked_by_machine_ceiling;
          const checked = locked
            ? false
            : isCapabilityAllowedForScope(item, scopeType);

          return (
            <div
              key={key}
              className={cn(
                locked
                  ? "cursor-not-allowed opacity-75"
                  : "cursor-pointer hover:bg-muted/20"
              )}
            >
              <Label className="flex min-h-10 items-start justify-between gap-3 py-2 sm:min-h-0">
                <div className="flex min-w-0 items-start gap-2.5">
                  <Checkbox
                    checked={checked}
                    disabled={locked}
                    aria-label={`Allow ${capType} ${key}`}
                    onChange={() => onToggle(item)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <code className="break-all font-mono text-xs font-medium text-foreground">
                        {key}
                      </code>
                      {item.is_aliased && item.exposed_name && (
                        <span className="break-all font-mono text-xs text-muted-foreground">
                          → {item.exposed_name}
                        </span>
                      )}
                      {item.is_template && (
                        <Badge variant="outline" className="text-xs">
                          Template
                        </Badge>
                      )}
                    </div>
                    {item.description && (
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        {item.description}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-x-3">
                  {item.destructive_hint && (
                    <Badge
                      variant="failed"
                      className="text-xs"
                      title="Tool is annotated as destructive"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      Destructive
                    </Badge>
                  )}
                  {item.read_only_hint && (
                    <Badge variant="outline" className="text-xs">
                      Read-only
                    </Badge>
                  )}
                  {locked && (
                    <span
                      className="inline-flex items-center gap-1 text-xs font-medium text-status-degraded"
                      title="Locked by machine limits"
                      aria-label={`Locked by machine limits for ${key}`}
                    >
                      <Lock className="h-3 w-3" />
                      Locked
                    </span>
                  )}
                </div>
              </Label>
            </div>
          );
        })}
      </div>
    </div>
  );
}
