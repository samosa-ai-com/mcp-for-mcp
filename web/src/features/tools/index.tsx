import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useInRouterContext,
  useSearchParams,
} from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Eye,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { pushToast } from "@/components/ui/toast";
import { Tabs } from "@/components/ui/tabs";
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

const CATALOG_PAGE_SIZE = 200;
const SEARCH_DEBOUNCE_MS = 250;

function mediaMatches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false;
}

function scrollBehavior(): ScrollBehavior {
  return mediaMatches("(prefers-reduced-motion: reduce)") ? "auto" : "smooth";
}

interface ToolsView {
  activeTab: CatalogTab;
  serverFilter: string;
  searchQuery: string;
  previewAgentId: string | null;
  visibilityFilter: VisibilityFilter;
  setActiveTab: (tab: CatalogTab) => void;
  setServerFilter: (server: string) => void;
  setSearchQuery: (query: string) => void;
  selectPreviewAgent: (agentId: string | null) => void;
  setVisibilityFilter: (visibility: VisibilityFilter) => void;
}

function parseCatalogTab(raw: string | null): CatalogTab {
  if (raw === "resources" || raw === "prompts") return raw;
  return "tools";
}

function parseVisibility(raw: string | null): VisibilityFilter {
  if (raw === "visible" || raw === "hidden") return raw;
  return "all";
}

function useLocalToolsView(): ToolsView {
  const [activeTab, setActiveTab] = useState<CatalogTab>("tools");
  const [serverFilter, setServerFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null);
  const [visibilityFilter, setVisibilityFilter] =
    useState<VisibilityFilter>("all");
  const selectPreviewAgent = useCallback((agentId: string | null) => {
    setPreviewAgentId(agentId);
    if (!agentId) setVisibilityFilter("all");
  }, []);
  return {
    activeTab,
    serverFilter,
    searchQuery,
    previewAgentId,
    visibilityFilter,
    setActiveTab,
    setServerFilter,
    setSearchQuery,
    selectPreviewAgent,
    setVisibilityFilter,
  };
}

function ToolsPageWithRouter() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseCatalogTab(searchParams.get("tab"));
  const serverFilter = searchParams.get("server") ?? "";
  const searchQuery = searchParams.get("q") ?? "";
  const previewAgentId = searchParams.get("preview");
  const visibilityFilter = parseVisibility(searchParams.get("visibility"));

  const updateParams = useCallback(
    (updates: Record<string, string | null>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(updates)) {
            if (value === null || value === "") {
              next.delete(key);
            } else {
              next.set(key, value);
            }
          }
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const setActiveTab = useCallback(
    (tab: CatalogTab) => updateParams({ tab: tab === "tools" ? null : tab }),
    [updateParams]
  );
  const setServerFilter = useCallback(
    (server: string) => updateParams({ server }),
    [updateParams]
  );
  const setSearchQuery = useCallback(
    (query: string) => updateParams({ q: query }),
    [updateParams]
  );
  const setVisibilityFilter = useCallback(
    (visibility: VisibilityFilter) =>
      updateParams({ visibility: visibility === "all" ? null : visibility }),
    [updateParams]
  );
  const selectPreviewAgent = useCallback(
    (agentId: string | null) =>
      updateParams({
        preview: agentId,
        visibility: agentId ? visibilityFilter : null,
      }),
    [updateParams, visibilityFilter]
  );

  return (
    <ToolsPageContent
      view={{
        activeTab,
        serverFilter,
        searchQuery,
        previewAgentId,
        visibilityFilter,
        setActiveTab,
        setServerFilter,
        setSearchQuery,
        selectPreviewAgent,
        setVisibilityFilter,
      }}
    />
  );
}

