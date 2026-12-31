import { AlertTriangle, Eye, EyeOff, Lock, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  AgentVisibilityDTO,
  CapabilityType,
  CatalogTab,
  PromptCatalogItemDTO,
  ResourceCatalogItemDTO,
  SelectedCatalogItem,
  ToolCatalogItemDTO,
} from "./types";
import { formatTokens, getAnnotationBadges, isToolOver64 } from "./utils";

interface CatalogListProps {
  activeTab: CatalogTab;
  tools: ToolCatalogItemDTO[];
  resources: ResourceCatalogItemDTO[];
  prompts: PromptCatalogItemDTO[];
  selected: SelectedCatalogItem | null;
  onSelect: (item: SelectedCatalogItem) => void;
  previewAgentId: string | null;
  onToggleRule: (params: {
    serverId: string;
    capabilityType: CapabilityType;
    targetPattern: string;
    displayName: string;
    nextAllowed: boolean;
  }) => void;
  togglingKey: string | null;
}

interface QuickToggleProps {
  preview: AgentVisibilityDTO | null | undefined;
  itemLabel: string;
  isToggling: boolean;
  onToggle: (nextAllowed: boolean) => void;
}

function QuickToggle({
  preview,
  itemLabel,
  isToggling,
  onToggle,
}: QuickToggleProps) {
  if (!preview) return null;

  if (preview.locked_by_machine_ceiling) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-1 text-xs text-muted-foreground"
        title={preview.reason || "Blocked by machine limits"}
      >
        <Lock className="h-3 w-3" />
        Blocked
      </span>
    );
  }

  const allowed = preview.agent_allowed;
  return (
    <Button
      type="button"
      size="sm"
      variant={allowed ? "secondary" : "outline"}
      disabled={isToggling}
      aria-label={`${allowed ? "Deny" : "Allow"} ${itemLabel}`}
      aria-pressed={allowed}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(!allowed);
      }}
      className={cn(
        "h-7 gap-1.5 px-2.5 text-xs font-medium",
        allowed
          ? "border border-status-healthy/40 bg-status-healthy/10 text-status-healthy hover:bg-status-healthy/20"
          : "border border-border text-muted-foreground hover:text-foreground"
      )}
    >
      {allowed ? (
        <>
          <Eye className="h-3 w-3" />
          Allow
        </>
      ) : (
        <>
          <EyeOff className="h-3 w-3" />
          Deny
        </>
      )}
    </Button>
  );
}

function groupByServer<T extends { server_id: string; server_display_name: string; server_slug: string }>(
  items: T[]
): Array<{ serverId: string; serverDisplayName: string; serverSlug: string; items: T[] }> {
  const map = new Map<
    string,
    { serverId: string; serverDisplayName: string; serverSlug: string; items: T[] }
  >();
  for (const item of items) {
    let group = map.get(item.server_id);
    if (!group) {
      group = {
        serverId: item.server_id,
        serverDisplayName: item.server_display_name,
        serverSlug: item.server_slug,
        items: [],
      };
      map.set(item.server_id, group);
    }
    group.items.push(item);
  }
  return Array.from(map.values());
}

