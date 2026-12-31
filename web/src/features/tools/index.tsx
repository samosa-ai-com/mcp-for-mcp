import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, ArrowUp, Eye, Search, Sparkles, X } from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { CatalogList } from "./CatalogList";
import { ToolDetailPanel } from "./ToolDetailPanel";
import type {
  AccessRuleBatchReplaceResponse,
  AccessRuleListResponse,
  AgentListResponse,
  CapabilityType,
  CatalogTab,
  PreviewSummaryDTO,
  PromptCatalogListResponse,
  ResourceCatalogListResponse,
  SelectedCatalogItem,
  ToolCatalogListResponse,
  UpstreamServerListResponse,
  VisibilityFilter,
} from "./types";
import { buildUpdatedServerRules, formatTokens } from "./utils";

function mediaMatches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false;
}

function scrollBehavior(): ScrollBehavior {
  return mediaMatches("(prefers-reduced-motion: reduce)") ? "auto" : "smooth";
}

export default function ToolsPage() {
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<CatalogTab>("tools");
  const [serverFilter, setServerFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null);
  const [visibilityFilter, setVisibilityFilter] =
    useState<VisibilityFilter>("all");
  const [selected, setSelected] = useState<SelectedCatalogItem | null>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const listScrollY = useRef(0);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);

  // Show the start of the details for every pick. Side by side they are already in view (sticky);
  // stacked, they sit below the whole list, so the page has to move to them.
  useEffect(() => {
    const details = detailsRef.current;
    if (!selected || !details) return;
    details.scrollTop = 0;
    if (mediaMatches("(min-width: 1024px)")) return;
    listScrollY.current = window.scrollY;
    details.scrollIntoView?.({ behavior: scrollBehavior(), block: "start" });
  }, [selected]);

  const serversQuery = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.get<UpstreamServerListResponse>("/api/v1/servers"),
  });

  const agentsQuery = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get<AgentListResponse>("/api/v1/agents"),
  });

  const rulesQuery = useQuery({
    queryKey: ["rules", previewAgentId],
    enabled: Boolean(previewAgentId),
    queryFn: () =>
      api.get<AccessRuleListResponse>("/api/v1/rules", {
        query: {
          scope_type: "agent",
          scope_id: previewAgentId ?? undefined,
        },
      }),
  });

  const trimmedSearch = searchQuery.trim();

  const toolsQuery = useQuery({
    queryKey: [
      "tools",
      serverFilter,
      trimmedSearch,
      previewAgentId,
      visibilityFilter,
    ],
    enabled: activeTab === "tools",
    queryFn: () =>
      api.get<ToolCatalogListResponse>("/api/v1/tools", {
        query: {
          server_id: serverFilter || undefined,
          q: trimmedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: 200,
        },
      }),
  });

  const resourcesQuery = useQuery({
    queryKey: [
      "resources",
      serverFilter,
      trimmedSearch,
      previewAgentId,
      visibilityFilter,
    ],
    enabled: activeTab === "resources",
    queryFn: () =>
      api.get<ResourceCatalogListResponse>("/api/v1/resources", {
        query: {
          server_id: serverFilter || undefined,
          q: trimmedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: 200,
        },
      }),
  });

  const promptsQuery = useQuery({
    queryKey: [
      "prompts",
      serverFilter,
      trimmedSearch,
      previewAgentId,
      visibilityFilter,
    ],
    enabled: activeTab === "prompts",
    queryFn: () =>
      api.get<PromptCatalogListResponse>("/api/v1/prompts", {
        query: {
          server_id: serverFilter || undefined,
          q: trimmedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: 200,
        },
      }),
  });

  const toggleRuleMutation = useMutation({
    mutationFn: async (vars: {
      agentId: string;
      serverId: string;
      capabilityType: CapabilityType;
      targetPattern: string;
      displayName: string;
      nextAllowed: boolean;
    }) => {
      const existingRules = rulesQuery.data?.items ?? [];
      const updatedServerRules = buildUpdatedServerRules(
        existingRules,
        vars.serverId,
        vars.capabilityType,
        vars.targetPattern,
        vars.nextAllowed
      );
      const expectedVersion =
        rulesQuery.data?.policy_version ??
        activePreviewSummary?.policy_version ??
        undefined;

      return api.put<AccessRuleBatchReplaceResponse>(
        `/api/v1/rules/agent/${vars.agentId}`,
        {
          server_id: vars.serverId,
          expected_policy_version: expectedVersion,
          rules: updatedServerRules,
        }
      );
    },
    onMutate: async (vars) => {
      const key = `${vars.capabilityType}:${vars.serverId}:${vars.targetPattern}`;
      setTogglingKey(key);

      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["tools"] }),
        queryClient.cancelQueries({ queryKey: ["resources"] }),
        queryClient.cancelQueries({ queryKey: ["prompts"] }),
      ]);

      const previousTools = queryClient.getQueriesData<ToolCatalogListResponse>(
        { queryKey: ["tools"] }
      );
      const previousResources =
        queryClient.getQueriesData<ResourceCatalogListResponse>({
          queryKey: ["resources"],
        });
      const previousPrompts =
        queryClient.getQueriesData<PromptCatalogListResponse>({
          queryKey: ["prompts"],
        });

      if (vars.capabilityType === "tool") {
        queryClient.setQueriesData<ToolCatalogListResponse>(
          { queryKey: ["tools"] },
          (old) => {
            if (!old) return old;
            let delta = 0;
            const items = old.items.map((t) => {
              if (
                t.server_id === vars.serverId &&
                t.original_name === vars.targetPattern &&
                t.preview
              ) {
                const nextVisible =
                  !t.preview.locked_by_machine_ceiling && vars.nextAllowed;
                if (t.preview.visible !== nextVisible) {
                  delta += nextVisible ? 1 : -1;
                }
                return {
                  ...t,
                  preview: {
                    ...t.preview,
                    agent_allowed: vars.nextAllowed,
                    visible: nextVisible,
                  },
                };
              }
              return t;
            });
            return {
              ...old,
              items,
              preview_summary: old.preview_summary
                ? {
                    ...old.preview_summary,
                    visible_tools_count: Math.max(
                      0,
                      old.preview_summary.visible_tools_count + delta
                    ),
                  }
                : old.preview_summary,
            };
          }
        );
      } else if (vars.capabilityType === "resource") {
        queryClient.setQueriesData<ResourceCatalogListResponse>(
          { queryKey: ["resources"] },
          (old) => {
            if (!old) return old;
            return {
              ...old,
              items: old.items.map((r) =>
                r.server_id === vars.serverId &&
                r.original_uri === vars.targetPattern &&
                r.preview
                  ? {
                      ...r,
                      preview: {
                        ...r.preview,
                        agent_allowed: vars.nextAllowed,
                        visible:
                          !r.preview.locked_by_machine_ceiling &&
                          vars.nextAllowed,
                      },
                    }
                  : r
              ),
            };
          }
        );
      } else if (vars.capabilityType === "prompt") {
        queryClient.setQueriesData<PromptCatalogListResponse>(
          { queryKey: ["prompts"] },
          (old) => {
            if (!old) return old;
            return {
              ...old,
              items: old.items.map((p) =>
                p.server_id === vars.serverId &&
                p.original_name === vars.targetPattern &&
                p.preview
                  ? {
                      ...p,
                      preview: {
                        ...p.preview,
                        agent_allowed: vars.nextAllowed,
                        visible:
                          !p.preview.locked_by_machine_ceiling &&
                          vars.nextAllowed,
                      },
                    }
                  : p
              ),
            };
          }
        );
      }

      return { previousTools, previousResources, previousPrompts };
    },
    onError: (err, _vars, context) => {
      if (context) {
        for (const [qk, data] of context.previousTools) {
          queryClient.setQueryData(qk, data);
        }
        for (const [qk, data] of context.previousResources) {
          queryClient.setQueryData(qk, data);
        }
        for (const [qk, data] of context.previousPrompts) {
          queryClient.setQueryData(qk, data);
        }
      }
      const message =
        err instanceof ApiClientError
          ? err.message
          : "Failed to update agent rule";
      pushToast(message, "destructive");
    },
    onSuccess: (_data, vars) => {
      pushToast(
        `${vars.nextAllowed ? "Allowed" : "Denied"} ${vars.displayName}`
      );
      void queryClient.invalidateQueries({ queryKey: ["tools"] });
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["prompts"] });
      void queryClient.invalidateQueries({
        queryKey: ["rules", vars.agentId],
      });
    },
    onSettled: () => {
      setTogglingKey(null);
    },
  });

  const activeQuery =
    activeTab === "tools"
      ? toolsQuery
      : activeTab === "resources"
        ? resourcesQuery
        : promptsQuery;

  const activePreviewSummary: PreviewSummaryDTO | null =
    activeTab === "tools"
      ? (toolsQuery.data?.preview_summary ?? null)
      : activeTab === "resources"
        ? (resourcesQuery.data?.preview_summary ?? null)
        : (promptsQuery.data?.preview_summary ?? null);

  const selectedAgent = useMemo(
    () =>
      agentsQuery.data?.items.find((a) => a.id === previewAgentId) ?? null,
    [agentsQuery.data?.items, previewAgentId]
  );

  // Keep selected item refreshed with latest catalog data (e.g. after quick-toggle)
  const resolvedSelected = useMemo<SelectedCatalogItem | null>(() => {
    if (!selected) return null;
    if (selected.kind === "tool") {
      const updated = toolsQuery.data?.items.find(
        (t) => t.exposed_name === selected.item.exposed_name
      );
      return updated ? { kind: "tool", item: updated } : selected;
    }
    if (selected.kind === "resource") {
      const updated = resourcesQuery.data?.items.find(
        (r) => r.exposed_uri === selected.item.exposed_uri
      );
      return updated ? { kind: "resource", item: updated } : selected;
    }
    const updated = promptsQuery.data?.items.find(
      (p) => p.exposed_name === selected.item.exposed_name
    );
    return updated ? { kind: "prompt", item: updated } : selected;
  }, [
    selected,
    toolsQuery.data?.items,
    resourcesQuery.data?.items,
    promptsQuery.data?.items,
  ]);

  const tools = toolsQuery.data?.items ?? [];
  const resources = resourcesQuery.data?.items ?? [];
  const prompts = promptsQuery.data?.items ?? [];

  const activeCount =
    activeTab === "tools"
      ? tools.length
      : activeTab === "resources"
        ? resources.length
        : prompts.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Tools Browser &amp; Playground
          </h1>
          <p className="text-sm text-muted-foreground">
            Inspect discovered MCP capabilities, preview per-agent visibility,
            and test-invoke tools through the gateway.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <label
            htmlFor="preview-agent-select"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
          >
            <Eye className="h-3.5 w-3.5" />
            Preview as Agent
          </label>
          <select
            id="preview-agent-select"
            aria-label="Preview as Agent"
            value={previewAgentId ?? ""}
            onChange={(e) => {
              const next = e.target.value || null;
              setPreviewAgentId(next);
              if (!next) {
                setVisibilityFilter("all");
              }
            }}
            className="h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">None (Admin View)</option>
            {(agentsQuery.data?.items ?? []).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.machine_display_name} → {agent.display_name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {previewAgentId && (
        <div
          data-testid="preview-summary-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Viewing as:</span>
            <span className="font-medium text-foreground">
              {activePreviewSummary
                ? `${activePreviewSummary.machine_display_name} → ${activePreviewSummary.agent_display_name}`
                : selectedAgent
                  ? `${selectedAgent.machine_display_name} → ${selectedAgent.display_name}`
                  : "—"}
            </span>
            {activePreviewSummary?.lazy_bm25_recommended && (
              <Badge variant="degraded" className="text-[11px]">
                <Sparkles className="h-3 w-3" />
                Lazy BM25 recommended
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-muted-foreground">
            <span>
              {activePreviewSummary
                ? `${activePreviewSummary.visible_tools_count} of ${activePreviewSummary.total_tools_count} tools visible`
                : "— tools visible"}
            </span>
            <span>·</span>
            <span>
              {activePreviewSummary
                ? `${formatTokens(activePreviewSummary.estimated_schema_tokens)} schema tokens`
                : "— schema tokens"}
            </span>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Capability type"
          className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
        >
          {(
            [
              { id: "tools", label: "Tools" },
              { id: "resources", label: "Resources" },
              { id: "prompts", label: "Prompts" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={activeTab === tab.id}
              onClick={() => {
                setActiveTab(tab.id);
                setSelected(null);
              }}
              className={cn(
                "rounded px-3 py-1.5 text-xs font-medium transition-colors",
                activeTab === tab.id
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
          <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <input
              type="search"
              aria-label="Search catalog"
              placeholder="Search name or description…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-9 w-full rounded-md border border-border bg-background pl-8 pr-8 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-2.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <select
            aria-label="Filter by server"
            value={serverFilter}
            onChange={(e) => setServerFilter(e.target.value)}
            className="h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">All servers</option>
            {(serversQuery.data?.items ?? []).map((srv) => (
              <option key={srv.id} value={srv.id}>
                {srv.display_name} ({srv.slug})
              </option>
            ))}
          </select>

          {previewAgentId && (
            <select
              aria-label="Filter by visibility"
              value={visibilityFilter}
              onChange={(e) =>
                setVisibilityFilter(e.target.value as VisibilityFilter)
              }
              className="h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="all">All visibility</option>
              <option value="visible">Visible only</option>
              <option value="hidden">Hidden only</option>
            </select>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="lg:col-span-6">
          {activeQuery.isLoading ? (
            <Card>
              <CardContent className="space-y-3 p-4">
                <Skeleton className="h-5 w-1/3" />
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </CardContent>
            </Card>
          ) : activeQuery.isError ? (
            <Card>
              <CardContent className="flex items-center justify-between gap-3 p-4 text-sm text-status-failed">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>
                    {activeQuery.error instanceof Error
                      ? activeQuery.error.message
                      : "Failed to load catalog."}
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void activeQuery.refetch()}
                >
                  Retry
                </Button>
              </CardContent>
            </Card>
          ) : activeCount === 0 ? (
            <Card>
              <CardContent className="p-8 text-center text-sm text-muted-foreground">
                No {activeTab} match your current filters.
              </CardContent>
            </Card>
          ) : (
            <CatalogList
              activeTab={activeTab}
              tools={tools}
              resources={resources}
              prompts={prompts}
              selected={resolvedSelected}
              onSelect={setSelected}
              previewAgentId={previewAgentId}
              togglingKey={togglingKey}
              onToggleRule={(params) => {
                if (!previewAgentId) return;
                toggleRuleMutation.mutate({
                  agentId: previewAgentId,
                  ...params,
                });
              }}
            />
          )}
        </div>

        <div
          ref={detailsRef}
          data-testid="catalog-details"
          className="space-y-2 lg:sticky lg:top-[4.5rem] lg:col-span-6 lg:max-h-[calc(100dvh-5.5rem)] lg:self-start lg:overflow-y-auto"
        >
          {selected && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="lg:hidden"
              onClick={() =>
                window.scrollTo({
                  top: listScrollY.current,
                  behavior: scrollBehavior(),
                })
              }
            >
              <ArrowUp className="h-4 w-4" />
              Back to list
            </Button>
          )}
          <ToolDetailPanel
            selected={resolvedSelected}
            previewAgentId={previewAgentId}
            previewAgent={
              selectedAgent
                ? {
                    id: selectedAgent.id,
                    slug: selectedAgent.slug,
                    display_name: selectedAgent.display_name,
                    machine_display_name: selectedAgent.machine_display_name,
                  }
                : null
            }
          />
        </div>
      </div>
    </div>
  );
}