function ToolsPageContent({ view }: { view: ToolsView }) {
  const queryClient = useQueryClient();
  const {
    activeTab,
    serverFilter,
    searchQuery,
    previewAgentId,
    visibilityFilter,
  } = view;

  const [selected, setSelected] = useState<SelectedCatalogItem | null>(null);
  const [offset, setOffset] = useState(0);
  const [debouncedSearch, setDebouncedSearch] = useState(() =>
    searchQuery.trim()
  );
  const detailsRef = useRef<HTMLDivElement>(null);
  const listScrollY = useRef(0);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch("");
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Reset pagination whenever filters or tab change.
  useEffect(() => {
    setOffset(0);
  }, [activeTab, serverFilter, debouncedSearch, previewAgentId, visibilityFilter]);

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

  const toolsQuery = useQuery({
    queryKey: [
      "tools",
      serverFilter,
      debouncedSearch,
      previewAgentId,
      visibilityFilter,
      offset,
    ],
    enabled: activeTab === "tools",
    queryFn: () =>
      api.get<ToolCatalogListResponse>("/api/v1/tools", {
        query: {
          server_id: serverFilter || undefined,
          q: debouncedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: CATALOG_PAGE_SIZE,
          offset,
        },
      }),
  });

  const resourcesQuery = useQuery({
    queryKey: [
      "resources",
      serverFilter,
      debouncedSearch,
      previewAgentId,
      visibilityFilter,
      offset,
    ],
    enabled: activeTab === "resources",
    queryFn: () =>
      api.get<ResourceCatalogListResponse>("/api/v1/resources", {
        query: {
          server_id: serverFilter || undefined,
          q: debouncedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: CATALOG_PAGE_SIZE,
          offset,
        },
      }),
  });

  const promptsQuery = useQuery({
    queryKey: [
      "prompts",
      serverFilter,
      debouncedSearch,
      previewAgentId,
      visibilityFilter,
      offset,
    ],
    enabled: activeTab === "prompts",
    queryFn: () =>
      api.get<PromptCatalogListResponse>("/api/v1/prompts", {
        query: {
          server_id: serverFilter || undefined,
          q: debouncedSearch || undefined,
          preview_agent_id: previewAgentId || undefined,
          visibility: previewAgentId ? visibilityFilter : undefined,
          limit: CATALOG_PAGE_SIZE,
          offset,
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

  const activeTotal = activeQuery.data?.total ?? activeCount;
  const activeHasMore = activeQuery.data?.has_more ?? false;
  const showPagination =
    activeHasMore || offset > 0 || activeTotal > activeCount;
  const rangeStart = activeTotal === 0 || activeCount === 0 ? 0 : offset + 1;
  const rangeEnd = offset + activeCount;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Tools and playground
          </h1>
          <p className="text-sm text-muted-foreground">
            See discovered tools, resources, and prompts, preview what each
            agent can use, and try tools through the gateway.
          </p>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <Label
            htmlFor="preview-agent-select"
            className="inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Eye className="h-3.5 w-3.5" />
            Preview as agent
          </Label>
          <Select
            id="preview-agent-select"
            aria-label="Preview as agent"
            value={previewAgentId ?? ""}
            onChange={(e) => {
              const next = e.target.value || null;
              view.selectPreviewAgent(next);
            }}
            className="w-auto min-w-0 max-w-full"
          >
            <option value="">None (admin view)</option>
            {(agentsQuery.data?.items ?? []).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.machine_display_name} → {agent.display_name}
              </option>
            ))}
          </Select>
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
              <Badge variant="degraded" className="text-xs">
                <Sparkles className="h-3 w-3" />
                Search on demand recommended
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

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <Tabs
          label="Capability type"
          value={activeTab}
          onValueChange={(nextTab) => {
            view.setActiveTab(nextTab);
            setSelected(null);
          }}
          items={[
            { value: "tools", label: "Tools" },
            { value: "resources", label: "Resources" },
            { value: "prompts", label: "Prompts" },
          ]}
        />

        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center lg:flex-1 lg:justify-end">
          <div className="relative min-w-0 flex-1 lg:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              type="search"
              aria-label="Search catalog"
              placeholder="Search name or description…"
              value={searchQuery}
              onChange={(e) => view.setSearchQuery(e.target.value)}
              className="pl-8 pr-8"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => view.setSearchQuery("")}
                className="absolute right-0 top-0 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-9 sm:w-9"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <Select
            aria-label="Filter by server"
            value={serverFilter}
            onChange={(e) => view.setServerFilter(e.target.value)}
            className="w-auto min-w-0 max-w-full"
          >
            <option value="">All servers</option>
            {(serversQuery.data?.items ?? []).map((srv) => (
              <option key={srv.id} value={srv.id}>
                {srv.display_name} ({srv.slug})
              </option>
            ))}
          </Select>

          {previewAgentId && (
            <Select
              aria-label="Filter by visibility"
              value={visibilityFilter}
              onChange={(e) =>
                view.setVisibilityFilter(e.target.value as VisibilityFilter)
              }
              className="w-auto min-w-0 max-w-full"
            >
              <option value="all">All visibility</option>
              <option value="visible">Visible only</option>
              <option value="hidden">Hidden only</option>
            </Select>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-6">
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
            <div className="space-y-3">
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

              {showPagination && (
                <div
                  data-testid="catalog-pagination"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                >
                  <span className="tabular-nums">
                    Showing {rangeStart}–{rangeEnd} of {activeTotal} {activeTab}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={offset === 0 || activeQuery.isFetching}
                      onClick={() =>
                        setOffset((prev) =>
                          Math.max(0, prev - CATALOG_PAGE_SIZE)
                        )
                      }
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Previous
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!activeHasMore || activeQuery.isFetching}
                      onClick={() =>
                        setOffset((prev) => prev + CATALOG_PAGE_SIZE)
                      }
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div
          ref={detailsRef}
          data-testid="catalog-details"
          className="min-w-0 space-y-2 lg:sticky lg:top-8 lg:col-span-6 lg:max-h-[calc(100dvh-4rem)] lg:self-start lg:overflow-y-auto"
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

function ToolsPageWithoutRouter() {
  const view = useLocalToolsView();
  return <ToolsPageContent view={view} />;
}

export default function ToolsPage() {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return <ToolsPageWithoutRouter />;
  }
  return <ToolsPageWithRouter />;
}