export function CatalogList({
  activeTab,
  tools,
  resources,
  prompts,
  selected,
  onSelect,
  previewAgentId,
  onToggleRule,
  togglingKey,
}: CatalogListProps) {
  if (activeTab === "tools") {
    const groups = groupByServer(tools);
    return (
      <div className="space-y-4">
        {groups.map((group) => (
          <section key={group.serverId} className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {group.serverDisplayName}
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {group.serverSlug}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">
                {group.items.length}
              </span>
            </div>

            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
              {group.items.map((tool) => {
                const isSelected =
                  selected?.kind === "tool" &&
                  selected.item.exposed_name === tool.exposed_name;
                const over64 = isToolOver64(tool);
                const annotationBadges = getAnnotationBadges(tool.annotations);
                const key = `tool:${tool.server_id}:${tool.original_name}`;

                return (
                  <div
                    key={tool.exposed_name}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelect({ kind: "tool", item: tool })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect({ kind: "tool", item: tool });
                      }
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50",
                      isSelected && "bg-accent/70",
                      tool.preview && !tool.preview.visible && "opacity-65"
                    )}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate font-mono text-sm font-medium text-foreground">
                          {tool.exposed_name}
                        </span>
                        {over64 && (
                          <Badge variant="degraded" className="text-xs">
                            <AlertTriangle className="h-3 w-3" />
                            Name shortened
                          </Badge>
                        )}
                        {annotationBadges.map((b) => (
                          <Badge
                            key={b.key}
                            variant={b.variant}
                            className="text-xs"
                          >
                            {b.label}
                          </Badge>
                        ))}
                      </div>
                      {tool.description ? (
                        <p className="line-clamp-1 text-xs text-muted-foreground">
                          {tool.description}
                        </p>
                      ) : (
                        <p className="text-xs italic text-muted-foreground">
                          No description
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-xs text-muted-foreground">
                        {formatTokens(tool.estimated_tokens)} tok
                      </span>
                      {previewAgentId && (
                        <QuickToggle
                          preview={tool.preview}
                          itemLabel={tool.exposed_name}
                          isToggling={togglingKey === key}
                          onToggle={(nextAllowed) =>
                            onToggleRule({
                              serverId: tool.server_id,
                              capabilityType: "tool",
                              targetPattern: tool.original_name,
                              displayName: tool.exposed_name,
                              nextAllowed,
                            })
                          }
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    );
  }

  if (activeTab === "resources") {
    const groups = groupByServer(resources);
    return (
      <div className="space-y-4">
        {groups.map((group) => (
          <section key={group.serverId} className="space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {group.serverDisplayName}
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {group.serverSlug}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">
                {group.items.length}
              </span>
            </div>

            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
              {group.items.map((res) => {
                const isSelected =
                  selected?.kind === "resource" &&
                  selected.item.exposed_uri === res.exposed_uri;
                const key = `resource:${res.server_id}:${res.original_uri}`;

                return (
                  <div
                    key={res.exposed_uri}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelect({ kind: "resource", item: res })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect({ kind: "resource", item: res });
                      }
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50",
                      isSelected && "bg-accent/70",
                      res.preview && !res.preview.visible && "opacity-65"
                    )}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="truncate font-mono text-sm font-medium text-foreground">
                          {res.exposed_uri}
                        </span>
                        {res.is_template && (
                          <Badge variant="outline" className="text-xs">
                            Template
                          </Badge>
                        )}
                        {res.mime_type && (
                          <Badge variant="secondary" className="text-xs">
                            {res.mime_type}
                          </Badge>
                        )}
                      </div>
                      <p className="line-clamp-1 text-xs text-muted-foreground">
                        {res.description || res.title || res.name}
                      </p>
                    </div>

                    {previewAgentId && (
                      <div className="shrink-0">
                        <QuickToggle
                          preview={res.preview}
                          itemLabel={res.exposed_uri}
                          isToggling={togglingKey === key}
                          onToggle={(nextAllowed) =>
                            onToggleRule({
                              serverId: res.server_id,
                              capabilityType: "resource",
                              targetPattern: res.original_uri,
                              displayName: res.exposed_uri,
                              nextAllowed,
                            })
                          }
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    );
  }

  const groups = groupByServer(prompts);
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <section key={group.serverId} className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {group.serverDisplayName}
              </span>
              <span className="font-mono text-xs text-muted-foreground">
                {group.serverSlug}
              </span>
            </div>
            <span className="text-xs text-muted-foreground">
              {group.items.length}
            </span>
          </div>

          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {group.items.map((prompt) => {
              const isSelected =
                selected?.kind === "prompt" &&
                selected.item.exposed_name === prompt.exposed_name;
              const key = `prompt:${prompt.server_id}:${prompt.original_name}`;

              return (
                <div
                  key={prompt.exposed_name}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect({ kind: "prompt", item: prompt })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect({ kind: "prompt", item: prompt });
                    }
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-accent/50",
                    isSelected && "bg-accent/70",
                    prompt.preview && !prompt.preview.visible && "opacity-65"
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="truncate font-mono text-sm font-medium text-foreground">
                        {prompt.exposed_name}
                      </span>
                      {prompt.arguments && prompt.arguments.length > 0 && (
                        <Badge variant="outline" className="tabular-nums text-xs">
                          {prompt.arguments.length} {prompt.arguments.length === 1 ? "arg" : "args"}
                        </Badge>
                      )}
                    </div>
                    <p className="line-clamp-1 text-xs text-muted-foreground">
                      {prompt.description || prompt.title || "No description"}
                    </p>
                  </div>

                  {previewAgentId && (
                    <div className="shrink-0">
                      <QuickToggle
                        preview={prompt.preview}
                        itemLabel={prompt.exposed_name}
                        isToggling={togglingKey === key}
                        onToggle={(nextAllowed) =>
                          onToggleRule({
                            serverId: prompt.server_id,
                            capabilityType: "prompt",
                            targetPattern: prompt.original_name,
                            displayName: prompt.exposed_name,
                            nextAllowed,
                          })
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
